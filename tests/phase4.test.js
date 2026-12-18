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
import { resetDBConnection } from '../src/background/cache-db.js';
import {
  generateCodeVerifier,
  computeCodeChallenge,
  buildAuthorizeUrl,
  extractAuthCode,
  exchangeCodeForKey,
  OPENROUTER_KEY_EXCHANGE_URL
} from '../src/background/oauth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GUEST_ORIGIN = 'https://comiclens-guest-gateway.nhutlmao251.workers.dev/*';
const OR_ORIGIN = 'https://openrouter.ai/*';
const OR_KEY = 'sk-or-v1-PHASE4-SECRET-OAUTH-KEY-0123456789';
const BYOK_KEY = 'AIza-PHASE4-SECRET-BYOK-KEY';

let importCounter = 0;

function legacySettings(overrides = {}) {
  // Pre-Phase-4 stored shape (no lane fields) -> exercises the upgrade migration
  return {
    configVersion: 1,
    consentAccepted: true,
    localOnly: false,
    allowProviderFallback: false,
    activeProvider: 'gemini',
    fallbackProvider: '',
    apiKeys: { gemini: BYOK_KEY, openrouter: '', custom: '' },
    models: { gemini: 'gemini-3.5-flash-lite', openrouter: 'google/gemma-4-31b-it:free', custom: 'gemma4' },
    customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    quality: 'fast',
    ...overrides
  };
}

async function bootSW({ storage, grantedOrigins = [], fetchImpl, identity } = {}) {
  resetDBConnection();
  const { MockOffscreenCanvas, mockCreateImageBitmap } = createMockCanvasGlobals();
  const chromeMock = createMockChrome({
    initialStorage: storage === undefined ? {} : { comiclens_settings: storage },
    grantedOrigins: ['https://generativelanguage.googleapis.com/*', ...grantedOrigins]
  });
  if (identity) chromeMock.identity = identity;
  globalThis.indexedDB = createMockIndexedDB();
  globalThis.chrome = chromeMock;
  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.createImageBitmap = mockCreateImageBitmap;
  globalThis.fetch = fetchImpl || (async () => new Response('unexpected network call', { status: 599 }));
  importCounter++;
  await import(`../src/background/service-worker.js?p4=${importCounter}`);
  const popup = (msg) => chromeMock._dispatchMessage(msg, { id: chromeMock.runtime.id });
  const content = (msg, tabId = 1) =>
    chromeMock._dispatchMessage(msg, {
      tab: { id: tabId, windowId: 10, url: 'https://reader.example.com/manga/p4/chapter-1/' },
      url: 'https://reader.example.com/manga/p4/chapter-1/',
      frameId: 0,
      documentId: `doc_${tabId}`
    });
  const stored = () => chromeMock._storage.get('comiclens_settings');
  return { chromeMock, popup, content, stored };
}

function makeIdentity({ redirect, throwError } = {}) {
  const calls = [];
  return {
    calls,
    getRedirectURL: (p = '') => `https://comiclens-test-ext-id.chromiumapp.org/${p}`,
    async launchWebAuthFlow(details) {
      calls.push(details);
      if (throwError) throw new Error(throwError);
      return typeof redirect === 'function' ? redirect(details) : redirect;
    }
  };
}

// =============================================================================
// 1. Settings migration (contract §4.2)
// =============================================================================

test('Phase 4 migration: existing installs keep their lane, never auto-enable guest_free, legacy consent maps only to that lane', async () => {
  const cases = [
    [legacySettings(), 'byok'],
    [legacySettings({ activeProvider: 'openrouter' }), 'byok'],
    [legacySettings({ activeProvider: 'custom', customEndpoint: 'https://my-proxy.example.com/v1/chat/completions' }), 'byok'],
    [legacySettings({ activeProvider: 'custom', customEndpoint: 'http://localhost:1234/v1/chat/completions' }), 'local_ai'],
    [legacySettings({ activeProvider: 'custom', localOnly: true }), 'local_ai']
  ];
  for (const [raw, lane] of cases) {
    const { popup, stored } = await bootSW({ storage: raw });
    const state = await popup({ type: 'POPUP_GET_STATE' });
    assert.equal(state.ok, true);
    assert.equal(state.settings.activeLane, lane, `${raw.activeProvider} -> ${lane}`);
    assert.equal(state.settings.routingMode, 'manual');
    assert.deepEqual(state.settings.permittedLanes, [lane]);
    assert.deepEqual(state.settings.consentedLanes, {
      guest_free: false,
      openrouter_oauth: false,
      byok: lane === 'byok',
      local_ai: lane === 'local_ai'
    });
    assert.equal(stored().activeLane, lane, 'migration is persisted');
  }

  // Legacy user who never consented -> no lane consented
  const { popup } = await bootSW({ storage: legacySettings({ consentAccepted: false }) });
  const s = (await popup({ type: 'POPUP_GET_STATE' })).settings;
  assert.equal(Object.values(s.consentedLanes).some(Boolean), false);
});

test('Phase 4 migration: fresh install defaults to guest_free lane with zero consent and a stable persisted guestClientId', async () => {
  const { popup, stored } = await bootSW({ storage: undefined });
  const s1 = (await popup({ type: 'POPUP_GET_STATE' })).settings;
  assert.equal(s1.activeLane, 'guest_free');
  assert.equal(s1.routingMode, 'auto');
  assert.deepEqual(s1.permittedLanes, []);
  assert.equal(Object.values(s1.consentedLanes).some(Boolean), false);
  assert.match(s1.guestClientId, /^[0-9a-f-]{36}$/);
  const s2 = (await popup({ type: 'POPUP_GET_STATE' })).settings;
  assert.equal(s2.guestClientId, s1.guestClientId);
  assert.equal(stored().guestClientId, s1.guestClientId);
});

// =============================================================================
// 2. PKCE primitives (contract §5.2)
// =============================================================================

test('Phase 4 PKCE: S256 challenge matches RFC 7636 vector, verifier is 43-char base64url, callback validation rejects bad redirects', async () => {
  assert.equal(
    await computeCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'),
    'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  );
  const v1 = generateCodeVerifier();
  const v2 = generateCodeVerifier();
  assert.match(v1, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(v1, v2);

  const cb = 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback';
  const authUrl = new URL(buildAuthorizeUrl({ callbackUrl: cb, codeChallenge: 'abc' }));
  assert.equal(authUrl.origin + authUrl.pathname, 'https://openrouter.ai/auth');
  assert.equal(authUrl.searchParams.get('callback_url'), cb);
  assert.equal(authUrl.searchParams.get('code_challenge'), 'abc');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');

  assert.equal(extractAuthCode(`${cb}?code=xyz`, cb), 'xyz');
  const codeOf = (fn) => {
    try {
      fn();
    } catch (err) {
      return err.code;
    }
    return 'NO_THROW';
  };
  assert.equal(codeOf(() => extractAuthCode('https://evil.example.com/openrouter-callback?code=x', cb)), 'OAUTH_ORIGIN_MISMATCH');
  assert.equal(codeOf(() => extractAuthCode('https://comiclens-test-ext-id.chromiumapp.org/other?code=x', cb)), 'OAUTH_ORIGIN_MISMATCH');
  assert.equal(codeOf(() => extractAuthCode('not a url', cb)), 'OAUTH_ORIGIN_MISMATCH');
  assert.equal(codeOf(() => extractAuthCode(`${cb}?error=access_denied`, cb)), 'OAUTH_NO_CODE');
  assert.equal(codeOf(() => extractAuthCode(`${cb}?code=%20%20`, cb)), 'OAUTH_NO_CODE');

  // Exchange rejects short/missing keys and HTTP errors
  const bad = async (resp) => {
    try {
      await exchangeCodeForKey({ code: 'c', codeVerifier: 'v', fetchImpl: async () => resp });
    } catch (err) {
      return err.code;
    }
    return 'NO_THROW';
  };
  assert.equal(await bad(new Response('{}', { status: 403 })), 'OAUTH_EXCHANGE_FAILED');
  assert.equal(await bad(new Response(JSON.stringify({ key: 'short' }), { status: 200 })), 'OAUTH_EXCHANGE_FAILED');
  assert.equal(await bad(new Response('not json', { status: 200 })), 'OAUTH_EXCHANGE_FAILED');
});

// =============================================================================
// 3. OAuth flow through the service worker (contract §5.3–5.6)
// =============================================================================

test('Phase 4 OAuth: connect stores key only in TRUSTED storage, never leaks it to popup/content/broadcasts, then disconnect wipes it', async () => {
  let exchangeBody = null;
  let authorizeUrl = null;
  const identity = makeIdentity({
    redirect: (details) => {
      authorizeUrl = new URL(details.url);
      return 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback?code=auth_code_123';
    }
  });
  const { popup, content, stored, chromeMock } = await bootSW({
    storage: legacySettings(),
    grantedOrigins: [OR_ORIGIN],
    identity,
    fetchImpl: async (url, opts) => {
      assert.equal(String(url), OPENROUTER_KEY_EXCHANGE_URL);
      assert.equal(opts.method, 'POST');
      assert.equal(opts.redirect, 'error');
      assert.equal(opts.headers.Authorization, undefined);
      exchangeBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ key: OR_KEY, user_id: 'user_42' }), { status: 200 });
    }
  });

  const res = await popup({ type: 'POPUP_OPENROUTER_OAUTH_START', localOnly: false });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.userId, 'user_42');
  assert.equal(identity.calls[0].interactive, true);
  assert.equal(exchangeBody.code, 'auth_code_123');
  assert.equal(exchangeBody.code_challenge_method, 'S256');
  // The verifier sent at exchange must hash to the challenge sent at authorize
  assert.equal(await computeCodeChallenge(exchangeBody.code_verifier), authorizeUrl.searchParams.get('code_challenge'));

  const s = stored();
  assert.equal(s.openrouterOAuth.apiKey, OR_KEY);
  assert.equal(s.activeLane, 'openrouter_oauth');
  assert.equal(s.consentedLanes.openrouter_oauth, true);
  assert.equal(s.consentedLanes.guest_free, false);
  assert.ok(s.permittedLanes.includes('openrouter_oauth'));

  // No surface outside storage may carry the OAuth key
  const statusRes = await popup({ type: 'POPUP_OPENROUTER_OAUTH_STATUS' });
  const stateRes = await popup({ type: 'POPUP_GET_STATE' });
  const initRes = await content({ type: 'GET_INIT_STATE' });
  assert.equal(statusRes.connected, true);
  assert.equal(initRes.settings.hasActiveCredential, true);
  assert.equal(initRes.settings.openrouterConnected, true);
  const broadcasts = chromeMock._sentTabMessages.filter((m) => m.payload.type === 'SETTINGS_UPDATED');
  assert.ok(broadcasts.length > 0);
  for (const payload of [statusRes, stateRes, initRes, ...broadcasts.map((b) => b.payload)]) {
    assert.equal(JSON.stringify(payload).includes(OR_KEY), false, 'OAuth key leaked');
  }
  for (const payload of [initRes, ...broadcasts.map((b) => b.payload)]) {
    assert.equal(JSON.stringify(payload).includes(BYOK_KEY), false, 'BYOK key leaked to content');
    assert.equal(JSON.stringify(payload).includes(s.guestClientId), false, 'guestClientId leaked to content');
  }

  // Disconnect wipes the key and falls back to the BYOK lane the user already had a key for
  const disc = await popup({ type: 'POPUP_OPENROUTER_OAUTH_DISCONNECT' });
  assert.equal(disc.ok, true);
  assert.equal(disc.revokeDashboardUrl, 'https://openrouter.ai/settings/keys');
  const after = stored();
  assert.equal(after.openrouterOAuth.apiKey, '');
  assert.equal(after.openrouterOAuth.connected, false);
  assert.equal(after.consentedLanes.openrouter_oauth, false);
  assert.equal(after.permittedLanes.includes('openrouter_oauth'), false);
  assert.equal(after.activeLane, 'byok');
  assert.equal(after.configVersion > s.configVersion, true, 'key removal bumps configVersion so stale jobs are cancelled');

  // Disconnect when no BYOK key exists & guest_free was never opted in: must NOT grant guest_free consent/permission!
  {
    const id2 = makeIdentity({ redirect: 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback?code=c2' });
    const sw2 = await bootSW({
      storage: undefined,
      grantedOrigins: [OR_ORIGIN],
      identity: id2,
      fetchImpl: async () => new Response(JSON.stringify({ key: OR_KEY, user_id: 'u_fresh' }), { status: 200 })
    });
    assert.equal((await sw2.popup({ type: 'POPUP_OPENROUTER_OAUTH_START' })).ok, true);
    assert.equal((await sw2.popup({ type: 'POPUP_OPENROUTER_OAUTH_DISCONNECT' })).ok, true);
    const st2 = sw2.stored();
    assert.equal(st2.openrouterOAuth.apiKey, '');
    assert.equal(st2.activeLane, 'guest_free');
    assert.equal(st2.consentedLanes.guest_free, false, 'disconnect must never auto-consent guest_free');
    assert.equal(st2.permittedLanes.includes('guest_free'), false, 'disconnect must never auto-permit guest_free');
  }

  // Review #37 (3): Disconnect under localOnly=true with non-custom activeProvider still prunes & broadcasts SETTINGS_UPDATED,
  // and disconnect NEVER silently adds another lane to permittedLanes!
  {
    const id3 = makeIdentity({ redirect: 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback?code=c3' });
    const sw3 = await bootSW({
      storage: {
        ...legacySettings({ activeProvider: 'gemini', localOnly: true, customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions' }),
        activeLane: 'openrouter_oauth',
        permittedLanes: ['openrouter_oauth'],
        consentedLanes: { guest_free: false, openrouter_oauth: true, byok: false, local_ai: false },
        openrouterOAuth: { connected: true, apiKey: OR_KEY, userId: 'u_loc', connectedAt: 123 }
      },
      grantedOrigins: [OR_ORIGIN],
      identity: id3
    });
    const d3 = await sw3.popup({ type: 'POPUP_OPENROUTER_OAUTH_DISCONNECT' });
    assert.equal(d3.ok, true);
    const st3 = sw3.stored();
    assert.equal(st3.openrouterOAuth.apiKey, '');
    assert.equal(st3.openrouterOAuth.connected, false);
    assert.equal(st3.activeLane, 'local_ai');
    assert.equal(st3.activeProvider, 'custom');
    assert.deepEqual(st3.permittedLanes, [], 'disconnect must not silently add local_ai to permittedLanes');
    const bc = sw3.chromeMock._sentTabMessages.find((m) => m.payload.type === 'SETTINGS_UPDATED');
    assert.ok(bc, 'SETTINGS_UPDATED must be broadcast on disconnect even from localOnly+non-custom state');
    assert.equal(bc.payload.settings.openrouterConnected, false);
  }
});

test('Phase 4 OAuth: cancel, bad redirect, missing code, exchange failure, missing permission, localOnly and concurrent flows never store a key', async () => {
  const cb = 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback';
  const cases = [
    ['OAUTH_CANCELLED', { identity: makeIdentity({ throwError: 'The user did not approve access.' }) }],
    ['OAUTH_CANCELLED', { identity: makeIdentity({ redirect: undefined }) }],
    ['OAUTH_ORIGIN_MISMATCH', { identity: makeIdentity({ redirect: 'https://evil.example.com/openrouter-callback?code=x' }) }],
    ['OAUTH_NO_CODE', { identity: makeIdentity({ redirect: `${cb}?error=access_denied` }) }],
    [
      'OAUTH_EXCHANGE_FAILED',
      {
        identity: makeIdentity({ redirect: `${cb}?code=x` }),
        fetchImpl: async () => new Response('{"error":"invalid code"}', { status: 400 })
      }
    ],
    ['OAUTH_PERMISSION_REQUIRED', { identity: makeIdentity({ redirect: `${cb}?code=x` }), grantedOrigins: [] }],
    ['OAUTH_LOCAL_ONLY_BLOCKED', { identity: makeIdentity({ redirect: `${cb}?code=x` }), msgLocalOnly: true }],
    [
      'OAUTH_LOCAL_ONLY_BLOCKED',
      {
        identity: makeIdentity({ redirect: `${cb}?code=x` }),
        storage: legacySettings({ activeProvider: 'custom', localOnly: true })
      }
    ]
  ];
  for (const [expectedCode, opts] of cases) {
    const { popup, stored } = await bootSW({
      storage: opts.storage || legacySettings(),
      grantedOrigins: opts.grantedOrigins ?? [OR_ORIGIN],
      identity: opts.identity,
      fetchImpl: opts.fetchImpl
    });
    const res = await popup({ type: 'POPUP_OPENROUTER_OAUTH_START', localOnly: Boolean(opts.msgLocalOnly) });
    assert.equal(res.ok, false, expectedCode);
    assert.equal(res.code, expectedCode);
    assert.equal(stored().openrouterOAuth?.apiKey || '', '', `${expectedCode} must not store a key`);
    if (expectedCode === 'OAUTH_LOCAL_ONLY_BLOCKED' || expectedCode === 'OAUTH_PERMISSION_REQUIRED') {
      assert.equal(opts.identity.calls.length, 0, `${expectedCode} must not open the auth window`);
    }
  }

  // Concurrent start while a flow is pending -> OAUTH_IN_PROGRESS
  let release;
  const pending = new Promise((r) => (release = r));
  const identity = makeIdentity({ redirect: () => pending });
  const { popup } = await bootSW({
    storage: legacySettings(),
    grantedOrigins: [OR_ORIGIN],
    identity,
    fetchImpl: async () => new Response(JSON.stringify({ key: OR_KEY }), { status: 200 })
  });
  const first = popup({ type: 'POPUP_OPENROUTER_OAUTH_START' });
  await new Promise((r) => setTimeout(r, 10));
  const second = await popup({ type: 'POPUP_OPENROUTER_OAUTH_START' });
  assert.equal(second.code, 'OAUTH_IN_PROGRESS');
  release(`${cb}?code=ok`);
  assert.equal((await first).ok, true);
});

// =============================================================================
// 4. Per-lane consent, guest opt-in and lane validation
// =============================================================================

test('Phase 4 consent: each lane needs its own consent; guest_free needs host permission; popup patches cannot forge consent', async () => {
  const b64 = bytesToBase64(makeMockImageBytes(800, 1200, 401));
  const enqueue = { type: 'ENQUEUE_TRANSLATION', pageKey: 'p0', seriesId: 's/p4', chapterId: 'ch-1', pageIndex: 0, imageBase64: b64 };

  // Fresh install: guest_free lane, nothing consented
  {
    const { popup, content, stored, chromeMock } = await bootSW({ storage: undefined });
    assert.equal((await content(enqueue)).code, 'CONSENT_REQUIRED');
    assert.equal((await content({ type: 'ACCEPT_CONSENT', lane: 'byok' })).code, 'LANE_MISMATCH');
    assert.equal((await content({ type: 'ACCEPT_CONSENT', lane: 'guest_free' })).code, 'GUEST_PERMISSION_REQUIRED');
    assert.equal((await popup({ type: 'POPUP_GUEST_OPT_IN' })).code, 'GUEST_PERMISSION_REQUIRED');

    // Popup patch trying to forge consent / inject an OAuth key is stripped
    const forged = await popup({
      type: 'POPUP_SAVE_SETTINGS',
      patch: {
        consentedLanes: { guest_free: true, byok: true },
        openrouterOAuth: { connected: true, apiKey: OR_KEY },
        guestGatewayUrl: 'https://evil.example.com'
      }
    });
    assert.equal(forged.ok, true);
    assert.equal(stored().consentedLanes.guest_free, false);
    assert.equal(stored().openrouterOAuth.apiKey, '');
    assert.equal(stored().guestGatewayUrl, 'https://comiclens-guest-gateway.nhutlmao251.workers.dev');

    chromeMock._origins.add(GUEST_ORIGIN);
    assert.equal((await popup({ type: 'POPUP_GUEST_OPT_IN', localOnly: true })).code, 'LOCAL_ONLY_BLOCKED');
    const optIn = await popup({ type: 'POPUP_GUEST_OPT_IN' });
    assert.equal(optIn.ok, true);
    assert.equal(stored().consentedLanes.guest_free, true);
    assert.deepEqual(stored().permittedLanes, ['guest_free']);
    assert.equal(stored().consentedLanes.byok, false);
  }

  // Migrated BYOK user switching to Local AI must consent again for local_ai
  {
    const { popup, content, stored } = await bootSW({
      storage: legacySettings(),
      fetchImpl: async () => new Response('{}', { status: 401 }) // non-retryable so no background timer leaks
    });
    const save = await popup({
      type: 'POPUP_SAVE_SETTINGS',
      patch: { activeLane: 'local_ai', activeProvider: 'custom', customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions' }
    });
    assert.equal(save.ok, true, save.error);
    assert.equal(stored().activeLane, 'local_ai');
    assert.equal((await content(enqueue)).code, 'CONSENT_REQUIRED');
    const acc = await content({ type: 'ACCEPT_CONSENT', lane: 'local_ai' });
    assert.equal(acc.ok, true);
    assert.equal(stored().consentedLanes.local_ai, true);
    assert.ok(stored().permittedLanes.includes('local_ai'), 'ACCEPT_CONSENT adds lane to permittedLanes');
    assert.equal(stored().consentedLanes.guest_free, false);
    assert.equal((await content(enqueue)).ok, true);
    await popup({ type: 'POPUP_CLEAR_ALL' });
  }

  // Review #37 (1): Fresh install ACCEPT_CONSENT on guest_free (after host perm granted) adds guest_free to permittedLanes & broadcasts SETTINGS_UPDATED
  {
    const { content, stored, chromeMock } = await bootSW({
      storage: undefined,
      grantedOrigins: [GUEST_ORIGIN]
    });
    const accGuest = await content({ type: 'ACCEPT_CONSENT', lane: 'guest_free' });
    assert.equal(accGuest.ok, true);
    assert.equal(stored().consentedLanes.guest_free, true);
    assert.ok(stored().permittedLanes.includes('guest_free'), 'ACCEPT_CONSENT must add guest_free to permittedLanes');
    const bc = chromeMock._sentTabMessages.find((m) => m.payload.type === 'SETTINGS_UPDATED');
    assert.ok(bc, 'ACCEPT_CONSENT must broadcast SETTINGS_UPDATED to injected tabs');
    assert.equal(bc.payload.settings.consentedLanes.guest_free, true);
  }

  // Lane validation in saveSettings
  {
    const { popup } = await bootSW({ storage: legacySettings() });
    const localWithGemini = await popup({ type: 'POPUP_SAVE_SETTINGS', patch: { activeLane: 'local_ai', activeProvider: 'gemini' } });
    assert.equal(localWithGemini.ok, false);
    assert.match(localWithGemini.error, /Local AI/);
    const oauthNotConnected = await popup({ type: 'POPUP_SAVE_SETTINGS', patch: { activeLane: 'openrouter_oauth' } });
    assert.equal(oauthNotConnected.ok, false);
    assert.match(oauthNotConnected.error, /OpenRouter/);
    const localOnlyGuest = await popup({ type: 'POPUP_SAVE_SETTINGS', patch: { activeLane: 'guest_free', localOnly: true } });
    assert.equal(localOnlyGuest.ok, false);
    assert.match(localOnlyGuest.error, /Chỉ dùng Local/);
    const bogus = await popup({ type: 'POPUP_SAVE_SETTINGS', patch: { activeLane: 'bogus' } });
    assert.equal(bogus.ok, false);
  }
});

// =============================================================================
// 5. Toolbar per-lane consent modal (content scripts in VM)
// =============================================================================

test('Phase 4 toolbar: consent modal names the active lane/model, accepting consents only that lane, then translation proceeds', async () => {
  const lanesStored = {
    ...legacySettings(),
    activeLane: 'byok',
    routingMode: 'manual',
    permittedLanes: ['byok'],
    consentedLanes: { guest_free: false, openrouter_oauth: false, byok: false, local_ai: false },
    guestClientId: '11111111-2222-3333-4444-555555555555'
  };
  let apiCalls = 0;
  const { chromeMock, stored } = await bootSW({
    storage: lanesStored,
    fetchImpl: async () => {
      apiCalls++;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      bubbles: [
                        {
                          order: 1,
                          bubble_box: [100, 100, 300, 400],
                          text_box: [130, 130, 270, 370],
                          type: 'speech',
                          emotion: 'neutral',
                          speakerId: 'unknown',
                          listenerId: 'unknown',
                          confidence: 0.95,
                          original: 'おはよう',
                          translation: 'Chào buổi sáng!'
                        }
                      ],
                      memory_update: { scene_summary: '', characters: [], relationships: [] }
                    })
                  }
                ]
              }
            }
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }
        }),
        { status: 200 }
      );
    }
  });

  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const img = dom.document.createElement('img');
  img.complete = true;
  img.naturalWidth = 800;
  img.naturalHeight = 1200;
  img.currentSrc = 'https://reader.example.com/p4.jpg';
  img.src = img.currentSrc;
  img._rect = { left: 240, top: 0, width: 800, height: 1200, right: 1040, bottom: 1200 };
  dom.document.body.appendChild(img);

  const listeners = [];
  const origSend = chromeMock.tabs.sendMessage.bind(chromeMock.tabs);
  chromeMock.tabs.sendMessage = async (tabId, payload) => {
    await origSend(tabId, payload);
    if (tabId === 1) for (const fn of listeners) fn(payload);
    return { ok: true };
  };
  const sender = {
    tab: { id: 1, windowId: 10, url: 'https://reader.example.com/manga/p4/chapter-1/' },
    url: 'https://reader.example.com/manga/p4/chapter-1/',
    frameId: 0,
    documentId: 'doc_1'
  };
  const sandbox = {
    window: dom.window,
    document: dom.document,
    chrome: {
      runtime: {
        id: chromeMock.runtime.id,
        lastError: null,
        sendMessage: (m, cb) => chromeMock._dispatchMessage(m, sender).then((r) => cb?.(r)),
        onMessage: { addListener: (fn) => listeners.push(fn) }
      }
    },
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: dom.requestAnimationFrame,
    setTimeout,
    clearTimeout,
    console,
    structuredClone,
    URL
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const rel of ['page-scanner.js', 'overlay-renderer.js', 'floating-toolbar.js', 'content-main.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/content', rel), 'utf8'), ctx, { filename: rel });
  }

  const findText = (root, s) => root.textContent?.includes(s) || (root.children || []).some((c) => findText(c, s));
  const findBtn = (root, s) => {
    if (root.tagName === 'BUTTON' && root.textContent?.includes(s)) return root;
    for (const c of root.children || []) {
      const f = findBtn(c, s);
      if (f) return f;
    }
    return null;
  };
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 400; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out: ${label}`);
  };

  const host = await waitFor(
    () => dom.document.documentElement.children.find((c) => c.id === 'comiclens-toolbar-host'),
    'toolbar mounted'
  );
  await waitFor(() => findText(host.shadowRoot, 'Trang 1/1'), 'scan ready');

  findBtn(host.shadowRoot, 'Dịch trang').click();
  await waitFor(() => findText(host.shadowRoot, 'Nhà cung cấp AI đang chọn: gemini · gemini-3.5-flash-lite'), 'lane consent modal');
  assert.equal(apiCalls, 0, 'no AI call before consent');

  findBtn(host.shadowRoot, 'Đồng ý').click();
  await waitFor(() => chromeMock._sentTabMessages.some((m) => m.payload.status === 'done'), 'translation after consent');
  assert.equal(apiCalls, 1);
  assert.equal(stored().consentedLanes.byok, true);
  assert.equal(stored().consentedLanes.guest_free, false);
  assert.equal(stored().consentedLanes.local_ai, false);
});

// =============================================================================
// 6. Popup lane UI
// =============================================================================

test('Phase 4 popup: Free Guest opt-in requests the gateway origin on click; OAuth buttons respect unsaved localOnly; lane save guards', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  try {
    const identity = makeIdentity({ redirect: 'https://comiclens-test-ext-id.chromiumapp.org/openrouter-callback?code=ok' });
    const { chromeMock, stored } = await bootSW({
      storage: legacySettings(),
      identity,
      fetchImpl: async () => new Response(JSON.stringify({ key: OR_KEY, user_id: 'u1' }), { status: 200 })
    });
    const requested = [];
    const origRequest = chromeMock.permissions.request.bind(chromeMock.permissions);
    chromeMock.permissions.request = async ({ origins }) => {
      requested.push(...origins);
      return origRequest({ origins });
    };

    const dom = createMockDOM({ innerWidth: 420, innerHeight: 700 });
    const ids = [
      ['div', 'global-status'], ['section', 'sec-pending-perms'], ['div', 'pending-origins-list'],
      ['select', 'sel-lane'], ['div', 'wrap-guest'], ['button', 'btn-guest-optin'], ['div', 'wrap-oauth'],
      ['p', 'or-status'], ['button', 'btn-or-connect'], ['button', 'btn-or-disconnect'], ['div', 'wrap-byok'],
      ['select', 'sel-routing'], ['select', 'sel-provider'], ['input', 'chk-local-only'], ['label', 'wrap-endpoint'],
      ['input', 'inp-endpoint'], ['input', 'inp-apikey'], ['input', 'inp-model'], ['select', 'sel-model-list'],
      ['button', 'btn-fetch-models'], ['button', 'btn-save'], ['button', 'btn-test-sample'], ['div', 'sample-result'],
      ['button', 'btn-activate'], ['select', 'sel-quality'], ['input', 'inp-chapter-budget'], ['input', 'inp-rpm'],
      ['input', 'inp-rpd'], ['select', 'sel-max-width'], ['input', 'inp-timeout'], ['input', 'chk-fallback'],
      ['select', 'sel-fallback'], ['label', 'wrap-fallback'], ['div', 'metrics-summary'], ['select', 'sel-series-delete'],
      ['button', 'btn-clear-series'], ['button', 'btn-clear-cache'], ['button', 'btn-clear-all']
    ];
    for (const [tag, id] of ids) {
      const el = dom.document.createElement(tag);
      el.id = id;
      dom.document.body.appendChild(el);
    }
    globalThis.window = dom.window;
    globalThis.document = dom.document;
    importCounter++;
    await import(`../src/popup/popup.js?p4popup=${importCounter}`);
    const $ = (id) => dom.document.getElementById(id);
    const waitFor = async (fn, label) => {
      for (let i = 0; i < 400; i++) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out: ${label}`);
    };

    await waitFor(() => $('sel-lane').value === 'byok' && $('sel-routing').value === 'manual', 'popup shows migrated lane');
    assert.equal($('wrap-byok').classList.contains('hidden'), false);

    // Saving guest_free without opt-in is refused client-side
    $('sel-lane').value = 'guest_free';
    $('sel-lane').dispatchEvent({ type: 'change' });
    assert.equal($('wrap-guest').classList.contains('hidden'), false);
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Free Guest'), 'guest save guard');
    assert.equal(stored().activeLane, 'byok');

    // Unsaved localOnly blocks OAuth with zero permission prompts / auth windows
    $('chk-local-only').checked = true;
    $('global-status').textContent = '';
    $('btn-or-connect').click();
    await waitFor(() => $('global-status').textContent.includes('Local'), 'oauth localOnly guard');
    $('global-status').textContent = '';
    $('btn-guest-optin').click();
    await waitFor(() => $('global-status').textContent.includes('Local'), 'guest localOnly guard');
    assert.deepEqual(requested, []);
    assert.equal(identity.calls.length, 0);

    // Guest opt-in requests exactly the gateway origin inside the click
    $('chk-local-only').checked = false;
    $('global-status').textContent = '';
    $('btn-guest-optin').click();
    await waitFor(() => $('global-status').textContent.includes('Đã bật Free Guest'), 'guest opt-in');
    assert.deepEqual(requested, [GUEST_ORIGIN]);
    assert.equal(stored().activeLane, 'guest_free');
    assert.equal(stored().consentedLanes.guest_free, true);

    // Review #37 (2a): On guest_free, #btn-fetch-models & #btn-test-sample MUST block and NEVER call hidden Gemini!
    let hiddenCloudCalls = 0;
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('generativelanguage.googleapis.com')) hiddenCloudCalls++;
      return prevFetch(url, opts);
    };
    const reqBeforeGuestFetch = requested.length;
    $('global-status').textContent = '';
    $('btn-fetch-models').click();
    await waitFor(() => $('global-status').textContent.includes('Free Guest'), 'guest blocks fetch-models');
    $('global-status').textContent = '';
    $('btn-test-sample').click();
    await waitFor(() => $('global-status').textContent.includes('Free Guest'), 'guest blocks test-sample');
    assert.equal(hiddenCloudCalls, 0, 'guest_free must never call hidden Gemini');
    assert.equal(requested.length, reqBeforeGuestFetch);

    // Review #37 (2d): On guest_free, enabling fallbackProvider='openrouter' when hidden sel-provider='openrouter' STILL requests https://openrouter.ai/*
    chromeMock._origins.delete(OR_ORIGIN);
    $('sel-provider').value = 'openrouter';
    $('chk-fallback').checked = true;
    $('sel-fallback').value = 'openrouter';
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Đã lưu cấu hình'), 'guest + openrouter fallback saved');
    assert.equal(requested.at(-1), OR_ORIGIN, 'must request fallback origin even when hidden sel-provider matches');
    $('chk-fallback').checked = false;
    $('sel-fallback').value = '';

    // Review #37 (2b): On local_ai with unchecked localOnly, selecting non-custom provider blocks save/fetch/test with 0 cloud permission prompts!
    chromeMock._origins.delete(OR_ORIGIN);
    const reqBeforeLocalCheck = requested.length;
    $('sel-lane').value = 'local_ai';
    $('sel-lane').dispatchEvent({ type: 'change' });
    $('chk-local-only').checked = false;
    $('sel-provider').value = 'openrouter'; // force invalid selection
    $('global-status').textContent = '';
    $('btn-save').click();
    await waitFor(() => $('global-status').textContent.includes('Local AI'), 'local_ai rejects non-custom save');
    $('global-status').textContent = '';
    $('btn-fetch-models').click();
    await waitFor(() => $('global-status').textContent.includes('Local AI'), 'local_ai rejects non-custom fetch-models');
    $('global-status').textContent = '';
    $('btn-test-sample').click();
    await waitFor(() => $('global-status').textContent.includes('Local AI'), 'local_ai rejects non-custom test-sample');
    assert.equal(requested.length, reqBeforeLocalCheck, 'local_ai must not prompt for openrouter permission');
    $('sel-provider').value = 'custom';

    // OAuth connect requests openrouter origin, then status shows connected without exposing the key
    $('global-status').textContent = '';
    $('btn-or-connect').click();
    await waitFor(() => $('global-status').textContent.includes('Đã kết nối OpenRouter'), 'oauth connect');
    assert.equal(requested.at(-1), OR_ORIGIN);
    await waitFor(() => $('or-status').textContent.includes('Đã kết nối'), 'oauth status rendered');
    assert.equal($('sel-lane').value, 'openrouter_oauth');
    const domContainsText = (node, needle) => {
      if (!node) return false;
      if (String(node.textContent || '').includes(needle) || String(node.value || '').includes(needle)) return true;
      for (const v of Object.values(node.attributes || {})) {
        if (String(v).includes(needle)) return true;
      }
      return (node.children || []).some((c) => domContainsText(c, needle));
    };
    assert.equal(domContainsText(dom.document.body, OR_KEY), false, 'OAuth key must never appear in popup DOM');

    // Review #37 (2c): On openrouter_oauth, fetch-models uses OAuth key (NEVER stale hidden BYOK #inp-apikey!)
    let authHeaderSeen = '';
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes('openrouter.ai/api/v1/models')) {
        authHeaderSeen = opts?.headers?.Authorization || '';
        return new Response(JSON.stringify({ data: [{ id: 'google/gemma-4-31b-it:free', name: 'Gemma 4' }] }), { status: 200 });
      }
      return prevFetch(url, opts);
    };
    $('inp-apikey').value = 'STALE-BYOK-OPENROUTER-KEY';
    $('global-status').textContent = '';
    $('btn-fetch-models').click();
    await waitFor(() => $('global-status').textContent.includes('Tìm thấy 1 model'), 'oauth fetch-models uses OAuth key');
    assert.equal(authHeaderSeen, `Bearer ${OR_KEY}`, 'openrouter_oauth must use OAuth key, not stale BYOK input');

    $('global-status').textContent = '';
    $('btn-or-disconnect').click();
    await waitFor(() => $('global-status').textContent.includes('openrouter.ai/settings/keys'), 'oauth disconnect');
    assert.equal(stored().openrouterOAuth.apiKey, '');

    // Option B (#53): manifest declares first-party API origins in host_permissions;
    // when already granted, #btn-guest-optin & #btn-or-connect succeed via permissions.contains without invoking permissions.request
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    assert.ok(manifest.host_permissions.includes(GUEST_ORIGIN));
    assert.ok(manifest.host_permissions.includes(OR_ORIGIN));
    assert.ok(manifest.optional_host_permissions.includes('https://*/*'));
    chromeMock._origins.add(GUEST_ORIGIN);
    chromeMock._origins.add(OR_ORIGIN);
    const reqBeforeAlreadyGranted = requested.length;
    $('global-status').textContent = '';
    $('btn-guest-optin').click();
    await waitFor(() => $('global-status').textContent.includes('Đã bật Free Guest'), 'already-granted guest opt-in');
    $('global-status').textContent = '';
    $('btn-or-connect').click();
    await waitFor(() => $('global-status').textContent.includes('Đã kết nối OpenRouter'), 'already-granted oauth connect');
    assert.equal(requested.length, reqBeforeAlreadyGranted, 'already-granted host_permissions must not re-prompt permissions.request');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});
