// Client-side Model Catalog (api-contract.md §2): normalizes the Guest Gateway `GET /v1/models`
// response and enforces the verification gate (autoEligible only when verified, vision, active).

export const DEFAULT_GUEST_GATEWAY_URL = 'https://comiclens-guest-gateway.nhutlmao251.workers.dev';
export const CATALOG_TTL_MS = 5 * 60 * 1000; // matches Worker `Cache-Control: max-age=300`
export const LANES = ['guest_free', 'openrouter_oauth', 'byok', 'local_ai'];
export const PROVIDERS = ['guest_free', 'openrouter_oauth', 'gemini', 'openrouter', 'custom'];
const TIERS = ['S', 'A', 'B', 'C', 'D'];
const STATUSES = ['active', 'degraded', 'disabled', 'deprecated'];
const LANGS = ['ja', 'ko', 'zh', 'en'];

function guestEntry(id, displayName, status = 'active') {
  return {
    id,
    displayName,
    lane: 'guest_free',
    provider: 'guest_free',
    tier: { ja: 'C', ko: 'C', zh: 'C', en: 'C' },
    autoEligible: false,
    supportsVision: true,
    supportsJsonSchema: true,
    maxImageWidth: 1280,
    verifiedAt: null,
    status
  };
}

// Offline defaults (§2.3): every entry unverified -> never auto-selected until the live catalog says so.
export const OFFLINE_CATALOG = Object.freeze({
  catalogVersion: 'offline',
  updatedAt: null,
  defaultModel: null,
  maxImageBytes: 1_572_864,
  models: [
    guestEntry('@cf/google/gemma-4-26b-a4b-it', 'Gemma 4 26B Vision (Cloudflare Free)'),
    guestEntry('@cf/qwen/qwen3.8-27b', 'Qwen 3.8 27B Vision (Cloudflare Free)'),
    guestEntry('@cf/meta/llama-4-scout-17b-16e-instruct', 'Llama 4 Scout 17B (Cloudflare Free)'),
    guestEntry('@cf/mistralai/mistral-small-3.1-24b-instruct', 'Mistral Small 3.1 24B (Cloudflare Free)'),
    guestEntry('@cf/meta/llama-3.2-11b-vision-instruct', 'Llama 3.2 11B Vision (Cloudflare Free)'),
    guestEntry('@cf/google/gemma-3-12b-it', 'Gemma 3 12B (retired)', 'deprecated'),
    guestEntry('@cf/llava-hf/llava-1.5-7b-hf', 'LLaVA 1.5 7B (retired)', 'deprecated')
  ]
});

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !LANES.includes(raw.lane) || !PROVIDERS.includes(raw.provider)) return null;

  const tier = {};
  for (const lang of LANGS) {
    tier[lang] = TIERS.includes(raw.tier?.[lang]) ? raw.tier[lang] : 'D';
  }
  const status = STATUSES.includes(raw.status) ? raw.status : 'disabled';
  const verifiedAt =
    typeof raw.verifiedAt === 'string' && Number.isFinite(Date.parse(raw.verifiedAt)) ? raw.verifiedAt : null;
  const supportsVision = raw.supportsVision === true;
  const width = Number(raw.maxImageWidth);

  return {
    id,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : id,
    lane: raw.lane,
    provider: raw.provider,
    tier,
    // STRICT gate (§2.2): never trust a server `true` unless all preconditions hold client-side too
    autoEligible: raw.autoEligible === true && verifiedAt !== null && supportsVision && status === 'active',
    supportsVision,
    supportsJsonSchema: raw.supportsJsonSchema === true,
    maxImageWidth: Number.isFinite(width) && width >= 256 ? Math.min(Math.round(width), 4096) : 1280,
    verifiedAt,
    status
  };
}

/** Normalizes a raw `/v1/models` payload; invalid entries are dropped. Returns null if unusable. */
export function normalizeCatalog(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.models)) return null;
  const models = raw.models.map(normalizeModel).filter(Boolean);
  const defaultEntry = models.find((m) => m.id === raw.defaultModel && m.autoEligible);
  return {
    catalogVersion: typeof raw.catalogVersion === 'string' ? raw.catalogVersion : 'unknown',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    defaultModel: defaultEntry ? defaultEntry.id : null,
    maxImageBytes: Number(raw.maxImageBytes) > 0 ? Number(raw.maxImageBytes) : OFFLINE_CATALOG.maxImageBytes,
    models
  };
}

export function getOfflineCatalog() {
  return normalizeCatalog(OFFLINE_CATALOG);
}

let memoryCache = null; // { catalog, fetchedAt, gatewayUrl }

export function resetCatalogCache() {
  memoryCache = null;
}

/**
 * Returns the routing catalog. Fetches the live Guest Gateway catalog ONLY when the user has
 * consented to `guest_free` and `localOnly` is off (no network otherwise); falls back to the last
 * good cache, then offline defaults. Never throws.
 */
export async function getRoutingCatalog(settings = {}, { fetchImpl = globalThis.fetch, now = Date.now() } = {}) {
  const gatewayUrl = settings.guestGatewayUrl || DEFAULT_GUEST_GATEWAY_URL;
  const mayFetch = settings.localOnly !== true && settings.consentedLanes?.guest_free === true;
  if (!mayFetch) return getOfflineCatalog();
  if (memoryCache && memoryCache.gatewayUrl === gatewayUrl && now - memoryCache.fetchedAt < CATALOG_TTL_MS) {
    return memoryCache.catalog;
  }
  try {
    const url = new URL('/v1/models', gatewayUrl);
    if (url.protocol !== 'https:') throw new Error('INSECURE_GATEWAY');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    let res;
    try {
      res = await fetchImpl(url.href, { method: 'GET', redirect: 'error', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    const catalog = normalizeCatalog(await res.json());
    if (!catalog) throw new Error('INVALID_CATALOG');
    memoryCache = { catalog, fetchedAt: now, gatewayUrl };
    return catalog;
  } catch {
    return memoryCache?.gatewayUrl === gatewayUrl ? memoryCache.catalog : getOfflineCatalog();
  }
}
