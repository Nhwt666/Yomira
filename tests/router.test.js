import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMockIndexedDB,
  createMockCanvasGlobals,
  createMockChrome,
  makeMockImageBytes,
  bytesToBase64
} from './helpers/mock-env.js';
import { resetDBConnection, getCachedTranslation } from '../src/background/cache-db.js';
import { TranslationJobQueue } from '../src/background/job-queue.js';
import { invokeProvider, mapGuestGatewayError, GUEST_MAX_IMAGE_BYTES, getKeepAliveState } from '../src/background/ai-client.js';
import { classifyApiError } from '../src/core/rate-limiter.js';
import {
  buildCacheKey,
  sha256Hex,
  hashPrePageContext,
  createEmptySeriesMemory
} from '../src/core/context-memory.js';
import { PROMPT_VERSION, PIPELINE_VERSION } from '../src/core/prompt-builder.js';
import {
  normalizeCatalog,
  getOfflineCatalog,
  getRoutingCatalog,
  resetCatalogCache,
  DEFAULT_GUEST_GATEWAY_URL
} from '../src/core/model-catalog.js';
import {
  TIER_SCORE,
  resolveLaneForProvider,
  resolveAllowedLanes,
  selectModelForChapter,
  selectFallbackModel,
  recordModelHealth,
  modelKeyOf
} from '../src/core/model-router.js';

const CLIENT_ID = '550e8400-e29b-41d4-a716-446655440000';
const VERIFIED = '2026-12-18T10:00:00.000Z';

function model(id, tier, extra = {}) {
  const t = typeof tier === 'string' ? { ja: tier, ko: tier, zh: tier, en: tier } : tier;
  return {
    id,
    lane: 'guest_free',
    provider: 'guest_free',
    tier: t,
    autoEligible: true,
    supportsVision: true,
    supportsJsonSchema: true,
    maxImageWidth: 1280,
    verifiedAt: VERIFIED,
    status: 'active',
    ...extra
  };
}

function catalogOf(models, extra = {}) {
  return normalizeCatalog({ catalogVersion: 't', models, defaultModel: null, ...extra });
}

// Migrated (Phase 4) settings on the guest lane
function guestSettings(overrides = {}) {
  return {
    configVersion: 1,
    localOnly: false,
    routingMode: 'auto',
    activeLane: 'guest_free',
    permittedLanes: ['guest_free'],
    consentedLanes: { guest_free: true, openrouter_oauth: false, byok: false, local_ai: false },
    allowProviderFallback: false,
    guestGatewayUrl: DEFAULT_GUEST_GATEWAY_URL,
    guestClientId: CLIENT_ID,
    activeProvider: 'gemini',
    apiKeys: { gemini: 'test-gemini-key', openrouter: '', custom: '' },
    models: { gemini: 'gemini-3.5-flash-lite', openrouter: '', custom: 'gemma4' },
    customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    quality: 'fast',
    maxImageWidth: 1280,
    jpegQuality: 0.82,
    rpmLimit: 0,
    tpmLimit: 0,
    rpdLimit: 0,
    chapterRequestBudget: 60,
    timeoutMs: 25_000,
    ...overrides
  };
}

// Pre-migration settings of an existing BYOK user
function legacySettings(overrides = {}) {
  return {
    configVersion: 1,
    consentAccepted: true,
    localOnly: false,
    allowProviderFallback: false,
    activeProvider: 'gemini',
    fallbackProvider: '',
    apiKeys: { gemini: 'k-gem', openrouter: 'k-or', custom: '' },
    models: { gemini: 'gemini-3.5-flash-lite', openrouter: 'google/gemma-4-31b-it:free', custom: 'gemma4' },
    customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    timeoutMs: 25_000,
    ...overrides
  };
}

const PAYLOAD = JSON.stringify({
  bubbles: [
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
      translation: 'Chào buổi sáng'
    }
  ],
  memory_update: { scene_summary: 'Gặp nhau.', characters: [], relationships: [] }
});

function gatewayOk(body, modelId) {
  return new Response(
    JSON.stringify({
      ok: true,
      requestId: body.requestId,
      provider: 'guest_free',
      model: modelId,
      rawText: PAYLOAD,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, derivedNeurons: 10 },
      latencyMs: 5,
      quota: { clientDailyUsed: 1, clientDailyLimit: 25 }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

function gatewayError(status, code, { retryAfterSec = null, headers = {} } = {}) {
  return new Response(
    JSON.stringify({
      ok: false,
      requestId: 'req_x',
      error: { code, message: `msg ${code}`, retryable: false, retryAfterSec, details: {} },
      quota: { clientDailyUsed: 25, clientDailyLimit: 25, clientDailyRemaining: 0 }
    }),
    { status, headers: { 'content-type': 'application/json', ...headers } }
  );
}

function geminiOk(translation = 'Bản dịch Gemini') {
  const p = JSON.parse(PAYLOAD);
  p.bubbles[0].translation = translation;
  return new Response(
    JSON.stringify({
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(p) }] } }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
    }),
    { status: 200 }
  );
}

function setupGlobals(fetchImpl) {
  resetDBConnection();
  const { MockOffscreenCanvas, mockCreateImageBitmap } = createMockCanvasGlobals();
  globalThis.indexedDB = createMockIndexedDB();
  globalThis.chrome = createMockChrome();
  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.createImageBitmap = mockCreateImageBitmap;
  globalThis.fetch = fetchImpl;
}

async function waitFor(predicate, label, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await predicate();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function enqueueReq(seed, extra = {}) {
  return {
    tabId: 1,
    documentId: 'd1',
    pageKey: `p${seed}`,
    seriesId: 's/router',
    chapterId: 'ch-1',
    pageIndex: seed,
    direction: 'rtl',
    imageBase64: bytesToBase64(makeMockImageBytes(800, 1200, seed)),
    ...extra
  };
}

// =============================================================================
// Lane resolution, catalog gate
// =============================================================================

test('Router: provider -> lane table resolves custom by endpoint at runtime', () => {
  assert.equal(resolveLaneForProvider('guest_free'), 'guest_free');
  assert.equal(resolveLaneForProvider('openrouter_oauth'), 'openrouter_oauth');
  assert.equal(resolveLaneForProvider('gemini'), 'byok');
  assert.equal(resolveLaneForProvider('openrouter'), 'byok');
  assert.equal(resolveLaneForProvider('custom', 'http://127.0.0.1:11434/v1/chat/completions'), 'local_ai');
  assert.equal(resolveLaneForProvider('custom', 'http://localhost:1234/v1/chat/completions'), 'local_ai');
  assert.equal(resolveLaneForProvider('custom', 'http://[::1]:8080/v1/chat/completions'), 'local_ai');
  assert.equal(resolveLaneForProvider('custom', 'https://api.example.com/v1/chat/completions'), 'byok');
  assert.equal(resolveLaneForProvider('nope'), null);
  assert.deepEqual(TIER_SCORE, { S: 5, A: 4, B: 3, C: 2, D: 1 });
});

test('Catalog: verification gate forces autoEligible=false; invalid entries dropped; offline all unverified', () => {
  const cat = catalogOf([
    model('@cf/a', 'S'),
    model('@cf/unverified', 'S', { verifiedAt: null }),
    model('@cf/novision', 'S', { supportsVision: false }),
    model('@cf/retired', 'S', { status: 'deprecated' }),
    model('@cf/badtier', { ja: 'Z' }),
    { id: '', lane: 'guest_free', provider: 'guest_free' },
    { id: 'x', lane: 'moon', provider: 'guest_free' }
  ], { defaultModel: '@cf/unverified' });
  const byId = Object.fromEntries(cat.models.map((m) => [m.id, m]));
  assert.equal(cat.models.length, 5);
  assert.equal(byId['@cf/a'].autoEligible, true);
  assert.equal(byId['@cf/unverified'].autoEligible, false);
  assert.equal(byId['@cf/novision'].autoEligible, false);
  assert.equal(byId['@cf/retired'].autoEligible, false);
  assert.deepEqual(byId['@cf/badtier'].tier, { ja: 'D', ko: 'D', zh: 'D', en: 'D' });
  assert.equal(cat.defaultModel, null, 'unverified defaultModel is never accepted');
  assert.equal(normalizeCatalog({ nope: 1 }), null);

  const offline = getOfflineCatalog();
  assert.ok(offline.models.length >= 4);
  assert.ok(offline.models.every((m) => m.autoEligible === false && m.verifiedAt === null));
  assert.equal(offline.models.find((m) => m.id === '@cf/google/gemma-3-12b-it').status, 'deprecated');
});

test('Catalog: fetches /v1/models only with guest consent and never in localOnly; caches; falls back offline', async () => {
  resetCatalogCache();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return new Response(JSON.stringify({ catalogVersion: 'live', models: [model('@cf/a', 'A')] }), { status: 200 });
  };
  await getRoutingCatalog(legacySettings(), { fetchImpl });
  await getRoutingCatalog(guestSettings({ localOnly: true }), { fetchImpl });
  assert.equal(calls.length, 0, 'no network without guest consent or in localOnly');

  const live = await getRoutingCatalog(guestSettings(), { fetchImpl, now: 1000 });
  assert.equal(live.catalogVersion, 'live');
  assert.equal(calls[0].url, `${DEFAULT_GUEST_GATEWAY_URL}/v1/models`);
  assert.equal(calls[0].opts.redirect, 'error');
  await getRoutingCatalog(guestSettings(), { fetchImpl, now: 2000 });
  assert.equal(calls.length, 1, 'served from TTL cache');

  resetCatalogCache();
  const offline = await getRoutingCatalog(guestSettings(), {
    fetchImpl: async () => {
      throw new Error('net down');
    }
  });
  assert.equal(offline.catalogVersion, 'offline');
  resetCatalogCache();
});

// =============================================================================
// selectModelForChapter
// =============================================================================

test('Router: localOnly is absolute — cloud lanes blocked, only consented loopback local_ai served', () => {
  const cat = catalogOf([model('@cf/a', 'S')]);
  const blocked = selectModelForChapter({ catalog: cat, settings: guestSettings({ localOnly: true }) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'LOCAL_ONLY_BLOCKED');

  const legacyGemini = selectModelForChapter({ catalog: cat, settings: legacySettings({ localOnly: true }) });
  assert.equal(legacyGemini.code, 'LOCAL_ONLY_BLOCKED', 'never silently re-routes a cloud user to another provider');

  const remoteCustom = selectModelForChapter({
    catalog: cat,
    settings: guestSettings({
      localOnly: true,
      activeLane: 'local_ai',
      consentedLanes: { local_ai: true },
      customEndpoint: 'https://api.example.com/v1/chat/completions'
    })
  });
  assert.equal(remoteCustom.code, 'LOCAL_ONLY_BLOCKED');

  const local = selectModelForChapter({
    catalog: cat,
    settings: guestSettings({ localOnly: true, activeLane: 'local_ai', consentedLanes: { local_ai: true }, allowProviderFallback: true, permittedLanes: ['local_ai', 'guest_free'] })
  });
  assert.equal(local.ok, true);
  assert.equal(local.lane, 'local_ai');
  assert.equal(local.provider, 'custom');
  assert.equal(local.providerConfig.endpoint, 'http://127.0.0.1:11434/v1/chat/completions');
  assert.deepEqual(
    resolveAllowedLanes(guestSettings({ localOnly: true, activeLane: 'local_ai', consentedLanes: { local_ai: true, guest_free: true }, allowProviderFallback: true, permittedLanes: ['guest_free'] })),
    ['local_ai']
  );
});

test('Router: per-lane consent required; manual mode returns exact config (legacy BYOK untouched)', () => {
  const cat = catalogOf([model('@cf/a', 'S')]);
  const noConsent = selectModelForChapter({
    catalog: cat,
    settings: guestSettings({ consentedLanes: { guest_free: false } })
  });
  assert.equal(noConsent.code, 'CONSENT_REQUIRED');
  assert.equal(selectModelForChapter({ catalog: cat, settings: legacySettings({ consentAccepted: false }) }).code, 'CONSENT_REQUIRED');

  const legacy = selectModelForChapter({ catalog: cat, settings: legacySettings() });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.source, 'manual');
  assert.equal(legacy.lane, 'byok');
  assert.equal(legacy.provider, 'gemini');
  assert.equal(legacy.model, 'gemini-3.5-flash-lite');
  assert.equal(legacy.providerConfig.apiKey, 'k-gem');

  const manualGuest = selectModelForChapter({
    catalog: cat,
    settings: guestSettings({ routingMode: 'manual', models: { guest_free: '@cf/chosen' } })
  });
  assert.equal(manualGuest.model, '@cf/chosen', 'manual never auto-substitutes');
  assert.equal(manualGuest.pin, null);
});

test('Router: S/A/B/C/D ranking per language with deterministic tie-breaks; unverified/disabled never auto', () => {
  const cat = catalogOf([
    model('@cf/ja-star', { ja: 'S', ko: 'D', zh: 'D', en: 'D' }),
    model('@cf/allround', { ja: 'A', ko: 'A', zh: 'A', en: 'A' }),
    model('@cf/unverified-S', 'S', { verifiedAt: null, autoEligible: true }),
    model('@cf/disabled-S', 'S', { status: 'disabled' })
  ]);
  const pick = (language) => selectModelForChapter({ catalog: cat, settings: guestSettings(), language }).model;
  assert.equal(pick('ja'), '@cf/ja-star');
  assert.equal(pick('ko'), '@cf/allround');
  assert.equal(pick('auto'), '@cf/allround', 'auto averages ja/ko/zh/en');

  const ties = catalogOf([
    model('@cf/b', 'A', { supportsJsonSchema: false }),
    model('@cf/c', 'A', { verifiedAt: '2026-12-01T00:00:00.000Z' }),
    model('@cf/d', 'A')
  ]);
  assert.equal(selectModelForChapter({ catalog: ties, settings: guestSettings(), language: 'ja' }).model, '@cf/d');
  const lexical = catalogOf([model('@cf/z', 'B'), model('@cf/m', 'B')]);
  assert.equal(selectModelForChapter({ catalog: lexical, settings: guestSettings() }).model, '@cf/m');

  const degradedOnly = catalogOf([model('@cf/deg', 'S', { status: 'degraded' })]);
  assert.equal(degradedOnly.models[0].autoEligible, false, 'degraded is not autoEligible per §2.2 gate');

  // No verified guest model -> active lane still served by Worker default (model omitted), never another lane
  const none = selectModelForChapter({ catalog: getOfflineCatalog(), settings: guestSettings() });
  assert.equal(none.ok, true);
  assert.equal(none.lane, 'guest_free');
  assert.equal(none.model, '');
  assert.equal(none.source, 'lane_default');
});

test('Router: chapter pin keeps the same model; dropped on configVersion change, exclusion, or open breaker', () => {
  const cat = catalogOf([model('@cf/best', 'S'), model('@cf/second', 'A')]);
  const settings = guestSettings();
  const first = selectModelForChapter({ catalog: cat, settings, language: 'ja' });
  assert.equal(first.model, '@cf/best');
  assert.deepEqual(
    { lane: first.pin.lane, provider: first.pin.provider, modelId: first.pin.modelId, configVersion: first.pin.configVersion },
    { lane: 'guest_free', provider: 'guest_free', modelId: '@cf/best', configVersion: 1 }
  );

  const secondPin = { ...first.pin, modelId: '@cf/second' };
  assert.equal(selectModelForChapter({ catalog: cat, settings, chapterPin: secondPin }).source, 'pin');
  assert.equal(selectModelForChapter({ catalog: cat, settings, chapterPin: secondPin }).model, '@cf/second');

  assert.equal(
    selectModelForChapter({ catalog: cat, settings: guestSettings({ configVersion: 2 }), chapterPin: secondPin }).model,
    '@cf/best'
  );
  const secondKey = modelKeyOf({ lane: 'guest_free', provider: 'guest_free', model: '@cf/second' });
  assert.equal(
    selectModelForChapter({ catalog: cat, settings, chapterPin: secondPin, excludeModelKeys: [secondKey] }).model,
    '@cf/best'
  );
  const health = new Map();
  recordModelHealth(health, secondKey, { ok: false, errorCode: 'UNSUPPORTED_MODEL', now: 1000 });
  assert.equal(
    selectModelForChapter({ catalog: cat, settings, chapterPin: secondPin, healthMap: health, now: 2000 }).model,
    '@cf/best'
  );
});

test('Router: allowProviderFallback=false never crosses lanes even when a better lane exists', () => {
  const cat = catalogOf([model('@cf/a', 'S')]);
  const base = {
    activeLane: 'byok',
    permittedLanes: ['byok', 'guest_free'],
    consentedLanes: { byok: true, guest_free: true },
    apiKeys: { gemini: '' }
  };
  const blocked = selectModelForChapter({ catalog: cat, settings: guestSettings(base) });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'NO_ELIGIBLE_MODEL');
  assert.deepEqual(resolveAllowedLanes(guestSettings(base)), ['byok']);

  // With allowProviderFallback=true and guest_free permitted+consented, unauthenticated active lane falls over cleanly
  const crossed = selectModelForChapter({
    catalog: cat,
    settings: guestSettings({ ...base, allowProviderFallback: true })
  });
  assert.equal(crossed.ok, true);
  assert.equal(crossed.lane, 'guest_free');
  assert.equal(crossed.model, '@cf/a');
});

// =============================================================================
// selectFallbackModel + circuit breaker
// =============================================================================

test('Fallback: same-lane rotation only for model-specific errors in auto mode', () => {
  const cat = catalogOf([model('@cf/a', 'S'), model('@cf/b', 'A')]);
  const settings = guestSettings();
  const failed = selectModelForChapter({ catalog: cat, settings });
  const rot = selectFallbackModel({ catalog: cat, settings, failedCandidate: failed, errorCode: 'UNSUPPORTED_MODEL' });
  assert.equal(rot.ok, true);
  assert.equal(rot.model, '@cf/b');
  assert.equal(rot.source, 'fallback_model');

  for (const code of ['QUOTA_EXCEEDED', 'DAILY_BUDGET_CAP', 'HTTP_401', 'HTTP_403', 'INVALID_TOKEN']) {
    const r = selectFallbackModel({ catalog: cat, settings, failedCandidate: failed, errorCode: code });
    assert.equal(r.ok, false, `${code} must not rotate within the same pool`);
  }
  const manual = selectFallbackModel({
    catalog: cat,
    settings: guestSettings({ routingMode: 'manual' }),
    failedCandidate: failed,
    errorCode: 'UNSUPPORTED_MODEL'
  });
  assert.equal(manual.ok, false, 'manual mode never substitutes models');
});

test('Fallback: cross-lane only with allowProviderFallback + permitted + consented + credentials, never cloud in localOnly', () => {
  const cat = catalogOf([model('@cf/a', 'S')]);
  const base = {
    allowProviderFallback: true,
    permittedLanes: ['guest_free', 'byok'],
    consentedLanes: { guest_free: true, byok: true }
  };
  const failed = selectModelForChapter({ catalog: cat, settings: guestSettings(base) });

  const ok = selectFallbackModel({ catalog: cat, settings: guestSettings(base), failedCandidate: failed, errorCode: 'DAILY_BUDGET_CAP' });
  assert.equal(ok.ok, true);
  assert.equal(ok.lane, 'byok');
  assert.equal(ok.provider, 'gemini');

  const variants = {
    fallbackOff: { ...base, allowProviderFallback: false },
    notPermitted: { ...base, permittedLanes: ['guest_free'] },
    notConsented: { ...base, consentedLanes: { guest_free: true, byok: false } },
    noKey: { ...base, apiKeys: { gemini: '', openrouter: '' } },
    localOnly: { ...base, localOnly: true }
  };
  for (const [name, v] of Object.entries(variants)) {
    const r = selectFallbackModel({ catalog: cat, settings: guestSettings(v), failedCandidate: failed, errorCode: 'DAILY_BUDGET_CAP' });
    assert.equal(r.ok, false, `${name} must block cross-lane fallback`);
  }
});

test('Fallback: upgraded BYOK users are never switched to guest_free; legacy fallbackProvider still honored', () => {
  const cat = catalogOf([model('@cf/a', 'S')]);
  const failedGemini = selectModelForChapter({ catalog: cat, settings: legacySettings({ allowProviderFallback: true }) });
  const noGuest = selectFallbackModel({
    catalog: cat,
    settings: legacySettings({ allowProviderFallback: true }),
    failedCandidate: failedGemini,
    errorCode: 'DAILY_QUOTA'
  });
  assert.equal(noGuest.ok, false);

  const legacyFb = selectFallbackModel({
    catalog: cat,
    settings: legacySettings({ allowProviderFallback: true, fallbackProvider: 'openrouter' }),
    failedCandidate: failedGemini,
    errorCode: 'DAILY_QUOTA'
  });
  assert.equal(legacyFb.ok, true);
  assert.equal(legacyFb.provider, 'openrouter');
  assert.equal(legacyFb.lane, 'byok');

  const localOnlyFb = selectFallbackModel({
    catalog: cat,
    settings: legacySettings({ localOnly: true, activeProvider: 'custom', allowProviderFallback: true, fallbackProvider: 'openrouter' }),
    failedCandidate: { lane: 'local_ai', provider: 'custom', model: 'gemma4' },
    errorCode: 'HTTP_503'
  });
  assert.equal(localOnlyFb.ok, false);
});

test('Circuit breaker: model-specific failures open it; lane-level errors never count against a model', () => {
  const h = new Map();
  recordModelHealth(h, 'k', { ok: false, errorCode: 'QUOTA_EXCEEDED', now: 0 });
  assert.equal(h.get('k').failures, 0);
  recordModelHealth(h, 'k', { ok: false, errorCode: 'HTTP_502', now: 0 });
  recordModelHealth(h, 'k', { ok: false, errorCode: 'HTTP_502', now: 0 });
  assert.equal(h.get('k').cooldownUntil, 0);
  recordModelHealth(h, 'k', { ok: false, errorCode: 'HTTP_502', now: 0 });
  assert.ok(h.get('k').cooldownUntil > 0);
  recordModelHealth(h, 'k', { ok: true, now: 1 });
  assert.equal(h.get('k').cooldownUntil, 0);
  assert.equal(h.get('k').consecutiveFailures, 0);
});

// =============================================================================
// Guest Gateway adapter (ai-client.js)
// =============================================================================

test('Guest adapter: exact contract request (headers, body, no data: prefix) and response mapping', async () => {
  let captured;
  globalThis.fetch = async (url, opts) => {
    captured = { url, opts, body: JSON.parse(opts.body) };
    return gatewayOk(captured.body, '@cf/a');
  };
  const res = await invokeProvider({
    providerConfig: { provider: 'guest_free', lane: 'guest_free', endpoint: DEFAULT_GUEST_GATEWAY_URL, clientId: CLIENT_ID, model: '@cf/a', timeoutMs: 65_000 },
    systemInstruction: 'sys',
    userText: 'user',
    imageBase64: '/9j/AAAA',
    requestMeta: { requestId: 'req_job1_s0_a0', languageHint: 'ja', direction: 'rtl', stylePreset: 'bogus' }
  });
  assert.equal(captured.url, `${DEFAULT_GUEST_GATEWAY_URL}/v1/translate`);
  assert.equal(captured.opts.method, 'POST');
  assert.equal(captured.opts.redirect, 'error');
  assert.equal(captured.opts.headers['Content-Type'], 'application/json');
  assert.equal(captured.opts.headers['X-ComicLens-Client-Id'], CLIENT_ID);
  assert.equal(captured.opts.headers['X-ComicLens-Request-Id'], 'req_job1_s0_a0');
  assert.equal(captured.opts.headers.Authorization, undefined);
  assert.deepEqual(captured.body, {
    requestId: 'req_job1_s0_a0',
    schemaType: 'full',
    languageHint: 'ja',
    direction: 'rtl',
    stylePreset: 'auto',
    systemInstruction: 'sys',
    userText: 'user',
    imageBase64: '/9j/AAAA',
    mimeType: 'image/jpeg',
    model: '@cf/a'
  });
  assert.equal(res.provider, 'guest_free');
  assert.equal(res.model, '@cf/a');
  assert.equal(res.rawText, PAYLOAD);
  assert.deepEqual(res.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150 });

  // Missing/invalid requestId -> generated valid id; empty model omitted (Worker picks default)
  await invokeProvider({
    providerConfig: { provider: 'guest_free', endpoint: DEFAULT_GUEST_GATEWAY_URL, clientId: CLIENT_ID, model: '' },
    systemInstruction: 's',
    userText: 'u',
    requestMeta: { requestId: 'bad id!' }
  });
  assert.match(captured.body.requestId, /^[a-zA-Z0-9_-]{8,64}$/);
  assert.equal('model' in captured.body, false);
  assert.equal(captured.body.imageBase64, null);
});

test('Guest adapter: blocks localOnly, HTTP gateway, bad clientId and >1.5 MiB images without any network call', async () => {
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response('{}');
  };
  const cfg = { provider: 'guest_free', endpoint: DEFAULT_GUEST_GATEWAY_URL, clientId: CLIENT_ID, model: '' };
  const call = (over = {}, extra = {}) =>
    invokeProvider({ providerConfig: { ...cfg, ...over }, systemInstruction: 's', userText: 'u', ...extra });

  await assert.rejects(call({}, { localOnly: true }), (e) => e.code === 'LOCAL_ONLY_BLOCKED');
  await assert.rejects(call({ endpoint: 'http://comiclens.example.com' }), (e) => e.code === 'INSECURE_HTTP');
  await assert.rejects(call({ clientId: 'not-a-uuid' }), (e) => e.code === 'INVALID_CLIENT_ID' && e.status === 401);
  await assert.rejects(
    call({}, { imageBase64: '/9j/' + 'A'.repeat(2_097_152) }),
    (e) => e.code === 'PAYLOAD_TOO_LARGE' && e.status === 413
  );
  assert.equal(calls, 0);
});

test('Guest adapter: gateway error codes map into classifyApiError per contract matrix', async () => {
  const cfg = { provider: 'guest_free', endpoint: DEFAULT_GUEST_GATEWAY_URL, clientId: CLIENT_ID, model: '@cf/a' };
  const classify = async (response) => {
    globalThis.fetch = async () => response;
    const err = await invokeProvider({ providerConfig: cfg, systemInstruction: 's', userText: 'u' }).then(
      () => assert.fail('expected rejection'),
      (e) => e
    );
    return {
      err,
      c: classifyApiError({ status: err.status, retryAfterHeader: err.retryAfterHeader, bodyText: err.bodyText, attempt: 0, rng: () => 0 })
    };
  };

  let { err, c } = await classify(gatewayError(429, 'QUOTA_EXCEEDED', { retryAfterSec: 14400 }));
  assert.equal(err.code, 'QUOTA_EXCEEDED');
  assert.equal(err.gatewayMessage, 'msg QUOTA_EXCEEDED');
  assert.equal(c.kind, 'daily_quota');
  assert.equal(c.retryable, false);
  assert.equal(c.pauseQueue, true);

  ({ c } = await classify(gatewayError(429, 'DAILY_BUDGET_CAP')));
  assert.equal(c.kind, 'daily_quota');

  // quota envelope contains "clientDaily*" keys — must NOT be misread as daily quota
  ({ c } = await classify(gatewayError(429, 'RPM_LIMIT_EXCEEDED', { headers: { 'Retry-After': '7' } })));
  assert.equal(c.kind, 'rate_limit');
  assert.equal(c.retryable, true);
  assert.equal(c.delayMs, 7000);

  ({ c } = await classify(gatewayError(409, 'DUPLICATE_IN_FLIGHT')));
  assert.equal(c.retryable, true);
  assert.equal(c.delayMs, 3000);

  for (const code of ['MODEL_OUTPUT_INVALID', 'TRUNCATED_OUTPUT']) {
    ({ c } = await classify(gatewayError(422, code)));
    assert.equal(c.retryable, true, code);
  }
  for (const [status, code] of [[502, 'UPSTREAM_AI_ERROR'], [503, 'SERVICE_UNAVAILABLE'], [504, 'UPSTREAM_TIMEOUT']]) {
    ({ c } = await classify(gatewayError(status, code)));
    assert.equal(c.retryable, true, code);
  }
  for (const [status, code] of [[400, 'UNSUPPORTED_MODEL'], [400, 'INVALID_REQUEST'], [401, 'INVALID_TOKEN'], [403, 'CLIENT_BLOCKED'], [413, 'PAYLOAD_TOO_LARGE']]) {
    ({ err, c } = await classify(gatewayError(status, code)));
    assert.equal(c.retryable, false, code);
    assert.equal(err.code, code);
  }
  // Non-JSON 5xx body still classified by HTTP status
  assert.equal(mapGuestGatewayError(502, null).code, 'HTTP_502');
});

// =============================================================================
// Job queue integration (router + adapter + cache key)
// =============================================================================

test('Queue: guest_free auto lane routes to top-ranked verified model, records actual provider/model in cache key', async () => {
  const bodies = [];
  setupGlobals(async (url, opts) => {
    assert.ok(String(url).startsWith(`${DEFAULT_GUEST_GATEWAY_URL}/v1/translate`), `unexpected URL ${url}`);
    const body = JSON.parse(opts.body);
    bodies.push({ body, headers: opts.headers });
    return gatewayOk(body, body.model);
  });
  const cat = catalogOf([model('@cf/a', 'B'), model('@cf/b', { ja: 'S', ko: 'C', zh: 'C', en: 'C' }, { maxImageWidth: 1024 })]);
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings({ sourceLanguage: 'ja' }),
    getCatalog: async () => cat,
    onJobEvent: (e) => events.push(e)
  });
  const j = await queue.enqueue(enqueueReq(1));
  const done = await waitFor(() => events.find((e) => e.jobId === j.jobId && (e.status === 'done' || e.status === 'failed')), 'guest done');
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.provider, 'guest_free');
  assert.equal(done.result.model, '@cf/b');
  assert.equal(done.result.bubbles[0].translation, 'Chào buổi sáng');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.model, '@cf/b');
  assert.equal(bodies[0].body.languageHint, 'ja');
  assert.equal(bodies[0].body.direction, 'rtl');
  assert.equal(bodies[0].headers['X-ComicLens-Client-Id'], CLIENT_ID);
  assert.match(bodies[0].body.requestId, /^[a-zA-Z0-9_-]{8,64}$/);
  assert.equal(bodies[0].body.requestId, bodies[0].headers['X-ComicLens-Request-Id']);
  assert.equal(queue.chapterPins.get('s/router::ch-1').modelId, '@cf/b');
});

test('Queue: UNSUPPORTED_MODEL rotates to the next verified guest model and re-pins the chapter', async () => {
  const models = [];
  setupGlobals(async (url, opts) => {
    const body = JSON.parse(opts.body);
    models.push(body.model);
    if (body.model === '@cf/a') return gatewayError(400, 'UNSUPPORTED_MODEL');
    return gatewayOk(body, body.model);
  });
  const cat = catalogOf([model('@cf/a', 'S'), model('@cf/b', 'A')]);
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings(),
    getCatalog: async () => cat,
    onJobEvent: (e) => events.push(e)
  });
  const j = await queue.enqueue(enqueueReq(2));
  const done = await waitFor(() => events.find((e) => e.jobId === j.jobId && (e.status === 'done' || e.status === 'failed')), 'rotation done');
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(models, ['@cf/a', '@cf/b']);
  assert.equal(done.result.model, '@cf/b');
  assert.equal(queue.chapterPins.get('s/router::ch-1').modelId, '@cf/b');
  assert.ok(queue.healthMap.get('guest_free|guest_free|@cf/a').cooldownUntil > Date.now());
});

test('Queue: guest QUOTA_EXCEEDED pauses (no retry, no cross-lane send) when fallback is off', async () => {
  const urls = [];
  setupGlobals(async (url) => {
    urls.push(String(url));
    if (String(url).includes('workers.dev')) return gatewayError(429, 'QUOTA_EXCEEDED', { retryAfterSec: 3600 });
    throw new Error(`must not call ${url}`);
  });
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings({ permittedLanes: ['guest_free', 'byok'], consentedLanes: { guest_free: true, byok: true } }),
    getCatalog: async () => catalogOf([model('@cf/a', 'S'), model('@cf/b', 'A')]),
    onJobEvent: (e) => events.push(e)
  });
  await queue.enqueue(enqueueReq(3));
  const status = await waitFor(() => events.find((e) => e.type === 'QUEUE_STATUS' && e.paused), 'queue paused');
  assert.equal(status.reason, 'msg QUOTA_EXCEEDED');
  assert.equal(urls.length, 1, 'exactly one gateway call: no retry, no model rotation, no other lane');
});

test('Queue: guest DAILY_BUDGET_CAP falls back to permitted+consented BYOK lane only when allowProviderFallback', async () => {
  const urls = [];
  setupGlobals(async (url) => {
    urls.push(String(url));
    if (String(url).includes('workers.dev')) return gatewayError(429, 'DAILY_BUDGET_CAP');
    if (String(url).includes('generativelanguage.googleapis.com')) return geminiOk();
    throw new Error(`must not call ${url}`);
  });
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () =>
      guestSettings({ allowProviderFallback: true, permittedLanes: ['guest_free', 'byok'], consentedLanes: { guest_free: true, byok: true } }),
    getCatalog: async () => catalogOf([model('@cf/a', 'S')]),
    onJobEvent: (e) => events.push(e)
  });
  const j = await queue.enqueue(enqueueReq(4));
  const done = await waitFor(() => events.find((e) => e.jobId === j.jobId && (e.status === 'done' || e.status === 'failed')), 'cross-lane done');
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.provider, 'gemini');
  assert.equal(done.result.bubbles[0].translation, 'Bản dịch Gemini');
  assert.equal(urls.filter((u) => u.includes('workers.dev')).length, 1);
});

test('Queue: missing lane consent fails the job before any network call', async () => {
  let calls = 0;
  setupGlobals(async () => {
    calls++;
    return new Response('{}');
  });
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings({ consentedLanes: { guest_free: false } }),
    getCatalog: async () => catalogOf([model('@cf/a', 'S')]),
    onJobEvent: (e) => events.push(e)
  });
  const j = await queue.enqueue(enqueueReq(5));
  const failed = await waitFor(() => events.find((e) => e.jobId === j.jobId && e.status === 'failed'), 'consent failure');
  assert.equal(failed.errorCode, 'CONSENT_REQUIRED');
  assert.equal(calls, 0);
});

// =============================================================================
// Review #38 regression tests
// =============================================================================

test('Catalog regression (#38.1): never leaks cached remote catalog under localOnly, unconsented, or mismatched gatewayUrl', async () => {
  resetCatalogCache();
  const live = await getRoutingCatalog(guestSettings(), {
    fetchImpl: async () =>
      new Response(JSON.stringify({ catalogVersion: 'live-1', models: [model('@cf/a', 'A')] }), { status: 200 }),
    now: 1000
  });
  assert.equal(live.catalogVersion, 'live-1');

  // localOnly=true or guest consent revoked -> MUST return offline defaults, never cached remote catalog
  assert.equal((await getRoutingCatalog(guestSettings({ localOnly: true }), { now: 2000 })).catalogVersion, 'offline');
  assert.equal(
    (await getRoutingCatalog(guestSettings({ consentedLanes: { guest_free: false } }), { now: 2000 })).catalogVersion,
    'offline'
  );

  // Different gatewayUrl failing fetch -> MUST NOT fall back to previous gatewayUrl's cached catalog
  const other = await getRoutingCatalog(
    guestSettings({ guestGatewayUrl: 'https://other-gateway.example.com' }),
    {
      fetchImpl: async () => {
        throw new Error('down');
      },
      now: 2000
    }
  );
  assert.equal(other.catalogVersion, 'offline');
  resetCatalogCache();
});

test('Queue regression (#38.2): guest_free lane_default (empty requested model) records served response.model in finalCacheKey', async () => {
  const imgBytes = makeMockImageBytes(800, 1200, 6);
  setupGlobals(async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal('model' in body, false, 'offline catalog omits model so Worker picks defaultModel');
    return gatewayOk(body, '@cf/google/gemma-4-26b-a4b-it');
  });
  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings(),
    getCatalog: async () => getOfflineCatalog(),
    onJobEvent: (e) => events.push(e)
  });
  const j = await queue.enqueue({ ...enqueueReq(6), pageIndex: 0, imageBase64: bytesToBase64(imgBytes) });
  const done = await waitFor(() => events.find((e) => e.jobId === j.jobId && (e.status === 'done' || e.status === 'failed')), 'served model cache key');
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.result.model, '@cf/google/gemma-4-26b-a4b-it');

  const preHash = await hashPrePageContext(
    { sceneSummary: '', recentLines: [], missingContext: false },
    createEmptySeriesMemory('s/router')
  );
  const baseParams = {
    imageHash: await sha256Hex(imgBytes),
    seriesId: 's/router',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: preHash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    provider: 'guest_free',
    quality: 'fast'
  };
  const expectedKey = await buildCacheKey({ ...baseParams, model: '@cf/google/gemma-4-26b-a4b-it' });
  const emptyModelKey = await buildCacheKey({ ...baseParams, model: '' });
  assert.equal(done.result.cacheKey, expectedKey);
  assert.ok(await getCachedTranslation(expectedKey));
  assert.equal(await getCachedTranslation(emptyModelKey), null, 'empty model key must never be written');
});

test('Router regression (#38.3): localOnly resolveAllowedLanes rejects remote customEndpoint; excluded/tripped guest models never bypass via empty model', () => {
  assert.deepEqual(
    resolveAllowedLanes(
      guestSettings({
        localOnly: true,
        activeLane: 'local_ai',
        consentedLanes: { local_ai: true },
        customEndpoint: 'https://remote.example.com/v1/chat/completions'
      })
    ),
    []
  );
  assert.deepEqual(
    resolveAllowedLanes(
      guestSettings({
        localOnly: true,
        activeLane: 'local_ai',
        consentedLanes: { local_ai: true },
        customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions'
      })
    ),
    ['local_ai']
  );

  // Catalog has a verified guest model, defaultModel is null, and that model is excluded OR tripped -> MUST fail, not emit model:''
  const cat = catalogOf([model('@cf/only', 'B')], { defaultModel: null });
  const key = modelKeyOf({ lane: 'guest_free', provider: 'guest_free', model: '@cf/only' });

  const excludedRes = selectModelForChapter({
    catalog: cat,
    settings: guestSettings(),
    excludeModelKeys: [key]
  });
  assert.equal(excludedRes.ok, false);
  assert.equal(excludedRes.code, 'NO_ELIGIBLE_MODEL');

  const health = new Map();
  recordModelHealth(health, key, { ok: false, errorCode: 'UNSUPPORTED_MODEL', now: 1000 });
  const trippedRes = selectModelForChapter({
    catalog: cat,
    settings: guestSettings(),
    healthMap: health,
    now: 2000
  });
  assert.equal(trippedRes.ok, false);
  assert.equal(trippedRes.code, 'NO_ELIGIBLE_MODEL');
});

// =============================================================================
// Phase 5 calibration sync (#46): 512 KiB guest cap, 1024px width cap, quality step-down
// =============================================================================

test('Guest 512 KiB sync (#46): ai-client enforces 524,288-byte cap and tighter catalog maxImageBytes', async () => {
  assert.equal(GUEST_MAX_IMAGE_BYTES, 524_288);
  let calls = 0;
  globalThis.fetch = async (_url, opts) => {
    calls++;
    return gatewayOk(JSON.parse(opts.body), '@cf/a');
  };
  const cfg = { provider: 'guest_free', endpoint: DEFAULT_GUEST_GATEWAY_URL, clientId: CLIENT_ID, model: '@cf/a' };
  const makeJpegB64 = (byteLen) => {
    const buf = new Uint8Array(byteLen);
    buf[0] = 0xff;
    buf[1] = 0xd8;
    buf[2] = 0xff;
    return bytesToBase64(buf);
  };

  // 512 KiB + 1 byte -> rejected with 413, 0 fetch calls (even if requestMeta asks for 1.5 MiB)
  await assert.rejects(
    invokeProvider({
      providerConfig: cfg,
      systemInstruction: 's',
      userText: 'u',
      imageBase64: makeJpegB64(524_289),
      requestMeta: { maxImageBytes: 1_572_864 }
    }),
    (e) => e.code === 'PAYLOAD_TOO_LARGE' && e.status === 413
  );
  assert.equal(calls, 0);

  // Tighter catalog maxImageBytes (64 KiB) is honored
  await assert.rejects(
    invokeProvider({
      providerConfig: cfg,
      systemInstruction: 's',
      userText: 'u',
      imageBase64: makeJpegB64(70_000),
      requestMeta: { maxImageBytes: 65_536 }
    }),
    (e) => e.code === 'PAYLOAD_TOO_LARGE' && e.status === 413
  );
  assert.equal(calls, 0);

  // Exact 512 KiB -> allowed
  const ok = await invokeProvider({
    providerConfig: cfg,
    systemInstruction: 's',
    userText: 'u',
    imageBase64: makeJpegB64(524_288)
  });
  assert.equal(ok.provider, 'guest_free');
  assert.equal(calls, 1);
});

test('Guest 512 KiB sync (#46): job-queue caps guest maxWidth to 1024 and steps down JPEG quality (0.72 -> 0.58) before rejecting', async () => {
  const recordedWidths = [];
  const recordedQualities = [];
  let gatewayCalls = 0;
  let lastSentBytes = 0;

  const makeSizedMockJpeg = (width, height, totalBytes) => {
    const base = makeMockImageBytes(width, height, 7);
    const out = new Uint8Array(Math.max(base.length, totalBytes));
    out.set(base);
    return out;
  };

  const installOversizedCanvas = ({ fitAtQuality }) => {
    const BaseCanvas = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = class extends BaseCanvas {
      constructor(w, h) {
        super(w, h);
        recordedWidths.push(w);
      }
      async convertToBlob(opts = {}) {
        const q = Number(opts.quality ?? 0.82);
        recordedQualities.push(q);
        // Simulate oversized initial 0.82 (>512 KiB), still large at 0.72, fitting at fitAtQuality
        const size = q <= fitAtQuality ? 200_000 : 600_000;
        return new Blob([makeSizedMockJpeg(this.width, this.height, size)], { type: 'image/jpeg' });
      }
    };
  };

  // Case 1: 1600px image on guest_free -> width clamped to 1024, initial 0.82 > 512 KiB -> steps 0.72 -> 0.58 -> succeeds!
  setupGlobals(async (_url, opts) => {
    gatewayCalls++;
    const body = JSON.parse(opts.body);
    lastSentBytes = Math.floor((body.imageBase64.length * 3) / 4);
    return gatewayOk(body, body.model);
  });
  installOversizedCanvas({ fitAtQuality: 0.6 });

  const events1 = [];
  const queue1 = new TranslationJobQueue({
    getSettings: async () => guestSettings({ maxImageWidth: 1600, jpegQuality: 0.82 }),
    getCatalog: async () => catalogOf([model('@cf/g4', 'B', { maxImageWidth: 1280 })]),
    onJobEvent: (e) => events1.push(e)
  });
  const j1 = await queue1.enqueue({
    ...enqueueReq(11),
    pageIndex: 0,
    imageBase64: bytesToBase64(makeMockImageBytes(1600, 2000, 11))
  });
  const done1 = await waitFor(() => events1.find((e) => e.jobId === j1.jobId && (e.status === 'done' || e.status === 'failed')), 'guest step-down ok');
  assert.equal(done1.status, 'done', done1.error);
  assert.equal(gatewayCalls, 1);
  assert.ok(lastSentBytes <= 524_288, `expected <= 512 KiB, got ${lastSentBytes}`);
  assert.ok(recordedWidths.every((w) => w <= 1024), `all guest canvases must be <= 1024px, saw ${recordedWidths}`);
  assert.deepEqual(recordedQualities, [0.82, 0.72, 0.58]);

  // Case 2: Even quality 0.58 stays > 512 KiB -> fails cleanly with 0 gateway calls
  recordedQualities.length = 0;
  gatewayCalls = 0;
  setupGlobals(async () => {
    gatewayCalls++;
    return new Response('{}', { status: 200 });
  });
  installOversizedCanvas({ fitAtQuality: 0.1 });

  const events2 = [];
  const queue2 = new TranslationJobQueue({
    getSettings: async () => guestSettings({ maxImageWidth: 1600, jpegQuality: 0.82 }),
    getCatalog: async () => catalogOf([model('@cf/g4', 'B', { maxImageWidth: 1024 })]),
    onJobEvent: (e) => events2.push(e)
  });
  const j2 = await queue2.enqueue({
    ...enqueueReq(12),
    pageIndex: 0,
    imageBase64: bytesToBase64(makeMockImageBytes(1200, 1500, 12))
  });
  const fail2 = await waitFor(() => events2.find((e) => e.jobId === j2.jobId && e.status === 'failed'), 'guest oversize fail');
  assert.equal(fail2.status, 'failed');
  assert.equal(gatewayCalls, 0, 'oversized slice after step-down must never hit network');
  assert.deepEqual(recordedQualities, [0.82, 0.72, 0.58]);
});

test('MV3 SW keep-alive starts during slow AI fetch and clears immediately on resolve or abort', async () => {
  let stateDuringFetch = null;
  setupGlobals(async (_url, opts) => {
    stateDuringFetch = getKeepAliveState();
    await new Promise((r) => setTimeout(r, 25));
    return gatewayOk(JSON.parse(opts.body), '@cf/google/gemma-4-26b-a4b-it');
  });
  assert.deepEqual(getKeepAliveState(), { activeFetchCount: 0, timerActive: false });
  await invokeProvider({
    providerConfig: {
      provider: 'guest_free',
      endpoint: DEFAULT_GUEST_GATEWAY_URL,
      clientId: '11111111-1111-4111-8111-111111111111',
      model: '@cf/google/gemma-4-26b-a4b-it',
      timeoutMs: 10_000
    },
    systemInstruction: 'sys',
    userText: 'user',
    imageBase64: bytesToBase64(makeMockImageBytes(200, 200, 1)),
    schemaType: 'full'
  });
  assert.deepEqual(stateDuringFetch, { activeFetchCount: 1, timerActive: true });
  assert.deepEqual(getKeepAliveState(), { activeFetchCount: 0, timerActive: false });
});

test('Guest Auto rotates Gemma 4 (Tier B) -> Qwen 3.8 (Tier C) on failure and forwards dynamic quota on JOB_UPDATE', async () => {
  const seenModels = [];
  const sampleQuota = {
    clientDailyUsed: 2,
    clientDailyLimit: 18,
    clientDailyRemaining: 16,
    globalBudgetAvailable: true,
    globalBudgetPercentUsed: 76,
    quotaMode: 'conserve',
    prefetchRecommended: false
  };
  setupGlobals(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    seenModels.push(body.model);
    if (body.model === '@cf/google/gemma-4-26b-a4b-it') {
      return gatewayError(400, 'UNSUPPORTED_MODEL');
    }
    const okRes = gatewayOk(body, body.model);
    const json = await okRes.json();
    json.quota = sampleQuota;
    return new Response(JSON.stringify(json), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const events = [];
  const queue = new TranslationJobQueue({
    getSettings: async () => guestSettings(),
    getCatalog: async () =>
      catalogOf([
        model('@cf/google/gemma-4-26b-a4b-it', 'B', { maxImageWidth: 896 }),
        model('@cf/qwen/qwen3.8-27b', 'C', { maxImageWidth: 896 })
      ]),
    onJobEvent: (e) => events.push(e)
  });

  const j = await queue.enqueue({ ...enqueueReq(13), pageIndex: 0 });
  const done = await waitFor(() => events.find((e) => e.jobId === j.jobId && e.status === 'done'), 'qwen fallback done');
  assert.deepEqual(seenModels, ['@cf/google/gemma-4-26b-a4b-it', '@cf/qwen/qwen3.8-27b']);
  assert.equal(done.result.model, '@cf/qwen/qwen3.8-27b');
  assert.deepEqual(done.quota, sampleQuota);
});



