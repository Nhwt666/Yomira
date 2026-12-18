# ComicLens AI — Unified API & Architecture Contract (Phases 2–4)

> **Status:** Locked v1.3 (calibrated from live Phase 1 #30, Phase 2 #44/#45, and Post-Beta Probe v2 — 2 live-verified Free Auto models, dynamic quota, pixel box refinement)
> **Scope:** Authoritative interface contract for Phase 2 (Cloudflare Worker Free Guest Gateway + Durable Object Quota Manager), Phase 3 (Model Catalog + Auto Model Router), and Phase 4 (OpenRouter OAuth PKCE + Onboarding Popup).

---

## 0. Non-Negotiable Global Invariants

1. **Zero-Cost Free Tier Guarantee ($0/month):**
   - Cloudflare Worker runs strictly on **Workers Free** (`100,000 req/day`, `10 ms` CPU time/invocation, `128 MB` RAM) + **Workers AI Free** (`10,000 Neurons/day`, UTC midnight reset) + **SQLite-backed Durable Objects Free** (`new_sqlite_classes`, `100,000 req/day`, `13,000 GB-s/day`, `100,000` SQL row writes/day, `5 GB` storage).
   - No paid bindings (no KV paid overages, no R2, no Queues, no legacy non-SQLite DO).
   - Worker performs **zero image decoding/resizing/manipulation** (all JPEG resize/slice happens in extension `OffscreenCanvas`).
   - **Live CPU & Compression Calibration Result (`wrangler tail --format json` #44/#45 + Probe v2):**
     - `1.54 MiB` payloads consumed `54–61 ms` CPU (`env.AI.run` binding marshaling alone took ~41 ms), exceeding the `10 ms` Workers Free target.
     - Production Guest Gateway cap is **`GUEST_MAX_IMAGE_BYTES = 524,288` (`512 KiB`)** and calibrated guest **`maxImageWidth = 896`**: comic pages compress to `~53–81 KiB` (-30–50% vs `1024px`) with `< 5 ms` pre-AI Worker CPU, **100% OCR**, and **100% Refined Smart Mask IoU ≥ 0.5** (local `box-refiner.js` runs on the full-resolution browser canvas).
   - **Dynamic Quota & Conserve Policy (`QuotaManager` SQLite DO):**
     - `effectiveClientDailyLimit = clamp(floor((GLOBAL_DAILY_NEURON_CAP / avgNeuronsPerReq) / effectiveActiveClients), CLIENT_MIN_DAILY_LIMIT=5, CLIENT_MAX_DAILY_LIMIT=40)` (`avgNeuronsPerReq` measured live from `committed_neurons / total_requests`).
     - When `globalBudgetPercentUsed >= 75%`, `quotaMode` transitions to `"conserve"` (tightening daily cap `<= 10` and RPM `<= 3`). `prefetchRecommended` flips to `false` when `globalBudgetPercentUsed >= 65%` or `clientDailyRemaining <= 3`, instructing the extension to suppress auto-prefetch.
   - **Verified Auto Models (Cloudflare Free, live `env.AI.run`):**
     1. `@cf/google/gemma-4-26b-a4b-it` — Tier `B` primary default (`autoEligible: true`, ~24–31 Neurons/page, `enable_thinking: false`).
     2. `@cf/qwen/qwen3.8-27b` — Tier `C` automatic same-lane fallback (`autoEligible: true`, 100% OCR/recall/centre-hit across `ja`/`ko`/`zh`/`en`, ~255–324 Neurons/page, `enable_thinking: false`).
     - `@cf/deepseek-ai/deepseek-v4.1-flash-1214` and `@cf/thinkingmachines/inkling-2-small` were live-probed and excluded due to Cloudflare Error `5035` (`not available on the Workers Free plan`).
   - Software-enforced global daily Neuron safety ceiling (`GLOBAL_DAILY_NEURON_CAP`, default `8500`, hard code max `9000` of the `10,000` free allowance) with conservative zero-undercount accounting guarantees hard cutoff before any overage.
2. **Trust, Consent & Privacy Boundaries:**
   - API keys & OAuth tokens live **exclusively** in `chrome.storage.local` with `accessLevel: "TRUSTED_CONTEXTS"`. Never sent to content scripts, web pages, URLs, logs, or IndexedDB caches.
   - Extension never sends page URLs, cookies, or browsing history to any AI endpoint or the Guest Gateway.
   - HTTPS only (`redirect: "error"` on API fetches), except user-configured HTTP loopback (`127.0.0.1`, `localhost`, `[::1]`) for `local_ai`.
   - **`localOnly: true` is absolute:** When active (saved OR checked in Popup UI), **zero** network calls may leave loopback — blocks `guest_free`, `openrouter_oauth`, `byok` cloud providers, OAuth flows, model list fetches, sample tests, and fallbacks.
   - **Per-lane consent & no silent provider switching:** Before the first send on ANY lane (`guest_free`, `openrouter_oauth`, `byok`, `local_ai`), the user must explicitly consent to that lane (`consentedLanes[lane] === true`). Provider/lane switching is OFF by default (`allowProviderFallback: false`) and existing BYOK/local users upgrading to this version are **NEVER** silently switched to `guest_free`.
3. **Payload Limits:**
   - **Extension internal Chrome messaging cap:** `MAX_MESSAGE_JPEG_BYTES = 4 * 1024 * 1024` (`4 MiB` raw JPEG before Base64), defined in both `src/core/slicer.js:12` and `src/content/page-scanner.js:8`.
   - **Guest Gateway (`POST /v1/translate`) live-calibrated cap (#44/#45):**
     - `GUEST_MAX_IMAGE_BYTES = 524,288` (`512 KiB` raw JPEG bytes -> `<= 699,052` Base64 chars; exposed dynamically in `GET /v1/models` `maxImageBytes`).
     - Guest `maxImageWidth = 1024` px (typical 1024px comic slice at JPEG quality `0.82` is ~110–200 KB; extension steps down JPEG quality gracefully if a slice exceeds `512 KiB`).
     - Hard HTTP JSON body ceiling `<= 2.25 MiB` (`2,359,296` bytes); payloads above `GUEST_MAX_IMAGE_BYTES` return `413 PAYLOAD_TOO_LARGE` before `JSON.parse`.
4. **Translation Output Schema (Unchanged from `src/core/prompt-builder.js`):**
   - `bubbles[]`: `{ order, bubble_box, text_box, type, emotion, speakerId, listenerId, confidence, original, translation }` (normalized `0..1000` `[ymin, xmin, ymax, xmax]`, `bubble_box: null` allowed).
   - `memory_update`: `{ scene_summary, characters: [{ id, name, aliases }], relationships: [{ speakerId, listenerId, self, other, relationship }] }`.
   - `bubbles: []` is valid ONLY on a clean non-truncated response where the model emitted zero bubbles; when the model emits bubbles (`parsed.bubbles.length > 0`) but every box/item is invalid (`validBubbles.length === 0`), `parseTranslationResponse` returns `{ ok: false, errorCode: "ALL_BUBBLES_INVALID" }` (HTTP `422` on Gateway) rather than coercing to an empty page (#30/#32).
5. **Sample-Image Verification Gate (per `implementation_plan.md:36`):**
   - No model may have `autoEligible: true`, `verifiedAt != null`, or be set as `defaultModel` until verified against real comic sample images via live `env.AI.run()` (checking Vision reading, valid `0..1000` box coordinates, Vietnamese translation, JSON schema compliance, and observed Neuron/CPU cost).

---

## 1. Cloudflare Worker Free Guest Gateway API (`worker/`)

### 1.1 Transport, Base URL, Host Permission & Common Headers

- **Base URL:** `https://<worker-name>.nhutlmao251.workers.dev` (default target: `https://comiclens-guest-gateway.nhutlmao251.workers.dev`, confirmed Workers Free subdomain `nhutlmao251.workers.dev`; HTTPS required, client uses `redirect: "error"`).
- **Extension Host Permission (`manifest.json`):**
  - First-party Guest Gateway origin `https://comiclens-guest-gateway.nhutlmao251.workers.dev/*` is declared in `host_permissions` (matching `https://generativelanguage.googleapis.com/*` and `https://openrouter.ai/*`; arbitrary custom endpoints, comic CDNs, and loopback remain in `optional_host_permissions`).
  - Strict privacy & consent gate remains enforced in code: `consentedLanes.guest_free` defaults to `false` (zero network requests until explicit user opt-in via Free Guest button/consent modal), `localOnly: true` strictly blocks all cloud calls, and `service-worker.js` retains defense-in-depth `chrome.permissions.contains(...)` checks (with Popup `requestOrigin` falling back to `chrome.permissions.request` if a user manually revoked host access).
- **Response Headers:** `Content-Type: application/json; charset=utf-8` and `Cache-Control: no-store` (except `GET /v1/models`, which may set `Cache-Control: public, max-age=300`).

#### Request Headers

| Header | Required On | Format / Rules |
|---|---|---|
| `Content-Type` | `POST /v1/translate` | `application/json` |
| `X-ComicLens-Client-Id` | `GET /v1/quota`, `POST /v1/translate` | Self-issued per-install UUIDv4 generated once in `chrome.storage.local` (`^[a-f0-9-]{36}$`, lowercase). Used for fair-share per-install RPM/daily throttling only. **Security note:** Because `clientId` is self-issued and rotatable by a determined abuser, the **global daily Neuron safety cap** in `QuotaManager` is the only real hard `$0` abuse bound. |
| `X-ComicLens-Request-Id` | `POST /v1/translate` | **In-flight dedup / correlation key** (`^[a-zA-Z0-9_-]{8,64}$`, e.g., `req_<jobId>_s<sliceIndex>_a<attempt>`). Also accepted in JSON body `requestId`; header takes precedence if both present and must match if both supplied. Note: Used strictly for concurrent in-flight deduplication and log correlation — the Worker does **not** store or replay completed translation results, and retries use a fresh key. |
| `X-ComicLens-Ext-Version` | Optional (all) | Semver string e.g. `1.0.0`. |
| `Authorization` | Optional (when `GATEWAY_APP_TOKEN` env is enabled) | `Bearer <token>`. Missing/mismatched token when configured returns `401 INVALID_TOKEN`. |

#### Response Headers (All Endpoints)

| Header | Description |
|---|---|
| `Content-Type` | `application/json; charset=utf-8` |
| `X-ComicLens-Request-Id` | Echoes client `requestId` or generated server trace ID |
| `Retry-After` | Integer seconds (present on `429` and `503`) |
| `X-RateLimit-Limit-RPM` | Per-client RPM limit (present on `/v1/quota` and `/v1/translate`) |
| `X-RateLimit-Remaining-Daily` | Per-client remaining daily requests (present on `/v1/quota` and `/v1/translate`) |

---

### 1.2 Canonical Error Envelope & Error Codes

Every non-2xx response MUST return this exact JSON shape:

```json
{
  "ok": false,
  "requestId": "req_job123_s0_a0",
  "error": {
    "code": "QUOTA_EXCEEDED",
    "message": "Bạn đã hết lượt dịch miễn phí hôm nay (25/25). Thử lại sau 00:00 UTC hoặc kết nối OpenRouter/API Key.",
    "retryable": false,
    "retryAfterSec": 14400,
    "details": {}
  },
  "quota": {
    "clientDailyUsed": 25,
    "clientDailyLimit": 25,
    "clientDailyRemaining": 0,
    "rpmLimit": 6,
    "resetAt": "2026-12-19T00:00:00.000Z"
  }
}
```

#### Standard HTTP Status & Error Code Matrix

| HTTP | `error.code` | `retryable` | When Returned | Client (`rate-limiter.js` / Router) Action |
|---|---|---|---|---|
| `400` | `INVALID_REQUEST` | `false` | Malformed JSON, missing required fields (`imageBase64`, `clientId`, `requestId`), invalid `direction`/`stylePreset`/`languageHint` | Fail job (no retry) |
| `400` | `INVALID_IMAGE_ENCODING` | `false` | `imageBase64` not valid Base64 or missing JPEG SOI prefix (`/9j/` -> `FF D8 FF`) | Fail job (no retry) |
| `400` | `UNSUPPORTED_MODEL` | `false` | Requested `model` not in Worker active allowlist (or retired model, or `defaultModel` is `null` before calibration) | Router may fallback within same lane to another verified active model if available |
| `401` | `INVALID_TOKEN` | `false` | Invalid/missing `Authorization` token or malformed `X-ComicLens-Client-Id` | Fail job, surface auth/update message (no retry) |
| `403` | `CLIENT_BLOCKED` | `false` | Abusive client explicitly blocked | Fail job (no retry) |
| `409` | `DUPLICATE_IN_FLIGHT` | `true` | Identical `requestId` or another active call from same `clientId` already in-flight | Backoff using `retryAfterSec` (default `3s`) or coalesce |
| `413` | `PAYLOAD_TOO_LARGE` | `false` | Decoded JPEG `> 512 KiB` (`524,288` bytes, calibrated guest cap) OR body exceeds ceiling (`2.25 MiB`) OR prompt text exceeds `24 KiB` | Fail job (extension must resize/compress within `1024px` / `512 KiB`) |
| `422` | `MODEL_OUTPUT_INVALID` / `ALL_BUBBLES_INVALID` | `true` | Upstream AI returned non-JSON, schema-invalid output, or emitted bubbles whose boxes were all invalid | Retryable up to `DEFAULT_MAX_RETRIES` or same-lane verified fallback |
| `422` | `TRUNCATED_OUTPUT` | `true` | Upstream AI hit max token limit (`finish_reason === "length"`) | Retryable or same-lane verified fallback |
| `429` | `RPM_LIMIT_EXCEEDED` | `true` | Per-client RPM window exceeded (`Retry-After` set) | Transient 429 retry honoring `Retry-After` |
| `429` | `QUOTA_EXCEEDED` | `false` | Per-client daily free quota exhausted (`Retry-After` until `00:00 UTC`) | Pause queue / prompt user to switch to OpenRouter OAuth or BYOK (no retry) |
| `429` | `DAILY_BUDGET_CAP` | `false` | Global Cloudflare Free daily Neuron safety cap reached (`Retry-After` until `00:00 UTC`) | Pause guest lane / fallback ONLY if `allowProviderFallback === true` and user opted into another lane (no retry on guest) |
| `502` | `UPSTREAM_AI_ERROR` | `true` | Cloudflare Workers AI returned transient error | Retryable up to `DEFAULT_MAX_RETRIES` |
| `503` | `SERVICE_UNAVAILABLE` | `true` | Durable Object / Workers AI temporarily unavailable | Retryable honoring `Retry-After` |
| `504` | `UPSTREAM_TIMEOUT` | `true` | Upstream AI exceeded Worker timeout | Retryable up to `DEFAULT_MAX_RETRIES` |

---

### 1.3 Endpoint Specifications

#### `GET /v1/health`

Liveness & free-tier operational status check (no client ID required, no Neuron consumption).

- **Response `200 OK`:**
```json
{
  "ok": true,
  "service": "comiclens-guest-gateway",
  "version": "1.0.0",
  "status": "healthy",
  "degraded": false,
  "globalBudgetAvailable": true,
  "globalBudgetPercentUsed": 18,
  "resetAt": "2026-12-19T00:00:00.000Z",
  "serverTime": "2026-12-18T14:20:00.000Z"
}
```
- When global daily Neuron cap is reached, `GET /v1/health` still returns `200 OK` with `"status": "budget_exhausted"`, `"degraded": true`, `"globalBudgetAvailable": false`, `"globalBudgetPercentUsed": 100`.

---

#### `GET /v1/models`

Returns the Guest Gateway Model Catalog in the unified Model Catalog schema (Section 2).

- **Live-Calibrated Production Response (`200 OK`, post Phase 1 #30 + Phase 2 #44 verification):**
```json
{
  "ok": true,
  "catalogVersion": "2026-12-18.2",
  "updatedAt": "2026-12-18T13:54:26.448Z",
  "defaultModel": "@cf/google/gemma-4-26b-a4b-it",
  "maxImageBytes": 524288,
  "models": [
    {
      "id": "@cf/google/gemma-4-26b-a4b-it",
      "displayName": "Gemma 4 26B Vision (Cloudflare Free)",
      "lane": "guest_free",
      "provider": "guest_free",
      "tier": { "ja": "B", "ko": "B", "zh": "B", "en": "B" },
      "autoEligible": true,
      "supportsVision": true,
      "supportsJsonSchema": true,
      "maxImageWidth": 1024,
      "estimatedNeuronsPerCall": 30,
      "verifiedAt": "2026-12-18T13:54:26.448Z",
      "status": "active"
    }
  ]
}
```
> Any newly added unverified candidate MUST still ship with `verifiedAt: null`, `autoEligible: false`, placeholder tier `C`/`D`, and cannot be set as `defaultModel` until verified with a real live `env.AI.run()` comic sample test.

---

#### `GET /v1/quota`

Returns current client quota and global guest pool availability without consuming quota.

- **Headers:** `X-ComicLens-Client-Id` (required).
- **Response `200 OK`:**
```json
{
  "ok": true,
  "clientId": "550e8400-e29b-41d4-a716-446655440000",
  "quota": {
    "clientDailyUsed": 4,
    "clientDailyLimit": 25,
    "clientDailyRemaining": 21,
    "clientRpmUsed": 1,
    "rpmLimit": 6,
    "maxConcurrent": 1,
    "globalBudgetAvailable": true,
    "globalBudgetPercentUsed": 18,
    "resetAt": "2026-12-19T00:00:00.000Z"
  }
}
```
> **Note:** Exact raw global Neuron counters are exposed as `globalBudgetPercentUsed` (0–100) + `globalBudgetAvailable` boolean to prevent probing exact remaining global capacity.

---

#### `POST /v1/translate`

Executes a single comic page/slice Vision translation through Cloudflare Workers AI on the Free Guest Gateway.

- **Headers:** `Content-Type: application/json`, `X-ComicLens-Client-Id`, `X-ComicLens-Request-Id`.
- **Request Body Schema:**

```json
{
  "requestId": "req_job123_s0_a0",
  "model": "@cf/google/gemma-4-26b-a4b-it",
  "schemaType": "full",
  "languageHint": "ja",
  "direction": "rtl",
  "stylePreset": "auto",
  "systemInstruction": "Bạn là biên dịch viên truyện tranh chuyên nghiệp...",
  "userText": "HƯỚNG ĐỌC: ...\n=== GLOSSARY ===\n...",
  "imageBase64": "/9j/4AAQSkZJRgABAQAAAQABAAD...",
  "mimeType": "image/jpeg"
}
```

- **Field Validation Rules:**
  - `requestId`: string (`8..64` chars, `[a-zA-Z0-9_-]`); must match `X-ComicLens-Request-Id` if both sent.
  - `model`: optional string; if omitted, Worker selects `defaultModel` (returns `400 UNSUPPORTED_MODEL` if `defaultModel === null` before verification). If supplied, MUST be in Worker's active allowlist (never retired models like `@cf/google/gemma-3-12b-it` or `@cf/llava-hf/llava-1.5-7b-hf`).
  - `schemaType`: `'full' | 'detect'` (default `'full'`).
  - `languageHint`: `'ja' | 'ko' | 'zh' | 'en' | 'auto'` (default `'auto'`).
  - `direction`: `'rtl' | 'ltr' | 'auto'` (default `'auto'`).
  - `stylePreset`: `'auto' | 'slice_of_life' | 'wuxia' | 'comedy' | 'mystery'` (default `'auto'`).
  - `systemInstruction`: required non-empty string, `<= 8,192` UTF-8 bytes.
  - `userText`: required non-empty string, `<= 16,384` UTF-8 bytes.
  - `imageBase64`: optional string (`null` allowed ONLY for text-only Stage 2 calls; required for Vision calls). When present:
    - Raw Base64 string (NO `data:image/jpeg;base64,` prefix).
    - Length `<= 699,052` chars (`GUEST_MAX_IMAGE_BYTES = 524,288` = `512 KiB`, calibrated live in Phase 2 #44).
    - Prefix MUST match JPEG SOI magic (`/9j/` -> `0xFF 0xD8 0xFF`).
  - `mimeType`: must be `'image/jpeg'`.

- **Upstream Cloudflare Workers AI Invocation Contract (Verified Live #29/#30/#44):**
  - `@cf/google/gemma-4-26b-a4b-it` MUST include `chat_template_kwargs: { enable_thinking: false }` in `env.AI.run` input (with thinking on by default, hidden reasoning consumes ~85 Neurons & truncates at `max_tokens: 2048`; with thinking off: ~23–32 Neurons, ~10–14 s, clean JSON).
  - Workers AI Vision chat models return OpenAI-shaped responses (`choices[0].message.content`, with `.response` fallback) and include actual billed **`usage.neurons`** directly in the response payload.

- **Response `200 OK`:**

```json
{
  "ok": true,
  "requestId": "req_job123_s0_a0",
  "provider": "guest_free",
  "model": "@cf/google/gemma-4-26b-a4b-it",
  "rawText": "{\"bubbles\":[...],\"memory_update\":{...}}",
  "parsed": {
    "bubbles": [
      {
        "order": 1,
        "bubble_box": [120, 450, 310, 620],
        "text_box": [145, 470, 285, 590],
        "type": "speech",
        "emotion": "shocked",
        "speakerId": "c01",
        "listenerId": "c02",
        "confidence": 0.92,
        "original": "何言ってんだよ…!",
        "translation": "Cậu đang nói gì vậy…!"
      }
    ],
    "memory_update": {
      "scene_summary": "Kindaichi bất ngờ trước lời của Senge.",
      "characters": [{ "id": "c01", "name": "Kindaichi", "aliases": [] }],
      "relationships": []
    }
  },
  "usage": {
    "inputTokens": 1240,
    "outputTokens": 310,
    "totalTokens": 1550,
    "derivedNeurons": 38
  },
  "latencyMs": 2840,
  "quota": {
    "clientDailyUsed": 5,
    "clientDailyLimit": 25,
    "clientDailyRemaining": 20,
    "rpmLimit": 6,
    "globalBudgetAvailable": true,
    "globalBudgetPercentUsed": 19,
    "resetAt": "2026-12-19T00:00:00.000Z"
  }
}
```
> **Compatibility Rule:** The Worker always returns `rawText` (exact model JSON string) so the extension's `parseTranslationResponse()` in `src/core/response-parser.js` remains the single source of truth for coordinate validation, box clamping, reading-order sorting, and locked-glossary safety. `parsed` is optional/best-effort.

---

## 2. Unified Model Catalog JSON Contract

Shared by `worker/` (`GET /v1/models`) and extension (`src/core/model-catalog.js` + `src/core/model-router.js`).

### 2.1 Schema (Live-Calibrated Example — Unverified Offline Entries Still Use `verifiedAt: null`, `autoEligible: false`)

```json
{
  "catalogVersion": "2026-12-18.2",
  "updatedAt": "2026-12-18T13:54:26.448Z",
  "models": [
    {
      "id": "@cf/google/gemma-4-26b-a4b-it",
      "displayName": "Gemma 4 26B Vision (Cloudflare Free)",
      "lane": "guest_free",
      "provider": "guest_free",
      "tier": {
        "ja": "B",
        "ko": "B",
        "zh": "B",
        "en": "B"
      },
      "autoEligible": true,
      "supportsJsonSchema": true,
      "maxImageWidth": 1024,
      "verifiedAt": "2026-12-18T13:54:26.448Z",
      "status": "active",
      "supportsVision": true,
      "estimatedNeuronsPerCall": 30,
      "costTier": "free"
    }
  ]
}
```

### 2.2 Required Field Definitions & Canonical `provider <-> lane` Mapping

| Field | Type | Required | Allowed Values / Constraints |
|---|---|---|---|
| `id` | `string` | Yes | Canonical provider model ID (non-empty) |
| `lane` | `string` | Yes | One of: `'guest_free' \| 'openrouter_oauth' \| 'byok' \| 'local_ai'`. Authoritative routing lane used by `model-router.js`. |
| `provider` | `string` | Yes | Concrete transport adapter: `'guest_free' \| 'openrouter_oauth' \| 'gemini' \| 'openrouter' \| 'custom'`. |
| `tier` | `object` | Yes | Per-language rank map `{ ja, ko, zh, en }`, each value strictly in `'S' \| 'A' \| 'B' \| 'C' \| 'D'` (`S` = best, `D` = fallback/placeholder). Unverified entries MUST use placeholder `'C'` or `'D'` until live-tested. |
| `autoEligible` | `boolean` | Yes | **STRICT RULE:** MUST be `false` whenever `verifiedAt === null`, `supportsVision !== true`, or `status !== 'active'`. Only promoted to `true` AFTER a real live comic sample verification succeeds! |
| `supportsJsonSchema` | `boolean` | Yes | `true` if provider supports strict `responseSchema` / `response_format: { type: "json_schema" }`; `false` means prompt-enforced JSON + strict client parser (`parseTranslationResponse`). |
| `maxImageWidth` | `integer` | Yes | Recommended max image width in px (`768`, `1024`, `1280`, or `1600`). Router clamps slice width to `Math.min(settings.maxImageWidth, model.maxImageWidth)`. |
| `verifiedAt` | `string \| null` | Yes | ISO-8601 UTC timestamp of last real live Vision + JSON + Vietnamese sample verification, or `null` when unverified. |
| `status` | `string` | Yes | `'active' \| 'degraded' \| 'disabled' \| 'deprecated'`. `'disabled'` and `'deprecated'` are NEVER auto-selected. |

#### Deterministic Runtime `provider -> lane` Mapping Table

Both Worker catalog entries and extension user-configured endpoints resolve to a `lane` via this single mapping (so Phase 2 and Phase 3 never diverge):

| Adapter `provider` | Endpoint Condition (Evaluated at Runtime) | Resolved `lane` |
|---|---|---|
| `'guest_free'` | Configured Guest Gateway HTTPS origin | `'guest_free'` |
| `'openrouter_oauth'` | `https://openrouter.ai/api/v1/chat/completions` using `openrouterOAuth.apiKey` | `'openrouter_oauth'` |
| `'gemini'` | `https://generativelanguage.googleapis.com/v1beta` using `apiKeys.gemini` | `'byok'` |
| `'openrouter'` | `https://openrouter.ai/api/v1/chat/completions` using `apiKeys.openrouter` | `'byok'` |
| `'custom'` | Remote HTTPS (`validateEndpointUrl(url).isLoopback === false`) | `'byok'` |
| `'custom'` | Loopback (`validateEndpointUrl(url, { localOnly: true }).isLoopback === true`) | `'local_ai'` |

> **Runtime Rule:** Whether a `'custom'` entry belongs to `'local_ai'` or `'byok'` is ALWAYS determined at runtime from the configured endpoint URL via `validateEndpointUrl`, never hardcoded statically by the catalog.

### 2.3 Verified Provisional Catalog Pool (Dec 2026 — Calibrated from Live #30 & #44 Measurements)

> **Benchmark Scope Note:** Guest tiers below are **provisional** based on live `env.AI.run()` tests across Phase 1 (`tests/fixtures/comics/{ja,ko,zh,en}.jpg`, 20 calls) and Phase 2 deployed Worker acceptance (10 calls). Promotion from Tier `B` to Tier `A`/`S` requires the full 40-page multi-language comic benchmark (`implementation_plan.md:154`). Client offline fallback catalog (`src/core/model-catalog.js`) keeps `verifiedAt: null` / `autoEligible: false` until the live `/v1/models` catalog is fetched.

| Model ID | Lane / Provider | Provisional Tier (`ja/ko/zh/en`) | `autoEligible` | `verifiedAt` | `maxImageWidth` | `status` | Live-Measured Notes |
|---|---|---|---|---|---|---|---|
| `@cf/google/gemma-4-26b-a4b-it` | `guest_free` | `B/B/B/B` | `true` | `2026-12-18T13:54:26.448Z` | `1024` | `active` | Primary `defaultModel`. MUST pass `chat_template_kwargs: { enable_thinking: false }`. Measured **23–32 Neurons/page**, ~10–14 s, 100% detect/OCR/centre-hit on Phase 1 fixtures. |
| `@cf/meta/llama-4-scout-17b-16e-instruct` | `guest_free` | `D/D/D/D` | `false` | `2026-12-18T13:54:26.448Z` | `1024` | `active` | Measured ~90–91 Neurons/page; 0% box centre-hit on Phase 1 fixtures. Manual-only. |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | `guest_free` | `D/D/D/D` | `false` | `2026-12-18T13:54:26.448Z` | `1024` | `active` | Measured ~97–103 Neurons/page; 0% box centre-hit on Phase 1 fixtures. Manual-only. |
| `@cf/meta/llama-3.2-11b-vision-instruct` | `guest_free` | `D/D/D/D` | `false` | `null` | `1024` | `active` | Untested; requires one-time Meta license `"agree"` on CF account; MUST remain `autoEligible: false`. |
| `@cf/google/gemma-3-12b-it` | `guest_free` | `D/D/D/D` | `false` | `null` | `1024` | `deprecated` | **RETIRED May 30, 2026 (HTTP 410) — DO NOT CALL.** |
| `@cf/llava-hf/llava-1.5-7b-hf` | `guest_free` | `D/D/D/D` | `false` | `null` | `1024` | `deprecated` | **RETIRED Nov 20, 2026 (HTTP 410) — DO NOT CALL.** |
| `gemini-2.5-flash` / `gemini-3.5-flash-lite` | `byok` / `gemini` | `C/C/C/C` (until sample-verified) | `false` | `null` | `1280` | `active` | BYOK Gemini API (`responseSchema` native). |
| `google/gemma-4-31b-it:free` (etc.) | `openrouter_oauth` or `byok`/`openrouter` | `C/C/C/C` (until sample-verified) | `false` | `null` | `1280` | `active` | OpenRouter Vision models (live availability fetched via `GET /api/v1/models`). |

---

## 3. Durable Object Quota Manager Contract (`QuotaManager`)

### 3.1 Wrangler Free-Tier Binding Configuration

MUST use **SQLite-backed Durable Objects** (`new_sqlite_classes`) to stay 100% on Workers Free Tier:

```toml
# worker/wrangler.toml
[[durable_objects.bindings]]
name = "QUOTA_MANAGER"
class_name = "QuotaManager"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["QuotaManager"]
```

- Single singleton DO instance keyed by `env.QUOTA_MANAGER.idFromName("global-v1")` so the global daily Neuron cap is strictly atomic.
- **CRITICAL Free-Tier Duration Rule:** Worker MUST **NEVER** hold a DO request open while awaiting `env.AI.run()`. Always use a 2-phase short-lived pattern (`acquire` -> Worker executes `env.AI.run()` -> `ctx.waitUntil(reconcile(...))`) so DO duration stays ~5–10 ms per phase and does not exhaust `13,000 GB-s/day` or serialize concurrent users on AI latency.

### 3.2 Configurable Environment Limits (`wrangler.toml` `[vars]`)

| Env Var | Initial Default | Purpose |
|---|---|---|
| `GLOBAL_DAILY_NEURON_CAP` | `8500` | Hard daily global safety cap (15% safety margin under CF 10,000 Free Neurons/day). |
| `CLIENT_DAILY_REQUEST_LIMIT` | `25` | Fair-share max free translations per `clientId` per UTC day (recalibrated after Phase 2 live measurement). |
| `CLIENT_RPM_LIMIT` | `6` | Fair-share max requests per `clientId` per rolling 60-second window. |
| `IN_FLIGHT_TTL_MS` | `90000` | Auto-expiry lease (`>=` Worker upstream AI timeout + 30s reconcile margin, so live calls never expire mid-flight). **Expired leases COMMIT their reserved Neurons (never refund!).** |
| `DEFAULT_ESTIMATED_NEURONS` | `40` | Conservative pre-call Neuron reservation floor calibrated from Gemma 4 live runs (23–32 Neurons/page; per-model token reservation still safely reserves higher for Scout/Mistral). |
| `GUEST_MAX_IMAGE_BYTES` | `524288` | `512 KiB` max decoded JPEG bytes per guest request (lowered from `1.5 MiB` after live `wrangler tail` CPU calibration #44). |
| `MAX_OUTPUT_TOKENS` | `2048` | Max completion tokens per Workers AI call (`enable_thinking: false` keeps Gemma 4 outputs ~500–700 tokens, well under 2048). |

### 3.3 SQLite Schema inside `QuotaManager`

```sql
CREATE TABLE IF NOT EXISTS global_daily (
  day_utc TEXT PRIMARY KEY,
  reserved_neurons INTEGER NOT NULL DEFAULT 0,
  committed_neurons INTEGER NOT NULL DEFAULT 0,
  total_requests INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS client_daily (
  day_utc TEXT NOT NULL,
  client_id TEXT NOT NULL,
  requests_used INTEGER NOT NULL DEFAULT 0,
  rpm_window_json TEXT NOT NULL DEFAULT '[]', -- sorted epoch ms timestamps within last 60s
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day_utc, client_id)
);

CREATE TABLE IF NOT EXISTS in_flight (
  request_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  day_utc TEXT NOT NULL,
  reserved_neurons INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
```

### 3.4 Conservative Zero-Undercount Neuron Accounting & Internal DO Contract

**Neuron Accounting Formula (Live-Verified #29/#44):**
- Live Workers AI responses return actual billed **`usage.neurons`** directly; Worker also maintains a per-model rate table `{ neuronsPerMillionIn, neuronsPerMillionOut }` (`Neurons = USD / 0.011 * 1000`) as a secondary check:
  ```js
  derivedNeurons = Math.ceil(
    (inputTokens * modelRate.neuronsPerMillionIn + outputTokens * modelRate.neuronsPerMillionOut) / 1_000_000
  );
  reportedNeurons = Number.isFinite(usage?.neurons) && usage.neurons > 0 ? Math.ceil(usage.neurons) : 0;
  observedNeurons = Math.max(derivedNeurons, reportedNeurons);
  ```
- **Conservative Reconciliation Rule (NEVER undercount):**
  - If `env.AI.run()` was **NEVER invoked** (e.g., pre-AI validation aborted after acquire): `billedUpstream = false` -> release reservation without incrementing committed neurons or `requests_used`.
  - If `env.AI.run()` **WAS invoked** and **succeeded with valid `usage.neurons` or token usage**: `billedUpstream = true`, `billedNeurons = Math.max(1, observedNeurons)`.
  - If `env.AI.run()` **WAS invoked** and **both `usage.neurons` and token counts are missing/zero** OR **`env.AI.run()` threw / timed out after invocation**: `billedUpstream = true`, `billedNeurons = Math.max(reservedNeurons, observedNeurons)` (uses pre-call `reservedNeurons` as hard floor!).
  - Worker MUST schedule `/internal/reconcile` inside `ctx.waitUntil(...)` in a `finally` block so client disconnects mid-response still finalize accounting!
  - **Expired Lease Rule (Fail-Safe):** Whenever `acquire` or `status` prunes expired `in_flight` rows (`expires_at <= nowMs`), it MUST **COMMIT** `row.reserved_neurons` into `global_daily.committed_neurons` (for `row.day_utc`), increment `global_daily.total_requests += 1`, and increment `client_daily.requests_used += 1` — **NEVER refund** an expired lease, because an isolate kill or disconnect may have occurred after Cloudflare billed upstream!

#### Internal DO Endpoints

1. **`POST /internal/acquire`** (called atomically BEFORE `env.AI.run()`):
   - Request: `{ clientId, requestId, estimatedNeurons, nowMs }`
   - Atomic SQLite transaction checks in exact order:
     1. Prune expired `in_flight` rows (`expires_at <= nowMs`): **commit** their `reserved_neurons` into `committed_neurons`, subtract from `reserved_neurons`, increment `total_requests` and `client_daily.requests_used`, delete expired row.
     2. If `in_flight` has row with `request_id = requestId` OR `client_id = clientId`: return `{ allowed: false, status: 409, code: "DUPLICATE_IN_FLIGHT", retryAfterSec: 3 }`.
     3. Check global cap: `committed_neurons + reserved_neurons + estimatedNeurons > GLOBAL_DAILY_NEURON_CAP` -> return `{ allowed: false, status: 429, code: "DAILY_BUDGET_CAP", retryAfterSec: secondsUntilUtcMidnight, quota }`.
     4. Check client daily cap: `client.requests_used >= CLIENT_DAILY_REQUEST_LIMIT` -> return `{ allowed: false, status: 429, code: "QUOTA_EXCEEDED", retryAfterSec: secondsUntilUtcMidnight, quota }`.
     5. Prune `rpm_window_json` older than `nowMs - 60000`; if `len >= CLIENT_RPM_LIMIT` -> return `{ allowed: false, status: 429, code: "RPM_LIMIT_EXCEEDED", retryAfterSec: ceil((oldest + 60000 - nowMs) / 1000), quota }`.
     6. Commit reservation: insert `in_flight(requestId, clientId, dayUtc, estimatedNeurons, nowMs + IN_FLIGHT_TTL_MS)`, increment `global_daily.reserved_neurons += estimatedNeurons`, append `nowMs` to `rpm_window_json`. Return `{ allowed: true, leaseId: requestId, reservedNeurons: estimatedNeurons, quota }`.
2. **`POST /internal/reconcile`** (called via `ctx.waitUntil` in `finally` AFTER `env.AI.run()`):
   - Request: `{ clientId, requestId, billedUpstream: boolean, billedNeurons: number, nowMs }`
   - Atomic SQLite transaction:
     - Look up `in_flight` row for `requestId`; if absent (already finalized/expired), return current `quota` idempotently without double-counting.
     - Delete `in_flight` row and decrement `global_daily.reserved_neurons = Math.max(0, reserved_neurons - row.reserved_neurons)`.
     - If `billedUpstream === true`: add `Math.max(1, billedNeurons)` to `global_daily.committed_neurons`, increment `global_daily.total_requests += 1`, and increment `client_daily.requests_used += 1`.
     - If `billedUpstream === false` (valid ONLY when `env.AI.run()` was never invoked): do not increment `committed_neurons` or `requests_used`.
     - Return updated `quota` snapshot.
3. **`GET /internal/status?clientId=<uuid>`**:
   - Commits any expired leases & prunes old RPM timestamps; returns `{ quota, globalBudgetAvailable, globalBudgetPercentUsed, resetAt }`.

---

## 4. Auto Model Router Contract (`src/core/model-router.js`)

### 4.1 Execution Modes (Lanes)

| Lane ID | Description | Requires Key? | Cloud? | Allowed in `localOnly`? |
|---|---|---|---|---|
| `guest_free` | Cloudflare Worker Free Guest Gateway | No (`clientId` UUID only; requires explicit opt-in & host permission) | Yes | **NO** |
| `openrouter_oauth` | OpenRouter via OAuth PKCE user key (`TRUSTED_CONTEXTS`) | OAuth key | Yes | **NO** |
| `byok` | User's own API key (`gemini`, `openrouter`, remote HTTPS `custom`) | Yes | Yes | **NO** |
| `local_ai` | Local loopback endpoint (`127.0.0.1` / `localhost` / `[::1]`) | Optional | No | **YES (ONLY lane)** |

### 4.2 Settings Additions, Upgrade Migration & Per-Lane Consent

```js
// Extended fields in chrome.storage.local `comiclens_settings` (TRUSTED_CONTEXTS):
{
  routingMode: 'auto', // 'auto' | 'manual'
  activeLane: 'byok', // migrated for existing users; 'guest_free' ONLY on fresh install or explicit opt-in
  permittedLanes: [], // ONLY lanes explicitly enabled by user
  consentedLanes: {
    guest_free: false,
    openrouter_oauth: false,
    byok: false,
    local_ai: false
  },
  guestGatewayUrl: 'https://comiclens-guest-gateway.nhutlmao251.workers.dev',
  guestClientId: '<uuid-v4>',
  openrouterOAuth: {
    connected: false,
    apiKey: '', // STRIPPED by sanitizeSettingsForContent()!
    userId: '',
    connectedAt: 0
  }
}
```

#### Mandatory Upgrade Migration Rules (Prevents Unapproved Sends)

1. **Existing installs** (stored `comiclens_settings` exists without `activeLane`):
   - If `localOnly === true` OR (`activeProvider === 'custom'` AND `validateEndpointUrl(customEndpoint, { localOnly: true }).isLoopback`):
     - `activeLane = 'local_ai'`, `permittedLanes = ['local_ai']`, `routingMode = 'manual'`.
   - Else (`gemini`, `openrouter`, or remote HTTPS `custom`):
     - `activeLane = 'byok'`, `permittedLanes = ['byok']`, `routingMode = 'manual'`.
   - Migrate legacy `consentAccepted === true` **ONLY** into `consentedLanes[migratedActiveLane] = true` (all other lanes remain `false`, including `consentedLanes.guest_free = false`).
   - **NEVER** auto-add `'guest_free'` to `permittedLanes` on upgrade; existing BYOK/local users must opt in explicitly.
2. **Fresh installs** (no stored `comiclens_settings`):
   - `activeLane = 'guest_free'`, `permittedLanes = []`, `consentedLanes = { guest_free: false, openrouter_oauth: false, byok: false, local_ai: false }`.
   - Before the first translation on `guest_free`, Popup/Toolbar displays the provider disclosure (Cloudflare Guest Gateway, data sent = comic image + summary + Glossary, no page URL/cookies) and obtains explicit opt-in + optional host permission for the gateway origin, setting `consentedLanes.guest_free = true` and adding `'guest_free'` to `permittedLanes`.
3. **Content Script Sanitization:**
   - `sanitizeSettingsForContent(settings)` MUST strip BOTH `apiKeys` AND `openrouterOAuth.apiKey`, exposing only `openrouterConnected: Boolean(settings.openrouterOAuth?.connected && settings.openrouterOAuth?.apiKey)`, `consentedLanes`, `activeLane`, and `hasActiveCredential`.

### 4.3 Candidate Filtering & S/A/B/C/D Selection Algorithm

Given `(catalog, settings, { seriesId, chapterId, language = 'auto', excludeModelKeys = [] })`:

1. **Hard `localOnly` Boundary (FIRST CHECK):**
   - If `settings.localOnly === true`:
     - Restrict candidates strictly to `lane === 'local_ai'` with `validateEndpointUrl(endpoint, { localOnly: true }).ok === true`.
     - If none valid, return `{ ok: false, code: 'LOCAL_ONLY_BLOCKED', error: '...' }`. Never inspect or return any cloud candidate.
2. **Per-Lane Consent Gate:**
   - A candidate whose `lane` does not have `settings.consentedLanes?.[lane] === true` is NEVER eligible (`code: 'CONSENT_REQUIRED'`).
3. **Manual Mode (`settings.routingMode === 'manual'`):**
   - Return exact user-configured `(activeLane, activeProvider, model)` without auto-substituting models (honors `implementation_plan.md:36`: *"Không tự thay model khi model cũ ngừng hoạt động"*).
4. **Chapter Model Pinning Check (in `auto` mode):**
   - Key: `chapterKey = "${seriesId}::${chapterId}"`.
   - If chapter already has a pinned `{ lane, provider, modelId, configVersion }` AND `configVersion === settings.configVersion` AND the model is still within the allowed lane set, `status === 'active'`, `autoEligible === true`, `verifiedAt !== null`, not in `excludeModelKeys`, and not tripped in circuit-breaker:
     - **Return the pinned model** (ensures consistent translation style & coordinate calibration across the entire chapter).
5. **Allowed Lane Pool (Strict `allowProviderFallback` Enforcement):**
   - If `settings.allowProviderFallback !== true`:
     - **STRICTLY restrict candidates to `candidate.lane === settings.activeLane` ONLY.** Auto Router MUST NEVER cross into another lane without `allowProviderFallback === true`.
   - If `settings.allowProviderFallback === true` (and `!settings.localOnly`):
     - Primary pass searches `settings.activeLane` first; other lanes in `settings.permittedLanes` (that also have `consentedLanes[lane] === true` and valid credentials) are eligible ONLY if `settings.activeLane` has zero healthy eligible candidates or during explicit `selectFallbackModel`.
6. **Candidate Eligibility Filter:**
   - `model.status === 'active'` (or `'degraded'` only if zero `'active'` candidates exist in the allowed lane)
   - `model.autoEligible === true` AND `model.verifiedAt !== null`
   - Required credentials & host permissions exist for `model.lane`
   - Not in `excludeModelKeys` and circuit-breaker not open (`cooldownUntil <= now`)
7. **Deterministic Ranking Within Lane:**
   - Tier score for target `lang` (`ja | ko | zh | en`; if `'auto'`, average across `ja/ko/zh/en`): `S=5, A=4, B=3, C=2, D=1`.
   - Sort by: highest `tier[lang]` -> `supportsJsonSchema === true` -> most recent `verifiedAt` -> lowest recent error rate -> deterministic lexical `id`.
8. **Pin & Return:**
   - Persist chapter pin `{ lane, provider, modelId, configVersion, pinnedAt }`.
   - Cache key (`buildCacheKey`) MUST record the **actual resolved** `{ provider, model }` so cache entries never mix across models.

### 4.4 Fallback Policy & Circuit Breaker

- `selectFallbackModel({ failedCandidate, errorCode, settings, catalog, language, excludeModelKeys, now })`:
  - **NEVER** fallback to cloud when `settings.localOnly === true`.
  - **Same-lane model rotation** (within `settings.activeLane`, e.g., `guest_free` model A `UNSUPPORTED_MODEL` / `422` -> another verified `guest_free` model B) is allowed in `routingMode: 'auto'` ONLY if `errorCode` is model-specific (NOT `QUOTA_EXCEEDED`, `DAILY_BUDGET_CAP`, or `401`/`403`).
  - **Cross-lane fallback** (e.g., `guest_free` hits `DAILY_BUDGET_CAP`/`QUOTA_EXCEEDED` -> `openrouter_oauth` or `byok`) is allowed **ONLY** when ALL of:
    1. `settings.allowProviderFallback === true`
    2. `!settings.localOnly`
    3. Target lane is explicitly in `settings.permittedLanes` AND `settings.consentedLanes[targetLane] === true`
    4. Target lane has valid credentials & granted host permission
  - On fallback success, update chapter pin to the working model and record actual `{ provider, model }` in telemetry & cache key.

### 4.5 Exported Module Interface (`src/core/model-router.js`)

```js
export const TIER_SCORE = { S: 5, A: 4, B: 3, C: 2, D: 1 };

export function resolveLaneForProvider(provider, customEndpoint = '');
export function resolveAllowedLanes(settings);
export function selectModelForChapter({
  catalog,
  settings,
  chapterPin = null,
  language = 'auto',
  excludeModelKeys = [],
  now = Date.now()
});
export function selectFallbackModel({
  catalog,
  settings,
  failedCandidate,
  errorCode,
  language = 'auto',
  excludeModelKeys = [],
  now = Date.now()
});
export function recordModelHealth(healthMap, modelKey, { ok, errorCode = '', now = Date.now() });
```

---

## 5. OpenRouter OAuth PKCE Contract (Phase 4)

### 5.1 Manifest & Permission Requirements

- `manifest.json`:
  - Add `"identity"` to `"permissions"` (required for `chrome.identity.getRedirectURL` and `chrome.identity.launchWebAuthFlow`).
  - Declare first-party API origins (`"https://comiclens-guest-gateway.nhutlmao251.workers.dev/*"`, `"https://openrouter.ai/*"`, alongside `"https://generativelanguage.googleapis.com/*"`) in `"host_permissions"` (keeping arbitrary `"https://*/*"` & loopback in `"optional_host_permissions"`).
  - Popup checks `chrome.permissions.contains({ origins: [...] })` first and falls back to `chrome.permissions.request` inside the click gesture if host access was manually revoked; `service-worker.js` retains defense-in-depth `chrome.permissions.contains(...)`, `consentedLanes`, and `localOnly` checks before any cloud request.

### 5.2 Cryptographic PKCE Specification (`S256` Only)

- **`code_verifier`:** 32 cryptographically random bytes (`crypto.getRandomValues(new Uint8Array(32))`), Base64URL-encoded without padding (`+` -> `-`, `/` -> `_`, strip `=`; 43 ASCII chars).
- **`code_challenge`:** `base64url(SHA-256(ASCII(code_verifier)))`.
- **`code_challenge_method`:** Strictly `"S256"` (never `"plain"`).
- **Verifier Lifetime & Storage:**
  - Created and kept **exclusively inside the Background Service Worker** (never in `popup.js` — opening the OAuth popup closes the extension popup and destroys its JS context).
  - Stored in ephemeral in-memory map / `chrome.storage.session` (`TRUSTED_CONTEXTS`) with `5-minute` TTL, single-use, and deleted immediately in `finally` after exchange or failure.

### 5.3 End-to-End OAuth Flow (Service Worker Driven)

1. **User clicks "Kết nối OpenRouter" in Popup:**
   - Popup verifies `!effectiveLocalOnly` (strictly blocked if `localOnly` is checked OR saved).
   - Popup requests optional host permission `https://openrouter.ai/*` inside the click user gesture.
   - Popup sends `{ type: 'POPUP_OPENROUTER_OAUTH_START', localOnly: $('chk-local-only').checked }`.
2. **Service Worker initiates auth:**
   - Re-checks `effectiveLocalOnly = Boolean(msg.localOnly || settings.localOnly)`. If `true`, immediately returns `{ ok: false, code: 'OAUTH_LOCAL_ONLY_BLOCKED', error: '...' }`.
   - Verifies `chrome.permissions.contains({ origins: ['https://openrouter.ai/*'] })`.
   - Computes redirect URI: `const callbackUrl = chrome.identity.getRedirectURL('openrouter-callback');` -> `https://<extension-id>.chromiumapp.org/openrouter-callback`.
   - Generates `code_verifier` and `code_challenge` (`S256`).
   - Builds authorize URL:
     ```text
     https://openrouter.ai/auth?callback_url=<encodeURIComponent(callbackUrl)>&code_challenge=<code_challenge>&code_challenge_method=S256
     ```
   - Calls `const redirectedUrl = await chrome.identity.launchWebAuthFlow({ url: authorizeUrl, interactive: true });`.
3. **Callback Validation:**
   - Verify `redirectedUrl` starts with exact `callbackUrl` origin + path prefix (`OAUTH_ORIGIN_MISMATCH` otherwise).
   - Extract `code = new URL(redirectedUrl).searchParams.get('code')`. Reject if missing/empty (`OAUTH_NO_CODE`).
4. **Key Exchange (in Service Worker ONLY):**
   - Request:
     ```http
     POST https://openrouter.ai/api/v1/auth/keys HTTP/1.1
     Content-Type: application/json
     ```
     Body:
     ```json
     {
       "code": "<auth_code>",
       "code_verifier": "<code_verifier>",
       "code_challenge_method": "S256"
     }
     ```
   - `fetch(..., { method: 'POST', redirect: 'error', signal })` with `15,000 ms` timeout. No `Authorization` header.
   - Expected `200 OK` JSON response:
     ```json
     {
       "key": "sk-or-v1-...",
       "user_id": "user_..."
     }
     ```
   - Validate `typeof data.key === 'string' && data.key.trim().length >= 16`.
5. **Secure Storage (`TRUSTED_CONTEXTS` ONLY):**
   - Call `chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })`.
   - Persist in `comiclens_settings`:
     ```js
     openrouterOAuth: {
       connected: true,
       apiKey: data.key.trim(),
       userId: typeof data.user_id === 'string' ? data.user_id : '',
       connectedAt: Date.now()
     }
     ```
   - Mark `consentedLanes.openrouter_oauth = true`, add `'openrouter_oauth'` to `permittedLanes`, bump `configVersion`, prune stale jobs, and broadcast sanitized `SETTINGS_UPDATED` (without `apiKey`).
   - Never log `data.key`, `code`, or `code_verifier`.

### 5.4 Disconnect & Revoke Flow

- Popup sends `{ type: 'POPUP_OPENROUTER_OAUTH_DISCONNECT' }`.
- Service Worker executes:
  1. Clears `openrouterOAuth` to `{ connected: false, apiKey: '', userId: '', connectedAt: 0 }`.
  2. Removes `'openrouter_oauth'` from `permittedLanes` and sets `consentedLanes.openrouter_oauth = false`. If `activeLane === 'openrouter_oauth'`, switches `activeLane` safely to `'local_ai'` (if `localOnly`) or `'byok'` (if a BYOK key exists) or `'guest_free'` (without setting `consentedLanes.guest_free = true` if not already opted in).
  3. Bumps `configVersion`, cancels stale jobs, and broadcasts sanitized `SETTINGS_UPDATED`.
  4. Returns:
     ```json
     {
       "ok": true,
       "disconnected": true,
       "revokeDashboardUrl": "https://openrouter.ai/settings/keys"
     }
     ```
- UI confirms local key deletion from `TRUSTED_CONTEXTS` and displays a safe link (`https://openrouter.ai/settings/keys`) so the user can also revoke the key server-side on OpenRouter if desired.

### 5.5 Popup <-> Service Worker OAuth Messages

| Message Type | Direction | Request | Response |
|---|---|---|---|
| `POPUP_OPENROUTER_OAUTH_START` | Popup -> SW | `{ type, localOnly?: boolean }` | `{ ok: true, connected: true, userId, connectedAt }` or `{ ok: false, code, error }` |
| `POPUP_OPENROUTER_OAUTH_DISCONNECT` | Popup -> SW | `{ type }` | `{ ok: true, disconnected: true, revokeDashboardUrl }` |
| `POPUP_OPENROUTER_OAUTH_STATUS` | Popup -> SW | `{ type }` | `{ ok: true, connected: boolean, userId: string, connectedAt: number }` (NEVER returns `apiKey`!) |

### 5.6 OAuth Error Codes

- `OAUTH_LOCAL_ONLY_BLOCKED` — `localOnly` is active (saved or checked in UI).
- `OAUTH_PERMISSION_REQUIRED` — `https://openrouter.ai/*` host permission not granted.
- `OAUTH_CANCELLED` — User closed the auth window before completing login.
- `OAUTH_ORIGIN_MISMATCH` — Callback URL did not match `chrome.identity.getRedirectURL`.
- `OAUTH_NO_CODE` — Callback URL lacked `code` parameter.
- `OAUTH_EXCHANGE_FAILED` — `POST /api/v1/auth/keys` failed or returned invalid JSON/key.

---

## 6. Cross-Phase Integration Checklist

| Phase | Owner Scope | Consumes from Contract | Produces |
|---|---|---|---|
| **Phase 2** | `worker/` | Sections 0, 1, 2, 3 | Cloudflare Worker (`/v1/health`, `/v1/models`, `/v1/quota`, `/v1/translate`) + SQLite `QuotaManager` DO (fail-safe expired-lease commit + `ctx.waitUntil` reconcile) + `wrangler.toml` + live CPU/Neuron calibration + Worker unit tests |
| **Phase 3** | `src/core/model-catalog.js`, `src/core/model-router.js`, `src/background/ai-client.js`, `src/background/job-queue.js` | Sections 0, 1, 2, 4 | Guest Gateway adapter, unified catalog with `lane` + `verifiedAt` gate, upgrade migration + per-lane consent, chapter-pinned S/A/B/C/D Auto Model Router, strict `localOnly` & `allowProviderFallback` boundary |
| **Phase 4** | `manifest.json`, `src/background/oauth.js`, `src/background/service-worker.js`, `src/popup/*` | Sections 1.1, 4, 5 | OpenRouter OAuth PKCE (`S256`) in SW, `identity` + first-party API `host_permissions` (`comiclens-guest-gateway`, `openrouter.ai`), defense-in-depth permission/consent/`localOnly` checks, lane switcher & Free Guest opt-in UI, disconnect/revoke flow |
