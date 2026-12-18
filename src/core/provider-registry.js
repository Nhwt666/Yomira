// Standardized Pluggable Provider Registry for ComicLens AI Open Source Ecosystem.
// Organizes providers into 4 clear categories (Free Providers, Free Login, Personal API, Local AI)
// and enforces strict HTTPS / loopback / verification gates on every community-contributed descriptor.

import { DEFAULT_GUEST_GATEWAY_URL, LANES, PROVIDERS } from './model-catalog.js';
import { isLoopbackHost } from './rate-limiter.js';
import { COMMUNITY_PROVIDERS } from './community-providers.js';

export const PROVIDER_CATEGORIES = Object.freeze(['free', 'free_login', 'personal_api', 'local_ai']);
const AUTH_TYPES = new Set(['none', 'oauth_pkce', 'api_key']);
const STATUSES = new Set(['active', 'planned', 'deprecated']);
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

export const OPENROUTER_FREE_VISION_MODELS = Object.freeze([
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'openrouter/free'
]);

/** Built-in ecosystem descriptors matching the ComicLens AI Open Source provider tree. */
export const BUILTIN_PROVIDERS = Object.freeze([
  {
    id: 'cloudflare_guest',
    name: 'Cloudflare Workers AI (Free Guest)',
    category: 'free',
    lane: 'guest_free',
    provider: 'guest_free',
    authType: 'none',
    endpoint: DEFAULT_GUEST_GATEWAY_URL,
    defaultModel: '@cf/google/gemma-4-26b-a4b-it',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T16:44:00.000Z',
    termsUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    community: false,
    notes: 'Mặc định cài là dùng ($0 Cloudflare Free, quota động theo số người dùng).'
  },
  {
    id: 'openrouter_oauth',
    name: 'OpenRouter (Đăng nhập OAuth miễn phí)',
    category: 'free_login',
    lane: 'openrouter_oauth',
    provider: 'openrouter_oauth',
    authType: 'oauth_pkce',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'google/gemma-4-31b-it:free',
    fallbackModels: [...OPENROUTER_FREE_VISION_MODELS],
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T16:54:00.000Z',
    termsUrl: 'https://openrouter.ai/terms',
    community: false,
    notes: 'Đăng nhập 1 chạm (PKCE S256), truy cập 7 model Vision :free chính chủ.'
  },
  {
    id: 'gemini',
    name: 'Google Gemini API',
    category: 'personal_api',
    lane: 'byok',
    provider: 'gemini',
    authType: 'api_key',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-3.5-flash-lite',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T00:00:00.000Z',
    termsUrl: 'https://ai.google.dev/gemini-api/terms',
    community: false,
    notes: 'Free Tier Google AI Studio (không cần thẻ), Vision mạnh & JSON native.'
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (API Key)',
    category: 'personal_api',
    lane: 'byok',
    provider: 'openrouter',
    authType: 'api_key',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    defaultModel: 'google/gemma-4-31b-it:free',
    fallbackModels: [...OPENROUTER_FREE_VISION_MODELS],
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T16:54:00.000Z',
    termsUrl: 'https://openrouter.ai/terms',
    community: false,
    notes: 'Hỗ trợ hàng trăm model Vision miễn phí (:free) và trả phí.'
  },
  {
    id: 'pollinations',
    name: 'Pollinations.ai (Open Source · Free Key)',
    category: 'personal_api',
    lane: 'byok',
    provider: 'custom',
    authType: 'api_key',
    endpoint: 'https://gen.pollinations.ai/v1/chat/completions',
    defaultModel: 'openai/gpt-5.4-nano',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T16:55:00.000Z',
    termsUrl: 'https://enter.pollinations.ai/keys',
    community: false,
    notes: 'Dự án Open Source (MIT). Vision yêu cầu free key miễn phí (không cần thẻ).'
  },
  {
    id: 'groq',
    name: 'GroqCloud (OpenAI-compatible)',
    category: 'personal_api',
    lane: 'byok',
    provider: 'custom',
    authType: 'api_key',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    defaultModel: 'meta-llama/llama-4-scout-17b-16e-instruct',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: null,
    termsUrl: 'https://groq.com/terms-of-use/',
    community: false,
    notes: 'Tốc độ cao, có Free Tier cho developer (xem ToS GroqCloud).'
  },
  {
    id: 'openai_compatible',
    name: 'Custom OpenAI-compatible (HTTPS)',
    category: 'personal_api',
    lane: 'byok',
    provider: 'custom',
    authType: 'api_key',
    endpoint: '',
    defaultModel: '',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: null,
    termsUrl: '',
    community: false,
    notes: 'Tự nhập bất kỳ endpoint OpenAI-compatible HTTPS nào.'
  },
  {
    id: 'ollama',
    name: 'Ollama (Local AI)',
    category: 'local_ai',
    lane: 'local_ai',
    provider: 'custom',
    authType: 'none',
    endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: 'gemma4',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T00:00:00.000Z',
    termsUrl: 'https://ollama.com',
    community: false,
    notes: 'Chạy 100% cục bộ trên máy (tương thích chế độ Chỉ dùng Local).'
  },
  {
    id: 'lm_studio',
    name: 'LM Studio (Local AI)',
    category: 'local_ai',
    lane: 'local_ai',
    provider: 'custom',
    authType: 'none',
    endpoint: 'http://127.0.0.1:1234/v1/chat/completions',
    defaultModel: 'local-model',
    supportsVision: true,
    supportsJsonSchema: true,
    status: 'active',
    verifiedAt: '2026-12-18T00:00:00.000Z',
    termsUrl: 'https://lmstudio.ai',
    community: false,
    notes: 'Chạy model GGUF/MLX cục bộ qua OpenAI-compatible server trên cổng 1234.'
  },
  {
    id: 'webgpu',
    name: 'WebGPU In-Browser (Tương lai)',
    category: 'local_ai',
    lane: 'local_ai',
    provider: 'custom',
    authType: 'none',
    endpoint: null,
    defaultModel: '',
    supportsVision: true,
    supportsJsonSchema: false,
    status: 'planned',
    verifiedAt: null,
    termsUrl: '',
    community: false,
    notes: 'Định hướng chạy Vision model trực tiếp trên GPU trình duyệt không cần cài server.'
  }
]);

const BUILTIN_IDS = new Set(BUILTIN_PROVIDERS.map((p) => p.id));
const communityRegistry = new Map();

/**
 * Validates and normalizes a declarative provider descriptor (for community PRs or remote manifests).
 * Rejects insecure HTTP remote endpoints, invalid lanes/auth types, or attempts to spoof built-in IDs.
 */
export function validateProviderDescriptor(raw, { allowBuiltinId = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Descriptor phải là JSON object.' };
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_RE.test(id)) {
    return { ok: false, error: 'Provider id không hợp lệ (2–40 ký tự [a-z0-9_-]).' };
  }
  if (!allowBuiltinId && BUILTIN_IDS.has(id)) {
    return { ok: false, error: `Không được ghi đè built-in provider "${id}".` };
  }
  if (!PROVIDER_CATEGORIES.includes(raw.category)) {
    return { ok: false, error: `category không hợp lệ: ${raw.category}` };
  }
  if (!LANES.includes(raw.lane) || !PROVIDERS.includes(raw.provider)) {
    return { ok: false, error: 'lane hoặc provider adapter không hợp lệ.' };
  }
  if (!AUTH_TYPES.has(raw.authType)) {
    return { ok: false, error: `authType không hợp lệ: ${raw.authType}` };
  }
  const status = STATUSES.has(raw.status) ? raw.status : 'active';
  const endpoint = raw.endpoint == null ? null : String(raw.endpoint).trim();

  if (status === 'active' && endpoint) {
    let parsed;
    try {
      parsed = new URL(endpoint);
    } catch {
      return { ok: false, error: `Endpoint URL không hợp lệ: ${endpoint}` };
    }
    const isLoop = isLoopbackHost(parsed.hostname);
    if (raw.lane === 'local_ai') {
      if (!isLoop || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        return { ok: false, error: 'local_ai chỉ chấp nhận endpoint loopback (127.0.0.1 / localhost).' };
      }
    } else if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'Cloud provider bắt buộc dùng HTTPS.' };
    }
  } else if (status === 'active' && raw.id !== 'openai_compatible' && !endpoint) {
    return { ok: false, error: 'Provider đang hoạt động phải có endpoint URL.' };
  }

  const verifiedAt =
    typeof raw.verifiedAt === 'string' && Number.isFinite(Date.parse(raw.verifiedAt)) ? raw.verifiedAt : null;

  return {
    ok: true,
    descriptor: {
      id,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
      category: raw.category,
      lane: raw.lane,
      provider: raw.provider,
      authType: raw.authType,
      endpoint,
      defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '',
      fallbackModels: Array.isArray(raw.fallbackModels)
        ? raw.fallbackModels.filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim())
        : [],
      supportsVision: raw.supportsVision === true,
      supportsJsonSchema: raw.supportsJsonSchema === true,
      status,
      verifiedAt,
      autoEligible: raw.autoEligible === true && verifiedAt !== null && raw.supportsVision === true && status === 'active',
      termsUrl: typeof raw.termsUrl === 'string' ? raw.termsUrl.trim() : '',
      community: raw.community !== false,
      notes: typeof raw.notes === 'string' ? raw.notes.trim() : ''
    }
  };
}

export function registerCommunityProvider(raw) {
  const res = validateProviderDescriptor(raw);
  if (!res.ok) return res;
  communityRegistry.set(res.descriptor.id, res.descriptor);
  return { ok: true, descriptor: res.descriptor };
}

export function resetCommunityProviders() {
  communityRegistry.clear();
  for (const raw of COMMUNITY_PROVIDERS) {
    registerCommunityProvider(raw);
  }
}

resetCommunityProviders();

export function listProviders({ category = null, lane = null, includePlanned = true } = {}) {
  const all = [...BUILTIN_PROVIDERS, ...communityRegistry.values()];
  return all.filter((p) => {
    if (category && p.category !== category) return false;
    if (lane && p.lane !== lane) return false;
    if (!includePlanned && p.status === 'planned') return false;
    return true;
  });
}

export function getProviderPreset(id) {
  return BUILTIN_PROVIDERS.find((p) => p.id === id) || communityRegistry.get(id) || null;
}

/**
 * Fetches an optional community provider catalog JSON over HTTPS.
 * Strictly blocked when `localOnly` is true or user has not opted into remote catalog checks.
 */
export async function fetchCommunityProviders({
  url,
  localOnly = false,
  consented = false,
  fetchImpl = globalThis.fetch
} = {}) {
  if (localOnly || !consented || !url) return { ok: false, providers: [], skipped: true };
  let parsed;
  try {
    parsed = new URL(url);
    if (parsed.protocol !== 'https:') return { ok: false, providers: [], error: 'HTTPS_REQUIRED' };
  } catch {
    return { ok: false, providers: [], error: 'INVALID_URL' };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let res;
    try {
      res = await fetchImpl(parsed.href, { method: 'GET', redirect: 'error', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) return { ok: false, providers: [], error: `HTTP_${res.status}` };
    const data = await res.json();
    const list = Array.isArray(data?.providers) ? data.providers : [];
    const accepted = [];
    for (const item of list) {
      const check = validateProviderDescriptor(item);
      if (check.ok) accepted.push(check.descriptor);
    }
    return { ok: true, providers: accepted };
  } catch (err) {
    return { ok: false, providers: [], error: String(err?.message || err) };
  }
}
