import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  createMockIndexedDB,
  createMockCanvasGlobals,
  createMockChrome,
  createMockDOM,
  makeMockImageBytes,
  bytesToBase64
} from './helpers/mock-env.js';

import {
  resetDBConnection,
  getAllJobs,
  getJob,
  putJob,
  getSeriesMemory,
  saveSeriesMemory,
  getChapterProgress,
  getCachedTranslation,
  getMetrics,
  getStorageSummary,
  getDataEpoch,
  bumpDataEpoch,
  setActiveConfigVersion,
  commitTranslationCompletion,
  clearTranslationCache
} from '../src/background/cache-db.js';
import { TranslationJobQueue } from '../src/background/job-queue.js';
import { fetchAuthorizedImageBytes, cropCapturedViewport } from '../src/background/image-pipeline.js';
import {
  createEmptySeriesMemory,
  applyUserGlossaryEdit,
  sha256Hex,
  buildCacheKey,
  hashPrePageContext
} from '../src/core/context-memory.js';
import { PROMPT_VERSION, PIPELINE_VERSION } from '../src/core/prompt-builder.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let swImportCounter = 0;

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeGeminiOkResponse(payloadObj, { promptTokens = 100, outputTokens = 50 } = {}) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [{ text: JSON.stringify(payloadObj) }]
          }
        }
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: outputTokens,
        totalTokenCount: promptTokens + outputTokens
      }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function makeOpenAiOkResponse(payloadObj, model = 'google/gemma-4-31b-it:free') {
  return new Response(
    JSON.stringify({
      model,
      choices: [
        {
          finish_reason: 'stop',
          message: { content: JSON.stringify(payloadObj) }
        }
      ],
      usage: { prompt_tokens: 90, completion_tokens: 40, total_tokens: 130 }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function makeSampleTranslationPayload(translation = 'Chào cậu!', extra = {}) {
  return {
    bubbles: extra.bubbles || [
      {
        order: 1,
        bubble_box: [100, 100, 300, 400],
        text_box: [130, 130, 270, 370],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'c01',
        listenerId: 'c02',
        confidence: 0.95,
        original: 'おはよう',
        translation
      }
    ],
    memory_update: extra.memory_update || {
      scene_summary: 'Hai nhân vật gặp nhau.',
      characters: [
        { id: 'c01', name: 'Kindaichi', aliases: [] },
        { id: 'c02', name: 'Senge', aliases: [] }
      ],
      relationships: [
        { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn cũ' }
      ]
    }
  };
}

function defaultTestSettings(overrides = {}) {
  return {
    configVersion: 1,
    consentAccepted: true,
    localOnly: false,
    allowProviderFallback: false,
    activeProvider: 'gemini',
    fallbackProvider: '',
    apiKeys: { gemini: 'test-gemini-key', openrouter: 'test-or-key', custom: '' },
    models: {
      gemini: 'gemini-3.5-flash-lite',
      openrouter: 'google/gemma-4-31b-it:free',
      custom: 'gemma4'
    },
    customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    quality: 'fast',
    maxImageWidth: 1280,
    jpegQuality: 0.82,
    rpmLimit: 0,
    tpmLimit: 0,
    rpdLimit: 0,
    chapterRequestBudget: 60,
    timeoutMs: 25_000,
    defaultMode: 'callout',
    showSfx: true,
    autoScroll: false,
    ...overrides
  };
}

async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 10, label = 'condition' } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function setupGlobals({ mockIdb, mockChrome, fetchImpl } = {}) {
  resetDBConnection();
  const idb = mockIdb || createMockIndexedDB();
  const { MockOffscreenCanvas, mockCreateImageBitmap } = createMockCanvasGlobals();
  const chromeMock = mockChrome || createMockChrome();

  globalThis.indexedDB = idb;
  globalThis.chrome = chromeMock;
  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.createImageBitmap = mockCreateImageBitmap;
  if (fetchImpl) globalThis.fetch = fetchImpl;

  return { idb, chrome: chromeMock };
}

async function bootServiceWorker() {
  swImportCounter++;
  await import(`../src/background/service-worker.js?sw=${swImportCounter}`);
}

function makeContentSender(tabId = 1, url = 'https://reader.example.com/manga/kindaichi/chapter-1/', frameId = 0) {
  return {
    tab: { id: tabId, windowId: 10, url },
    url,
    frameId,
    documentId: `doc_${tabId}`
  };
}

function makePopupSender(chromeMock) {
  return { id: chromeMock.runtime.id };
}

function loadContentScriptsInVM({ dom, chromeMock, tabId = 1, url = 'https://reader.example.com/manga/kindaichi/chapter-1/' }) {
  const contentMessageListeners = [];
  const originalTabSend = chromeMock.tabs.sendMessage.bind(chromeMock.tabs);
  chromeMock.tabs.sendMessage = async (targetTabId, payload) => {
    await originalTabSend(targetTabId, payload);
    if (targetTabId === tabId) {
      for (const fn of contentMessageListeners) fn(payload);
    }
    return { ok: true };
  };

  const contentChrome = {
    runtime: {
      id: chromeMock.runtime.id,
      lastError: null,
      getURL: chromeMock.runtime.getURL,
      sendMessage(message, cb) {
        chromeMock._dispatchMessage(message, makeContentSender(tabId, url)).then((res) => cb?.(res));
      },
      onMessage: {
        addListener(fn) {
          contentMessageListeners.push(fn);
        }
      }
    }
  };

  const sandbox = {
    window: dom.window,
    document: dom.document,
    chrome: contentChrome,
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: dom.requestAnimationFrame,
    setTimeout,
    clearTimeout,
    console,
    structuredClone,
    Promise,
    Map,
    Set,
    WeakMap,
    Array,
    Object,
    Number,
    String,
    Boolean,
    Math,
    Date,
    RegExp,
    Error,
    URL
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  for (const rel of [
    'src/content/page-scanner.js',
    'src/content/overlay-renderer.js',
    'src/content/floating-toolbar.js',
    'src/content/content-main.js'
  ]) {
    const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    vm.runInContext(code, ctx, { filename: rel });
  }
  return { ctx, contentMessageListeners };
}

// =============================================================================
// 1. Bug 1 (P0) — Pause while API is running, then Resume + Billing Confirmation
// =============================================================================

test('Scenario 1: Pause while API is in-flight preserves job, enforces billing confirmation, then Resume completes cleanly', async () => {
  const firstCallStarted = makeDeferred();
  const secondCallStarted = makeDeferred();
  let apiCalls = 0;

  const imgBytes = makeMockImageBytes(800, 1200, 11);
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiCalls++;
      if (apiCalls === 1) {
        firstCallStarted.resolve();
        // Hang until aborted by pause()
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(opts.signal.reason || new Error('ABORTED')), { once: true });
        });
      }
      secondCallStarted.resolve();
      return makeGeminiOkResponse(makeSampleTranslationPayload('Đã tiếp tục dịch thành công!'));
    }
  });

  await bootServiceWorker();
  const sender = makeContentSender(1);

  const enq = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_1',
      seriesId: 'reader/kindaichi',
      chapterId: 'chapter-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/p1.jpg'
    },
    sender
  );
  assert.equal(enq.ok, true);
  assert.equal(enq.deduplicated, false);

  await firstCallStarted.promise;

  // Pause while API request is in-flight
  const pauseRes = await chromeMock._dispatchMessage({ type: 'PAUSE_QUEUE' }, sender);
  assert.equal(pauseRes.ok, true);
  assert.equal(pauseRes.hasBillingUncertainJobs, true);

  // Wait until DB records job as paused with billingUncertain=true
  await waitFor(async () => {
    const rec = await getJob(enq.jobId);
    return rec?.status === 'paused' && rec.billingUncertain === true;
  }, { label: 'paused job in DB' });

  // Resume WITHOUT billing confirmation MUST be refused (0 new API calls!)
  const unconfirmedResume = await chromeMock._dispatchMessage({ type: 'RESUME_QUEUE' }, sender);
  assert.equal(unconfirmedResume.ok, false);
  assert.equal(unconfirmedResume.code, 'CONFIRM_BILLING_RETRY_REQUIRED');
  assert.equal(apiCalls, 1);

  // Resume WITH explicit confirmation runs the re-queued job and finishes!
  const confirmedResume = await chromeMock._dispatchMessage(
    { type: 'RESUME_QUEUE', confirmBillingUncertain: true },
    sender
  );
  assert.equal(confirmedResume.ok, true);
  assert.equal(confirmedResume.resumedCount, 1);

  await secondCallStarted.promise;
  const doneEvent = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.tabId === 1 && m.payload.status === 'done'),
    { label: 'done event after resume' }
  );
  assert.equal(doneEvent.payload.result.bubbles[0].translation, 'Đã tiếp tục dịch thành công!');
  assert.equal(apiCalls, 2);

  // Subsequent request for same page is NOT stuck as stale dedup (hits cache cleanly!)
  const secondEnq = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_1',
      seriesId: 'reader/kindaichi',
      chapterId: 'chapter-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/p1.jpg'
    },
    sender
  );
  assert.equal(secondEnq.ok, true);
  assert.equal(secondEnq.deduplicated, false);
  const cacheDone = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.payload.jobId === secondEnq.jobId && m.payload.status === 'done'),
    { label: 'cache hit after resume' }
  );
  assert.equal(cacheDone.payload.fromCache, true);
  assert.equal(apiCalls, 2); // still 2!
});

test('Scenario 1b: Direct TranslationJobQueue pause/resume also preserves base64 payload & cleans up inFlightMap', async () => {
  const firstCall = makeDeferred();
  let calls = 0;
  setupGlobals({
    fetchImpl: async (_url, opts = {}) => {
      calls++;
      if (calls === 1) {
        firstCall.resolve();
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(opts.signal.reason || new Error('ABORTED')), { once: true });
        });
      }
      return makeGeminiOkResponse(makeSampleTranslationPayload('Base64 resumed!'));
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultTestSettings(),
    onJobEvent: (e) => events.push(e)
  });

  const b64 = bytesToBase64(makeMockImageBytes(800, 1200, 12));
  const r1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_b64',
    seriesId: 's/b64',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageBase64: b64
  });

  await firstCall.promise;
  queue.pause('Test pause');
  await waitFor(() => queue.runningJobId === null && queue.pendingQueue.length === 1, {
    label: 'job re-queued on pause'
  });

  assert.equal(queue.pendingQueue[0].status, 'paused');
  assert.equal(queue.pendingQueue[0].billingUncertain, true);
  assert.equal(queue.inFlightMap.size, 1);

  // Calling resume({ confirmBillingUncertain: false }) must NOT run billing-uncertain job
  const skipped = queue.resume({ confirmBillingUncertain: false });
  assert.deepEqual(skipped.skippedBillingUncertain, [r1.jobId]);
  assert.equal(calls, 1);

  // Explicit resume() runs and completes using preserved base64 payload
  queue.resume({ confirmBillingUncertain: true });
  await waitFor(() => events.some((e) => e.status === 'done'), { label: 'base64 job done' });
  assert.equal(calls, 2);
  assert.equal(queue.pendingQueue.length, 0);
  assert.equal(queue.inFlightMap.size, 0);
  assert.equal(queue.activeJobs.size, 0);
});

// =============================================================================
// 2. Bug 2 (P0) — Two tabs translating the same image concurrently
// =============================================================================

test('Scenario 2: Two tabs translating the same image concurrently deduplicate while running and BOTH receive results', async () => {
  const apiStarted = makeDeferred();
  const apiRelease = makeDeferred();
  let apiCalls = 0;

  const imgBytes = makeMockImageBytes(800, 1200, 21);
  setupGlobals({
    fetchImpl: async (url) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiCalls++;
      apiStarted.resolve();
      await apiRelease.promise;
      return makeGeminiOkResponse(makeSampleTranslationPayload('Kết quả chung cho 2 tab!'));
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultTestSettings(),
    onJobEvent: (e) => events.push(e)
  });

  const tab1Req = await queue.enqueue({
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'tab1_p0',
    seriesId: 'site/manga',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageUrl: 'https://cdn.example.com/shared.jpg'
  });
  assert.equal(tab1Req.deduplicated, false);

  // Wait until job is actively RUNNING (removed from pendingQueue!)
  await apiStarted.promise;
  assert.equal(queue.pendingQueue.length, 0);
  assert.equal(queue.runningJobId, tab1Req.jobId);

  // Tab 2 enqueues the same page while Tab 1's job is actively running
  const tab2Req = await queue.enqueue({
    tabId: 2,
    documentId: 'doc_2',
    pageKey: 'tab2_p0',
    seriesId: 'site/manga',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageUrl: 'https://cdn.example.com/shared.jpg'
  });
  assert.equal(tab2Req.deduplicated, true);
  assert.equal(tab2Req.jobId, tab1Req.jobId);
  assert.deepEqual(
    queue.activeJobs.get(tab1Req.jobId).subscribers.map((s) => s.tabId),
    [1, 2]
  );

  apiRelease.resolve();

  await waitFor(
    () =>
      events.some((e) => e.tabId === 1 && e.pageKey === 'tab1_p0' && e.status === 'done') &&
      events.some((e) => e.tabId === 2 && e.pageKey === 'tab2_p0' && e.status === 'done'),
    { label: 'both tabs receive done' }
  );

  assert.equal(apiCalls, 1);
  const t1Done = events.find((e) => e.tabId === 1 && e.status === 'done');
  const t2Done = events.find((e) => e.tabId === 2 && e.status === 'done');
  assert.equal(t1Done.result.bubbles[0].translation, 'Kết quả chung cho 2 tab!');
  assert.equal(t2Done.result.bubbles[0].translation, 'Kết quả chung cho 2 tab!');
});

// =============================================================================
// 3. Bug 3 (P0) — Worker restart while job is queued / retry_wait / running / lost image
// =============================================================================

test('Scenario 3: Worker restart recovers queued, future retry_wait, running (paused), and lost-image jobs with hash verification', async () => {
  const idb = createMockIndexedDB();
  const imgQueued = makeMockImageBytes(800, 1200, 31);
  const imgRetry = makeMockImageBytes(800, 1200, 32);
  const imgBase64 = makeMockImageBytes(800, 1200, 33);
  const imgBase64Wrong = makeMockImageBytes(800, 1200, 99);
  const hashBase64 = await sha256Hex(imgBase64);

  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });

  let apiCalls = 0;
  setupGlobals({
    mockIdb: idb,
    mockChrome: chromeMock,
    fetchImpl: async (url) => {
      if (String(url).includes('queued.jpg')) {
        return new Response(imgQueued, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (String(url).includes('retry.jpg')) {
        return new Response(imgRetry, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiCalls++;
      return makeGeminiOkResponse(makeSampleTranslationPayload(`Recovered #${apiCalls}`));
    }
  });

  // Seed persisted jobs BEFORE simulated service worker restart
  await setActiveConfigVersion(1);
  const dataEpoch = await getDataEpoch();
  const futureRetryAt = Date.now() + 140;

  await putJob({
    jobId: 'job_queued_url',
    dedupKey: 's/rec::ch-1::0::https://cdn.example.com/queued.jpg::std',
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'p_0',
    seriesId: 's/rec',
    chapterId: 'ch-1',
    chapterKey: 's/rec::ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    quality: 'fast',
    priority: 10,
    imageUrl: 'https://cdn.example.com/queued.jpg',
    configVersion: 1,
    dataEpoch,
    status: 'queued',
    nextRetryAt: 0,
    subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_0' }]
  });

  await putJob({
    jobId: 'job_retry_future',
    dedupKey: 's/rec::ch-1::1::https://cdn.example.com/retry.jpg::std',
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'p_1',
    seriesId: 's/rec',
    chapterId: 'ch-1',
    chapterKey: 's/rec::ch-1',
    pageIndex: 1,
    direction: 'rtl',
    stylePreset: 'auto',
    quality: 'fast',
    priority: 10,
    imageUrl: 'https://cdn.example.com/retry.jpg',
    configVersion: 1,
    dataEpoch,
    status: 'retry_wait',
    nextRetryAt: futureRetryAt,
    subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_1' }]
  });

  await putJob({
    jobId: 'job_running_uncertain',
    dedupKey: 's/rec::ch-1::2::https://cdn.example.com/queued.jpg::std',
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'p_2',
    seriesId: 's/rec',
    chapterId: 'ch-1',
    chapterKey: 's/rec::ch-1',
    pageIndex: 2,
    direction: 'rtl',
    stylePreset: 'auto',
    quality: 'fast',
    priority: 10,
    imageUrl: 'https://cdn.example.com/queued.jpg',
    configVersion: 1,
    dataEpoch,
    status: 'running',
    subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_2' }]
  });

  await putJob({
    jobId: 'job_lost_base64',
    dedupKey: 's/rec::ch-1::3::lost::std',
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'p_3',
    seriesId: 's/rec',
    chapterId: 'ch-1',
    chapterKey: 's/rec::ch-1',
    pageIndex: 3,
    direction: 'rtl',
    stylePreset: 'auto',
    quality: 'fast',
    priority: 10,
    imageUrl: null,
    imageHash: hashBase64,
    configVersion: 1,
    dataEpoch,
    status: 'queued',
    subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_3' }]
  });

  // Simulate cold Service Worker restart (fresh connection + fresh service-worker module!)
  resetDBConnection();
  await bootServiceWorker();

  // Wake worker via an incoming content message (NOT only onInstalled/onStartup!)
  const initState = await chromeMock._dispatchMessage(
    { type: 'GET_INIT_STATE' },
    makeContentSender(1, 'https://reader.example.com/s/rec/chapter-1/')
  );
  assert.equal(initState.ok, true);
  assert.equal(initState.hasBillingUncertainJobs, true);

  // Wait for BOTH queued AND future retry_wait jobs to complete automatically!
  await waitFor(async () => {
    const j0 = await getJob('job_queued_url');
    const j1 = await getJob('job_retry_future');
    return j0?.status === 'done' && j1?.status === 'done';
  }, { label: 'queued & retry_wait jobs finished after restart' });

  // Verify alarm was scheduled for retry_wait
  assert.ok(chromeMock._alarms.has('comiclens_retry_wakeup'));

  // Interrupted `running` job MUST remain paused with billingUncertain=true (never auto-retried!)
  const jRunning = await getJob('job_running_uncertain');
  assert.equal(jRunning.status, 'paused');
  assert.equal(jRunning.billingUncertain, true);

  // Lost-image job MUST be paused with needsImageReattach=true
  const jLost = await getJob('job_lost_base64');
  assert.equal(jLost.status, 'paused');
  assert.equal(jLost.needsImageReattach, true);
  assert.equal(apiCalls, 2); // Only queued + retry_wait ran!

  // Reattaching WRONG image hash MUST be rejected
  const badReattach = await chromeMock._dispatchMessage(
    {
      type: 'REATTACH_JOB_IMAGE',
      jobId: 'job_lost_base64',
      pageKey: 'p_3_reopened',
      imageBase64: bytesToBase64(imgBase64Wrong)
    },
    makeContentSender(1)
  );
  assert.equal(badReattach.ok, false);
  assert.equal(badReattach.code, 'IMAGE_HASH_MISMATCH');

  // Reattaching MATCHING image hash resumes and finishes the job!
  const goodReattach = await chromeMock._dispatchMessage(
    {
      type: 'REATTACH_JOB_IMAGE',
      jobId: 'job_lost_base64',
      pageKey: 'p_3_reopened',
      imageBase64: bytesToBase64(imgBase64)
    },
    makeContentSender(1)
  );
  assert.equal(goodReattach.ok, true);
  await waitFor(async () => (await getJob('job_lost_base64'))?.status === 'done', {
    label: 'reattached job done'
  });
  assert.equal(apiCalls, 3);
});

// =============================================================================
// 4. Bug 3 (P0) — Worker restart mid-Webtoon after some slices were translated
// =============================================================================

test('Scenario 4: Worker restart mid-Webtoon resumes strictly from remaining slices without re-calling completed slices', async () => {
  const idb = createMockIndexedDB();
  // 800 x 4200 Webtoon -> 3 slices (0..1600, 1400..3000, 2800..4200)
  const webtoonBytes = makeMockImageBytes(800, 4200, 41);
  const slice2Started = makeDeferred();
  const requestedSlices = [];

  setupGlobals({
    mockIdb: idb,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('webtoon.jpg')) {
        return new Response(webtoonBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      const body = JSON.parse(opts.body);
      const userText = body.contents[0].parts[0].text;
      const m = userText.match(/lát (\d+)\/(\d+)/);
      const sliceNum = m ? Number(m[1]) : 1;
      requestedSlices.push(sliceNum);

      // Crash worker 1 on slice 3 (index 2)
      if (sliceNum === 3 && requestedSlices.filter((x) => x === 3).length === 1) {
        slice2Started.resolve();
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(new Error('WORKER_TERMINATED')), { once: true });
        });
      }

      return makeGeminiOkResponse(
        makeSampleTranslationPayload(`Thoại lát ${sliceNum}`, {
          bubbles: [
            {
              order: 1,
              bubble_box: [200, 200, 350, 500],
              text_box: [220, 220, 330, 480],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: `slice-${sliceNum}`,
              translation: `Thoại lát ${sliceNum}`
            }
          ]
        })
      );
    }
  });

  // Worker #1 starts translating the 3-slice Webtoon
  const realSetTimeout = globalThis.setTimeout;
  const worker1Timers = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    const t = realSetTimeout(fn, ms, ...args);
    worker1Timers.push(t);
    return t;
  };
  let enq;
  try {
    const queue1 = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: () => {}
    });
    enq = await queue1.enqueue({
      tabId: 1,
      documentId: 'doc_1',
      pageKey: 'wt_0',
      seriesId: 'webtoon/solo',
      chapterId: 'ep-1',
      pageIndex: 0,
      direction: 'ltr',
      imageUrl: 'https://cdn.example.com/webtoon.jpg'
    });

    // Wait until slice 3 (index 2) starts — slices 0 & 1 are already persisted in IndexedDB!
    await slice2Started.promise;
  } finally {
    globalThis.setTimeout = realSetTimeout;
    // Clear crashed worker #1's pending network timeout timers (simulating worker process teardown)
    for (const t of worker1Timers) clearTimeout(t);
  }
  const midDbJob = await getJob(enq.jobId);
  assert.equal(midDbJob.status, 'running');
  assert.ok(midDbJob.completedSlices[0], 'slice 0 persisted');
  assert.ok(midDbJob.completedSlices[1], 'slice 1 persisted');
  assert.equal(midDbJob.completedSlices[2], undefined);

  // Simulate abrupt worker termination (do NOT call cancelAll, just drop worker #1 & open worker #2!)
  resetDBConnection();

  const events2 = [];
  const queue2 = new TranslationJobQueue({
    getSettings: async () => defaultTestSettings(),
    onJobEvent: (e) => events2.push(e)
  });

  const rec = await queue2.recoverInterruptedJobs();
  assert.equal(rec.recoveredPaused, 1);
  assert.equal(queue2.hasBillingUncertainJobs(), true);

  // User confirms resume -> MUST reuse slices 0 & 1 and ONLY call AI for slice 3!
  queue2.resume({ confirmBillingUncertain: true });

  const done = await waitFor(() => events2.find((e) => e.status === 'done'), {
    label: 'resumed webtoon completion'
  });
  // Total API calls across both workers: [1, 2, 3 (crashed), 3 (resumed)] — slices 1 & 2 NEVER re-called!
  assert.deepEqual(requestedSlices, [1, 2, 3, 3]);
  assert.equal(done.result.totalSlices, 3);
  assert.deepEqual(
    done.result.bubbles.map((b) => b.translation),
    ['Thoại lát 1', 'Thoại lát 2', 'Thoại lát 3']
  );
});

// =============================================================================
// 5. Bug 5 (P1) — Editing Glossary while a translation is in-flight
// =============================================================================

test('Scenario 5: User Glossary edits made while a translation is in-flight are preserved (not overwritten by stale worker merge)', async () => {
  const apiStarted = makeDeferred();
  const apiRelease = makeDeferred();

  const imgBytes = makeMockImageBytes(800, 1200, 51);
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiStarted.resolve();
      await apiRelease.promise;
      // Stale AI response using pre-edit pronouns `tớ / cậu`
      return makeGeminiOkResponse(
        makeSampleTranslationPayload('Tớ đi đây cậu ơi!', {
          memory_update: {
            scene_summary: 'Trang 5.',
            characters: [
              { id: 'c01', name: 'Tân', aliases: [] },
              { id: 'c02', name: 'Lan', aliases: [] }
            ],
            relationships: [
              { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn' }
            ]
          }
        })
      );
    }
  });

  // Seed v1 Glossary (`tớ - cậu`, unlocked!)
  let initialMem = createEmptySeriesMemory('site/school');
  initialMem.characters = [
    { id: 'c01', name: 'Tân', aliases: [], locked: false },
    { id: 'c02', name: 'Lan', aliases: [], locked: false }
  ];
  initialMem.relationships = [
    { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn', locked: false }
  ];
  await saveSeriesMemory(initialMem);

  await bootServiceWorker();
  const sender = makeContentSender(1);

  await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_5',
      seriesId: 'site/school',
      chapterId: 'ch-1',
      pageIndex: 5,
      imageUrl: 'https://cdn.example.com/p5.jpg'
    },
    sender
  );

  await apiStarted.promise;

  // User edits Glossary from `tớ - cậu` -> `anh - em` WHILE API call is in-flight!
  const editRes = await chromeMock._dispatchMessage(
    {
      type: 'SAVE_SERIES_GLOSSARY',
      seriesId: 'site/school',
      edits: {
        characters: initialMem.characters,
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu', locked: false }
        ]
      }
    },
    sender
  );
  assert.equal(editRes.ok, true);
  assert.equal(editRes.seriesMemory.glossaryVersion, 2);

  // Now let the stale in-flight API call finish and commit
  apiRelease.resolve();
  const doneMsg = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.payload.status === 'done'),
    { label: 'page 5 done' }
  );
  assert.equal(doneMsg.payload.glossaryConflict, true);

  // IndexedDB MUST still have the user's v2 edit (`anh - em`)!
  const storedMem = await getSeriesMemory('site/school');
  assert.equal(storedMem.glossaryVersion, 2);
  const rel = storedMem.relationships.find((r) => r.speakerId === 'c01' && r.listenerId === 'c02');
  assert.equal(rel.self, 'anh');
  assert.equal(rel.other, 'em');
});

// =============================================================================
// 6. Bug 6 (P1) — Changing model (configVersion) while a translation is in-flight
// =============================================================================

test('Scenario 6: Changing model while translation is in-flight rejects stale commit via live configVersion (while UI prefs do not)', async () => {
  const apiStarted = makeDeferred();
  const apiRelease = makeDeferred();

  const imgBytes = makeMockImageBytes(800, 1200, 61);
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiStarted.resolve();
      await apiRelease.promise;
      return makeGeminiOkResponse(makeSampleTranslationPayload('Kết quả model cũ!'));
    }
  });

  await bootServiceWorker();
  const contentSender = makeContentSender(1);
  const popupSender = makePopupSender(chromeMock);

  const enq = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_0',
      seriesId: 'site/cfg',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/cfg.jpg'
    },
    contentSender
  );

  await apiStarted.promise;

  // Toggling UI preference (showSfx) MUST NOT bump configVersion!
  const uiRes = await chromeMock._dispatchMessage(
    { type: 'UPDATE_UI_PREFS', showSfx: false },
    contentSender
  );
  assert.equal(uiRes.ok, true);
  assert.equal(uiRes.settings.configVersion, 1);

  // Now change the model via Popup -> bumps configVersion to 2 in storage & IndexedDB meta!
  const saveRes = await chromeMock._dispatchMessage(
    {
      type: 'POPUP_SAVE_SETTINGS',
      patch: { models: { gemini: 'gemini-2.5-flash' } }
    },
    popupSender
  );
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.settings.configVersion, 2);

  // Release old in-flight API call
  apiRelease.resolve();

  const cancelMsg = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.payload.jobId === enq.jobId && m.payload.status === 'cancelled'),
    { label: 'cancelled on configVersion change' }
  );
  assert.equal(cancelMsg.payload.reason, 'CONFIG_VERSION_CHANGED');

  // Verify NOTHING stale was committed to cache, series memory, or chapter progress!
  const summary = await getStorageSummary();
  assert.equal(summary.cacheCount, 0);
  assert.equal(summary.seriesCount, 0);
  assert.equal(summary.chapterCount, 0);

  // Also test commitTranslationCompletion directly when jobRec.configVersion === expectedConfigVersion === 1
  // but live meta.configVersion === 2 -> transaction MUST abort!
  await putJob({ jobId: 'direct_cfg_test', configVersion: 1, status: 'running' });
  const directCommit = await commitTranslationCompletion({
    jobId: 'direct_cfg_test',
    expectedDataEpoch: await getDataEpoch(),
    expectedConfigVersion: 1,
    cacheEntry: { cacheKey: 'should_not_exist', bubbles: [] },
    seriesMemory: null,
    chapterState: null
  });
  assert.equal(directCommit.committed, false);
  assert.equal(directCommit.reason, 'CONFIG_VERSION_CHANGED');
  assert.equal(await getCachedTranslation('should_not_exist'), null);
});

// =============================================================================
// 7. Bug 4 (P0) — Capturing visible region in the middle of a long Webtoon image
// =============================================================================

test('Scenario 7: Capturing visible region in middle of 10,000px Webtoon maps captureRegion coordinates accurately end-to-end', async () => {
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/wt/solo/ep-1/', active: true }]
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url) => {
      if (String(url).startsWith('data:')) {
        const b64 = String(url).split(',')[1];
        return new Response(Buffer.from(b64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
      }
      // AI receives cropped 1000px capture and returns bubble at y=180..320 (text y=200..300) / 1000
      // (bubble renders at 4180..4320px, text at 4200..4300px!)
      return makeGeminiOkResponse(
        makeSampleTranslationPayload('Bong bóng ở 4200px!', {
          bubbles: [
            {
              order: 1,
              bubble_box: [180, 80, 320, 420],
              text_box: [200, 100, 300, 400],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.96,
              original: 'ここだ',
              translation: 'Bong bóng ở 4200px!'
            }
          ]
        })
      );
    }
  });

  await bootServiceWorker();

  // Viewport 1280x1000 scrolled to y=4000 looking at middle of 800x10000 Webtoon centered at x=240
  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000, scrollX: 0, scrollY: 4000 });
  const img = dom.document.createElement('img');
  img.complete = true;
  img.naturalWidth = 800;
  img.naturalHeight = 10000;
  img.currentSrc = 'https://cdn.example.com/long-webtoon.jpg';
  img.src = img.currentSrc;
  // At scrollY=4000, the image top is at viewport y=-4000 (doc y=0), height=10000, left=240
  img._rect = { left: 240, top: -4000, width: 800, height: 10000, right: 1040, bottom: 6000 };
  dom.document.body.appendChild(img);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/wt/solo/ep-1/' });

  // Wait for GET_INIT_STATE & initial scanNow() to complete so settings + active page are ready
  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar mounted' }
  );
  const findText = (root, textSub) => {
    if (root.textContent?.includes(textSub)) return true;
    return (root.children || []).some((c) => findText(c, textSub));
  };
  await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), { label: 'initial scan ready' });

  // Trigger manual visible-region capture via the toolbar's Capture button!
  const findBtn = (root, textSub) => {
    if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
    for (const c of root.children || []) {
      const f = findBtn(c, textSub);
      if (f) return f;
    }
    return null;
  };
  const capBtn = findBtn(host.shadowRoot, 'Chụp vùng');
  assert.ok(capBtn, 'Capture button exists in toolbar');
  capBtn.click();

  const doneMsg = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.payload.status === 'done'),
    { label: 'capture translation done' }
  );

  // Verify captureRegion passed end-to-end into result!
  assert.equal(doneMsg.payload.result.isPartialCapture, true);
  assert.deepEqual(doneMsg.payload.result.captureRegion, {
    offsetX: 0,
    offsetY: 4000,
    width: 800,
    height: 1000,
    fullWidth: 800,
    fullHeight: 10000
  });

  // Wait for OverlayRenderer to paint the callout box
  const overlayRoot = await waitFor(
    () => dom.document.body.children.find((c) => c.className === 'comiclens-overlay-root'),
    { label: 'overlay root created' }
  );
  const translationLayer = overlayRoot.children[0];
  await waitFor(() => translationLayer.children.length > 0, { label: 'callout rendered' });

  // In Callout mode: child[0] is svg, child[1] is callout bounding box div, child[2] is callout card div
  const calloutBox = translationLayer.children.find(
    (c) =>
      c.tagName === 'DIV' &&
      c.getAttribute?.('data-comiclens-role') === 'callout-box' &&
      c.style.border?.includes('rgba(244, 63, 94, 0.85)')
  );
  assert.ok(calloutBox, 'Tokyo Ghoul crimson callout box rendered');
  // 4000 + (180/1000) * 1000 = 4180px! (Previously buggy code rendered 1800px!)
  assert.equal(calloutBox.style.top, '4180px');
  assert.equal(calloutBox.style.height, '140px');
  assert.equal(calloutBox.style.left, '64px');
  assert.equal(calloutBox.style.width, '272px');

  // Also verify Smart Mask mode maps strictly inside captureRegion (around 4200px, NOT 2000px!)
  const maskBtn = findBtn(host.shadowRoot, 'Đè chữ');
  maskBtn.click();
  const maskTextEl = await waitFor(
    () =>
      translationLayer.children.find(
        (c) =>
          c.tagName === 'DIV' &&
          c.style.display === 'flex' &&
          parseFloat(c.style.top) >= 4180 &&
          parseFloat(c.style.top) <= 4230
      ),
    { label: 'smart mask positioned inside 4180..4230px' }
  );
  assert.ok(parseFloat(maskTextEl.style.height) > 40 && parseFloat(maskTextEl.style.height) <= 140);

  // Resize image to half dimensions (400 x 5000) -> bubble must rescale to 2100px!
  img._rect = { left: 240, top: -2000, width: 400, height: 5000, right: 640, bottom: 3000 };
  dom.window.__COMICLENS_NS__.resolveRenderRegion; // sanity check exported
  const mappedHalf = dom.window.__COMICLENS_NS__.mapBoxToRenderRect(
    [200, 100, 300, 400],
    dom.window.__COMICLENS_NS__.resolveRenderRegion(
      { width: 400, height: 5000 },
      doneMsg.payload.result.captureRegion
    )
  );
  assert.equal(mappedHalf.top, 2100);
  assert.equal(mappedHalf.height, 50);

  // Partial capture MUST NEVER write full-page cache or mutate series/chapter memory!
  const summary = await getStorageSummary();
  assert.equal(summary.cacheCount, 0);
  assert.equal(summary.seriesCount, 0);
  assert.equal(summary.chapterCount, 0);
});

// =============================================================================
// 8. Bug 7 (P1) — Toggling SFX off before translating, then toggling SFX back on
// =============================================================================

test('Scenario 8: Translating with SFX toggled OFF still caches SFX so toggling SFX back ON shows it immediately with 0 extra requests', async () => {
  let apiCalls = 0;
  let capturedPromptText = '';

  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings({ showSfx: false }) },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/manga/sfx/chapter-1/', active: true }]
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (_url, opts = {}) => {
      apiCalls++;
      const body = JSON.parse(opts.body);
      capturedPromptText = body.contents[0].parts[0].text;
      return makeGeminiOkResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 260, 400],
            text_box: [120, 120, 240, 380],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'c01',
            listenerId: 'c02',
            confidence: 0.95,
            original: 'いくぞ',
            translation: 'Lên nào!'
          },
          {
            order: 2,
            bubble_box: null,
            text_box: [400, 200, 520, 500],
            type: 'sfx',
            emotion: 'intense',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.92,
            original: 'ドォォン',
            translation: 'RẦM!'
          }
        ],
        memory_update: { scene_summary: 'Hành động.', characters: [], relationships: [] }
      });
    }
  });

  await bootServiceWorker();

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const img = dom.document.createElement('img');
  img.complete = true;
  img.naturalWidth = 800;
  img.naturalHeight = 1200;
  img.currentSrc = 'https://reader.example.com/page1.jpg';
  img.src = img.currentSrc;
  img._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
  dom.document.body.appendChild(img);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/manga/sfx/chapter-1/' });

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar host' }
  );

  const findBtn = (root, textSub) => {
    if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
    for (const c of root.children || []) {
      const f = findBtn(c, textSub);
      if (f) return f;
    }
    return null;
  };
  const collectTexts = (node, out = []) => {
    if (node.textContent) out.push(node.textContent);
    for (const c of node.children || []) collectTexts(c, out);
    return out;
  };

  // Wait for GET_INIT_STATE to apply showSfx: false
  await waitFor(() => findBtn(host.shadowRoot, 'SFX: Tắt'), { label: 'SFX starts OFF' });

  // Click "Dịch trang" while SFX is OFF
  findBtn(host.shadowRoot, 'Dịch trang').click();

  await waitFor(() => chromeMock._sentTabMessages.some((m) => m.payload.status === 'done'), {
    label: 'SFX test translation done'
  });

  assert.equal(apiCalls, 1);
  // Prompt ALWAYS asks AI to detect & translate SFX
  assert.match(capturedPromptText, /Luôn nhận diện và dịch/);

  const overlayRoot = await waitFor(
    () => dom.document.body.children.find((c) => c.className === 'comiclens-overlay-root'),
    { label: 'overlay root' }
  );
  const layer = overlayRoot.children[0];
  await waitFor(() => collectTexts(layer).some((t) => t.includes('Lên nào!')), {
    label: 'speech bubble rendered'
  });

  // While SFX is OFF, "RẦM!" is hidden
  assert.equal(collectTexts(layer).some((t) => t.includes('RẦM!')), false);

  // Toggle SFX back ON -> "RẦM!" appears IMMEDIATELY with ZERO new AI requests!
  findBtn(host.shadowRoot, 'SFX: Tắt').click();
  await waitFor(() => collectTexts(layer).some((t) => t.includes('RẦM!')), {
    label: 'SFX bubble visible immediately'
  });
  assert.equal(apiCalls, 1);
});

// =============================================================================
// 9. Bug 8 (P1) — Provider fallback and cache key isolation
// =============================================================================

test('Scenario 9: Provider fallback stores cache under actual fallback provider/model and never pollutes primary provider cache', async () => {
  const imgBytes = makeMockImageBytes(800, 1200, 91);
  let geminiShouldFail = true;
  let geminiCalls = 0;
  let openrouterCalls = 0;

  let currentSettings = defaultTestSettings({
    activeProvider: 'gemini',
    fallbackProvider: 'openrouter',
    allowProviderFallback: true
  });

  setupGlobals({
    fetchImpl: async (url) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      if (String(url).includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        if (geminiShouldFail) {
          return new Response('Quota exceeded per day (RPD)', { status: 429 });
        }
        return makeGeminiOkResponse(makeSampleTranslationPayload('Bản dịch từ Gemini'));
      }
      if (String(url).includes('openrouter.ai')) {
        openrouterCalls++;
        return makeOpenAiOkResponse(
          makeSampleTranslationPayload('Bản dịch từ OpenRouter'),
          'google/gemma-4-31b-it:free'
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => currentSettings,
    onJobEvent: (e) => events.push(e)
  });

  // 1) Request Gemini -> Gemini fails with daily quota -> falls back to OpenRouter
  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/fb',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    imageUrl: 'https://cdn.example.com/fb.jpg'
  });
  const done1 = await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'), {
    label: 'fallback done'
  });
  assert.equal(done1.result.provider, 'openrouter');
  assert.equal(done1.result.model, 'google/gemma-4-31b-it:free');
  assert.equal(done1.result.bubbles[0].translation, 'Bản dịch từ OpenRouter');
  assert.equal(geminiCalls, 1);
  assert.equal(openrouterCalls, 1);

  // Verify stored cacheKey matches OpenRouter, NOT Gemini!
  const imgHash = await sha256Hex(imgBytes);
  const preHash = await hashPrePageContext(
    { sceneSummary: '', recentLines: [], missingContext: false },
    createEmptySeriesMemory('site/fb')
  );
  const geminiKey = await buildCacheKey({
    imageHash: imgHash,
    seriesId: 'site/fb',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: preHash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    quality: 'fast'
  });
  const openrouterKey = await buildCacheKey({
    imageHash: imgHash,
    seriesId: 'site/fb',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: preHash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    provider: 'openrouter',
    model: 'google/gemma-4-31b-it:free',
    quality: 'fast'
  });

  assert.equal(done1.result.cacheKey, openrouterKey);
  assert.equal(await getCachedTranslation(geminiKey), null);
  assert.ok(await getCachedTranslation(openrouterKey));

  // 2) Gemini recovers -> requesting Gemini MUST NOT return OpenRouter's cached translation!
  geminiShouldFail = false;
  const j2 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/fb',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    imageUrl: 'https://cdn.example.com/fb.jpg'
  });
  const done2 = await waitFor(() => events.find((e) => e.jobId === j2.jobId && e.status === 'done'), {
    label: 'gemini fresh done'
  });
  assert.equal(done2.fromCache, false);
  assert.equal(done2.result.provider, 'gemini');
  assert.equal(done2.result.bubbles[0].translation, 'Bản dịch từ Gemini');
  assert.equal(geminiCalls, 2);

  // 3) Switch activeProvider to OpenRouter -> hits OpenRouter cache (0 extra requests!)
  currentSettings = { ...currentSettings, activeProvider: 'openrouter' };
  const j3 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/fb',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    imageUrl: 'https://cdn.example.com/fb.jpg'
  });
  const done3 = await waitFor(() => events.find((e) => e.jobId === j3.jobId && e.status === 'done'), {
    label: 'openrouter cache hit'
  });
  assert.equal(done3.fromCache, true);
  assert.equal(done3.result.bubbles[0].translation, 'Bản dịch từ OpenRouter');
  assert.equal(openrouterCalls, 1);
});

// =============================================================================
// 10. Deleting data while a request is in-flight (`dataEpoch` invalidation)
// =============================================================================

test('Scenario 10: Deleting data while a translation is in-flight invalidates stale commit via dataEpoch', async () => {
  const apiStarted = makeDeferred();
  const apiRelease = makeDeferred();
  const imgBytes = makeMockImageBytes(800, 1200, 101);

  setupGlobals({
    fetchImpl: async (url) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      apiStarted.resolve();
      await apiRelease.promise;
      return makeGeminiOkResponse(makeSampleTranslationPayload('Không được phép lưu!'));
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultTestSettings(),
    onJobEvent: (e) => events.push(e)
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/del',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageUrl: 'https://cdn.example.com/del.jpg'
  });

  await apiStarted.promise;

  // Delete cache (bumps dataEpoch) WITHOUT manually cancelling queue so commitTranslationCompletion itself must abort!
  const cleared = await clearTranslationCache();
  assert.ok(cleared.dataEpoch >= 2);

  apiRelease.resolve();

  const cancelEv = await waitFor(
    () => events.find((e) => e.jobId === enq.jobId && e.status === 'cancelled'),
    { label: 'cancelled by dataEpoch' }
  );
  assert.equal(cancelEv.reason, 'DATA_EPOCH_CHANGED');

  const summary = await getStorageSummary();
  assert.equal(summary.cacheCount, 0);
  assert.equal(summary.seriesCount, 0);
  assert.equal(summary.chapterCount, 0);
});

// =============================================================================
// 11. Simulating API 429, timeout, and 503 retries/limits
// =============================================================================

test('Scenario 11: Handles API 429 (Retry-After), 503 transient retries/exhaustion, timeout retries, and daily quota pause cleanly', async () => {
  const realSetTimeout = globalThis.setTimeout;
  // Compress long backoff/timeout waits in this test so real retry & fetchWithTimeout paths run fast (~30ms)
  globalThis.setTimeout = (fn, ms, ...args) => {
    const scaled = Number.isFinite(ms) && ms >= 500 ? Math.min(20, Math.max(5, Math.round(ms / 1000))) : ms;
    return realSetTimeout(fn, scaled, ...args);
  };

  try {
    // 11a: 429 with Retry-After -> retries and succeeds
    {
      let calls = 0;
      setupGlobals({
        fetchImpl: async () => {
          calls++;
          if (calls === 1) {
            return new Response('Rate limited', { status: 429, headers: { 'retry-after': '1' } });
          }
          return makeGeminiOkResponse(makeSampleTranslationPayload('OK sau 429'));
        }
      });
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () => defaultTestSettings(),
        onJobEvent: (e) => events.push(e)
      });
      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'p429',
        seriesId: 's/err',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 111))
      });
      const done = await waitFor(() => events.find((e) => e.status === 'done'), { label: '429 retry done' });
      assert.equal(calls, 2);
      assert.equal(done.result.bubbles[0].translation, 'OK sau 429');
      assert.ok(events.some((e) => e.status === 'retry_wait'));
      assert.equal((await getMetrics()).retries, 1);
    }

    // 11b: 503 transient twice -> succeeds on 3rd attempt (maxRetries = 2); 3 consecutive 503s -> fails without mutating memory
    {
      let calls = 0;
      setupGlobals({
        fetchImpl: async () => {
          calls++;
          if (calls <= 2) return new Response('Service Unavailable', { status: 503 });
          return makeGeminiOkResponse(makeSampleTranslationPayload('OK sau 2 lần 503'));
        }
      });
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () => defaultTestSettings(),
        onJobEvent: (e) => events.push(e)
      });
      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'p503ok',
        seriesId: 's/503',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 112))
      });
      const done = await waitFor(() => events.find((e) => e.status === 'done'), { label: '503 recovery' });
      assert.equal(calls, 3);
      assert.equal(done.result.bubbles[0].translation, 'OK sau 2 lần 503');
    }

    {
      let calls = 0;
      setupGlobals({
        fetchImpl: async () => {
          calls++;
          return new Response('Service Unavailable', { status: 503 });
        }
      });
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () => defaultTestSettings(),
        onJobEvent: (e) => events.push(e)
      });
      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'p503fail',
        seriesId: 's/503fail',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 113))
      });
      await waitFor(() => events.find((e) => e.status === 'failed'), { label: '503 exhausted' });
      assert.equal(calls, 3); // 1 initial + 2 retries max
      assert.equal(await getSeriesMemory('s/503fail'), null);
      assert.equal(await getChapterProgress('s/503fail', 'ch-1'), null);
    }

    // 11c: Timeout via real fetchWithTimeout in ai-client.js -> retries max 2 times then fails cleanly
    {
      let calls = 0;
      setupGlobals({
        fetchImpl: async (_url, opts = {}) => {
          calls++;
          return new Promise((_res, rej) => {
            opts.signal?.addEventListener('abort', () => rej(opts.signal.reason || new Error('TIMEOUT')), { once: true });
          });
        }
      });
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () => defaultTestSettings({ timeoutMs: 5000 }),
        onJobEvent: (e) => events.push(e)
      });
      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'ptimeout',
        seriesId: 's/timeout',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 114))
      });
      const failEv = await waitFor(() => events.find((e) => e.status === 'failed'), { label: 'timeout exhausted' });
      assert.equal(calls, 3); // initial + 2 retries
      assert.match(failEv.error, /Quá thời gian/);
      assert.equal(await getSeriesMemory('s/timeout'), null);
    }

    // 11d: 429 daily quota pauses queue immediately with 0 retries
    {
      let calls = 0;
      setupGlobals({
        fetchImpl: async () => {
          calls++;
          return new Response('Quota exceeded per day (RPD)', { status: 429 });
        }
      });
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () => defaultTestSettings(),
        onJobEvent: (e) => events.push(e)
      });
      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'pdaily',
        seriesId: 's/daily',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 115))
      });
      await waitFor(() => events.some((e) => e.status === 'paused'), { label: 'daily quota pause' });
      assert.equal(calls, 1);
      assert.equal(queue.paused, true);
      assert.equal(queue.pendingQueue.length, 1); // preserved for later resume
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

// =============================================================================
// 12. Checking budget limits on cache hit
// =============================================================================

test('Scenario 12: Cache hit is NOT blocked by exhausted chapter/RPM/RPD budget and consumes 0 request quota', async () => {
  let apiCalls = 0;
  const imgPage0 = bytesToBase64(makeMockImageBytes(800, 1200, 120));
  const imgPage1 = bytesToBase64(makeMockImageBytes(800, 1200, 121));

  setupGlobals({
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiOkResponse(makeSampleTranslationPayload(`Trang dịch #${apiCalls}`));
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultTestSettings({
        chapterRequestBudget: 1,
        rpdLimit: 1,
        rpmLimit: 1
      }),
    onJobEvent: (e) => events.push(e)
  });

  // 1) Page 0 translates -> uses 1/1 chapter, RPD, and RPM budget!
  const j0 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/budget',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageBase64: imgPage0
  });
  const done0 = await waitFor(() => events.find((e) => e.jobId === j0.jobId && e.status === 'done'), {
    label: 'page 0 initial done'
  });
  assert.equal(done0.fromCache, false);
  assert.equal(apiCalls, 1);
  assert.equal(queue.limiter.getChapterCount('site/budget::ch-1'), 1);

  // 2) Re-request Page 0 -> budget is 1/1 EXHAUSTED, yet CACHE HIT MUST SUCCEED with 0 requests!
  const j0Cached = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p0',
    seriesId: 'site/budget',
    chapterId: 'ch-1',
    pageIndex: 0,
    imageBase64: imgPage0
  });
  const done0Cached = await waitFor(
    () => events.find((e) => e.jobId === j0Cached.jobId && e.status === 'done'),
    { label: 'page 0 cache hit under exhausted budget' }
  );
  assert.equal(done0Cached.fromCache, true);
  assert.equal(done0Cached.result.bubbles[0].translation, 'Trang dịch #1');
  assert.equal(apiCalls, 1);
  assert.equal(queue.paused, false);
  assert.equal(queue.limiter.getChapterCount('site/budget::ch-1'), 1);
  assert.equal((await getMetrics()).cacheHits, 1);

  // 3) Request uncached Page 1 -> NOW budget check blocks and pauses queue cleanly (preserving Page 1)!
  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p1',
    seriesId: 'site/budget',
    chapterId: 'ch-1',
    pageIndex: 1,
    imageBase64: imgPage1
  });
  const paused1 = await waitFor(
    () => events.find((e) => e.jobId === j1.jobId && e.status === 'paused'),
    { label: 'page 1 paused by chapter budget' }
  );
  assert.match(paused1.error, /ngân sách/);
  assert.equal(queue.paused, true);
  assert.equal(apiCalls, 1);
  assert.equal(queue.pendingQueue.length, 1);
  assert.equal(queue.pendingQueue[0].jobId, j1.jobId);
});

// =============================================================================
// 13. Security & Image Pipeline Boundaries (image-pipeline.js & service-worker.js)
// =============================================================================

test('Scenario 13: image-pipeline & service-worker enforce origin permissions, redirect blocks, 403 no-retry, key stripping & iframe rejection', async () => {
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() },
    grantedOrigins: ['https://allowed.example.com/*']
  });

  let fetchCount = 0;
  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url) => {
      fetchCount++;
      if (String(url).includes('/403')) return new Response('Forbidden', { status: 403 });
      if (String(url).includes('/redir')) {
        return new Response('', { status: 302, headers: { location: 'https://evil.example.com/img.jpg' } });
      }
      if (String(url).includes('/html')) {
        return new Response('<html>not an image</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      }
      return new Response(makeMockImageBytes(800, 1200, 1), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' }
      });
    }
  });

  // Unpermitted origin rejected before fetch
  const noPerm = await fetchAuthorizedImageBytes('https://unpermitted.example.com/a.jpg');
  assert.equal(noPerm.ok, false);
  assert.equal(noPerm.code, 'ORIGIN_PERMISSION_REQUIRED');
  assert.equal(fetchCount, 0);

  // 403 never retried
  const r403 = await fetchAuthorizedImageBytes('https://allowed.example.com/403');
  assert.equal(r403.ok, false);
  assert.equal(r403.code, 'HTTP_403');
  assert.equal(fetchCount, 1);

  // Cross-origin redirect blocked
  const rRedir = await fetchAuthorizedImageBytes('https://allowed.example.com/redir');
  assert.equal(rRedir.ok, false);
  assert.equal(rRedir.code, 'CROSS_ORIGIN_REDIRECT_BLOCKED');

  // Invalid MIME rejected
  const rMime = await fetchAuthorizedImageBytes('https://allowed.example.com/html');
  assert.equal(rMime.ok, false);
  assert.equal(rMime.code, 'INVALID_MIME');

  // Service Worker security: reject iframe messages, never leak API keys to content, block captureVisibleTab prefetch
  await bootServiceWorker();

  const iframeRes = await chromeMock._dispatchMessage(
    { type: 'GET_INIT_STATE' },
    makeContentSender(1, 'https://reader.example.com/', 2)
  );
  assert.equal(iframeRes.ok, false);

  const initRes = await chromeMock._dispatchMessage({ type: 'GET_INIT_STATE' }, makeContentSender(1));
  assert.equal(initRes.ok, true);
  assert.equal(initRes.settings.apiKeys, undefined);
  assert.equal(initRes.settings.hasActiveApiKey, true);

  const prefetchCap = await chromeMock._dispatchMessage(
    { type: 'CAPTURE_VISIBLE_REGION', isPrefetch: true },
    makeContentSender(1)
  );
  assert.equal(prefetchCap.ok, false);
});

test('Scenario 14: Edge cases — cold alarm wakeup recovery, multi-tab base64 dedup when Tab 1 leaves, and localOnly fallback block', async () => {
  // 14a: Cold worker wakeup via chrome.alarms.onAlarm recovers queued job without onInstalled/onStartup/onMessage
  {
    const idb = createMockIndexedDB();
    const imgBytes = makeMockImageBytes(800, 1200, 141);
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() }
    });
    setupGlobals({
      mockIdb: idb,
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).includes('cdn.example.com')) {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        return makeGeminiOkResponse(makeSampleTranslationPayload('Woke up by alarm!'));
      }
    });

    await setActiveConfigVersion(1);
    await putJob({
      jobId: 'job_alarm_wakeup',
      dedupKey: 's/al::ch-1::0::https://cdn.example.com/al.jpg::std',
      tabId: 1,
      documentId: 'doc_1',
      pageKey: 'p_al',
      seriesId: 's/al',
      chapterId: 'ch-1',
      chapterKey: 's/al::ch-1',
      pageIndex: 0,
      direction: 'rtl',
      stylePreset: 'auto',
      quality: 'fast',
      priority: 10,
      imageUrl: 'https://cdn.example.com/al.jpg',
      configVersion: 1,
      dataEpoch: await getDataEpoch(),
      status: 'retry_wait',
      nextRetryAt: Date.now() - 1000, // expired retry_wait
      subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_al' }]
    });

    resetDBConnection();
    await bootServiceWorker();
    await chromeMock._triggerAlarm('comiclens_retry_wakeup');

    await waitFor(async () => (await getJob('job_alarm_wakeup'))?.status === 'done', {
      label: 'alarm wakeup completed job'
    });
  }

  // 14b: Multi-tab base64 dedup with different pageKeys AND Tab 1 cancelling chapter keeps Tab 2 alive
  {
    const started = makeDeferred();
    const release = makeDeferred();
    let calls = 0;
    const sharedB64 = bytesToBase64(makeMockImageBytes(800, 1200, 142));

    setupGlobals({
      fetchImpl: async () => {
        calls++;
        started.resolve();
        await release.promise;
        return makeGeminiOkResponse(makeSampleTranslationPayload('Tab 2 vẫn nhận được!'));
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: (e) => events.push(e)
    });

    const r1 = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'tab1_diff_key',
      seriesId: 's/mt',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: sharedB64
    });
    await started.promise;

    const r2 = await queue.enqueue({
      tabId: 2,
      documentId: 'd2',
      pageKey: 'tab2_diff_key',
      seriesId: 's/mt',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: sharedB64
    });
    assert.equal(r2.deduplicated, true);
    assert.equal(r2.jobId, r1.jobId);

    // Tab 1 navigates away -> job MUST keep running for Tab 2!
    await queue.cancelForChapter(1, 's/mt::ch-1');
    release.resolve();

    const t2Done = await waitFor(
      () => events.find((e) => e.tabId === 2 && e.pageKey === 'tab2_diff_key' && e.status === 'done'),
      { label: 'tab 2 received result after tab 1 left' }
    );
    assert.equal(t2Done.result.bubbles[0].translation, 'Tab 2 vẫn nhận được!');
    assert.equal(calls, 1);
  }

  // 14c: localOnly: true strictly blocks fallback to cloud OpenRouter
  {
    let hitCloud = false;
    setupGlobals({
      fetchImpl: async (url) => {
        if (String(url).includes('openrouter.ai')) {
          hitCloud = true;
          return makeOpenAiOkResponse(makeSampleTranslationPayload('SHOULD NOT HIT CLOUD'));
        }
        return new Response('Local model unavailable', { status: 503 });
      }
    });

    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 5), ...args);
    try {
      const events = [];
      const queue = new TranslationJobQueue({
        getSettings: async () =>
          defaultTestSettings({
            localOnly: true,
            activeProvider: 'custom',
            customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
            allowProviderFallback: true,
            fallbackProvider: 'openrouter'
          }),
        onJobEvent: (e) => events.push(e)
      });

      await queue.enqueue({
        tabId: 1,
        documentId: 'd1',
        pageKey: 'p_local',
        seriesId: 's/local',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 143))
      });

      await waitFor(() => events.some((e) => e.status === 'failed'), { label: 'localOnly failed cleanly' });
      assert.equal(hitCloud, false);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  }
});

// =============================================================================
// 15. Regression Suite for Concurrency, Recovery, Budget, Cache & UI Races
// =============================================================================

test('Scenario 15: Concurrent ensureRecovered() callers on cold wake both wait for full recovery', async () => {
  const idb = createMockIndexedDB();
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });
  setupGlobals({
    mockIdb: idb,
    mockChrome: chromeMock,
    fetchImpl: async () => makeGeminiOkResponse(makeSampleTranslationPayload('OK'))
  });

  await setActiveConfigVersion(1);
  await putJob({
    jobId: 'job_concurrent_rec',
    dedupKey: 's/conc::ch-1::0::https://cdn.example.com/c.jpg::full::v1',
    tabId: 1,
    documentId: 'doc_1',
    pageKey: 'p_0',
    seriesId: 's/conc',
    chapterId: 'ch-1',
    chapterKey: 's/conc::ch-1',
    pageIndex: 0,
    imageUrl: 'https://cdn.example.com/c.jpg',
    configVersion: 1,
    dataEpoch: await getDataEpoch(),
    status: 'running',
    subscribers: [{ tabId: 1, documentId: 'doc_1', pageKey: 'p_0' }]
  });

  const queue = new TranslationJobQueue({
    getSettings: async () => defaultTestSettings(),
    onJobEvent: () => {}
  });

  // Fire two concurrent ensureRecovered() calls simultaneously on cold start
  const p1 = queue.ensureRecovered();
  const p2 = queue.ensureRecovered();
  await p2;
  // Caller 2 MUST NOT return before recovery finished populating activeJobs!
  assert.equal(queue.activeJobs.size, 1);
  assert.equal(queue.hasBillingUncertainJobs(), true);
  await p1;
});

test('Scenario 16: Stale configVersion paused jobs are pruned and never block new model translations or fake billing prompts', async () => {
  const firstStarted = makeDeferred();
  let calls = 0;
  const imgBytes = makeMockImageBytes(800, 1200, 160);
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() }
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async (url, opts = {}) => {
      if (String(url).includes('cdn.example.com')) {
        return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
      }
      calls++;
      if (calls === 1) {
        firstStarted.resolve();
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener('abort', () => rej(opts.signal.reason || new Error('ABORTED')), { once: true });
        });
      }
      return makeGeminiOkResponse(makeSampleTranslationPayload('Model mới dịch xong!'));
    }
  });

  await bootServiceWorker();
  const contentSender = makeContentSender(1);
  const popupSender = makePopupSender(chromeMock);

  const enq1 = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_0',
      seriesId: 's/stale',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/stale.jpg'
    },
    contentSender
  );
  await firstStarted.promise;

  await chromeMock._dispatchMessage({ type: 'PAUSE_QUEUE' }, contentSender);
  await waitFor(async () => (await getJob(enq1.jobId))?.status === 'paused', { label: 'v1 job paused' });

  // Re-enqueueing same v1 page while paused MUST emit real pause reason + requiresConfirmation (never missing error)
  const dupPaused = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_0',
      seriesId: 's/stale',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/stale.jpg'
    },
    contentSender
  );
  assert.equal(dupPaused.deduplicated, true);
  assert.equal(dupPaused.requiresConfirmation, true);
  const pausedUpdate = [...chromeMock._sentTabMessages].reverse().find((m) => m.payload.status === 'paused');
  assert.ok(pausedUpdate?.payload.error && pausedUpdate.payload.error.length > 0);

  // Now change model in Popup (configVersion 1 -> 2): stale v1 paused job MUST be pruned!
  const saveRes = await chromeMock._dispatchMessage(
    { type: 'POPUP_SAVE_SETTINGS', patch: { models: { gemini: 'gemini-2.5-flash' } } },
    popupSender
  );
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.settings.configVersion, 2);
  assert.equal((await getJob(enq1.jobId)).status, 'cancelled');

  // Resume queue MUST succeed immediately without bogus billing confirmation for cancelled v1 job!
  const resumeRes = await chromeMock._dispatchMessage({ type: 'RESUME_QUEUE' }, contentSender);
  assert.equal(resumeRes.ok, true);

  // Enqueueing same page under new model (v2) MUST NOT deduplicate onto stale v1 job!
  const enq2 = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_0',
      seriesId: 's/stale',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/stale.jpg'
    },
    contentSender
  );
  assert.equal(enq2.ok, true);
  assert.equal(enq2.deduplicated, false);
  assert.notEqual(enq2.jobId, enq1.jobId);

  const done2 = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.payload.jobId === enq2.jobId && m.payload.status === 'done'),
    { label: 'v2 job done' }
  );
  assert.equal(done2.payload.result.bubbles[0].translation, 'Model mới dịch xong!');
});

test('Scenario 17: Pause during image fetch aborts immediately (billingUncertain=false), and quality Stage 2 obeys chapter budget & token tracking', async () => {
  // 17a: Pause during slow CDN image download aborts fetch without billing uncertainty
  {
    const imgFetchStarted = makeDeferred();
    let imgFetches = 0;
    let apiCalls = 0;
    const imgBytes = makeMockImageBytes(800, 1200, 170);

    setupGlobals({
      fetchImpl: async (url, opts = {}) => {
        if (String(url).includes('cdn.example.com')) {
          imgFetches++;
          if (imgFetches === 1) {
            imgFetchStarted.resolve();
            return new Promise((_res, rej) => {
              opts.signal?.addEventListener('abort', () => rej(opts.signal.reason || new Error('ABORTED')), { once: true });
            });
          }
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        apiCalls++;
        return makeGeminiOkResponse(makeSampleTranslationPayload('Sau tải ảnh bị tạm dừng!'));
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: (e) => events.push(e)
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_fetch',
      seriesId: 's/fetch',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/slow.jpg'
    });

    await imgFetchStarted.promise;
    queue.pause('Pause during image fetch');

    await waitFor(() => queue.runningJobId === null && queue.pendingQueue.length === 1, {
      label: 'fetch-paused job re-queued'
    });
    assert.equal(queue.pendingQueue[0].status, 'paused');
    assert.equal(queue.pendingQueue[0].billingUncertain, false);
    assert.equal(queue.hasBillingUncertainJobs(), false);
    assert.equal(apiCalls, 0);

    // Resuming WITHOUT billing confirmation MUST run cleanly because no API call was sent!
    const res = queue.resume({ confirmBillingUncertain: false });
    assert.equal(res.resumedCount, 1);
    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'), {
      label: 'resumed fetch job done'
    });
    assert.equal(done.result.bubbles[0].translation, 'Sau tải ảnh bị tạm dừng!');
    assert.equal(apiCalls, 1);
  }

  // 17b: quality mode Stage 2 MUST respect chapterRequestBudget=1 and record tokens for Stage 1
  {
    let apiCalls = 0;
    setupGlobals({
      fetchImpl: async () => {
        apiCalls++;
        return makeGeminiOkResponse(
          {
            bubbles: [
              {
                order: 1,
                bubble_box: [100, 100, 300, 300],
                text_box: [120, 120, 280, 280],
                type: 'speech',
                emotion: 'neutral',
                speakerId: 'c01',
                listenerId: 'c02',
                confidence: 0.92,
                original: 'こんにちは'
              }
            ],
            scene_hint: 'Chào hỏi'
          },
          { promptTokens: 80, outputTokens: 30 }
        );
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings({ quality: 'quality', chapterRequestBudget: 1 }),
      onJobEvent: (e) => events.push(e)
    });

    await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_q',
      seriesId: 's/qual',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 171))
    });

    await waitFor(() => events.some((e) => e.status === 'paused'), { label: 'quality stage 2 paused by budget' });
    // Stage 1 used 1/1 budget -> Stage 2 MUST NOT execute!
    assert.equal(apiCalls, 1);
    assert.equal(queue.limiter.getChapterCount('s/qual::ch-1'), 1);
    assert.equal(queue.limiter.tokenRecords.length, 1);
    assert.equal(queue.limiter.tokenRecords[0].tokens, 110);
  }
});

test('Scenario 18: retry_wait schedules MV3 alarm wakeup AND recovered attempts count enforces max retries across restarts', async () => {
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, Math.min(ms, 5), ...args);
  try {
    const idb = createMockIndexedDB();
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() }
    });
    const imgBytes = makeMockImageBytes(800, 1200, 180);

    let apiCalls = 0;
    let alarmScheduledDuringRetry = false;
    setupGlobals({
      mockIdb: idb,
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).includes('cdn.example.com')) {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        apiCalls++;
        if (apiCalls === 2) {
          alarmScheduledDuringRetry = chromeMock._alarms.has('comiclens_retry_wakeup');
        }
        return new Response('Service Unavailable', { status: 503 });
      }
    });

    // Part A: Active retry_wait schedules chrome.alarms wakeup
    const evA = [];
    const qA = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: (e) => evA.push(e)
    });
    await qA.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_a',
      seriesId: 's/r',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/r1.jpg'
    });
    await waitFor(() => evA.some((e) => e.status === 'failed'), { label: '503 job A failed' });
    assert.equal(apiCalls, 3);
    assert.equal(alarmScheduledDuringRetry, true);

    // Part B: Job recovered after SW restart with attempts=2 MUST only execute 1 final attempt (not 3!)
    apiCalls = 0;
    await setActiveConfigVersion(1);
    await putJob({
      jobId: 'job_rec_attempts2',
      dedupKey: 's/r::ch-1::1::https://cdn.example.com/r2.jpg::full::v1',
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_b',
      seriesId: 's/r',
      chapterId: 'ch-1',
      chapterKey: 's/r::ch-1',
      pageIndex: 1,
      imageUrl: 'https://cdn.example.com/r2.jpg',
      configVersion: 1,
      dataEpoch: await getDataEpoch(),
      status: 'retry_wait',
      attempts: 2,
      nextRetryAt: Date.now() - 100,
      subscribers: [{ tabId: 1, documentId: 'd1', pageKey: 'p_b' }]
    });

    const evB = [];
    const qB = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: (e) => evB.push(e)
    });
    await qB.recoverInterruptedJobs();
    await waitFor(() => evB.some((e) => e.status === 'failed'), { label: 'recovered attempts=2 failed' });
    assert.equal(apiCalls, 1);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test('Scenario 19: Reopened tab receives recovered URL job result after Resume, and closing Tab 1 cleans up without cancelling Tab 2', async () => {
  // 19a: Reopened Tab 5 subscribes to recovered URL-backed paused job via tryReattachRecoverableJobs
  {
    const idb = createMockIndexedDB();
    const imgBytes = makeMockImageBytes(800, 1200, 190);
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() },
      activeTabs: [{ id: 5, windowId: 10, url: 'https://reader.example.com/manga/reopen/chapter-1/', active: true }]
    });
    setupGlobals({
      mockIdb: idb,
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).includes('cdn.example.com')) {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        return makeGeminiOkResponse(makeSampleTranslationPayload('Tab 5 đã nhận bản dịch khôi phục!'));
      }
    });

    await setActiveConfigVersion(1);
    await putJob({
      jobId: 'job_dead_tab1',
      dedupKey: 'reader.example.com/manga/reopen::chapter-1::0::https://cdn.example.com/reopen.jpg::full::v1',
      tabId: 1, // dead tab!
      documentId: 'dead_doc_1',
      pageKey: 'old_p0',
      seriesId: 'reader.example.com/manga/reopen',
      chapterId: 'chapter-1',
      chapterKey: 'reader.example.com/manga/reopen::chapter-1',
      pageIndex: 0,
      imageUrl: 'https://cdn.example.com/reopen.jpg',
      configVersion: 1,
      dataEpoch: await getDataEpoch(),
      status: 'running',
      subscribers: [{ tabId: 1, documentId: 'dead_doc_1', pageKey: 'old_p0' }]
    });

    resetDBConnection();
    await bootServiceWorker();

    const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
    const img = dom.document.createElement('img');
    img.complete = true;
    img.naturalWidth = 800;
    img.naturalHeight = 1200;
    img.currentSrc = 'https://cdn.example.com/reopen.jpg';
    img.src = img.currentSrc;
    img._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
    dom.document.body.appendChild(img);

    loadContentScriptsInVM({
      dom,
      chromeMock,
      tabId: 5,
      url: 'https://reader.example.com/manga/reopen/chapter-1/'
    });

    // Wait for Tab 5 to subscribe to recovered job via tryReattachRecoverableJobs
    await waitFor(async () => {
      const rec = await getJob('job_dead_tab1');
      return rec?.subscribers?.some((s) => s.tabId === 5);
    }, { label: 'tab 5 subscribed to recovered job' });

    // Confirm resume from Tab 5 -> Tab 5 MUST receive the done event!
    const res = await chromeMock._dispatchMessage(
      { type: 'RESUME_QUEUE', confirmBillingUncertain: true },
      makeContentSender(5, 'https://reader.example.com/manga/reopen/chapter-1/')
    );
    assert.equal(res.ok, true);

    const tab5Done = await waitFor(
      () => chromeMock._sentTabMessages.find((m) => m.tabId === 5 && m.payload.status === 'done'),
      { label: 'tab 5 received recovered done result' }
    );
    assert.equal(tab5Done.payload.result.bubbles[0].translation, 'Tab 5 đã nhận bản dịch khôi phục!');
  }

  // 19b: chrome.tabs.onRemoved cancels solo tab job, but keeps shared Tab 1+Tab 2 job alive for Tab 2
  {
    const started = makeDeferred();
    const release = makeDeferred();
    const imgBytes = makeMockImageBytes(800, 1200, 191);
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() },
      activeTabs: [
        { id: 1, windowId: 10, url: 'https://reader.example.com/manga/tabrm/chapter-1/', active: true },
        { id: 2, windowId: 10, url: 'https://reader.example.com/manga/tabrm/chapter-1/', active: false }
      ]
    });
    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).includes('cdn.example.com')) {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        started.resolve();
        await release.promise;
        return makeGeminiOkResponse(makeSampleTranslationPayload('Tab 2 sống sót khi Tab 1 đóng!'));
      }
    });

    await bootServiceWorker();
    const s1 = makeContentSender(1, 'https://reader.example.com/manga/tabrm/chapter-1/');
    const s2 = makeContentSender(2, 'https://reader.example.com/manga/tabrm/chapter-1/');

    await chromeMock._dispatchMessage(
      {
        type: 'ENQUEUE_TRANSLATION',
        pageKey: 't1_p0',
        seriesId: 's/tabrm',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageUrl: 'https://cdn.example.com/shared_rm.jpg'
      },
      s1
    );
    await started.promise;

    await chromeMock._dispatchMessage(
      {
        type: 'ENQUEUE_TRANSLATION',
        pageKey: 't2_p0',
        seriesId: 's/tabrm',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageUrl: 'https://cdn.example.com/shared_rm.jpg'
      },
      s2
    );

    // Close Tab 1 via chrome.tabs.onRemoved -> Tab 2 MUST STILL receive the result!
    await chromeMock._triggerTabRemoved(1);
    release.resolve();

    const t2Done = await waitFor(
      () => chromeMock._sentTabMessages.find((m) => m.tabId === 2 && m.payload.status === 'done'),
      { label: 'tab 2 done after tab 1 closed' }
    );
    assert.equal(t2Done.payload.result.bubbles[0].translation, 'Tab 2 sống sót khi Tab 1 đóng!');
  }
});

test('Scenario 20: OpenRouter served model name mismatch still hits cache, cropCapturedViewport guards bounds, and Glossary drawer survives progress updates', async () => {
  // 20a: OpenRouter configured with `:free` suffix, server returns model WITHOUT `:free` -> second call MUST hit cache!
  {
    let orCalls = 0;
    const imgB64 = bytesToBase64(makeMockImageBytes(800, 1200, 200));
    setupGlobals({
      fetchImpl: async () => {
        orCalls++;
        return makeOpenAiOkResponse(
          makeSampleTranslationPayload('OpenRouter cache hit!'),
          'google/gemma-4-31b-it' // omits `:free` suffix!
        );
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () =>
        defaultTestSettings({
          activeProvider: 'openrouter',
          models: {
            gemini: 'gemini-3.5-flash-lite',
            openrouter: 'google/gemma-4-31b-it:free',
            custom: 'gemma4'
          }
        }),
      onJobEvent: (e) => events.push(e)
    });

    const j1 = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p0',
      seriesId: 's/or',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: imgB64
    });
    await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'), { label: 'or 1st done' });
    assert.equal(orCalls, 1);

    const j2 = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p0',
      seriesId: 's/or',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: imgB64
    });
    const d2 = await waitFor(() => events.find((e) => e.jobId === j2.jobId && e.status === 'done'), {
      label: 'or 2nd cache hit'
    });
    assert.equal(d2.fromCache, true);
    assert.equal(orCalls, 1);
  }

  // 20b: cropCapturedViewport rejects invalid/out-of-bounds cropRect cleanly
  {
    setupGlobals({
      fetchImpl: async (url) => {
        const b64 = String(url).split(',')[1];
        return new Response(Buffer.from(b64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
      }
    });
    const dataUrl = `data:image/png;base64,${bytesToBase64(makeMockImageBytes(1280, 1000, 77))}`;
    const badNull = await cropCapturedViewport({ dataUrl, viewportWidth: 1280, viewportHeight: 1000, cropRect: null });
    assert.equal(badNull.ok, false);
    assert.equal(badNull.code, 'INVALID_CROP_RECT');
    const badOob = await cropCapturedViewport({
      dataUrl,
      viewportWidth: 1280,
      viewportHeight: 1000,
      cropRect: { left: 5000, top: 5000, width: 100, height: 100 }
    });
    assert.equal(badOob.ok, false);
    assert.equal(badOob.code, 'INVALID_CROP_RECT');
  }

  // 20c: FloatingToolbar keeps unsaved Glossary inputs intact during statusText updates AND deletes correct row on consecutive clicks
  {
    const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() }
    });
    setupGlobals({ mockChrome: chromeMock });
    await bootServiceWorker();
    const { ctx } = loadContentScriptsInVM({ dom, chromeMock, tabId: 1 });
    const saved = [];
    const tb = new ctx.window.__COMICLENS_NS__.FloatingToolbar({
      onSaveGlossary: (edits) => saved.push(edits)
    });
    tb.updateState({
      seriesMemory: {
        characters: [
          { id: 'c01', name: 'A', aliases: [], locked: false },
          { id: 'c02', name: 'B', aliases: [], locked: false },
          { id: 'c03', name: 'C', aliases: [], locked: false }
        ],
        relationships: [],
        terms: []
      }
    });
    tb._toggleDrawer();
    const inputsBefore = [];
    const walk = (n) => {
      if (n.tagName === 'INPUT') inputsBefore.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(tb.drawer);
    const nameInputA = inputsBefore.find((i) => i.value === 'A');
    assert.ok(nameInputA);
    // Simulate user editing name & receiving background progress update
    nameInputA.value = 'A_EDITED';
    nameInputA.dispatchEvent({ type: 'input' });
    tb.updateState({ statusText: 'Đang dịch lát 2/3...' });
    // Drawer MUST NOT have been rebuilt/wiped!
    assert.equal(nameInputA.parentNode !== null, true);
    assert.equal(nameInputA.value, 'A_EDITED');

    // Delete first two characters consecutively -> MUST leave ONLY 'C' (not wrongly delete 'C' due to stale idx!)
    const delBtns = [];
    const findDels = (n) => {
      if (n.tagName === 'BUTTON' && n.textContent === '✕') delBtns.push(n);
      for (const c of n.children || []) findDels(c);
    };
    findDels(tb.drawer);
    assert.equal(delBtns.length, 3);
    delBtns[0].click();
    delBtns[1].click();
    const saveBtn = tb.drawer.children.find((c) => c.tagName === 'BUTTON' && c.textContent.includes('Lưu Glossary'));
    saveBtn.click();
    assert.deepEqual(
      JSON.parse(JSON.stringify(saved[0].removedCharacterIds)),
      ['c01', 'c02']
    );
    assert.deepEqual(
      applyUserGlossaryEdit(tb.state.seriesMemory, saved[0]).characters.map((c) => c.name),
      ['C']
    );
  }
});

// =============================================================================
// 16. Popup Fallback Permissions & LocalOnly Validation, Post-Capture Scroll Cancel & Live Telemetry
// =============================================================================

let popupImportCounter = 0;

function createPopupTestDOM() {
  const dom = createMockDOM({ innerWidth: 420, innerHeight: 700 });
  const ids = [
    ['div', 'global-status'],
    ['section', 'sec-pending-perms'],
    ['div', 'pending-origins-list'],
    ['select', 'sel-provider'],
    ['input', 'chk-local-only'],
    ['label', 'wrap-endpoint'],
    ['input', 'inp-endpoint'],
    ['input', 'inp-apikey'],
    ['input', 'inp-model'],
    ['select', 'sel-model-list'],
    ['button', 'btn-fetch-models'],
    ['button', 'btn-save'],
    ['button', 'btn-test-sample'],
    ['div', 'sample-result'],
    ['button', 'btn-activate'],
    ['select', 'sel-quality'],
    ['input', 'inp-chapter-budget'],
    ['input', 'inp-rpm'],
    ['input', 'inp-rpd'],
    ['select', 'sel-max-width'],
    ['input', 'inp-timeout'],
    ['input', 'chk-fallback'],
    ['select', 'sel-fallback'],
    ['label', 'wrap-fallback'],
    ['div', 'metrics-summary'],
    ['select', 'sel-series-delete'],
    ['button', 'btn-clear-series'],
    ['button', 'btn-clear-cache'],
    ['button', 'btn-clear-all']
  ];
  for (const [tag, id] of ids) {
    const el = dom.document.createElement(tag);
    el.id = id;
    dom.document.body.appendChild(el);
  }
  return dom;
}

async function bootPopupModule(dom) {
  popupImportCounter++;
  globalThis.window = dom.window;
  globalThis.document = dom.document;
  await import(`../src/popup/popup.js?popup=${popupImportCounter}`);
}

test('Scenario 21: popup.js blocks cloud fallback under localOnly and requests optional host permissions for fallbackProvider', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    const chromeMock = createMockChrome({
      initialStorage: {
        comiclens_settings: defaultTestSettings({
          activeProvider: 'gemini',
          customEndpoint: 'https://my-proxy.example.com/v1/chat/completions',
          localOnly: false,
          allowProviderFallback: false,
          fallbackProvider: ''
        })
      },
      grantedOrigins: ['https://generativelanguage.googleapis.com/*']
    });

    const requestedOriginBatches = [];
    let allowPermPrompt = true;
    const origRequest = chromeMock.permissions.request.bind(chromeMock.permissions);
    chromeMock.permissions.request = async ({ origins = [] }) => {
      requestedOriginBatches.push([...origins]);
      if (!allowPermPrompt) return false;
      return origRequest({ origins });
    };

    setupGlobals({ mockChrome: chromeMock });
    await bootServiceWorker();

    const dom = createPopupTestDOM();
    await bootPopupModule(dom);
    const $ = (id) => dom.document.getElementById(id);

    // Wait for initial loadState() to populate DOM from POPUP_GET_STATE
    await waitFor(() => $('sel-provider').value === 'gemini' && $('inp-model').value === 'gemini-3.5-flash-lite', {
      label: 'popup initial loadState'
    });

    // 21a: localOnly enabled + activeProvider=custom (loopback) + cloud fallback (openrouter/gemini) -> MUST reject!
    $('sel-provider').value = 'custom';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('inp-endpoint').value = 'http://127.0.0.1:11434/v1/chat/completions';
    $('chk-local-only').checked = true;
    $('chk-fallback').checked = true;
    $('sel-fallback').value = 'openrouter';

    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Chỉ dùng Local'), {
      label: 'localOnly cloud fallback rejected'
    });
    assert.equal($('global-status').classList.contains('error'), true);
    assert.equal(requestedOriginBatches.length, 0, 'Must not prompt permission when localOnly rejects cloud fallback');
    assert.equal(chromeMock._storage.get('comiclens_settings').allowProviderFallback, false);

    // Also verify gemini cloud fallback is blocked under localOnly
    $('global-status').textContent = '';
    $('sel-fallback').value = 'gemini';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Chỉ dùng Local'), {
      label: 'localOnly gemini fallback rejected'
    });
    assert.equal($('global-status').classList.contains('error'), true);
    assert.equal(requestedOriginBatches.length, 0);

    // Defense-in-depth: service-worker POPUP_SAVE_SETTINGS also rejects localOnly + cloud fallback
    const directReject = await chromeMock._dispatchMessage(
      {
        type: 'POPUP_SAVE_SETTINGS',
        patch: {
          localOnly: true,
          activeProvider: 'custom',
          customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
          allowProviderFallback: true,
          fallbackProvider: 'openrouter'
        }
      },
      makePopupSender(chromeMock)
    );
    assert.equal(directReject.ok, false);
    assert.match(directReject.error, /Local/);

    // 21b: localOnly=false, activeProvider=gemini, allowProviderFallback=true, fallbackProvider=openrouter
    // Denying permission prompt MUST block save; granting MUST request https://openrouter.ai/* and save!
    $('chk-local-only').checked = false;
    $('sel-provider').value = 'gemini';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('chk-fallback').checked = true;
    $('sel-fallback').value = 'openrouter';

    allowPermPrompt = false;
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Chưa cấp quyền'), {
      label: 'denied fallback permission blocks save'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['https://openrouter.ai/*']);
    assert.equal(chromeMock._storage.get('comiclens_settings').allowProviderFallback, false);

    allowPermPrompt = true;
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), {
      label: 'granted openrouter fallback saved'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['https://openrouter.ai/*']);
    assert.equal(chromeMock._storage.get('comiclens_settings').allowProviderFallback, true);
    assert.equal(chromeMock._storage.get('comiclens_settings').fallbackProvider, 'openrouter');

    // 21c: activeProvider=gemini, allowProviderFallback=true, fallbackProvider=custom
    // MUST use currentState.settings.customEndpoint (https://my-proxy.example.com/...) for permission request!
    $('sel-fallback').value = 'custom';
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), {
      label: 'custom fallback permission requested from currentState.settings.customEndpoint'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['https://my-proxy.example.com/*']);
    assert.equal(chromeMock._storage.get('comiclens_settings').fallbackProvider, 'custom');

    // 21d: Both activeProvider=openrouter and fallbackProvider=custom ungranted -> requests both origins together
    chromeMock._origins.delete('https://openrouter.ai/*');
    chromeMock._origins.delete('https://my-proxy.example.com/*');
    $('sel-provider').value = 'openrouter';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('chk-fallback').checked = true;
    $('sel-fallback').value = 'custom';
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), {
      label: 'both active and fallback permissions requested'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), [
      'https://openrouter.ai/*',
      'https://my-proxy.example.com/*'
    ]);

    // 21e: localOnly=true, activeProvider=custom (loopback), allowProviderFallback=false (unchecked) with stale dropdown value -> allowed!
    $('sel-provider').value = 'custom';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('inp-endpoint').value = 'http://127.0.0.1:11434/v1/chat/completions';
    $('chk-local-only').checked = true;
    $('chk-fallback').checked = false;
    $('sel-fallback').value = 'openrouter';
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), {
      label: 'localOnly with unchecked fallback allowed'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['http://127.0.0.1:11434/*']);
    assert.equal(chromeMock._storage.get('comiclens_settings').localOnly, true);
    assert.equal(chromeMock._storage.get('comiclens_settings').allowProviderFallback, false);

    // 21f: Popup opened in a top-level extension tab (sender.tab present, frameId=0, chrome-extension:// URL) MUST succeed;
    // web tab & extension iframe MUST remain rejected!
    const extTabRes = await chromeMock._dispatchMessage(
      { type: 'POPUP_GET_STATE' },
      {
        id: chromeMock.runtime.id,
        tab: { id: 99, windowId: 10, url: `chrome-extension://${chromeMock.runtime.id}/src/popup/popup.html` },
        frameId: 0,
        url: `chrome-extension://${chromeMock.runtime.id}/src/popup/popup.html`
      }
    );
    assert.equal(extTabRes.ok, true);
    const webTabReject = await chromeMock._dispatchMessage(
      { type: 'POPUP_GET_STATE' },
      makeContentSender(1, 'https://reader.example.com/')
    );
    assert.equal(webTabReject.ok, false);
    const extIframeReject = await chromeMock._dispatchMessage(
      { type: 'POPUP_GET_STATE' },
      {
        id: chromeMock.runtime.id,
        tab: { id: 99, windowId: 10, url: `chrome-extension://${chromeMock.runtime.id}/src/popup/popup.html` },
        frameId: 1,
        url: `chrome-extension://${chromeMock.runtime.id}/src/popup/popup.html`
      }
    );
    assert.equal(extIframeReject.ok, false);

    // 21g: service-worker rejects invalid fallbackProvider strings; popup only requests missing fallback origin
    // when activeProvider origin is already granted
    const bogusReject = await chromeMock._dispatchMessage(
      {
        type: 'POPUP_SAVE_SETTINGS',
        patch: {
          localOnly: false,
          activeProvider: 'gemini',
          allowProviderFallback: true,
          fallbackProvider: 'bogus_provider'
        }
      },
      makePopupSender(chromeMock)
    );
    assert.equal(bogusReject.ok, false);

    chromeMock._origins.add('https://openrouter.ai/*');
    chromeMock._origins.delete('http://127.0.0.1:11434/*');
    $('chk-local-only').checked = false;
    $('sel-provider').value = 'openrouter';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('chk-fallback').checked = true;
    $('sel-fallback').value = 'custom';
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), {
      label: 'requests only missing fallback origin when active origin already granted'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['http://127.0.0.1:11434/*']);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('Scenario 22: CAPTURE_VISIBLE_REGION post-capture scroll cancels job via CANCEL_JOB and enforces tab/frame security', async () => {
  // 22a: Scrolling >2px during CAPTURE_VISIBLE_REGION cancels job via CANCEL_JOB and shows no misaligned overlay
  {
    const aiRelease = makeDeferred();
    let aiFetchAborted = false;
    const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000, scrollX: 0, scrollY: 4000 });
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() },
      activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/wt/scroll/ep-1/', active: true }]
    });

    const origCapture = chromeMock.tabs.captureVisibleTab.bind(chromeMock.tabs);
    chromeMock.tabs.captureVisibleTab = async (...args) => {
      // Simulate user scrolling 120px DURING captureVisibleTab!
      dom.window.scrollY = 4120;
      return origCapture(...args);
    };

    const capturedCancelCalls = [];
    const origDispatch = chromeMock._dispatchMessage.bind(chromeMock);
    chromeMock._dispatchMessage = async (message, sender) => {
      const res = await origDispatch(message, sender);
      if (message?.type === 'CANCEL_JOB') {
        capturedCancelCalls.push({ message, res });
      }
      return res;
    };

    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url, opts = {}) => {
        if (String(url).startsWith('data:')) {
          const b64 = String(url).split(',')[1];
          return new Response(Buffer.from(b64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              aiFetchAborted = true;
              reject(opts.signal.reason || new Error('ABORTED'));
            },
            { once: true }
          );
          aiRelease.promise.then(() => resolve(makeGeminiOkResponse(makeSampleTranslationPayload('LỆCH TỌA ĐỘ!'))));
        });
      }
    });

    await bootServiceWorker();

    const img = dom.document.createElement('img');
    img.complete = true;
    img.naturalWidth = 800;
    img.naturalHeight = 10000;
    img.currentSrc = 'https://cdn.example.com/wt-scroll.jpg';
    img.src = img.currentSrc;
    img._rect = { left: 240, top: -4000, width: 800, height: 10000, right: 1040, bottom: 6000 };
    dom.document.body.appendChild(img);

    loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/wt/scroll/ep-1/' });

    const host = await waitFor(
      () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
      { label: 'toolbar mounted' }
    );
    const findText = (root, textSub) => {
      if (root.textContent?.includes(textSub)) return true;
      return (root.children || []).some((c) => findText(c, textSub));
    };
    const findBtn = (root, textSub) => {
      if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
      for (const c of root.children || []) {
        const f = findBtn(c, textSub);
        if (f) return f;
      }
      return null;
    };

    await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), { label: 'initial scan ready' });

    findBtn(host.shadowRoot, 'Chụp vùng').click();

    await waitFor(() => capturedCancelCalls.length === 1, { label: 'CANCEL_JOB sent after post-capture scroll' });
    const cancelledJobId = capturedCancelCalls[0].message.jobId;
    assert.ok(cancelledJobId);
    assert.equal(capturedCancelCalls[0].res.ok, true);
    assert.equal(capturedCancelCalls[0].res.cancelled, true);

    await waitFor(async () => (await getJob(cancelledJobId))?.status === 'cancelled', {
      label: 'job marked cancelled in DB'
    });
    await waitFor(() => findText(host.shadowRoot, 'Đã hủy chụp do trang bị cuộn'), {
      label: 'scroll-cancelled notice shown on toolbar'
    });

    // Release AI promise in case fetch wasn't even started yet; verify NO misaligned overlay is ever rendered!
    aiRelease.resolve();
    await new Promise((r) => setTimeout(r, 40));

    const overlayRoot = dom.document.body.children.find((c) => c.className === 'comiclens-overlay-root');
    const translationLayer = overlayRoot?.children?.[0];
    assert.equal(translationLayer ? translationLayer.children.length : 0, 0, 'No misaligned overlay rendered');
    assert.equal(
      chromeMock._sentTabMessages.some((m) => m.payload.jobId === cancelledJobId && m.payload.status === 'done'),
      false
    );
    // Keep lint happy: aiFetchAborted may be true (if fetch started) or false (if cancelled before fetch)
    assert.equal(typeof aiFetchAborted, 'boolean');
  }

  // 22b: Scrolling <= 2px (boundary: +2px) during capture does NOT cancel and completes cleanly
  {
    const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000, scrollX: 0, scrollY: 4000 });
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() },
      activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/wt/tiny/ep-1/', active: true }]
    });
    const origCapture = chromeMock.tabs.captureVisibleTab.bind(chromeMock.tabs);
    chromeMock.tabs.captureVisibleTab = async (...args) => {
      dom.window.scrollY = 4002; // exactly 2px tolerance -> allowed!
      return origCapture(...args);
    };

    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).startsWith('data:')) {
          const b64 = String(url).split(',')[1];
          return new Response(Buffer.from(b64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return makeGeminiOkResponse(makeSampleTranslationPayload('Trong ngưỡng 2px OK!'));
      }
    });

    await bootServiceWorker();

    const img = dom.document.createElement('img');
    img.complete = true;
    img.naturalWidth = 800;
    img.naturalHeight = 10000;
    img.currentSrc = 'https://cdn.example.com/wt-tiny.jpg';
    img.src = img.currentSrc;
    img._rect = { left: 240, top: -4000, width: 800, height: 10000, right: 1040, bottom: 6000 };
    dom.document.body.appendChild(img);

    loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/wt/tiny/ep-1/' });

    const host = await waitFor(
      () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
      { label: 'toolbar mounted 22b' }
    );
    const findText = (root, textSub) => {
      if (root.textContent?.includes(textSub)) return true;
      return (root.children || []).some((c) => findText(c, textSub));
    };
    const findBtn = (root, textSub) => {
      if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
      for (const c of root.children || []) {
        const f = findBtn(c, textSub);
        if (f) return f;
      }
      return null;
    };
    await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), { label: 'scan ready 22b' });

    findBtn(host.shadowRoot, 'Chụp vùng').click();
    const done = await waitFor(
      () => chromeMock._sentTabMessages.find((m) => m.payload.status === 'done'),
      { label: '2px tolerance capture done' }
    );
    assert.equal(done.payload.result.bubbles[0].translation, 'Trong ngưỡng 2px OK!');
  }

  // 22c: CANCEL_JOB security — Tab 2 cannot cancel Tab 1's active job, and iframe is rejected
  {
    const apiStarted = makeDeferred();
    const apiRelease = makeDeferred();
    const imgBytes = makeMockImageBytes(800, 1200, 222);
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() }
    });
    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).includes('cdn.example.com')) {
          return new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } });
        }
        apiStarted.resolve();
        await apiRelease.promise;
        return makeGeminiOkResponse(makeSampleTranslationPayload('Tab 1 không bị hủy bởi Tab 2!'));
      }
    });
    await bootServiceWorker();

    const enq = await chromeMock._dispatchMessage(
      {
        type: 'ENQUEUE_TRANSLATION',
        pageKey: 'p0',
        seriesId: 's/sec',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageUrl: 'https://cdn.example.com/sec.jpg'
      },
      makeContentSender(1)
    );
    await apiStarted.promise;

    const foreignCancel = await chromeMock._dispatchMessage(
      { type: 'CANCEL_JOB', jobId: enq.jobId },
      makeContentSender(2)
    );
    assert.equal(foreignCancel.ok, false);
    assert.equal(foreignCancel.code, 'FORBIDDEN_JOB');

    const iframeCancel = await chromeMock._dispatchMessage(
      { type: 'CANCEL_JOB', jobId: enq.jobId },
      makeContentSender(1, 'https://reader.example.com/', 1)
    );
    assert.equal(iframeCancel.ok, false);

    apiRelease.resolve();
    const done = await waitFor(
      () => chromeMock._sentTabMessages.find((m) => m.tabId === 1 && m.payload.jobId === enq.jobId && m.payload.status === 'done'),
      { label: 'tab 1 job finished despite foreign cancel attempt' }
    );
    assert.equal(done.payload.result.bubbles[0].translation, 'Tab 1 không bị hủy bởi Tab 2!');
  }

  // 22d: CANCEL_JOB from owning tab while AI fetch is actively in-flight aborts fetch immediately
  {
    const apiStarted = makeDeferred();
    let aborted = false;
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() }
    });
    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (_url, opts = {}) => {
        apiStarted.resolve();
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              aborted = true;
              rej(opts.signal.reason || new Error('ABORTED'));
            },
            { once: true }
          );
        });
      }
    });
    await bootServiceWorker();

    const enq = await chromeMock._dispatchMessage(
      {
        type: 'ENQUEUE_TRANSLATION',
        pageKey: 'p_abort',
        seriesId: 's/abort',
        chapterId: 'ch-1',
        pageIndex: 0,
        imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 224))
      },
      makeContentSender(1)
    );
    await apiStarted.promise;

    const cancelRes = await chromeMock._dispatchMessage(
      { type: 'CANCEL_JOB', jobId: enq.jobId, reason: 'User scrolled' },
      makeContentSender(1)
    );
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(aborted, true, 'In-flight fetch signal aborted synchronously');
    assert.equal((await getJob(enq.jobId)).status, 'cancelled');

    // Duplicate CANCEL_JOB while/after unwinding must be idempotent (ok:true, cancelled:false, never FORBIDDEN_JOB)
    const dupCancel = await chromeMock._dispatchMessage(
      { type: 'CANCEL_JOB', jobId: enq.jobId },
      makeContentSender(1)
    );
    assert.equal(dupCancel.ok, true);
    assert.equal(dupCancel.cancelled, false);
  }

  // 22e: Early JOB_UPDATE `done` arriving BEFORE CAPTURE_VISIBLE_REGION resolves while scrolling horizontally (>2px)
  // MUST NOT render a misaligned overlay AND MUST preserve an existing valid overlay on that page!
  {
    let apiNum = 0;
    const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000, scrollX: 100, scrollY: 4000 });
    const chromeMock = createMockChrome({
      initialStorage: { comiclens_settings: defaultTestSettings() },
      activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/wt/race/ep-1/', active: true }]
    });

    const origCapture = chromeMock.tabs.captureVisibleTab.bind(chromeMock.tabs);
    chromeMock.tabs.captureVisibleTab = async (...args) => {
      // Simulate horizontal scrollX shift of +40px during capture!
      dom.window.scrollX = 140;
      return origCapture(...args);
    };

    // Delay CAPTURE_VISIBLE_REGION's RPC response slightly so fast AI JOB_UPDATE `done` arrives BEFORE sendMsg resolves!
    const origDispatch = chromeMock._dispatchMessage.bind(chromeMock);
    chromeMock._dispatchMessage = async (message, sender) => {
      const res = await origDispatch(message, sender);
      if (message?.type === 'CAPTURE_VISIBLE_REGION') {
        await new Promise((r) => setTimeout(r, 40));
      }
      return res;
    };

    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        if (String(url).startsWith('data:')) {
          const b64 = String(url).split(',')[1];
          return new Response(Buffer.from(b64, 'base64'), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        apiNum++;
        if (apiNum === 1) {
          return makeGeminiOkResponse(makeSampleTranslationPayload('Bản dịch gốc hợp lệ!'));
        }
        return makeGeminiOkResponse(makeSampleTranslationPayload('LỆCH TỌA ĐỘ SỚM!'));
      }
    });

    await bootServiceWorker();

    const img = dom.document.createElement('img');
    img.complete = true;
    img.naturalWidth = 800;
    img.naturalHeight = 1200;
    img.currentSrc = 'https://reader.example.com/wt-race.jpg';
    img.src = img.currentSrc;
    img._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
    dom.document.body.appendChild(img);

    loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/wt/race/ep-1/' });

    const host = await waitFor(
      () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
      { label: 'toolbar mounted 22e' }
    );
    const findText = (root, textSub) => {
      if (root.textContent?.includes(textSub)) return true;
      return (root.children || []).some((c) => findText(c, textSub));
    };
    const findBtn = (root, textSub) => {
      if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
      for (const c of root.children || []) {
        const f = findBtn(c, textSub);
        if (f) return f;
      }
      return null;
    };

    await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), { label: 'scan ready 22e' });

    // First produce a valid overlay on the page
    findBtn(host.shadowRoot, 'Dịch trang').click();
    await waitFor(
      () => {
        const root = dom.document.body.children.find((c) => c.className === 'comiclens-overlay-root');
        return root && findText(root, 'Bản dịch gốc hợp lệ!');
      },
      { label: 'initial valid overlay rendered' }
    );

    // Now trigger Chụp vùng while scrollX shifts +40px and early `done` arrives before RPC callback resolves
    findBtn(host.shadowRoot, 'Chụp vùng').click();
    await waitFor(() => findText(host.shadowRoot, 'Đã hủy chụp do trang bị cuộn'), {
      label: 'horizontal scroll-cancelled notice shown'
    });
    await new Promise((r) => setTimeout(r, 30));

    const overlayRoot = dom.document.body.children.find((c) => c.className === 'comiclens-overlay-root');
    assert.equal(findText(overlayRoot, 'LỆCH TỌA ĐỘ SỚM!'), false, 'Early misaligned capture overlay MUST NOT render');
    assert.equal(findText(overlayRoot, 'Bản dịch gốc hợp lệ!'), true, 'Pre-existing valid overlay MUST remain intact');
    assert.equal(findText(overlayRoot, 'Đã dịch'), true, 'Pre-existing badge MUST remain intact');
  }

  // 22f: Multi-tab shared job CANCEL_JOB only unsubscribes Tab 1 while Tab 2 still completes;
  // AND pause() followed by CANCEL_JOB on unwinding job stays cancelled (never re-queued as paused)
  {
    const started = makeDeferred();
    const release = makeDeferred();
    const sharedB64 = bytesToBase64(makeMockImageBytes(800, 1200, 226));
    setupGlobals({
      fetchImpl: async (_url, opts = {}) => {
        started.resolve();
        return new Promise((resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(opts.signal.reason || new Error('ABORTED')), {
            once: true
          });
          release.promise.then(() =>
            resolve(makeGeminiOkResponse(makeSampleTranslationPayload('Tab 2 nhận đủ sau khi Tab 1 hủy!')))
          );
        });
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: (e) => events.push(e)
    });

    const j1 = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p1',
      seriesId: 's/shared-cancel',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: sharedB64
    });
    await started.promise;

    const j2 = await queue.enqueue({
      tabId: 2,
      documentId: 'd2',
      pageKey: 'p2',
      seriesId: 's/shared-cancel',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: sharedB64
    });
    assert.equal(j2.deduplicated, true);

    const c1 = await queue.cancelJob({ jobId: j1.jobId, tabId: 1, documentId: 'd1', reason: 'Tab 1 scrolled' });
    assert.equal(c1.ok, true);
    assert.equal(c1.cancelled, false);
    assert.equal(c1.unsubscribed, true);

    release.resolve();
    const t2Done = await waitFor(
      () => events.find((e) => e.tabId === 2 && e.jobId === j1.jobId && e.status === 'done'),
      { label: 'tab 2 completed after tab 1 cancelled' }
    );
    assert.equal(t2Done.result.bubbles[0].translation, 'Tab 2 nhận đủ sau khi Tab 1 hủy!');

    // Now test pause() + cancelJob() precedence: cancel MUST win over JOB_PAUSED and never re-queue subscriberless job
    const s2 = makeDeferred();
    const r2 = makeDeferred();
    setupGlobals({
      fetchImpl: async (_url, opts = {}) => {
        s2.resolve();
        return new Promise((_res, rej) => {
          opts.signal?.addEventListener(
            'abort',
            () => {
              // Delay rejection by a microtask so cancelJob runs while pause abort is unwinding
              r2.promise.then(() => rej(opts.signal.reason || new Error('ABORTED')));
            },
            { once: true }
          );
        });
      }
    });
    const q2 = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings(),
      onJobEvent: () => {}
    });
    const solo = await q2.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_pc',
      seriesId: 's/pc',
      chapterId: 'ch-1',
      pageIndex: 0,
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 227))
    });
    await s2.promise;
    q2.pause('Temporary pause');
    const cSolo = await q2.cancelJob({ jobId: solo.jobId, tabId: 1, documentId: 'd1', reason: 'Scrolled' });
    assert.equal(cSolo.ok, true);
    assert.equal(cSolo.cancelled, true);
    r2.resolve();
    await waitFor(() => q2.runningJobId === null, { label: 'cancelled-after-pause job finished unwinding' });
    assert.equal(q2.pendingQueue.length, 0, 'Cancelled job MUST NOT be re-queued as paused');
    assert.equal((await getJob(solo.jobId)).status, 'cancelled');
  }
});

test('Scenario 23: Floating toolbar refreshes live telemetry (metricsText) when pages complete translating', async () => {
  let callNum = 0;
  const chromeMock = createMockChrome({
    initialStorage: { comiclens_settings: defaultTestSettings() },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/manga/metrics/chapter-1/', active: true }]
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async () => {
      callNum++;
      if (callNum === 1) {
        return makeGeminiOkResponse(makeSampleTranslationPayload('Trang 1 xong!'), {
          promptTokens: 120,
          outputTokens: 80
        });
      }
      return makeGeminiOkResponse(makeSampleTranslationPayload('Trang 2 xong!'), {
        promptTokens: 100,
        outputTokens: 50
      });
    }
  });

  await bootServiceWorker();

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const img1 = dom.document.createElement('img');
  img1.complete = true;
  img1.naturalWidth = 800;
  img1.naturalHeight = 1200;
  img1.currentSrc = 'https://reader.example.com/m-p1.jpg';
  img1.src = img1.currentSrc;
  img1._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
  dom.document.body.appendChild(img1);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/manga/metrics/chapter-1/' });

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar mounted 23' }
  );
  const findText = (root, textSub) => {
    if (root.textContent?.includes(textSub)) return true;
    return (root.children || []).some((c) => findText(c, textSub));
  };
  const findBtn = (root, textSub) => {
    if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
    for (const c of root.children || []) {
      const f = findBtn(c, textSub);
      if (f) return f;
    }
    return null;
  };

  // Starts at 0 req · 0 tok
  await waitFor(() => findText(host.shadowRoot, '0 req · 0 tok') && findText(host.shadowRoot, 'Trang 1/1'), {
    label: 'initial zero telemetry'
  });

  // Translate Page 1 -> live toolbar telemetry updates to 1 req · 200 tok
  findBtn(host.shadowRoot, 'Dịch trang').click();
  await waitFor(() => findText(host.shadowRoot, '1 req · 200 tok'), {
    label: 'toolbar telemetry refreshed after first translation'
  });

  // Re-translate Page 1 (fresh call #2) -> updates to 2 req · 350 tok
  findBtn(host.shadowRoot, 'Dịch lại').click();
  await waitFor(() => findText(host.shadowRoot, '2 req · 350 tok'), {
    label: 'toolbar telemetry refreshed after second translation'
  });

  // Cache hit (clicking Dịch trang again) -> keeps accurate 2 req · 350 tok with 0 new AI calls!
  findBtn(host.shadowRoot, 'Dịch trang').click();
  await waitFor(
    () => chromeMock._sentTabMessages.some((m) => m.payload.status === 'done' && m.payload.fromCache === true),
    { label: 'cache hit done' }
  );
  assert.equal(callNum, 2);
  assert.equal(findText(host.shadowRoot, '2 req · 350 tok'), true);

  // ACTIVATE_TOOLBAR also refreshes telemetry cleanly (e.g. after data reset or cross-tab usage)
  await chromeMock._dispatchMessage({ type: 'POPUP_CLEAR_ALL' }, makePopupSender(chromeMock));
  await chromeMock._dispatchMessage({ type: 'POPUP_ACTIVATE_ACTIVE_TAB' }, makePopupSender(chromeMock));
  await waitFor(() => findText(host.shadowRoot, '0 req · 0 tok'), {
    label: 'ACTIVATE_TOOLBAR refreshed telemetry back to 0 req · 0 tok after clear all'
  });
});

test('Scenario 24: #btn-fetch-models and #btn-test-sample strictly honor unsaved #chk-local-only toggle and never weaken saved localOnly', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    const fetchCalls = [];
    const requestedOriginBatches = [];
    const chromeMock = createMockChrome({
      initialStorage: {
        comiclens_settings: defaultTestSettings({
          activeProvider: 'gemini',
          localOnly: false,
          customEndpoint: 'https://my-cloud-proxy.example.com/v1/chat/completions'
        })
      },
      grantedOrigins: ['https://generativelanguage.googleapis.com/*']
    });

    const origRequest = chromeMock.permissions.request.bind(chromeMock.permissions);
    chromeMock.permissions.request = async ({ origins = [] }) => {
      requestedOriginBatches.push([...origins]);
      return origRequest({ origins });
    };

    setupGlobals({
      mockChrome: chromeMock,
      fetchImpl: async (url) => {
        const u = String(url);
        fetchCalls.push(u);
        if (u.endsWith('/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: 'gemma4', name: 'Gemma 4 Local' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return makeOpenAiOkResponse(
          makeSampleTranslationPayload('Xin chào từ local!'),
          'gemma4'
        );
      }
    });

    await bootServiceWorker();

    const dom = createPopupTestDOM();
    await bootPopupModule(dom);
    const $ = (id) => dom.document.getElementById(id);

    await waitFor(() => $('sel-provider').value === 'gemini' && $('inp-model').value === 'gemini-3.5-flash-lite', {
      label: 'popup loaded for Scenario 24'
    });

    // 24a: Saved localOnly=false, user checks #chk-local-only WITHOUT saving ->
    // #btn-fetch-models & #btn-test-sample MUST block gemini, openrouter, and remote HTTPS custom with 0 fetch & 0 permission prompts!
    $('chk-local-only').checked = true;

    for (const [provider, endpoint] of [
      ['gemini', ''],
      ['openrouter', ''],
      ['custom', 'https://my-cloud-proxy.example.com/v1/chat/completions']
    ]) {
      $('sel-provider').value = provider;
      $('sel-provider').dispatchEvent({ type: 'change' });
      if (provider === 'custom') $('inp-endpoint').value = endpoint;

      $('global-status').textContent = '';
      $('btn-fetch-models').click();
      await waitFor(() => $('global-status').textContent.includes('Local'), {
        label: `unsaved localOnly blocks fetch-models for ${provider}`
      });
      assert.equal($('global-status').classList.contains('error'), true);

      $('global-status').textContent = '';
      $('sample-result').textContent = '';
      $('btn-test-sample').click();
      await waitFor(() => $('global-status').textContent.includes('Local'), {
        label: `unsaved localOnly blocks test-sample for ${provider}`
      });
      assert.equal($('global-status').classList.contains('error'), true);
      assert.match($('sample-result').textContent, /Local/);
    }
    assert.equal(fetchCalls.length, 0, 'Zero cloud fetch calls allowed when unsaved localOnly is checked');
    assert.equal(requestedOriginBatches.length, 0, 'Zero cloud permission prompts allowed when unsaved localOnly is checked');

    // 24b: With unsaved #chk-local-only still checked, loopback custom endpoint SUCCEEDS for both fetch-models and test-sample
    $('sel-provider').value = 'custom';
    $('sel-provider').dispatchEvent({ type: 'change' });
    $('inp-endpoint').value = 'http://127.0.0.1:11434/v1/chat/completions';
    $('inp-model').value = 'gemma4';
    $('global-status').textContent = '';
    $('btn-fetch-models').click();
    await waitFor(() => $('global-status').textContent.includes('Tìm thấy 1 model'), {
      label: 'loopback fetch-models succeeds under unsaved localOnly'
    });
    assert.deepEqual(requestedOriginBatches.at(-1), ['http://127.0.0.1:11434/*']);
    assert.equal(fetchCalls.at(-1), 'http://127.0.0.1:11434/v1/models');

    $('global-status').textContent = '';
    $('btn-test-sample').click();
    await waitFor(() => $('sample-result').textContent.includes('✓ ĐẠT'), {
      label: 'loopback test-sample succeeds under unsaved localOnly'
    });
    assert.equal(fetchCalls.at(-1), 'http://127.0.0.1:11434/v1/chat/completions');

    // 24c: Service-worker defense-in-depth — POPUP_LIST_MODELS & POPUP_TEST_SAMPLE enforce Boolean(msg.localOnly || settings.localOnly)
    const popupSender = makePopupSender(chromeMock);
    const fetchesBeforeSwDirect = fetchCalls.length;

    // Saved localOnly=false + msg.localOnly=true -> MUST block cloud!
    const listBlocked = await chromeMock._dispatchMessage(
      { type: 'POPUP_LIST_MODELS', provider: 'gemini', localOnly: true },
      popupSender
    );
    assert.equal(listBlocked.ok, false);
    assert.equal(listBlocked.code, 'LOCAL_ONLY_BLOCKED');

    const sampleBlocked = await chromeMock._dispatchMessage(
      { type: 'POPUP_TEST_SAMPLE', provider: 'openrouter', localOnly: true },
      popupSender
    );
    assert.equal(sampleBlocked.ok, false);
    assert.equal(sampleBlocked.code, 'LOCAL_ONLY_BLOCKED');

    const remoteCustomBlocked = await chromeMock._dispatchMessage(
      {
        type: 'POPUP_TEST_SAMPLE',
        provider: 'custom',
        endpoint: 'https://my-cloud-proxy.example.com/v1/chat/completions',
        localOnly: true
      },
      popupSender
    );
    assert.equal(remoteCustomBlocked.ok, false);
    assert.equal(remoteCustomBlocked.code, 'LOCAL_ONLY_BLOCKED');
    assert.equal(fetchCalls.length, fetchesBeforeSwDirect, 'Zero network calls when msg.localOnly=true blocks cloud');

    // Now SAVE localOnly=true (with loopback custom) -> passing msg.localOnly=false MUST NEVER weaken saved localOnly!
    const saveLocal = await chromeMock._dispatchMessage(
      {
        type: 'POPUP_SAVE_SETTINGS',
        patch: {
          localOnly: true,
          activeProvider: 'custom',
          customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions'
        }
      },
      popupSender
    );
    assert.equal(saveLocal.ok, true);

    const weakenListAttempt = await chromeMock._dispatchMessage(
      { type: 'POPUP_LIST_MODELS', provider: 'gemini', localOnly: false },
      popupSender
    );
    assert.equal(weakenListAttempt.ok, false);
    assert.equal(weakenListAttempt.code, 'LOCAL_ONLY_BLOCKED');

    const weakenSampleAttempt = await chromeMock._dispatchMessage(
      { type: 'POPUP_TEST_SAMPLE', provider: 'openrouter', localOnly: false },
      popupSender
    );
    assert.equal(weakenSampleAttempt.ok, false);
    assert.equal(weakenSampleAttempt.code, 'LOCAL_ONLY_BLOCKED');

    const omittedLocalAttempt = await chromeMock._dispatchMessage(
      { type: 'POPUP_TEST_SAMPLE', provider: 'gemini' },
      popupSender
    );
    assert.equal(omittedLocalAttempt.ok, false);
    assert.equal(omittedLocalAttempt.code, 'LOCAL_ONLY_BLOCKED');
    assert.equal(fetchCalls.length, fetchesBeforeSwDirect, 'Saved localOnly=true cannot be weakened by msg.localOnly=false');

    // Reload popup with saved localOnly=true, UNCHECK #chk-local-only without saving ->
    // UI MUST also refuse cloud fetch/test without prompting for cloud host permissions!
    const dom2 = createPopupTestDOM();
    await bootPopupModule(dom2);
    const $2 = (id) => dom2.document.getElementById(id);
    await waitFor(() => $2('chk-local-only').checked === true && $2('sel-provider').value === 'custom', {
      label: 'reloaded popup reflects saved localOnly=true'
    });

    const permsBeforeUncheck = requestedOriginBatches.length;
    $2('chk-local-only').checked = false;
    $2('sel-provider').value = 'openrouter';
    $2('sel-provider').dispatchEvent({ type: 'change' });
    $2('global-status').textContent = '';
    $2('btn-fetch-models').click();
    await waitFor(() => $2('global-status').textContent.includes('Local'), {
      label: 'unchecking localOnly without saving still blocks cloud fetch-models'
    });
    $2('global-status').textContent = '';
    $2('btn-test-sample').click();
    await waitFor(() => $2('global-status').textContent.includes('Local'), {
      label: 'unchecking localOnly without saving still blocks cloud test-sample'
    });
    assert.equal(requestedOriginBatches.length, permsBeforeUncheck, 'No cloud permission prompt while saved localOnly=true');
    assert.equal(fetchCalls.length, fetchesBeforeSwDirect, 'Zero cloud fetches while saved localOnly=true');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('Scenario 25: Balanced retry updates exact post-sort LOW_CONFIDENCE bubble and inserts recovered EMPTY_TRANSLATION without overwriting neighbors', async () => {
  // 25a: LOW_CONFIDENCE bubble reordered by sortReadingOrder -> Balanced retry MUST update the low-confidence bubble only!
  {
    let apiCalls = 0;
    setupGlobals({
      fetchImpl: async () => {
        apiCalls++;
        if (apiCalls === 1) {
          // Out-of-order response: raw[0] has order=2 (high confidence), raw[1] has order=1 (low confidence 0.30)
          return makeGeminiOkResponse({
            bubbles: [
              {
                order: 2,
                bubble_box: [500, 100, 620, 300],
                text_box: [520, 120, 600, 280],
                type: 'speech',
                emotion: 'calm',
                speakerId: 'c01',
                listenerId: 'c02',
                confidence: 0.99,
                original: '大丈夫だ',
                translation: 'Không sao đâu.'
              },
              {
                order: 1,
                bubble_box: [100, 650, 220, 880],
                text_box: [120, 670, 200, 860],
                type: 'speech',
                emotion: 'shocked',
                speakerId: 'c02',
                listenerId: 'c01',
                confidence: 0.3,
                original: 'うそ…',
                translation: 'Bản dịch mờ'
              }
            ],
            memory_update: { scene_summary: '', characters: [], relationships: [] }
          });
        }
        // Balanced crop retry returns improved translation for the low-confidence bubble
        return makeGeminiOkResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [100, 100, 900, 900],
              text_box: [150, 150, 850, 850],
              type: 'speech',
              emotion: 'shocked',
              speakerId: 'c02',
              listenerId: 'c01',
              confidence: 0.94,
              original: 'うそだろ…!',
              translation: 'Không thể nào…!'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e)
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_bal_low',
      seriesId: 's/bal',
      chapterId: 'ch-1',
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 251))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'), {
      label: 'balanced low-confidence retry done'
    });
    assert.equal(apiCalls, 2);
    assert.equal(done.result.bubbles.length, 2);
    // Post-sort index 0 (was low confidence) updated; index 1 (high confidence "Không sao đâu.") preserved intact!
    assert.equal(done.result.bubbles[0].translation, 'Không thể nào…!');
    assert.equal(done.result.bubbles[0].confidence, 0.94);
    assert.equal(done.result.bubbles[1].translation, 'Không sao đâu.');
    assert.equal(done.result.bubbles[1].confidence, 0.99);
  }

  // 25b: EMPTY_TRANSLATION on raw[0] -> Balanced retry MUST insert recovered bubble at its original slice coordinates and preserve raw[1]!
  {
    let apiCalls = 0;
    setupGlobals({
      fetchImpl: async () => {
        apiCalls++;
        if (apiCalls === 1) {
          return makeGeminiOkResponse({
            bubbles: [
              {
                order: 1,
                bubble_box: [100, 620, 240, 880],
                text_box: [120, 640, 220, 860],
                type: 'speech',
                emotion: 'angry',
                speakerId: 'c01',
                listenerId: 'unknown',
                confidence: 0.91,
                original: '待て!',
                translation: '' // empty!
              },
              {
                order: 2,
                bubble_box: [420, 140, 560, 380],
                text_box: [440, 160, 540, 360],
                type: 'speech',
                emotion: 'neutral',
                speakerId: 'c02',
                listenerId: 'unknown',
                confidence: 0.95,
                original: 'いやだ',
                translation: 'Không đời nào.'
              }
            ],
            memory_update: { scene_summary: '', characters: [], relationships: [] }
          });
        }
        return makeGeminiOkResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [50, 50, 950, 950],
              text_box: [100, 100, 900, 900],
              type: 'speech',
              emotion: 'angry',
              speakerId: 'c01',
              listenerId: 'unknown',
              confidence: 0.96,
              original: '待て!',
              translation: 'Đứng lại!'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
    });

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultTestSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e)
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_bal_empty',
      seriesId: 's/bal',
      chapterId: 'ch-2',
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 252))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'), {
      label: 'balanced empty-translation recovery done'
    });
    assert.equal(apiCalls, 2);
    assert.equal(done.result.bubbles.length, 2, 'Both existing and recovered bubbles MUST be present');
    assert.equal(done.result.bubbles[0].translation, 'Đứng lại!');
    assert.deepEqual(done.result.bubbles[0].text_box, [120, 640, 220, 860], 'Recovered bubble MUST keep original slice coords');
    assert.equal(done.result.bubbles[1].translation, 'Không đời nào.', 'Neighbor bubble MUST NOT be overwritten');
  }
});

test('Scenario 26: POPUP_SAVE_SETTINGS broadcasts sanitized SETTINGS_UPDATED (zero API keys) to injected tabs and immediately unblocks translation', async () => {
  const SECRET_KEY = 'AIza-SUPER-SECRET-NEVER-LEAK-TO-TAB';
  let apiCalls = 0;
  const chromeMock = createMockChrome({
    initialStorage: {
      comiclens_settings: defaultTestSettings({
        activeProvider: 'gemini',
        apiKeys: { gemini: '', openrouter: '', custom: '' }
      })
    },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/manga/livecfg/chapter-1/', active: true }]
  });

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiOkResponse(makeSampleTranslationPayload('Dịch ngay sau khi lưu khóa!'));
    }
  });

  await bootServiceWorker();

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const img = dom.document.createElement('img');
  img.complete = true;
  img.naturalWidth = 800;
  img.naturalHeight = 1200;
  img.currentSrc = 'https://reader.example.com/livecfg-p1.jpg';
  img.src = img.currentSrc;
  img._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
  dom.document.body.appendChild(img);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/manga/livecfg/chapter-1/' });

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar mounted 26' }
  );
  const findText = (root, textSub) => {
    if (root.textContent?.includes(textSub)) return true;
    return (root.children || []).some((c) => findText(c, textSub));
  };
  const findBtn = (root, textSub) => {
    if (root.tagName === 'BUTTON' && root.textContent?.includes(textSub)) return root;
    for (const c of root.children || []) {
      const f = findBtn(c, textSub);
      if (f) return f;
    }
    return null;
  };

  await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), { label: 'scan ready 26' });

  // Initially no API key -> clicking Dịch trang blocks with missing key message
  findBtn(host.shadowRoot, 'Dịch trang').click();
  await waitFor(() => findText(host.shadowRoot, 'Chưa cấu hình API Key'), {
    label: 'missing api key notice shown initially'
  });
  assert.equal(apiCalls, 0);

  // User saves API key + new model via Popup WITHOUT re-clicking Activate on the tab!
  const saveRes = await chromeMock._dispatchMessage(
    {
      type: 'POPUP_SAVE_SETTINGS',
      patch: {
        activeProvider: 'gemini',
        apiKeys: { gemini: SECRET_KEY },
        models: { gemini: 'gemini-2.5-flash' }
      }
    },
    makePopupSender(chromeMock)
  );
  assert.equal(saveRes.ok, true);

  // Verify SETTINGS_UPDATED was broadcast to Tab 1 with STRICTLY sanitized settings (NO apiKeys / NO secret!)
  const settingsEvent = chromeMock._sentTabMessages.find(
    (m) => m.tabId === 1 && m.payload.type === 'SETTINGS_UPDATED'
  );
  assert.ok(settingsEvent, 'SETTINGS_UPDATED must be broadcast to injected tab');
  assert.equal(settingsEvent.payload.settings.apiKeys, undefined, 'apiKeys MUST be stripped');
  assert.equal(settingsEvent.payload.settings.hasActiveApiKey, true);
  assert.equal(JSON.stringify(settingsEvent.payload).includes(SECRET_KEY), false, 'Secret key MUST NOT leak');

  // Toolbar provider label immediately updated to new model
  await waitFor(() => findText(host.shadowRoot, 'gemini · gemini-2.5-flash'), {
    label: 'toolbar providerLabel refreshed via SETTINGS_UPDATED'
  });

  // Clicking Dịch trang now works immediately without reloading or re-activating!
  findBtn(host.shadowRoot, 'Dịch trang').click();
  const done = await waitFor(
    () => chromeMock._sentTabMessages.find((m) => m.tabId === 1 && m.payload.status === 'done'),
    { label: 'translation succeeds immediately after popup save' }
  );
  assert.equal(apiCalls, 1);
  assert.equal(done.payload.result.bubbles[0].translation, 'Dịch ngay sau khi lưu khóa!');

  // Bonus checks for nits (a) & (b): empty imageBase64 -> INVALID_REQUEST; 1 live staged upload session per tab
  const emptyB64Res = await chromeMock._dispatchMessage(
    {
      type: 'ENQUEUE_TRANSLATION',
      pageKey: 'p_empty',
      seriesId: 's/livecfg',
      chapterId: 'ch-1',
      pageIndex: 1,
      imageBase64: ''
    },
    makeContentSender(1)
  );
  assert.equal(emptyB64Res.ok, false);
  assert.equal(emptyB64Res.code, 'INVALID_REQUEST');

  const up1 = await chromeMock._dispatchMessage({ type: 'SLICE_UPLOAD_START', meta: {} }, makeContentSender(1));
  assert.equal(up1.ok, true);
  const up2 = await chromeMock._dispatchMessage({ type: 'SLICE_UPLOAD_START', meta: {} }, makeContentSender(1));
  assert.equal(up2.ok, true);
  const stalePart = await chromeMock._dispatchMessage(
    {
      type: 'SLICE_UPLOAD_PART',
      uploadId: up1.uploadId,
      sliceMeta: { index: 0 },
      imageBase64: bytesToBase64(makeMockImageBytes(100, 100, 1))
    },
    makeContentSender(1)
  );
  assert.equal(stalePart.ok, false, 'Starting a new upload on the same tab must evict prior staged session');
});

test('Scenario 27: Two concurrent presliced (>6400px canvas) translations in one tab serialize cleanly and both enqueue & complete OK', async () => {
  const chromeMock = createMockChrome({
    initialStorage: {
      comiclens_settings: defaultTestSettings({
        quality: 'fast',
        autoScroll: true
      })
    },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/wt/preslice/ep-1/', active: true }]
  });

  const finishResults = [];
  const origDispatch = chromeMock._dispatchMessage.bind(chromeMock);
  chromeMock._dispatchMessage = async (message, sender) => {
    // Inject a small async delay on SLICE_UPLOAD_PART to guarantee two unserialized uploads would overlap!
    if (message?.type === 'SLICE_UPLOAD_PART') {
      await new Promise((r) => setTimeout(r, 8));
    }
    const res = await origDispatch(message, sender);
    if (message?.type === 'SLICE_UPLOAD_FINISH') {
      finishResults.push(res);
    }
    return res;
  };

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async () => makeGeminiOkResponse(makeSampleTranslationPayload('Lát presliced OK!'))
  });

  await bootServiceWorker();

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000 });
  let ioCallback = null;
  dom.IntersectionObserver = class CapturingIO {
    constructor(cb) {
      ioCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  const makeLongCanvas = (top) => {
    const c = dom.document.createElement('canvas');
    c.width = 800;
    c.height = 7000; // > 6400px -> triggers presliced transfer path!
    c._rect = { left: 240, top, width: 800, height: 7000, right: 1040, bottom: top + 7000 };
    return c;
  };
  const canvas1 = makeLongCanvas(0);
  const canvas2 = makeLongCanvas(7100);
  dom.document.body.appendChild(canvas1);
  dom.document.body.appendChild(canvas2);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/wt/preslice/ep-1/' });

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar mounted 27' }
  );
  const findText = (root, textSub) => {
    if (root.textContent?.includes(textSub)) return true;
    return (root.children || []).some((c) => findText(c, textSub));
  };
  await waitFor(() => findText(host.shadowRoot, 'Trang 1/2'), { label: 'both presliced canvases scanned' });

  // Fire BOTH canvases intersecting in the same tick -> triggers two concurrent translatePageRecord calls!
  ioCallback([
    { target: canvas1, isIntersecting: true, intersectionRatio: 0.5 },
    { target: canvas2, isIntersecting: true, intersectionRatio: 0.5 }
  ]);

  // Both presliced uploads MUST serialize and finish with ok: true (zero "Phiên truyền lát ảnh không hợp lệ" errors!)
  await waitFor(() => finishResults.length === 2, { label: 'both presliced uploads finished' });
  assert.equal(finishResults[0].ok, true);
  assert.equal(finishResults[1].ok, true);
  assert.notEqual(finishResults[0].jobId, finishResults[1].jobId);

  // Both jobs complete cleanly end-to-end
  await waitFor(
    () =>
      chromeMock._sentTabMessages.some((m) => m.payload.jobId === finishResults[0].jobId && m.payload.status === 'done') &&
      chromeMock._sentTabMessages.some((m) => m.payload.jobId === finishResults[1].jobId && m.payload.status === 'done'),
    { label: 'both presliced jobs completed' }
  );
  assert.equal(
    chromeMock._sentTabMessages.some((m) => m.payload.status === 'failed'),
    false,
    'No presliced upload or job should fail'
  );
});

test('Scenario 28: Reading-pace dwell skips fast scroll-through and low-quota suppresses auto-prefetch', async () => {
  const chromeMock = createMockChrome({
    initialStorage: {
      comiclens_settings: defaultTestSettings({
        quality: 'fast',
        autoScroll: true
      })
    },
    activeTabs: [{ id: 1, windowId: 10, url: 'https://reader.example.com/manga/pace/ch-1/', active: true }]
  });

  const enqueuedPages = [];
  const origDispatch = chromeMock._dispatchMessage.bind(chromeMock);
  chromeMock._dispatchMessage = async (message, sender) => {
    if (message?.type === 'ENQUEUE_TRANSLATION') {
      enqueuedPages.push({ pageKey: message.pageKey, pageIndex: message.pageIndex, priority: message.priority });
    }
    return origDispatch(message, sender);
  };

  setupGlobals({
    mockChrome: chromeMock,
    fetchImpl: async () => makeGeminiOkResponse(makeSampleTranslationPayload('Dịch OK!'))
  });

  await bootServiceWorker();

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 1000 });
  let ioCallback = null;
  dom.IntersectionObserver = class CapturingIO {
    constructor(cb) {
      ioCallback = cb;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };

  const makePageImg = (top, src) => {
    const img = dom.document.createElement('img');
    img.src = src;
    img.complete = true;
    img.naturalWidth = 800;
    img.naturalHeight = 1100;
    img._rect = { left: 240, top, width: 800, height: 1100, right: 1040, bottom: top + 1100 };
    return img;
  };
  const img1 = makePageImg(0, 'https://reader.example.com/img/p1.jpg');
  const img2 = makePageImg(1200, 'https://reader.example.com/img/p2.jpg');
  dom.document.body.appendChild(img1);
  dom.document.body.appendChild(img2);

  loadContentScriptsInVM({ dom, chromeMock, tabId: 1, url: 'https://reader.example.com/manga/pace/ch-1/' });

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    { label: 'toolbar mounted 28' }
  );
  const findText = (root, textSub) => {
    if (root.textContent?.includes(textSub)) return true;
    return (root.children || []).some((c) => findText(c, textSub));
  };
  await waitFor(() => findText(host.shadowRoot, 'Trang 1/2'), { label: 'both pages scanned 28' });

  // 1) Fast scroll-through: img1 enters viewport then leaves within 80ms -> must NOT enqueue!
  ioCallback([{ target: img1, isIntersecting: true, intersectionRatio: 0.6 }]);
  await new Promise((r) => setTimeout(r, 80));
  ioCallback([{ target: img1, isIntersecting: false, intersectionRatio: 0 }]);
  await new Promise((r) => setTimeout(r, 520));
  assert.equal(enqueuedPages.length, 0, 'Fast scroll-through must not waste an API request');

  // 2) Low-quota conserve state: simulate page 1 completing with prefetchRecommended=false -> must NOT prefetch page 2!
  const listeners = chromeMock._runtimeMessageListeners || [];
  for (const fn of listeners) {
    fn({
      channel: 'COMICLENS_BG_EVENT',
      type: 'JOB_UPDATE',
      pageKey: 'page-0',
      jobId: 'job_low_quota',
      status: 'done',
      fromCache: false,
      quota: { globalBudgetPercentUsed: 80, clientDailyRemaining: 2, quotaMode: 'conserve', prefetchRecommended: false },
      result: { bubbles: [], model: '@cf/google/gemma-4-26b-a4b-it', isPartialCapture: false }
    });
  }
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(enqueuedPages.length, 0, 'Low quota (conserve / prefetchRecommended=false) must suppress prefetch of next page');
});

