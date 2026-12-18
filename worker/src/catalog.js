// Guest Gateway model catalog (contract §2).
// Tiers and autoEligible reflect the live Phase 1 Workers AI Vision probe (tools/cf-vision-probe/RESULTS.md, #30).

export const CATALOG_VERSION = '2026-12-18.3';
export const CATALOG_UPDATED_AT = '2026-12-18T16:45:00.000Z';
export const DEFAULT_MODEL = '@cf/google/gemma-4-26b-a4b-it';

const PROBE_VERIFIED_AT = '2026-12-18T13:54:26.448Z';
const PROBE_V2_VERIFIED_AT = '2026-12-18T16:44:00.000Z';
const TIER_D = Object.freeze({ ja: 'D', ko: 'D', zh: 'D', en: 'D' });

function guestModel(id, displayName, extra = {}) {
  return {
    id,
    displayName,
    lane: 'guest_free',
    provider: 'guest_free',
    tier: { ...TIER_D },
    autoEligible: false,
    supportsVision: true,
    supportsJsonSchema: true,
    maxImageWidth: 896,
    estimatedNeuronsPerCall: 60,
    verifiedAt: null,
    status: 'active',
    costTier: 'free',
    ...extra
  };
}

export const MODELS = [
  // Live-verified (#30, v2 compression): 100% detect & centre-hit across ja/ko/zh/en with thinking off (~24-31 Neurons/page).
  // Primary #1 default Auto model (10x more Neuron-efficient than Qwen 3.8 on Free tier -> ~310 pages/day).
  guestModel('@cf/google/gemma-4-26b-a4b-it', 'Gemma 4 26B Vision (Cloudflare Free)', {
    tier: { ja: 'B', ko: 'B', zh: 'B', en: 'B' },
    autoEligible: true,
    estimatedNeuronsPerCall: 30,
    verifiedAt: PROBE_VERIFIED_AT
  }),
  // Live-verified (probe v2): 100% JSON, 100% OCR, 100% detect & centre-hit across ja/ko/zh/en (100% raw IoU on zh/en).
  // Ranked Tier C (Auto secondary same-lane fallback) because observed cost is ~255-324 Neurons/page (~10x Gemma 4).
  guestModel('@cf/qwen/qwen3.8-27b', 'Qwen 3.8 27B Vision (Cloudflare Free)', {
    tier: { ja: 'C', ko: 'C', zh: 'C', en: 'C' },
    autoEligible: true,
    estimatedNeuronsPerCall: 290,
    verifiedAt: PROBE_V2_VERIFIED_AT
  }),
  // Live-tested (#30): degenerate boxes (0% centre-hit, ~90 Neurons/page) -> manual-only fallback.
  guestModel('@cf/meta/llama-4-scout-17b-16e-instruct', 'Llama 4 Scout 17B Vision (Cloudflare Free)', {
    estimatedNeuronsPerCall: 95,
    verifiedAt: PROBE_VERIFIED_AT
  }),
  // Live-tested (#30): 0% centre-hit localization, ~97-103 Neurons/page -> manual-only.
  guestModel('@cf/mistralai/mistral-small-3.1-24b-instruct', 'Mistral Small 3.1 24B Vision (Cloudflare Free)', {
    estimatedNeuronsPerCall: 105,
    verifiedAt: PROBE_VERIFIED_AT
  }),
  // Needs a one-time Meta license "agree" on the account; never auto-selected until agreed and live-tested.
  guestModel('@cf/meta/llama-3.2-11b-vision-instruct', 'Llama 3.2 11B Vision (Cloudflare Free, license required)'),
  guestModel('@cf/google/gemma-3-12b-it', 'Gemma 3 12B (RETIRED)', { status: 'deprecated' }),
  guestModel('@cf/llava-hf/llava-1.5-7b-hf', 'LLaVA 1.5 7B (RETIRED)', { status: 'deprecated' })
];

// Private per-model run config (not served). Rates: Neurons per 1M tokens (USD / 0.011 * 1000).
export const MODEL_RUNTIME = {
  '@cf/google/gemma-4-26b-a4b-it': {
    rates: { in: 9091, out: 27273 },
    // Thinking is on by default: ~2.3k hidden tokens, 74 s, truncation at 2048 (cf-probe #29).
    extraInput: { chat_template_kwargs: { enable_thinking: false } }
  },
  '@cf/qwen/qwen3.8-27b': {
    // Exact rates solved from 4 live usage.neurons measurements (probe-v2): 0.040909 in, 0.290909 out.
    rates: { in: 40909, out: 290909 },
    extraInput: { chat_template_kwargs: { enable_thinking: false } }
  },
  '@cf/meta/llama-4-scout-17b-16e-instruct': { rates: { in: 24545, out: 77273 } },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { rates: { in: 31876, out: 50488 } },
  '@cf/meta/llama-3.2-11b-vision-instruct': { rates: { in: 4410, out: 61493 } }
};

// Unknown rate -> the most expensive known one, so derivation never undercounts.
export const MAX_RATES = {
  in: Math.max(...Object.values(MODEL_RUNTIME).map((m) => m.rates.in)),
  out: Math.max(...Object.values(MODEL_RUNTIME).map((m) => m.rates.out))
};

export function findCallableModel(id) {
  const model = MODELS.find((m) => m.id === id);
  return model && model.status === 'active' && MODEL_RUNTIME[id] ? model : null;
}

export function catalogResponse(maxImageBytes) {
  return {
    ok: true,
    catalogVersion: CATALOG_VERSION,
    updatedAt: CATALOG_UPDATED_AT,
    defaultModel: DEFAULT_MODEL,
    maxImageBytes,
    models: MODELS
  };
}
