// Auto Model Router (api-contract.md §4). Pure: no network, no chrome.* — callers pass in settings,
// catalog, chapter pin and health map, and persist whatever this returns.
import { validateEndpointUrl } from './rate-limiter.js';
import { DEFAULT_GUEST_GATEWAY_URL, LANES } from './model-catalog.js';
import { OPENROUTER_FREE_VISION_MODELS } from './provider-registry.js';

export const TIER_SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };
export const CIRCUIT_COOLDOWN_MS = 10 * 60 * 1000;
const LANGS = ['ja', 'ko', 'zh', 'en'];
const GEMINI_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const DEFAULT_LOCAL_ENDPOINT = 'http://127.0.0.1:11434/v1/chat/completions';
const GUEST_MIN_TIMEOUT_MS = 65_000; // >= Worker upstream timeout so a client retry never races its own in-flight lease
const CLIENT_ID_RE = /^[a-f0-9-]{36}$/;

// Lane/pool-level failures: switching to another model in the SAME lane cannot help (§4.4).
const NON_MODEL_SPECIFIC_ERRORS = new Set([
  'QUOTA_EXCEEDED',
  'DAILY_BUDGET_CAP',
  'RPM_LIMIT_EXCEEDED',
  'DUPLICATE_IN_FLIGHT',
  'INVALID_TOKEN',
  'INVALID_CLIENT_ID',
  'CLIENT_BLOCKED',
  'INVALID_REQUEST',
  'INVALID_IMAGE_ENCODING',
  'PAYLOAD_TOO_LARGE',
  'LOCAL_ONLY_BLOCKED',
  'CONSENT_REQUIRED',
  'HTTP_401',
  'HTTP_403',
  'DAILY_QUOTA'
]);

export function isModelSpecificError(errorCode) {
  return !NON_MODEL_SPECIFIC_ERRORS.has(String(errorCode || ''));
}

export function modelKeyOf({ lane, provider, model }) {
  return `${lane}|${provider}|${model || ''}`;
}

export function resolveLaneForProvider(provider, customEndpoint = '') {
  switch (provider) {
    case 'guest_free':
      return 'guest_free';
    case 'openrouter_oauth':
      return 'openrouter_oauth';
    case 'gemini':
    case 'openrouter':
      return 'byok';
    case 'custom': {
      const check = validateEndpointUrl(customEndpoint || DEFAULT_LOCAL_ENDPOINT, { localOnly: true });
      return check.ok && check.isLoopback ? 'local_ai' : 'byok';
    }
    default:
      return null;
  }
}

/** Reads routing fields, defaulting unmigrated settings exactly like the §4.2 upgrade migration. */
function normalizeRouting(settings = {}) {
  const activeProvider = settings.activeProvider || 'gemini';
  const legacyLane = resolveLaneForProvider(activeProvider, settings.customEndpoint) || 'byok';
  const activeLane = LANES.includes(settings.activeLane) ? settings.activeLane : legacyLane;
  const permittedLanes = Array.isArray(settings.permittedLanes)
    ? settings.permittedLanes.filter((l) => LANES.includes(l))
    : [activeLane];
  const consentedLanes = {};
  for (const lane of LANES) {
    consentedLanes[lane] =
      settings.consentedLanes && typeof settings.consentedLanes === 'object'
        ? settings.consentedLanes[lane] === true
        : lane === activeLane && settings.consentAccepted === true;
  }
  return {
    activeProvider,
    activeLane,
    permittedLanes,
    consentedLanes,
    routingMode: settings.routingMode === 'auto' ? 'auto' : 'manual',
    localOnly: settings.localOnly === true,
    allowProviderFallback: settings.allowProviderFallback === true,
    configVersion: Number(settings.configVersion || 1)
  };
}

/** Builds the adapter config for a concrete provider. `credentialsOk` = it can actually be sent. */
export function buildProviderConfig(provider, settings = {}, model = '') {
  const timeoutMs = settings.timeoutMs;
  if (provider === 'gemini') {
    const apiKey = settings.apiKeys?.gemini || '';
    return {
      lane: 'byok',
      provider,
      endpoint: GEMINI_ENDPOINT,
      apiKey,
      model: model || settings.models?.gemini || 'gemini-3.5-flash-lite',
      timeoutMs: timeoutMs || 25_000,
      credentialsOk: Boolean(apiKey.trim())
    };
  }
  if (provider === 'openrouter') {
    const apiKey = settings.apiKeys?.openrouter || '';
    return {
      lane: 'byok',
      provider,
      endpoint: OPENROUTER_ENDPOINT,
      apiKey,
      model: model || settings.models?.openrouter || 'google/gemma-4-31b-it:free',
      timeoutMs: timeoutMs || 35_000,
      credentialsOk: Boolean(apiKey.trim())
    };
  }
  if (provider === 'openrouter_oauth') {
    const oauth = settings.openrouterOAuth || {};
    const apiKey = oauth.connected === true && typeof oauth.apiKey === 'string' ? oauth.apiKey : '';
    return {
      lane: 'openrouter_oauth',
      provider,
      endpoint: OPENROUTER_ENDPOINT,
      apiKey,
      model:
        model ||
        settings.models?.openrouter_oauth ||
        settings.models?.openrouter ||
        'google/gemma-4-31b-it:free',
      timeoutMs: timeoutMs || 35_000,
      credentialsOk: Boolean(apiKey.trim())
    };
  }
  if (provider === 'guest_free') {
    const endpoint = settings.guestGatewayUrl || DEFAULT_GUEST_GATEWAY_URL;
    const clientId = typeof settings.guestClientId === 'string' ? settings.guestClientId : '';
    let httpsOk = false;
    try {
      httpsOk = new URL(endpoint).protocol === 'https:';
    } catch {
      httpsOk = false;
    }
    return {
      lane: 'guest_free',
      provider,
      endpoint,
      clientId,
      apiKey: '',
      model: model || settings.models?.guest_free || '',
      timeoutMs: Math.max(Number(timeoutMs) || 0, GUEST_MIN_TIMEOUT_MS),
      credentialsOk: httpsOk && CLIENT_ID_RE.test(clientId)
    };
  }
  // 'custom' (OpenAI-compatible). Lane is decided at runtime from the endpoint URL (§2.2).
  const endpoint = settings.customEndpoint || DEFAULT_LOCAL_ENDPOINT;
  return {
    lane: resolveLaneForProvider('custom', endpoint),
    provider: 'custom',
    endpoint,
    apiKey: settings.apiKeys?.custom || '',
    model: model || settings.models?.custom || 'gemma4',
    timeoutMs: timeoutMs || 90_000,
    credentialsOk: validateEndpointUrl(endpoint).ok
  };
}

/** Which concrete provider serves a lane for this user. */
function providerForLane(lane, settings, s) {
  if (lane === 'guest_free' || lane === 'openrouter_oauth') return lane;
  if (lane === 'local_ai') return 'custom';
  // byok: the user's active provider if it is a BYOK one, else the first BYOK provider with a key
  if (resolveLaneForProvider(s.activeProvider, settings.customEndpoint) === 'byok') return s.activeProvider;
  if (settings.apiKeys?.gemini?.trim()) return 'gemini';
  if (settings.apiKeys?.openrouter?.trim()) return 'openrouter';
  if (resolveLaneForProvider('custom', settings.customEndpoint) === 'byok') return 'custom';
  return 'gemini';
}

/** Lanes the router may route to, in priority order (active lane first). */
export function resolveAllowedLanes(settings = {}) {
  const s = normalizeRouting(settings);
  if (s.localOnly) {
    const hasLoopback = validateEndpointUrl(settings.customEndpoint || DEFAULT_LOCAL_ENDPOINT, { localOnly: true }).ok;
    return s.activeLane === 'local_ai' && s.consentedLanes.local_ai && hasLoopback ? ['local_ai'] : [];
  }
  const lanes = s.consentedLanes[s.activeLane] ? [s.activeLane] : [];
  if (s.allowProviderFallback) {
    for (const lane of s.permittedLanes) {
      if (!lanes.includes(lane) && s.consentedLanes[lane]) lanes.push(lane);
    }
  }
  return lanes;
}

function tierScore(model, language) {
  if (LANGS.includes(language)) return TIER_SCORE[model.tier?.[language]] || 0;
  return LANGS.reduce((acc, l) => acc + (TIER_SCORE[model.tier?.[l]] || 0), 0) / LANGS.length;
}

function errorRate(health) {
  const total = (health?.successes || 0) + (health?.failures || 0);
  return total > 0 ? health.failures / total : 0;
}

function toCandidate(config, { source, model = null, now = Date.now(), configVersion = 1 }) {
  const modelKey = modelKeyOf(config);
  return {
    ok: true,
    source,
    lane: config.lane,
    provider: config.provider,
    model: config.model,
    modelKey,
    maxImageWidth: model?.maxImageWidth || null,
    providerConfig: config,
    pin: model
      ? { lane: config.lane, provider: config.provider, modelId: config.model, configVersion, pinnedAt: now }
      : null
  };
}

/** Eligible, ranked catalog candidates for one lane (§4.3 steps 6–7). */
function rankLane({ catalog, settings, lane, language, exclude, healthMap, now, provider = null }) {
  const pool = (catalog?.models || []).filter((m) => {
    if (m.lane !== lane || (provider && m.provider !== provider)) return false;
    if (m.autoEligible !== true || !m.verifiedAt) return false;
    if (m.status !== 'active' && m.status !== 'degraded') return false;
    const config = buildProviderConfig(m.provider, settings, m.id);
    if (!config.credentialsOk || config.lane !== lane) return false;
    const key = modelKeyOf(config);
    if (exclude.has(key)) return false;
    return !((healthMap?.get(key)?.cooldownUntil || 0) > now);
  });
  const active = pool.filter((m) => m.status === 'active');
  const usable = active.length > 0 ? active : pool;
  return usable.sort((a, b) => {
    const keyA = modelKeyOf({ lane, provider: a.provider, model: a.id });
    const keyB = modelKeyOf({ lane, provider: b.provider, model: b.id });
    return (
      tierScore(b, language) - tierScore(a, language) ||
      Number(b.supportsJsonSchema === true) - Number(a.supportsJsonSchema === true) ||
      (Date.parse(b.verifiedAt) || 0) - (Date.parse(a.verifiedAt) || 0) ||
      errorRate(healthMap?.get(keyA)) - errorRate(healthMap?.get(keyB)) ||
      a.id.localeCompare(b.id)
    );
  });
}

/** The user-configured model for a lane (no catalog). Guest lane needs an explicit or verified default model. */
function laneDefault(lane, settings, s, catalog, { requireCredentials, allowEmptyGuestModel = false }) {
  const provider = providerForLane(lane, settings, s);
  const model = lane === 'guest_free' ? settings.models?.guest_free || catalog?.defaultModel || '' : '';
  const config = buildProviderConfig(provider, settings, model);
  if (config.lane !== lane) return null;
  if (requireCredentials && !config.credentialsOk) return null;
  if (requireCredentials && lane === 'guest_free' && !allowEmptyGuestModel && !config.model) return null;
  return config;
}

function fail(code, error) {
  return { ok: false, code, error };
}

export function selectModelForChapter({
  catalog,
  settings,
  chapterPin = null,
  language = 'auto',
  excludeModelKeys = [],
  healthMap = null,
  now = Date.now()
}) {
  const s = normalizeRouting(settings);
  const exclude = new Set(excludeModelKeys);

  // 1. Hard localOnly boundary — never even look at a cloud lane.
  if (s.localOnly) {
    const local = s.activeLane === 'local_ai' ? laneDefault('local_ai', settings, s, null, { requireCredentials: true }) : null;
    if (!local) {
      return fail('LOCAL_ONLY_BLOCKED', 'Chế độ chỉ dùng Local đang bật — cần cấu hình endpoint loopback (localhost/127.0.0.1).');
    }
    if (!s.consentedLanes.local_ai) return fail('CONSENT_REQUIRED', 'Cần xác nhận quyền gửi dữ liệu tới Local AI trước khi dịch.');
    return toCandidate(local, { source: 'manual', now, configVersion: s.configVersion });
  }

  // 2. Per-lane consent for the lane the user selected.
  if (!s.consentedLanes[s.activeLane]) {
    return fail('CONSENT_REQUIRED', 'Cần xác nhận quyền gửi dữ liệu cho chế độ dịch đang chọn trước khi dịch.');
  }

  // 3. Manual: exactly what the user configured (no silent model substitution).
  if (s.routingMode === 'manual') {
    const config = laneDefault(s.activeLane, settings, s, catalog, { requireCredentials: false });
    if (!config) return fail('NO_ELIGIBLE_MODEL', 'Chưa cấu hình nhà cung cấp cho chế độ dịch đang chọn.');
    return toCandidate(config, { source: 'manual', now, configVersion: s.configVersion });
  }

  const allowedLanes = resolveAllowedLanes(settings);

  // 4. Chapter pin: keep the same model for the whole chapter while it stays healthy & eligible.
  if (chapterPin && chapterPin.configVersion === s.configVersion && allowedLanes.includes(chapterPin.lane)) {
    const pinned = rankLane({
      catalog,
      settings,
      lane: chapterPin.lane,
      language,
      exclude,
      healthMap,
      now,
      provider: chapterPin.provider
    }).find((m) => m.id === chapterPin.modelId && m.status === 'active');
    if (pinned) {
      const config = buildProviderConfig(pinned.provider, settings, pinned.id);
      return { ...toCandidate(config, { source: 'pin', model: pinned, now, configVersion: s.configVersion }), pin: chapterPin };
    }
  }

  // 5–7. Active lane first; other permitted lanes only when the active lane cannot serve at all.
  for (const lane of allowedLanes) {
    const ranked = rankLane({ catalog, settings, lane, language, exclude, healthMap, now });
    if (ranked.length > 0) {
      const best = ranked[0];
      return toCandidate(buildProviderConfig(best.provider, settings, best.id), {
        source: 'auto',
        model: best,
        now,
        configVersion: s.configVersion
      });
    }
    const isActive = lane === s.activeLane;
    // Only allow empty-model Worker default when the catalog has zero verified guest_free models;
    // if verified models exist and were all excluded/tripped, never bypass exclusion/breaker via ''.
    const hasVerifiedGuestModels =
      lane === 'guest_free' &&
      (catalog?.models || []).some(
        (m) => m.lane === 'guest_free' && m.autoEligible === true && Boolean(m.verifiedAt) && (m.status === 'active' || m.status === 'degraded')
      );
    if (hasVerifiedGuestModels) continue;
    const config = laneDefault(lane, settings, s, catalog, {
      requireCredentials: true,
      allowEmptyGuestModel: isActive
    });
    const key = config ? modelKeyOf(config) : '';
    if (config && !exclude.has(key) && !((healthMap?.get(key)?.cooldownUntil || 0) > now)) {
      return toCandidate(config, { source: 'lane_default', now, configVersion: s.configVersion });
    }
  }
  return fail('NO_ELIGIBLE_MODEL', 'Chưa có model đã kiểm chứng nào khả dụng cho chế độ dịch đang chọn.');
}

export function selectFallbackModel({
  catalog,
  settings,
  failedCandidate,
  errorCode = '',
  language = 'auto',
  excludeModelKeys = [],
  healthMap = null,
  now = Date.now()
}) {
  const s = normalizeRouting(settings);
  if (!failedCandidate) return fail('NO_FALLBACK', 'Không có model để thay thế.');
  const failedLane = failedCandidate.lane || resolveLaneForProvider(failedCandidate.provider, failedCandidate.endpoint);
  const exclude = new Set([...excludeModelKeys, failedCandidate.modelKey || modelKeyOf({ ...failedCandidate, lane: failedLane })]);
  const laneAllowed = (lane) =>
    s.consentedLanes[lane] && (s.localOnly ? lane === 'local_ai' : true) && (lane === s.activeLane || s.permittedLanes.includes(lane));

  // 1. Same-lane, same-provider model rotation: auto mode + model-specific error only.
  if (s.routingMode === 'auto' && isModelSpecificError(errorCode) && laneAllowed(failedLane)) {
    const ranked = rankLane({ catalog, settings, lane: failedLane, language, exclude, healthMap, now });
    if (ranked.length > 0) {
      return toCandidate(buildProviderConfig(ranked[0].provider, settings, ranked[0].id), {
        source: 'fallback_model',
        model: ranked[0],
        now,
        configVersion: s.configVersion
      });
    }
    // Built-in OpenRouter :free Vision fallback chain when OAuth Auto hits a model-specific error
    if (failedLane === 'openrouter_oauth') {
      for (const freeId of OPENROUTER_FREE_VISION_MODELS) {
        const cfg = buildProviderConfig('openrouter_oauth', settings, freeId);
        const key = modelKeyOf(cfg);
        if (cfg.credentialsOk && !exclude.has(key) && !((healthMap?.get(key)?.cooldownUntil || 0) > now)) {
          return toCandidate(cfg, { source: 'fallback_model', now, configVersion: s.configVersion });
        }
      }
    }
  }

  // 2. Provider / lane switch: ONLY with explicit allowProviderFallback, never cloud in localOnly.
  if (!s.allowProviderFallback) return fail('FALLBACK_DISABLED', 'Chưa bật cho phép đổi nhà cung cấp.');

  const targets = []; // { provider?, lane }
  const legacy = settings.fallbackProvider;
  if (legacy && legacy !== failedCandidate.provider && resolveLaneForProvider(legacy, settings.customEndpoint)) {
    targets.push({ provider: legacy, lane: resolveLaneForProvider(legacy, settings.customEndpoint) });
  }
  for (const lane of s.permittedLanes) {
    if (lane !== failedLane) targets.push({ provider: null, lane });
  }

  for (const target of targets) {
    if (!laneAllowed(target.lane)) continue;
    if (s.routingMode === 'auto') {
      const ranked = rankLane({ catalog, settings, lane: target.lane, language, exclude, healthMap, now, provider: target.provider });
      if (ranked.length > 0) {
        return toCandidate(buildProviderConfig(ranked[0].provider, settings, ranked[0].id), {
          source: 'fallback_lane',
          model: ranked[0],
          now,
          configVersion: s.configVersion
        });
      }
    }
    const config = target.provider
      ? buildProviderConfig(target.provider, settings, target.lane === 'guest_free' ? settings.models?.guest_free || catalog?.defaultModel || '' : '')
      : laneDefault(target.lane, settings, s, catalog, { requireCredentials: true });
    if (!config || !config.credentialsOk || config.lane !== target.lane) continue;
    if (config.lane === 'guest_free' && !config.model) continue;
    const key = modelKeyOf(config);
    if (exclude.has(key) || (healthMap?.get(key)?.cooldownUntil || 0) > now) continue;
    return toCandidate(config, { source: 'fallback_lane', now, configVersion: s.configVersion });
  }
  return fail('NO_FALLBACK', 'Không có nhà cung cấp dự phòng hợp lệ đã được cho phép.');
}

/** Circuit breaker bookkeeping. Lane-level errors (quota, auth) never count against a model. */
export function recordModelHealth(healthMap, modelKey, { ok, errorCode = '', now = Date.now() }) {
  const entry = healthMap.get(modelKey) || {
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    cooldownUntil: 0,
    lastErrorCode: ''
  };
  if (ok) {
    entry.successes++;
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = 0;
  } else if (isModelSpecificError(errorCode)) {
    entry.failures++;
    entry.consecutiveFailures++;
    entry.lastErrorCode = String(errorCode || '');
    if (errorCode === 'UNSUPPORTED_MODEL' || entry.consecutiveFailures >= 3) {
      entry.cooldownUntil = now + CIRCUIT_COOLDOWN_MS;
    }
  }
  healthMap.set(modelKey, entry);
  return entry;
}
