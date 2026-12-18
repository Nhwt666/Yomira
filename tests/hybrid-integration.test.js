import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMockIndexedDB,
  createMockCanvasGlobals,
  createMockChrome,
  makeMockImageBytes,
  bytesToBase64
} from './helpers/mock-env.js';
import {
  resetDBConnection,
  getSeriesMemory,
  saveSeriesMemory,
  getCachedTranslation,
  getChapterProgress,
  saveChapterProgress,
  putJob,
  putRelationEvent,
  listRelationEventsForSeries,
  getRepairState,
  putRepairState,
  getStorageSummary
} from '../src/background/cache-db.js';
import { TranslationJobQueue } from '../src/background/job-queue.js';
import {
  createEmptySeriesMemory,
  createEmptyChapterState,
  createRelationEvent,
  resolveBeforeBubbleTimelineState,
  applyUserGlossaryEdit,
  commitPageSnapshotToChapter
} from '../src/core/context-memory.js';
import { createRepairState } from '../src/core/pipeline-contract.js';

function defaultSettings(overrides = {}) {
  return {
    configVersion: 1,
    consentAccepted: true,
    localOnly: false,
    allowProviderFallback: false,
    activeProvider: 'gemini',
    activeLane: 'byok',
    routingMode: 'manual',
    permittedLanes: ['byok'],
    consentedLanes: { guest_free: false, openrouter_oauth: false, byok: true, local_ai: false },
    fallbackProvider: '',
    apiKeys: { gemini: 'test-gemini-key', openrouter: '', custom: '' },
    models: { gemini: 'gemini-3.5-flash-lite', openrouter: '', custom: 'gemma4' },
    customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    quality: 'balanced',
    maxImageWidth: 1280,
    jpegQuality: 0.82,
    rpmLimit: 0,
    tpmLimit: 0,
    rpdLimit: 0,
    chapterRequestBudget: 60,
    timeoutMs: 25_000,
    defaultMode: 'mask',
    showSfx: true,
    autoScroll: false,
    pipelineFlags: {
      enableLocalDetector: true,
      enableMissingTextRecovery: true,
      enableEnhancedMask: true,
      enableTimelineMemory: true
    },
    ...overrides
  };
}

function makeGeminiResponse(payloadObj, status = 200) {
  if (status !== 200) {
    return new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
      status,
      headers: { 'content-type': 'application/json' }
    });
  }
  return new Response(
    JSON.stringify({
      candidates: [
        {
          finishReason: 'STOP',
          content: { parts: [{ text: JSON.stringify(payloadObj) }] }
        }
      ],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 60, totalTokenCount: 160 }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function setupEnv({ fetchImpl } = {}) {
  resetDBConnection();
  const idb = createMockIndexedDB();
  const { MockOffscreenCanvas, mockCreateImageBitmap } = createMockCanvasGlobals();
  const chromeMock = createMockChrome();

  globalThis.indexedDB = idb;
  globalThis.chrome = chromeMock;
  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.createImageBitmap = mockCreateImageBitmap;
  if (fetchImpl) globalThis.fetch = fetchImpl;

  return { idb, chrome: chromeMock };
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

function makeSolidRgbaWithDarkText(width, height, bgRgb = [255, 255, 255]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = bgRgb[0];
    rgba[i * 4 + 1] = bgRgb[1];
    rgba[i * 4 + 2] = bgRgb[2];
    rgba[i * 4 + 3] = 255;
  }
  // Draw compact dark ink glyphs near center of bubble [120..280, 120..380]
  for (let y = 175; y < 225; y += 6) {
    for (let x = 180; x < 320; x += 12) {
      for (let dy = 0; dy < 3; dy++) {
        for (let dx = 0; dx < 5; dx++) {
          const px = x + dx;
          const py = y + dy;
          if (px < width && py < height) {
            const idx = (py * width + px) * 4;
            rgba[idx] = 20;
            rgba[idx + 1] = 20;
            rgba[idx + 2] = 20;
          }
        }
      }
    }
  }
  return rgba;
}

function makeComplexTexturedRgba(width, height) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const stripe = ((x * 7 + y * 13) % 2 === 0) ? 235 : 35;
      rgba[idx] = stripe;
      rgba[idx + 1] = (x * 19 + y * 5) % 255;
      rgba[idx + 2] = (x * 3 + y * 29) % 255;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

// =============================================================================
// 1. Hybrid OCR parallel detect + Vision + reconciliation + <=1 repair cap
// =============================================================================

test('Hybrid OCR: complete page makes 0 repair calls; missing region triggers strictly 1 collage repair & blocks repair relationships', async () => {
  // (1a) Complete page -> 0 repair requests
  {
    let apiCalls = 0;
    let detectCalls = 0;
    setupEnv({
      fetchImpl: async () => {
        apiCalls++;
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [100, 100, 260, 380],
              text_box: [120, 120, 240, 360],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: 'おはよう',
              translation: 'Chào buổi sáng!'
            }
          ],
          memory_update: {
            scene_summary: 'Sáng sớm.',
            characters: [{ id: 'c01', name: 'A', aliases: [] }, { id: 'c02', name: 'B', aliases: [] }],
            relationships: []
          }
        });
      }
    });

    const mockDetector = {
      init: async () => ({ ok: true, backend: 'wasm' }),
      detectSlice: async ({ sliceId }) => {
        detectCalls++;
        // Matches Vision bubble [120,120,240,360] on 800x1200 scaled to 640x960 (scale=0.8)
        return {
          ok: true,
          backend: 'wasm',
          sliceId,
          detections: [{ box: [115, 76, 230, 230], score: 0.95 }]
        };
      }
    };

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e),
      detectorClient: mockDetector
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_complete',
      seriesId: 's/hybrid',
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 11))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
    assert.equal(detectCalls, 1, 'Local detector runs once');
    assert.equal(apiCalls, 1, 'Complete page MUST trigger 0 repair requests');
    assert.equal(done.result.bubbles.length, 1);
    assert.equal(done.result.bubbles[0].matchStatus, 'matched');
    assert.ok(done.result.bubbles[0].regionIds.length === 1);
  }

  // (1b) Missing region -> strictly 1 repair collage call, merges recovered bubble, blocks repair relationships!
  {
    let apiCalls = 0;
    const prompts = [];
    setupEnv({
      fetchImpl: async (_url, opts) => {
        apiCalls++;
        prompts.push(String(opts?.body || ''));
        if (apiCalls === 1) {
          // Primary Vision finds ONLY bubble 1, missing bubble 2
          return makeGeminiResponse({
            bubbles: [
              {
                order: 1,
                bubble_box: [80, 500, 220, 860],
                text_box: [100, 520, 200, 840],
                type: 'speech',
                emotion: 'neutral',
                speakerId: 'c01',
                listenerId: 'c02',
                confidence: 0.96,
                original: '大丈夫か？',
                translation: 'Cậu ổn chứ?'
              }
            ],
            memory_update: {
              scene_summary: 'A hỏi thăm B.',
              characters: [{ id: 'c01', name: 'A', aliases: [] }, { id: 'c02', name: 'B', aliases: [] }],
              relationships: []
            }
          });
        }
        // Repair collage call recovers missing bubble AND maliciously tries to inject a long-term relationship
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [100, 80, 920, 920],
              text_box: [150, 120, 880, 880],
              type: 'speech',
              emotion: 'happy',
              speakerId: 'c02',
              listenerId: 'c01',
              confidence: 0.92,
              original: 'うん、平気！',
              translation: 'Ừ, không sao đâu!'
            }
          ],
          memory_update: {
            scene_summary: 'Họ trở thành người yêu.',
            characters: [],
            relationships: [
              { speakerId: 'c02', listenerId: 'c01', self: 'em', other: 'anh', relationship: 'người yêu' }
            ]
          }
        });
      }
    });

    const mockDetector = {
      init: async () => ({ ok: true, backend: 'wasm' }),
      detectSlice: async ({ sliceId }) => ({
        ok: true,
        backend: 'wasm',
        sliceId,
        detections: [
          // Region 1 matches primary bubble [100,520,200,840] on 800x1200 -> 640x960 (scale 0.8)
          { box: [96, 332, 192, 538], score: 0.94 },
          // Region 2 is MISSED by Vision (bottom-left [600, 100, 720, 380] norm -> orig [720, 80, 864, 304] -> scaled 0.8: [576, 64, 691, 243])
          { box: [576, 64, 691, 243], score: 0.93 }
        ]
      })
    };

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e),
      detectorClient: mockDetector
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_missing',
      seriesId: 's/hybrid-missing',
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 12))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
    assert.equal(apiCalls, 2, 'Primary + strictly 1 missing-text repair collage call');
    assert.equal(done.result.bubbles.length, 2, 'Recovered missing bubble merged cleanly');
    assert.ok(done.result.bubbles.some((b) => b.translation === 'Cậu ổn chứ?'), 'Primary bubble preserved intact');
    assert.ok(done.result.bubbles.some((b) => b.translation === 'Ừ, không sao đâu!' && b.translationSource === 'repair'));
    assert.ok(prompts[1].includes('R1'), 'Repair prompt includes external cell ID R1');

    // Verify repair collage NEVER committed long-term relationships
    const relEvents = await listRelationEventsForSeries('s/hybrid-missing');
    assert.equal(relEvents.length, 0, 'Repair collage MUST NEVER commit long-term RelationEvents');
    const mem = await getSeriesMemory('s/hybrid-missing');
    assert.equal(mem?.relationships?.length || 0, 0, 'Repair collage MUST NEVER add long-term relationships to SeriesMemory');

    // Verify RepairState reached `merged` with attemptsSent === 1
    const repairKey = `${enq.jobId}::${done.result.imageHash}::0`;
    const rState = await getRepairState(repairKey);
    assert.equal(rState?.status, 'merged');
    assert.equal(rState?.attemptsSent, 1);
  }

  // (1c) Quota exhaustion / network error during repair -> max 1 attempt, primary bubbles STILL delivered cleanly!
  {
    let apiCalls = 0;
    setupEnv({
      fetchImpl: async () => {
        apiCalls++;
        if (apiCalls === 1) {
          return makeGeminiResponse({
            bubbles: [
              {
                order: 1,
                bubble_box: [80, 500, 220, 860],
                text_box: [100, 520, 200, 840],
                type: 'speech',
                emotion: 'neutral',
                speakerId: 'c01',
                listenerId: 'unknown',
                confidence: 0.96,
                original: '大丈夫か？',
                translation: 'Ổn chứ?'
              }
            ],
            memory_update: { scene_summary: '', characters: [{ id: 'c01', name: 'A', aliases: [] }], relationships: [] }
          });
        }
        // Repair call fails with 429 quota exhausted!
        return makeGeminiResponse({}, 429);
      }
    });

    const mockDetector = {
      init: async () => ({ ok: true, backend: 'wasm' }),
      detectSlice: async ({ sliceId }) => ({
        ok: true,
        backend: 'wasm',
        sliceId,
        detections: [
          { box: [96, 332, 192, 538], score: 0.94 },
          { box: [576, 64, 691, 243], score: 0.93 }
        ]
      })
    };

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e),
      detectorClient: mockDetector
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_quota_fail',
      seriesId: 's/hybrid-quota',
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 13))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
    assert.equal(apiCalls, 2, 'Failed repair MUST NOT retry (strictly <= 1 repair request)');
    assert.equal(done.result.bubbles.length, 1, 'Primary bubble preserved and delivered cleanly');
    assert.equal(done.result.bubbles[0].translation, 'Ổn chứ?');
    assert.equal(done.result.unresolvedMissingText, true);

    const repairKey = `${enq.jobId}::${done.result.imageHash}::0`;
    const rState = await getRepairState(repairKey);
    assert.equal(rState?.status, 'unresolved');
    assert.equal(rState?.attemptsSent, 1);
  }

  // (1d) Pre-existing `sent` RepairState (after SW restart) -> NEVER auto-resends repair!
  {
    let apiCalls = 0;
    setupEnv({
      fetchImpl: async () => {
        apiCalls++;
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'unknown',
              listenerId: 'unknown',
              confidence: 0.96,
              original: 'テスト',
              translation: 'Thử nghiệm'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
    });

    const imgBytes = makeMockImageBytes(800, 1200, 14);
    const { sha256Hex } = await import('../src/core/context-memory.js');
    const imgHash = await sha256Hex(imgBytes);

    const mockDetector = {
      init: async () => ({ ok: true, backend: 'wasm' }),
      detectSlice: async ({ sliceId }) => ({
        ok: true,
        backend: 'wasm',
        sliceId,
        detections: [
          { box: [96, 332, 192, 538], score: 0.94 },
          { box: [576, 64, 691, 243], score: 0.93 }
        ]
      })
    };

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () => defaultSettings({ quality: 'balanced' }),
      onJobEvent: (e) => events.push(e),
      detectorClient: mockDetector
    });

    // Pause first so we can pre-seed RepairState `sent` for the exact jobId (simulating SW restart)
    queue.pause('pre-seed');
    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_restart',
      seriesId: 's/hybrid-restart',
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(imgBytes)
    });
    await putRepairState({
      ...createRepairState({
        jobId: enq.jobId,
        imageHash: imgHash,
        ownerSlice: 0,
        regionIds: ['reg_s0'],
        requestId: 'req_prev_sent',
        status: 'sent',
        attemptsSent: 1
      }),
      seriesId: 's/hybrid-restart'
    });
    queue.resume({ confirmBillingUncertain: true });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
    assert.equal(apiCalls, 1, 'After SW restart with `sent` RepairState, MUST NOT auto-resend repair request');
    assert.equal(done.result.unresolvedMissingText, true);
  }
});

// =============================================================================
// 2. preSliced flat slice -> Smart Mask (NOT blind PRESLICED_CALLOUT), complex slice -> Callout
// =============================================================================

test('preSliced strip runs real per-slice pixel analysis: flat slice gets Smart Mask while complex slice falls back to Callout', async () => {
  let sliceCall = 0;
  setupEnv({
    fetchImpl: async () => {
      sliceCall++;
      if (sliceCall === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [100, 100, 300, 480],
              text_box: [130, 140, 270, 440],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'unknown',
              listenerId: 'unknown',
              confidence: 0.96,
              original: 'こんにちは',
              translation: 'Xin chào!'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 300, 480],
            text_box: [130, 140, 270, 440],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.96,
            original: '危ない！',
            translation: 'Nguy hiểm!'
          }
        ],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  const flatRgba = makeSolidRgbaWithDarkText(600, 600, [255, 255, 255]);
  const complexRgba = makeComplexTexturedRgba(600, 600);
  const dummySliceB64 = bytesToBase64(makeMockImageBytes(600, 600, 21));

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'fast' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: { init: async () => ({ ok: false }), detectSlice: async () => null }
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_presliced',
    seriesId: 's/presliced',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    preSliced: {
      imageHash: 'hash_presliced_real_pixel_test',
      origWidth: 600,
      origHeight: 1200,
      slices: [
        {
          index: 0,
          offsetY: 0,
          sliceHeight: 600,
          scaledWidth: 600,
          scale: 1,
          imageBase64: dummySliceB64,
          rgba: flatRgba,
          rgbaWidth: 600,
          rgbaHeight: 600
        },
        {
          index: 1,
          offsetY: 600,
          sliceHeight: 600,
          scaledWidth: 600,
          scale: 1,
          imageBase64: dummySliceB64,
          rgba: complexRgba,
          rgbaWidth: 600,
          rgbaHeight: 600
        }
      ]
    }
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(done.result.bubbles.length, 2);
  const flatBubble = done.result.bubbles.find((b) => b.translation === 'Xin chào!');
  const complexBubble = done.result.bubbles.find((b) => b.translation === 'Nguy hiểm!');
  assert.equal(flatBubble.style.canSmartMask, true, 'Flat white preSliced slice MUST get Smart Mask (not blind PRESLICED_CALLOUT)');
  assert.notEqual(flatBubble.style.reason, 'PRESLICED_CALLOUT');
  assert.equal(complexBubble.style.canSmartMask, false, 'Complex textured preSliced slice MUST fall back individually to Callout');
});

// =============================================================================
// 3. Ungrounded A->B blocked end-to-end before rolling context, DB, and cache
// =============================================================================

test('Ungrounded A->B relationship is blocked end-to-end before rolling context, DB, and cache', async () => {
  setupEnv({
    fetchImpl: async () =>
      makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 260, 400],
            text_box: [120, 120, 240, 380],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'c01',
            listenerId: 'unknown',
            confidence: 0.95,
            original: 'もう帰るの？',
            translation: 'Về rồi à?'
          }
        ],
        memory_update: {
          scene_summary: 'Minh gọi Lan là em.',
          characters: [
            { id: 'c01', name: 'Minh', aliases: [] },
            { id: 'c02', name: 'Lan', aliases: [] }
          ],
          relationships: [
            { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu' }
          ]
        }
      })
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'fast' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: { init: async () => ({ ok: false }), detectSlice: async () => null }
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_ungrounded',
    seriesId: 's/ungrounded',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 31))
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(done.result.bubbles[0].translation, 'Về rồi à?', 'Usable translation preserved');
  assert.equal(done.result.memoryUpdate.relationships.length, 0, 'Ungrounded A->B blocked from result & cache');

  const mem = await getSeriesMemory('s/ungrounded');
  assert.equal(mem.relationships.length, 0, 'Ungrounded A->B MUST NOT enter SeriesMemory');
  const relEvents = await listRelationEventsForSeries('s/ungrounded');
  assert.equal(relEvents.length, 0, 'Ungrounded A->B MUST NOT enter relation_events');
});

// =============================================================================
// 4. Timeline Ch 5 rewind after Ch 80 end-to-end via JobQueue + DB v2
// =============================================================================

test('Timeline rewind: translating Ch 5 after Ch 80 resolves Ch 1-20 state (Tớ-cậu) with 0 future leak and never mutates Ch 80', async () => {
  const capturedBodies = [];
  setupEnv({
    fetchImpl: async (_url, opts) => {
      capturedBodies.push(String(opts?.body || ''));
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 260, 400],
            text_box: [120, 120, 240, 380],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'c01',
            listenerId: 'c02',
            confidence: 0.96,
            original: '久しぶり！',
            translation: 'Lâu rồi không gặp, cậu khỏe không?'
          }
        ],
        memory_update: {
          scene_summary: 'Hai bạn gặp nhau ở chương 5.',
          characters: [],
          relationships: [
            { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn thân' }
          ]
        }
      });
    }
  });

  const seriesId = 's/timeline-e2e';
  const baseMem = createEmptySeriesMemory(seriesId);
  baseMem.characters = [
    { id: 'c01', name: 'A', aliases: [], locked: false },
    { id: 'c02', name: 'B', aliases: [], locked: false }
  ];
  baseMem.relationships = [
    { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu', locked: false, chapterOrder: 21 }
  ];
  await saveSeriesMemory(baseMem);

  // Seed verified timeline events: Ch 1 -> Tớ-cậu, Ch 21 -> Anh-em
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 1,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'tớ',
      other: 'cậu',
      relationship: 'bạn học'
    })
  );
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 21,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'anh',
      other: 'em',
      relationship: 'người yêu'
    })
  );

  // Seed Ch 80 progress
  const ch80 = commitPageSnapshotToChapter(createEmptyChapterState(seriesId, 'ch-80', 80), {
    pageIndex: 12,
    preContextHash: 'h80_pre',
    postContextHash: 'h80_post',
    postSnapshot: { sceneSummary: 'Đỉnh điểm chương 80.', recentLines: [], missingContext: false }
  });
  await saveChapterProgress(ch80);

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'fast' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: { init: async () => ({ ok: false }), detectSlice: async () => null }
  });

  // Rewind to Ch 5 page 0!
  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_ch5',
    seriesId,
    chapterId: 'ch-5',
    chapterNumber: 5,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 41))
  });

  await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(capturedBodies.length, 1);
  assert.ok(capturedBodies[0].includes('tớ') && capturedBodies[0].includes('cậu'), 'Ch 5 prompt MUST resolve Tớ-cậu');
  assert.ok(!capturedBodies[0].includes('người yêu'), 'Ch 5 prompt MUST NOT leak future Ch 21+ relationship');

  // Verify Ch 80 progress & Ch 21 relationship remain completely untouched
  const ch80After = await getChapterProgress(seriesId, 'ch-80');
  assert.equal(ch80After.lastMainPageIndex, 12, 'Ch 80 progress MUST NOT be mutated by Ch 5 rewind');
  assert.equal(ch80After.snapshotsByPage[12].sceneSummary, 'Đỉnh điểm chương 80.');
  const memAfter = await getSeriesMemory(seriesId);
  const pairAfter = memAfter.relationships.find((r) => r.speakerId === 'c01' && r.listenerId === 'c02');
  assert.equal(pairAfter.self, 'anh', 'Ch 5 rewind MUST NOT overwrite newer Ch 21+ relationship on SeriesMemory');
});

// =============================================================================
// 5. Geometry cache hit avoids redundant detection while translation cache stays separate
// =============================================================================

test('Geometry cache hit avoids redundant local detection on retranslate/style change while translation cache stays separate', async () => {
  let apiCalls = 0;
  let detectCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 260, 380],
            text_box: [120, 120, 240, 360],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.95,
            original: '行くぞ！',
            translation: apiCalls === 1 ? 'Đi thôi!' : 'Lên đường nào!'
          }
        ],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => {
      detectCalls++;
      return {
        ok: true,
        backend: 'wasm',
        sliceId,
        detections: [{ box: [115, 76, 230, 230], score: 0.95 }]
      };
    }
  };

  const imgB64 = bytesToBase64(makeMockImageBytes(800, 1200, 51));
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'fast' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  // First run: populates geometry_cache + translationCache (stylePreset: 'auto')
  const enq1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_geo1',
    seriesId: 's/geocache',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    stylePreset: 'auto',
    direction: 'rtl',
    imageBase64: imgB64
  });
  const done1 = await waitFor(() => events.find((e) => e.jobId === enq1.jobId && e.status === 'done'));
  assert.equal(detectCalls, 1);
  assert.equal(apiCalls, 1);

  // Second run: different stylePreset -> translation cache MISS, but geometry_cache HIT (0 redundant detections!)
  const enq2 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_geo2',
    seriesId: 's/geocache',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    stylePreset: 'action',
    direction: 'rtl',
    imageBase64: imgB64
  });
  const done2 = await waitFor(() => events.find((e) => e.jobId === enq2.jobId && e.status === 'done'));
  assert.equal(detectCalls, 1, 'Geometry cache hit MUST avoid redundant local detection');
  assert.equal(apiCalls, 2, 'Different stylePreset MUST still call Vision and store separate translation cache entry');
  assert.notEqual(done1.result.cacheKey, done2.result.cacheKey);
  assert.equal(done2.result.bubbles[0].matchStatus, 'matched', 'Cached geometry regions still reconciled');

  const summary = await getStorageSummary();
  assert.equal(summary.geometryCacheCount, 1);
  assert.equal(summary.cacheCount, 2);
});

// =============================================================================
// 6. PIPELINE_FLAGS rollback disables detector & recovery cleanly
// =============================================================================

test('PIPELINE_FLAGS rollback disables local detector and missing-text recovery cleanly', async () => {
  let apiCalls = 0;
  let detectCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [100, 100, 260, 380],
            text_box: [120, 120, 240, 360],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.4, // would normally trigger balanced recovery
            original: 'まさか…',
            translation: 'Chẳng lẽ…'
          }
        ],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  const mockDetector = {
    init: async () => {
      detectCalls++;
      return { ok: true, backend: 'wasm' };
    },
    detectSlice: async () => {
      detectCalls++;
      return { ok: true, backend: 'wasm', detections: [{ box: [500, 100, 600, 300], score: 0.95 }] };
    }
  };

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultSettings({
        quality: 'balanced',
        pipelineFlags: {
          enableLocalDetector: false,
          enableMissingTextRecovery: false,
          enableEnhancedMask: false,
          enableTimelineMemory: true
        }
      }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_rollback',
    seriesId: 's/rollback',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 61))
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(detectCalls, 0, 'enableLocalDetector: false MUST never invoke detector');
  assert.equal(apiCalls, 1, 'enableMissingTextRecovery: false MUST make 0 repair calls');
  assert.equal(done.result.bubbles[0].translation, 'Chẳng lẽ…');
});

// =============================================================================
// 7. Stabilization DB-State Regression Tests (BUG-03, BUG-04, BUG-05, BUG-06, BUG-07, BUG-08)
// =============================================================================

test('BUG-03: Failed missing-text repair emits pageStatus=PARTIAL with warning and NEVER caches or advances chapterProgress in IndexedDB', async () => {
  let apiCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      if (apiCalls === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'unknown',
              confidence: 0.96,
              original: '大丈夫か？',
              translation: 'Ổn chứ?'
            }
          ],
          memory_update: { scene_summary: 'Trang lỗi dịch bù.', characters: [{ id: 'c01', name: 'A', aliases: [] }], relationships: [] }
        });
      }
      return makeGeminiResponse({}, 429);
    }
  });

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => ({
      ok: true,
      backend: 'wasm',
      sliceId,
      detections: [
        { box: [96, 332, 192, 538], score: 0.94 },
        { box: [576, 64, 691, 243], score: 0.93 }
      ]
    })
  };

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'balanced' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug03',
    seriesId: 's/bug03',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 71))
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(done.pageStatus, 'PARTIAL');
  assert.equal(done.result.pageStatus, 'PARTIAL');
  assert.equal(done.unresolvedMissingText, true);
  assert.ok(done.unresolvedRegionIds.length >= 1);
  assert.ok(done.partialWarning.length > 0, 'PARTIAL page MUST emit non-empty partialWarning');

  // Inspect IndexedDB directly: MUST NOT cache, MUST NOT advance chapterProgress!
  assert.equal(await getCachedTranslation(done.result.cacheKey), null, 'PARTIAL page MUST NOT write translationCache');
  assert.equal(await getChapterProgress('s/bug03', 'ch-1'), null, 'PARTIAL page MUST NOT advance chapterProgress');
  assert.equal((await getStorageSummary()).cacheCount, 0);
});

test('BUG-04: Locked pronoun violation sets pageStatus=NEEDS_REVIEW, skips cache/chapterProgress, and NEVER leaks into next page prompt', async () => {
  const capturedPrompts = [];
  let apiCalls = 0;
  setupEnv({
    fetchImpl: async (_url, opts) => {
      apiCalls++;
      capturedPrompts.push(String(opts?.body || ''));
      if (apiCalls === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: '君に用がある',
              translation: 'Tôi có chuyện cần nói với cô.' // violates locked anh/em!
            }
          ],
          memory_update: { scene_summary: 'Trang 0 vi phạm.', characters: [], relationships: [] }
        });
      }
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [80, 500, 220, 860],
            text_box: [100, 520, 200, 840],
            type: 'speech',
            emotion: 'warm',
            speakerId: 'c01',
            listenerId: 'c02',
            confidence: 0.96,
            original: '行こう',
            translation: 'Anh đi với em nhé.'
          }
        ],
        memory_update: { scene_summary: 'Trang 1 đúng chuẩn.', characters: [], relationships: [] }
      });
    }
  });

  let series = createEmptySeriesMemory('s/bug04');
  series = applyUserGlossaryEdit(series, {
    characters: [
      { id: 'c01', name: 'Minh', aliases: [], locked: true },
      { id: 'c02', name: 'Lan', aliases: [], locked: true }
    ],
    relationships: [
      { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu', locked: true }
    ]
  });
  await saveSeriesMemory(series);

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultSettings({
        quality: 'fast',
        pipelineFlags: { enableLocalDetector: false, enableMissingTextRecovery: false, enableEnhancedMask: true, enableTimelineMemory: true }
      }),
    onJobEvent: (e) => events.push(e)
  });

  const j0 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug04_0',
    seriesId: 's/bug04',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 72))
  });
  const done0 = await waitFor(() => events.find((e) => e.jobId === j0.jobId && e.status === 'done'));
  assert.equal(done0.pageStatus, 'NEEDS_REVIEW');
  assert.equal(done0.hasLockedViolations, true);
  assert.equal(done0.result.bubbles[0].needsReview, true);
  assert.ok(done0.partialWarning.includes('xưng hô'));

  // DB MUST NOT cache or commit violated page to chapterProgress!
  assert.equal(await getCachedTranslation(done0.result.cacheKey), null);
  assert.equal(await getChapterProgress('s/bug04', 'ch-1'), null);

  // Page 1 prompt MUST NOT receive the violated 'Tôi có chuyện cần nói với cô.' line!
  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug04_1',
    seriesId: 's/bug04',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 1,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 73))
  });
  const done1 = await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'));
  assert.equal(done1.pageStatus, 'DONE');
  assert.equal(capturedPrompts[1].includes('Tôi có chuyện cần nói với cô'), false, 'Violated line MUST NEVER leak to next page prompt');
});

test('BUG-05: job-queue enforces expectedTimelineVersion on commit AND forceRetranslate invalidates downstream timeline events/snapshots', async () => {
  // (5a) Concurrent timelineVersion bump while job is in-flight -> commit aborted with TIMELINE_VERSION_CHANGED!
  {
    let releaseFetch;
    const fetchStarted = new Promise((r) => {
      releaseFetch = r;
    });
    let resolveResponse;
    const holdResponse = new Promise((r) => {
      resolveResponse = r;
    });

    setupEnv({
      fetchImpl: async () => {
        releaseFetch();
        await holdResponse;
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: 'やあ',
              translation: 'Chào cậu!'
            }
          ],
          memory_update: {
            scene_summary: 'Chào hỏi.',
            characters: [{ id: 'c01', name: 'A', aliases: [] }, { id: 'c02', name: 'B', aliases: [] }],
            relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn' }]
          }
        });
      }
    });

    const s = createEmptySeriesMemory('s/bug05a');
    await saveSeriesMemory(s);

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () =>
        defaultSettings({
          quality: 'fast',
          pipelineFlags: { enableLocalDetector: false, enableMissingTextRecovery: false, enableEnhancedMask: true, enableTimelineMemory: true }
        }),
      onJobEvent: (e) => events.push(e)
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_bug05a',
      seriesId: 's/bug05a',
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 74))
    });

    await fetchStarted;
    // Simulate another tab committing a RelationEvent -> timelineVersion bumps 1 -> 2
    const latest = await getSeriesMemory('s/bug05a');
    await saveSeriesMemory({ ...latest, timelineVersion: 2 });
    resolveResponse();

    const cancelled = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'cancelled'));
    assert.equal(cancelled.reason, 'TIMELINE_VERSION_CHANGED');
    assert.equal((await getStorageSummary()).cacheCount, 0);
    assert.equal((await listRelationEventsForSeries('s/bug05a')).length, 0);
  }

  // (5b) forceRetranslate on Ch 1 invalidates downstream Ch 5 RelationEvent & ChapterProgress snapshot atomically
  {
    setupEnv({
      fetchImpl: async () =>
        makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: 'おはよう',
              translation: 'Chào cậu buổi sáng!'
            }
          ],
          memory_update: {
            scene_summary: 'Chào sáng mới.',
            characters: [{ id: 'c01', name: 'A', aliases: [] }, { id: 'c02', name: 'B', aliases: [] }],
            relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn thân' }]
          }
        })
    });

    const seriesId = 's/bug05b';
    await saveSeriesMemory(createEmptySeriesMemory(seriesId));
    await putRelationEvent(
      createRelationEvent({
        seriesId,
        chapterOrder: 5,
        pageIndex: 0,
        bubbleOrder: 1,
        speakerId: 'c01',
        listenerId: 'c02',
        self: 'anh',
        other: 'em',
        relationship: 'người yêu'
      })
    );
    const ch5 = createEmptyChapterState(seriesId, 'ch-5', 5);
    ch5.snapshotsByPage[0] = { sceneSummary: 'Ch5 p0 cũ', recentLines: [], needsReview: false };
    await saveChapterProgress(ch5);

    const events = [];
    const queue = new TranslationJobQueue({
      getSettings: async () =>
        defaultSettings({
          quality: 'fast',
          pipelineFlags: { enableLocalDetector: false, enableMissingTextRecovery: false, enableEnhancedMask: true, enableTimelineMemory: true }
        }),
      onJobEvent: (e) => events.push(e)
    });

    const enq = await queue.enqueue({
      tabId: 1,
      documentId: 'd1',
      pageKey: 'p_bug05b',
      seriesId,
      chapterId: 'ch-1',
      chapterNumber: 1,
      pageIndex: 0,
      direction: 'rtl',
      forceRetranslate: true,
      imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 75))
    });

    const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
    assert.equal(done.pageStatus, 'DONE');
    const rels = await listRelationEventsForSeries(seriesId);
    const ch5Ev = rels.find((e) => e.chapterOrder === 5);
    const ch1Ev = rels.find((e) => e.chapterOrder === 1);
    assert.equal(ch5Ev.status, 'invalidated', 'Downstream Ch 5 event MUST be invalidated on Ch 1 forceRetranslate');
    assert.equal(ch1Ev.status, 'verified');
    const storedCh5 = await getChapterProgress(seriesId, 'ch-5');
    assert.equal(storedCh5.snapshotsByPage[0].needsReview, true);
  }
});

test('BUG-06: SW restart after repair persisted status=merged with recoveredBubbles rehydrates bubbles with 0 extra AI calls', async () => {
  let apiCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [80, 500, 220, 860],
            text_box: [100, 520, 200, 840],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.96,
            original: '大丈夫？',
            translation: 'Ổn chứ?'
          }
        ],
        memory_update: { scene_summary: 'Hỏi thăm.', characters: [], relationships: [] }
      });
    }
  });

  const imgBytes = makeMockImageBytes(800, 1200, 76);
  const { sha256Hex } = await import('../src/core/context-memory.js');
  const imgHash = await sha256Hex(imgBytes);
  const region2Id = 'reg_s0_720_80_864_304';

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => ({
      ok: true,
      backend: 'wasm',
      sliceId,
      detections: [
        { box: [96, 332, 192, 538], score: 0.94 },
        { box: [576, 64, 691, 243], score: 0.93 }
      ]
    })
  };

  // Pre-seed job (interrupted after primary slice completed AND repair merged, BEFORE final page commit!)
  const jobId = 'job_bug06_recover';
  await putJob({
    jobId,
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug06',
    seriesId: 's/bug06',
    chapterId: 'ch-1',
    chapterNumber: 1,
    chapterKey: 's/bug06::ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    quality: 'balanced',
    status: 'running',
    configVersion: 1,
    dataEpoch: 1,
    attempts: 0,
    sliceIndex: 1,
    totalSlices: 1,
    completedSlices: {
      0: {
        parsed: {
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'unknown',
              listenerId: 'unknown',
              confidence: 0.96,
              original: '大丈夫？',
              translation: 'Ổn chứ?'
            }
          ],
          memoryUpdate: { scene_summary: 'Hỏi thăm.', characters: [], relationships: [] },
          retryCandidates: []
        },
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        cacheModel: 'gemini-3.5-flash-lite'
      }
    },
    createdAt: Date.now()
  });

  // Pre-seed merged RepairState containing the recovered bubble saved before SW crashed
  const repairKey = `${jobId}::${imgHash}::0`;
  await putRepairState({
    ...createRepairState({
      jobId,
      imageHash: imgHash,
      ownerSlice: 0,
      requested: [region2Id],
      resolved: [region2Id],
      unresolved: [],
      recoveredBubbles: [
        {
          kind: 'MISSING_REGION',
          regionId: region2Id,
          bubble: {
            order: 2,
            text_box: [600, 100, 720, 380],
            bubble_box: [580, 80, 740, 400],
            type: 'speech',
            emotion: 'happy',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.93,
            original: '平気だよ！',
            translation: 'Không sao đâu (khôi phục sau restart)!',
            regionIds: [region2Id],
            translationSource: 'repair'
          }
        }
      ],
      status: 'merged',
      attemptsSent: 1
    }),
    seriesId: 's/bug06'
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'balanced' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });
  await queue.ensureRecovered();
  await queue.reattachImageSource({
    jobId,
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug06',
    imageBase64: bytesToBase64(imgBytes),
    mimeType: 'image/jpeg',
    confirmBillingUncertain: true
  });
  queue.resume({ confirmBillingUncertain: true });

  const done = await waitFor(() => events.find((e) => e.jobId === jobId && e.status === 'done'));
  assert.equal(apiCalls, 0, 'Recovered job MUST make 0 extra AI calls (primary cached + repair rehydrated)');
  assert.equal(done.pageStatus, 'DONE');
  assert.equal(done.result.bubbles.length, 2, 'Recovered bubble MUST be preserved across SW restart');
  assert.ok(done.result.bubbles.some((b) => b.translation === 'Không sao đâu (khôi phục sau restart)!'));

  // After clean commit, recoveredBubbles payload is compacted to [] while status=merged stays recorded
  const postRepair = await getRepairState(repairKey);
  assert.equal(postRepair.status, 'merged');
  assert.deepEqual(postRepair.recoveredBubbles, []);
  assert.ok(await getCachedTranslation(done.result.cacheKey), 'Cleanly rehydrated full page IS cached');
});

test('BUG-07: Partial repair (1 of 3 missing regions recovered) marks RepairState=partial with per-regionId tracking & pageStatus=PARTIAL', async () => {
  let apiCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      if (apiCalls === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [40, 500, 150, 860],
              text_box: [50, 520, 140, 840],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'unknown',
              listenerId: 'unknown',
              confidence: 0.96,
              original: '一',
              translation: 'Câu chính 1'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
      // Collage has 3 cells stacked vertically (top, middle, bottom); AI ONLY translates cell 1 (top)!
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [40, 60, 260, 940],
            text_box: [60, 80, 240, 920],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.92,
            original: '二',
            translation: 'Câu bù 1 thành công'
          }
        ],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => ({
      ok: true,
      backend: 'wasm',
      sliceId,
      detections: [
        // Matches primary bubble 1
        { box: [48, 332, 134, 538], score: 0.95 },
        // 3 distinct missing regions well separated vertically
        { box: [260, 60, 340, 240], score: 0.94 },
        { box: [500, 60, 580, 240], score: 0.93 },
        { box: [740, 60, 820, 240], score: 0.92 }
      ]
    })
  };

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'balanced' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug07',
    seriesId: 's/bug07',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 77))
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(apiCalls, 2);
  assert.equal(done.result.bubbles.length, 2, 'Primary + 1 recovered bubble delivered');
  assert.equal(done.pageStatus, 'PARTIAL', '1/3 recovered MUST be PARTIAL, NOT DONE');
  assert.equal(done.unresolvedMissingText, true);
  assert.equal(done.unresolvedRegionIds.length, 2);
  assert.ok(done.partialWarning.includes('2'));

  // Verify IndexedDB RepairState tracks per-regionId requested/resolved/unresolved accurately!
  const repairKey = `${enq.jobId}::${done.result.imageHash}::0`;
  const rState = await getRepairState(repairKey);
  assert.equal(rState.status, 'partial');
  assert.equal(rState.requested.length, 3);
  assert.equal(rState.resolved.length, 1);
  assert.equal(rState.unresolved.length, 2);
  assert.equal(rState.recoveredBubbles.length, 1);
  assert.equal(await getCachedTranslation(done.result.cacheKey), null, 'Partial repair MUST NOT commit to full translationCache');
});

test('BUG-08: IndexedDB repair checkpoint write failure aborts repair BEFORE calling upstream AI (0 repair API calls)', async () => {
  let apiCalls = 0;
  const { idb } = setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [80, 500, 220, 860],
            text_box: [100, 520, 200, 840],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'unknown',
            listenerId: 'unknown',
            confidence: 0.96,
            original: 'テスト',
            translation: 'Câu chính vẫn an toàn'
          }
        ],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  // Wrap indexedDB.open so `repair_states.put` throws QuotaExceededError
  const origOpen = idb.open;
  globalThis.indexedDB = {
    ...idb,
    open(name, version) {
      const req = origOpen(name, version);
      const origOnSuccessSetter = Object.getOwnPropertyDescriptor(req, 'onsuccess');
      let wrappedHandler = null;
      Object.defineProperty(req, 'onsuccess', {
        configurable: true,
        get() {
          return wrappedHandler;
        },
        set(fn) {
          wrappedHandler = (ev) => {
            const db = ev.target.result;
            if (db && !db._bug08Patched) {
              db._bug08Patched = true;
              const origTx = db.transaction.bind(db);
              db.transaction = (storeNames, mode) => {
                const tx = origTx(storeNames, mode);
                const origObjStore = tx.objectStore.bind(tx);
                tx.objectStore = (sName) => {
                  const store = origObjStore(sName);
                  if (sName === 'repair_states' && mode === 'readwrite') {
                    return {
                      ...store,
                      put() {
                        throw new Error('QuotaExceededError: simulated repair_states write failure');
                      }
                    };
                  }
                  return store;
                };
                return tx;
              };
            }
            return fn?.(ev);
          };
          if (origOnSuccessSetter?.set) origOnSuccessSetter.set.call(req, wrappedHandler);
        }
      });
      return req;
    }
  };
  resetDBConnection();

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => ({
      ok: true,
      backend: 'wasm',
      sliceId,
      detections: [
        { box: [96, 332, 192, 538], score: 0.94 },
        { box: [576, 64, 691, 243], score: 0.93 }
      ]
    })
  };

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'balanced' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug08',
    seriesId: 's/bug08',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, 78))
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(apiCalls, 1, 'MUST abort repair BEFORE calling upstream AI when checkpoint persistence fails');
  assert.equal(done.pageStatus, 'PARTIAL');
  assert.equal(done.unresolvedMissingText, true);
  assert.equal(done.result.bubbles[0].translation, 'Câu chính vẫn an toàn');
  assert.equal(await getCachedTranslation(done.result.cacheKey), null);
});

// =============================================================================
// 8. Stabilization DB-State Regression Tests (BUG-11 & BUG-13)
// =============================================================================

test('BUG-11 Queue E2E: forceRetranslate on a page removes prior wrong AI relationship when retranslation has no relationship evidence', async () => {
  let apiCall = 0;
  const imgBytes = makeMockImageBytes(800, 1200, 81);
  setupEnv({
    fetchImpl: async () => {
      apiCall++;
      if (apiCall === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [80, 500, 220, 860],
              text_box: [100, 520, 200, 840],
              type: 'speech',
              emotion: 'warm',
              speakerId: 'c01',
              listenerId: 'c02',
              confidence: 0.95,
              original: '大好き',
              translation: 'Anh yêu em!'
            }
          ],
          memory_update: {
            scene_summary: 'AI hiểu nhầm A và B là người yêu.',
            characters: [{ id: 'c01', name: 'An', aliases: [] }, { id: 'c02', name: 'Bình', aliases: [] }],
            relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu' }]
          }
        });
      }
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            bubble_box: [80, 500, 220, 860],
            text_box: [100, 520, 200, 840],
            type: 'speech',
            emotion: 'neutral',
            speakerId: 'c01',
            listenerId: 'unknown',
            confidence: 0.95,
            original: '助かるよ',
            translation: 'Cảm ơn nhiều nhé!'
          }
        ],
        memory_update: {
          scene_summary: 'Chưa đủ bằng chứng quan hệ.',
          characters: [{ id: 'c01', name: 'An', aliases: [] }],
          relationships: []
        }
      });
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultSettings({
        quality: 'fast',
        pipelineFlags: { enableLocalDetector: false, enableMissingTextRecovery: false, enableEnhancedMask: true, enableTimelineMemory: true }
      }),
    onJobEvent: (e) => events.push(e)
  });

  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug11_q',
    seriesId: 's/bug11-q',
    chapterId: 'ch-3',
    chapterNumber: 3,
    pageIndex: 1,
    direction: 'rtl',
    imageBase64: bytesToBase64(imgBytes)
  });
  await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'));

  assert.equal((await listRelationEventsForSeries('s/bug11-q')).filter((e) => e.status === 'verified').length, 1);
  assert.equal((await getSeriesMemory('s/bug11-q')).relationships.length, 1);

  const j2 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug11_q',
    seriesId: 's/bug11-q',
    chapterId: 'ch-3',
    chapterNumber: 3,
    pageIndex: 1,
    direction: 'rtl',
    forceRetranslate: true,
    imageBase64: bytesToBase64(imgBytes)
  });
  await waitFor(() => events.find((e) => e.jobId === j2.jobId && e.status === 'done'));

  const relEvents = await listRelationEventsForSeries('s/bug11-q');
  assert.equal(relEvents.filter((e) => e.status === 'verified' && e.effective !== false).length, 0);
  assert.equal(relEvents.filter((e) => e.status === 'invalidated').length, 1);
  assert.equal((await getSeriesMemory('s/bug11-q')).relationships.length, 0, 'Wrong AI relationship MUST be purged after forceRetranslate');
});

test('BUG-13 Queue E2E: preSliced strip applies texture filter and suppresses striped background false-positive repair', async () => {
  const sliceW = 320;
  const sliceH = 300;
  // Slice 0: flat white dialogue bubble
  const rgba0 = makeSolidRgbaWithDarkText(sliceW, sliceH);
  // Slice 1: dense wavy/striped hatching texture (no real text -> false positive from detector!)
  const rgba1 = makeComplexTexturedRgba(sliceW, sliceH);

  let apiCalls = 0;
  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      if (apiCalls === 1) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              bubble_box: [200, 200, 700, 800],
              text_box: [250, 250, 650, 750],
              type: 'speech',
              emotion: 'neutral',
              speakerId: 'unknown',
              listenerId: 'unknown',
              confidence: 0.96,
              original: 'こんにちは',
              translation: 'Xin chào!'
            }
          ],
          memory_update: { scene_summary: '', characters: [], relationships: [] }
        });
      }
      return makeGeminiResponse({
        bubbles: [],
        memory_update: { scene_summary: '', characters: [], relationships: [] }
      });
    }
  });

  const mockDetector = {
    init: async () => ({ ok: true, backend: 'wasm' }),
    detectSlice: async ({ sliceId }) => {
      if (sliceId === 's1') {
        // False-positive detection right in the middle of dense striped hatching on Slice 1
        return {
          ok: true,
          backend: 'wasm',
          sliceId,
          detections: [{ box: [60, 40, 200, 260], score: 0.92 }]
        };
      }
      return {
        ok: true,
        backend: 'wasm',
        sliceId,
        detections: [{ box: [75, 80, 195, 240], score: 0.96 }]
      };
    }
  };

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => defaultSettings({ quality: 'balanced' }),
    onJobEvent: (e) => events.push(e),
    detectorClient: mockDetector
  });

  const b64Slice = bytesToBase64(makeMockImageBytes(sliceW, sliceH, 82));
  const enq = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_bug13',
    seriesId: 's/bug13',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    preSliced: {
      imageHash: 'hash_bug13_presliced',
      origWidth: sliceW,
      origHeight: 600,
      slices: [
        {
          index: 0,
          offsetY: 0,
          sliceHeight: 300,
          scaledWidth: sliceW,
          scale: 1,
          origWidth: sliceW,
          origHeight: 600,
          imageBase64: b64Slice,
          rgba: rgba0,
          rgbaWidth: sliceW,
          rgbaHeight: sliceH
        },
        {
          index: 1,
          offsetY: 300,
          sliceHeight: 300,
          scaledWidth: sliceW,
          scale: 1,
          origWidth: sliceW,
          origHeight: 600,
          imageBase64: b64Slice,
          rgba: rgba1,
          rgbaWidth: sliceW,
          rgbaHeight: sliceH
        }
      ]
    }
  });

  const done = await waitFor(() => events.find((e) => e.jobId === enq.jobId && e.status === 'done'));
  assert.equal(apiCalls, 2, 'preSliced texture filter MUST suppress striped Slice 1 false positive (0 repair calls; only 2 primary slices!)');
  assert.equal(done.pageStatus, 'DONE');
  assert.equal(done.result.bubbles.length, 1);
});

test('BUG-15 & BUG-16: Identical retranslate keeps downstream events verified, changed pair invalidates only that pair, and cache hit restores missing events', async () => {
  let scenarioPhase = 'initial';
  let apiCalls = 0;

  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      if (scenarioPhase === 'changed_p0' && apiCalls === 4) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              type: 'speech',
              original: 'A0',
              translation: 'Tôi sẽ đi trước, cô ở lại nhé.',
              speakerId: 'c01',
              listenerId: 'c02',
              bubble_box: [80, 60, 220, 320],
              text_box: [100, 80, 200, 300]
            }
          ],
          memory_update: {
            scene_summary: 'C01 nói chuyện xa cách với C02.',
            characters: [
              { id: 'c01', name: 'An', aliases: [] },
              { id: 'c02', name: 'Bình', aliases: [] }
            ],
            relationships: [
              {
                speakerId: 'c01',
                listenerId: 'c02',
                self: 'tôi',
                other: 'cô',
                relationship: 'xa cách',
                evidence: { bubbleOrder: 1 }
              }
            ]
          }
        });
      }
      if (apiCalls === 2) {
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              type: 'speech',
              original: 'P1',
              translation: 'Tôi tin bạn mà.',
              speakerId: 'c03',
              listenerId: 'c04',
              bubble_box: [80, 60, 220, 320],
              text_box: [100, 80, 200, 300]
            }
          ],
          memory_update: {
            scene_summary: 'C03 và C04 trò chuyện.',
            characters: [
              { id: 'c03', name: 'Cường', aliases: [] },
              { id: 'c04', name: 'Dũng', aliases: [] }
            ],
            relationships: [
              {
                speakerId: 'c03',
                listenerId: 'c04',
                self: 'tôi',
                other: 'bạn',
                relationship: 'bạn bè',
                evidence: { bubbleOrder: 1 }
              }
            ]
          }
        });
      }
      return makeGeminiResponse({
        bubbles: [
          {
            order: 1,
            type: 'speech',
            original: 'P0',
            translation: 'Anh đợi em mãi đấy.',
            speakerId: 'c01',
            listenerId: 'c02',
            bubble_box: [80, 60, 220, 320],
            text_box: [100, 80, 200, 300]
          }
        ],
        memory_update: {
          scene_summary: 'C01 gặp C02.',
          characters: [
            { id: 'c01', name: 'An', aliases: [] },
            { id: 'c02', name: 'Bình', aliases: [] }
          ],
          relationships: [
            {
              speakerId: 'c01',
              listenerId: 'c02',
              self: 'anh',
              other: 'em',
              relationship: 'người yêu',
              evidence: { bubbleOrder: 1 }
            }
          ]
        }
      });
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultSettings({
        routingMode: 'manual',
        quality: 'fast',
        pipelineFlags: {
          enableLocalDetector: false,
          enableMissingTextRecovery: false,
          enableEnhancedMask: true,
          enableTimelineMemory: true
        }
      }),
    onJobEvent: (ev) => events.push(ev),
    detectorClient: {
      detectSlice: async () => ({ ok: false, regions: [] })
    }
  });

  const imgP0 = bytesToBase64(makeMockImageBytes(400, 600, 11));
  const imgP1 = bytesToBase64(makeMockImageBytes(400, 600, 22));

  // 1) Page 0 creates c01->c02 (anh/em)
  const j0 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_0',
    seriesId: 's/bug15',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    imageBase64: imgP0
  });
  await waitFor(() => events.find((e) => e.jobId === j0.jobId && e.status === 'done'));

  // 2) Page 1 creates c03->c04 (tôi/bạn)
  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_1',
    seriesId: 's/bug15',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 1,
    direction: 'ltr',
    imageBase64: imgP1
  });
  await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'));

  // 3) BUG-15a: Retranslate Page 0 with IDENTICAL relation (c01->c02: anh/em) -> Page 1's c03->c04 MUST stay verified!
  const j0Re = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_0',
    seriesId: 's/bug15',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    forceRetranslate: true,
    imageBase64: imgP0
  });
  await waitFor(() => events.find((e) => e.jobId === j0Re.jobId && e.status === 'done'));

  let relEvents = await listRelationEventsForSeries('s/bug15');
  assert.equal(
    relEvents.some((e) => e.speakerId === 'c01' && e.status === 'verified' && e.effective !== false),
    true,
    'BUG-15a: Page 0 c01->c02 must stay verified'
  );
  assert.equal(
    relEvents.some((e) => e.speakerId === 'c03' && e.status === 'verified' && e.effective !== false),
    true,
    'BUG-15a: Identical retranslate on Page 0 MUST NOT invalidate Page 1 c03->c04'
  );

  // 4) BUG-16: Simulate Page 1 c03->c04 invalidated in DB while pre-page context matches cache -> cache hit MUST restore c03->c04 to verified with 0 AI calls!
  const p1c03Before = relEvents.find((e) => e.pageIndex === 1 && e.speakerId === 'c03');
  await putRelationEvent({ ...p1c03Before, status: 'invalidated', effective: false, needsReview: true });
  const callsBeforeCacheHit = apiCalls;
  const j1Cache = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_1',
    seriesId: 's/bug15',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 1,
    direction: 'ltr',
    forceRetranslate: false,
    imageBase64: imgP1
  });
  const j1Done = await waitFor(() => events.find((e) => e.jobId === j1Cache.jobId && e.status === 'done'));
  assert.equal(j1Done.fromCache, true, 'BUG-16: Page 1 must hit translation cache');
  assert.equal(apiCalls, callsBeforeCacheHit, 'BUG-16: Cache hit MUST trigger 0 AI calls');

  const eventsAfterCache = await listRelationEventsForSeries('s/bug15');
  const restoredP1C03 = eventsAfterCache.find((e) => e.pageIndex === 1 && e.speakerId === 'c03');
  assert.equal(restoredP1C03?.status, 'verified', 'BUG-16: Cache hit MUST restore invalidated relation event of that page to verified');
  assert.equal(restoredP1C03?.effective, true);

  // 5) BUG-15b: Add a downstream c01->c02 event on Page 2, then change Page 0 c01->c02 -> MUST invalidate Page 2 c01->c02 while keeping Page 1 c03->c04 verified!
  await putRelationEvent(
    createRelationEvent({
      seriesId: 's/bug15',
      chapterOrder: 1,
      pageIndex: 2,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'anh',
      other: 'em'
    })
  );
  scenarioPhase = 'changed_p0';
  const j0Change = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_0',
    seriesId: 's/bug15',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    forceRetranslate: true,
    imageBase64: imgP0
  });
  await waitFor(() => events.find((e) => e.jobId === j0Change.jobId && e.status === 'done'));

  relEvents = await listRelationEventsForSeries('s/bug15');
  const p2c01 = relEvents.find((e) => e.pageIndex === 2 && e.speakerId === 'c01');
  const p1c03 = relEvents.find((e) => e.pageIndex === 1 && e.speakerId === 'c03');
  assert.equal(p2c01?.status, 'invalidated', 'BUG-15b: Changed pair c01->c02 MUST invalidate downstream c01->c02');
  assert.equal(p1c03?.status, 'verified', 'BUG-15b: Unrelated pair c03->c04 MUST remain verified!');
});

test('BUG-21: Retranslating a page with shifted bubbleOrder (2 -> 9) replaces old event without leaking future relation or breaking Page 1', async () => {
  let apiCalls = 0;

  setupEnv({
    fetchImpl: async () => {
      apiCalls++;
      if (apiCalls === 1) {
        // Page 0 initial: confession/anh-em starts at bubble 2
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              type: 'speech',
              original: 'B1',
              translation: 'Tôi nghĩ vậy.',
              speakerId: 'c01',
              listenerId: 'c02',
              bubble_box: [80, 60, 180, 300],
              text_box: [95, 75, 165, 285]
            },
            {
              order: 2,
              type: 'speech',
              original: 'B2',
              translation: 'Anh yêu em.',
              speakerId: 'c01',
              listenerId: 'c02',
              bubble_box: [220, 60, 320, 300],
              text_box: [235, 75, 305, 285]
            }
          ],
          memory_update: {
            scene_summary: 'Xác nhận tình cảm sớm ở câu 2.',
            characters: [
              { id: 'c01', name: 'An', aliases: [] },
              { id: 'c02', name: 'Bình', aliases: [] }
            ],
            relationships: [
              {
                speakerId: 'c01',
                listenerId: 'c02',
                self: 'anh',
                other: 'em',
                relationship: 'người yêu',
                evidence: { bubbleOrder: 2 }
              }
            ]
          }
        });
      }
      if (apiCalls === 2) {
        // Page 1 unrelated pair c03 -> c04
        return makeGeminiResponse({
          bubbles: [
            {
              order: 1,
              type: 'speech',
              original: 'P1',
              translation: 'Tôi hiểu bạn rồi.',
              speakerId: 'c03',
              listenerId: 'c04',
              bubble_box: [80, 60, 200, 300],
              text_box: [95, 75, 185, 285]
            }
          ],
          memory_update: {
            scene_summary: 'C03 và C04 nói chuyện.',
            characters: [
              { id: 'c03', name: 'Cường', aliases: [] },
              { id: 'c04', name: 'Dũng', aliases: [] }
            ],
            relationships: [
              {
                speakerId: 'c03',
                listenerId: 'c04',
                self: 'tôi',
                other: 'bạn',
                relationship: 'bạn bè',
                evidence: { bubbleOrder: 1 }
              }
            ]
          }
        });
      }
      // Page 0 retranslated: OCR fixed reading order -> confession/anh-em shifts to bubble 9!
      const earlyBubbles = [];
      for (let i = 1; i <= 8; i++) {
        earlyBubbles.push({
          order: i,
          type: 'speech',
          original: `E${i}`,
          translation: 'Tôi vẫn chưa chắc.',
          speakerId: 'c01',
          listenerId: 'c02',
          bubble_box: [40 + i * 55, 60, 85 + i * 55, 300],
          text_box: [45 + i * 55, 75, 80 + i * 55, 285]
        });
      }
      earlyBubbles.push({
        order: 9,
        type: 'speech',
        original: 'E9',
        translation: 'Anh thích em thật lòng đấy!',
        speakerId: 'c01',
        listenerId: 'c02',
        bubble_box: [560, 60, 660, 300],
        text_box: [575, 75, 645, 285]
      });
      return makeGeminiResponse({
        bubbles: earlyBubbles,
        memory_update: {
          scene_summary: 'Xác nhận tình cảm muộn ở câu 9.',
          characters: [
            { id: 'c01', name: 'An', aliases: [] },
            { id: 'c02', name: 'Bình', aliases: [] }
          ],
          relationships: [
            {
              speakerId: 'c01',
              listenerId: 'c02',
              self: 'anh',
              other: 'em',
              relationship: 'người yêu',
              evidence: { bubbleOrder: 9 }
            }
          ]
        }
      });
    }
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      defaultSettings({
        routingMode: 'manual',
        quality: 'fast',
        pipelineFlags: {
          enableLocalDetector: false,
          enableMissingTextRecovery: false,
          enableEnhancedMask: true,
          enableTimelineMemory: true
        }
      }),
    onJobEvent: (ev) => events.push(ev),
    detectorClient: { detectSlice: async () => ({ ok: false, regions: [] }) }
  });

  const imgP0 = bytesToBase64(makeMockImageBytes(400, 600, 31));
  const imgP1 = bytesToBase64(makeMockImageBytes(400, 600, 42));

  const j0 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_0',
    seriesId: 's/bug21',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    imageBase64: imgP0
  });
  await waitFor(() => events.find((e) => e.jobId === j0.jobId && e.status === 'done'));

  const j1 = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_1',
    seriesId: 's/bug21',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 1,
    direction: 'ltr',
    imageBase64: imgP1
  });
  await waitFor(() => events.find((e) => e.jobId === j1.jobId && e.status === 'done'));

  const j0Re = await queue.enqueue({
    tabId: 1,
    documentId: 'd1',
    pageKey: 'p_0',
    seriesId: 's/bug21',
    chapterId: 'ch-1',
    chapterNumber: 1,
    pageIndex: 0,
    direction: 'ltr',
    forceRetranslate: true,
    imageBase64: imgP0
  });
  await waitFor(() => events.find((e) => e.jobId === j0Re.jobId && e.status === 'done'));

  const allEvents = await listRelationEventsForSeries('s/bug21');
  const p0VerifiedOrders = allEvents
    .filter((e) => e.pageIndex === 0 && e.status === 'verified' && e.effective !== false)
    .map((e) => e.bubbleOrder);
  assert.deepEqual(p0VerifiedOrders, [9], 'BUG-21: Old bubbleOrder 2 MUST be replaced by bubbleOrder 9');

  const p1C03 = allEvents.find((e) => e.pageIndex === 1 && e.speakerId === 'c03');
  assert.equal(p1C03?.status, 'verified', 'BUG-21: Pure bubbleOrder shift on Page 0 MUST keep Page 1 c03->c04 verified');

  const mem = await getSeriesMemory('s/bug21');
  const beforeBubble5 = resolveBeforeBubbleTimelineState({
    seriesMemory: mem,
    events: allEvents,
    chapterOrder: 1,
    pageIndex: 0,
    bubbleOrder: 5
  });
  assert.equal(
    beforeBubble5.relationships.some((r) => r.speakerId === 'c01' && r.self === 'anh'),
    false,
    'BUG-21: anh/em shifted to bubble 9 MUST NOT leak before bubble 5'
  );
  const beforeBubble10 = resolveBeforeBubbleTimelineState({
    seriesMemory: mem,
    events: allEvents,
    chapterOrder: 1,
    pageIndex: 0,
    bubbleOrder: 10
  });
  assert.equal(
    beforeBubble10.relationships.some((r) => r.speakerId === 'c01' && r.self === 'anh'),
    true,
    'BUG-21: anh/em MUST be active after bubble 9'
  );
});
