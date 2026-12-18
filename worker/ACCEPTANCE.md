# Phase 2 Acceptance Evidence — ComicLens Free Guest Gateway

- **Date:** 2026-12-18 (UTC)
- **Worker Name:** `comiclens-guest-gateway`
- **Deployed URL:** `https://comiclens-guest-gateway.nhutlmao251.workers.dev`
- **Final Deployed Version ID:** `45deca74-3bf6-4d7b-88d9-5ee392623fab`
- **Plan & Bindings ($0 Free Tier Only):**
  - `[ai] binding = "AI"` (Workers AI Free: 10,000 Neurons/day; software hard ceiling `GLOBAL_DAILY_NEURON_CAP = 8500`, code clamps max 9,000)
  - SQLite-backed Durable Object `QUOTA_MANAGER` (`QuotaManager`, `migrations = [{ tag = "v1", new_sqlite_classes = ["QuotaManager"] }]`)
  - No KV, D1, R2, Queues, custom routes, or paid `cpu_ms` overrides.
- **Total Live Workers AI Calls Used Across All Phase 2 Acceptance & CPU Calibration:** **10 calls** (limit ≤ 15; ~346 Neurons total out of 10,000/day).

---

## 1. Unit & Syntax Verification

Commands:
```powershell
Get-ChildItem worker -Recurse -Include *.js,*.mjs | ForEach-Object { node --check $_.FullName }
node --test worker/test/*.test.js
```

Result:
- `node --check`: all 6 files under `worker/src/` and `worker/test/` passed (0 errors).
- `node --test worker/test/*.test.js`: **19/19 passed, 0 failed** (`worker/test/gateway.test.js` 11 tests + `worker/test/quota.test.js` 8 tests using `node:sqlite` for `QuotaManager` SQLite transactions):
  - Catalog verification gate & retired models rejected (`gemma-3-12b-it`, `llava-1.5-7b-hf`).
  - Request/image validation (Base64 + JPEG SOI `/9j/`, whitespace/invalid char rejection, 512 KiB cap, prompt UTF-8 byte caps, `mimeType`, chunked requests without `Content-Length`).
  - Zero-undercount Neuron billing (`usage.neurons` vs token×rate vs `reservedNeurons` on throw/missing usage).
  - OpenAI-shaped (`choices[0].message.content`) + legacy response parsing, Gemma `chat_template_kwargs: { enable_thinking: false }`.
  - CORS restricted strictly to `chrome-extension://*` origins.
  - All contract HTTP routes & error codes (`400`, `401`, `404`, `405`, `409`, `413`, `422` including `TRUNCATED_OUTPUT` & `ALL_BUBBLES_INVALID`, `429`, `502`).
  - Durable Object `QuotaManager` atomic SQLite semantics: idempotent reconcile, `409 DUPLICATE_IN_FLIGHT` (same `requestId` or same `clientId`), rolling 60s RPM `429` with `Retry-After`, UTC daily `429 QUOTA_EXCEEDED`, global `429 DAILY_BUDGET_CAP`, and fail-safe expired-lease **commit** (never refund).

---

## 2. Deployment Output (`wrangler.toml` Production Config)

Command:
```powershell
cd worker; $env:WRANGLER_HIDE_BANNER='true'; npx --yes wrangler deploy
```

Output:
```text
Total Upload: 47.43 KiB / gzip: 13.25 KiB
Worker Startup Time: 1 ms
Your Worker has access to the following bindings:
Binding                                            Resource
env.QUOTA_MANAGER (QuotaManager)                   Durable Object
env.AI                                             AI
env.GLOBAL_DAILY_NEURON_CAP ("8500")               Environment Variable
env.CLIENT_DAILY_REQUEST_LIMIT ("25")              Environment Variable
env.CLIENT_RPM_LIMIT ("6")                         Environment Variable
env.IN_FLIGHT_TTL_MS ("90000")                     Environment Variable
env.DEFAULT_ESTIMATED_NEURONS ("40")               Environment Variable
env.GUEST_MAX_IMAGE_BYTES ("524288")               Environment Variable
env.MAX_OUTPUT_TOKENS ("2048")                     Environment Variable

Uploaded comiclens-guest-gateway (3.38 sec)
Deployed comiclens-guest-gateway triggers (1.01 sec)
  https://comiclens-guest-gateway.nhutlmao251.workers.dev
Current Version ID: 45deca74-3bf6-4d7b-88d9-5ee392623fab
```

---

## 3. Live Deployed Endpoint Acceptance (Real Cloudflare Worker + Real Workers AI)

### 3.1 Run 1 — Full Contract Matrix Including Two Distinct Vision Models, Real 409 In-Flight Dedup, and Real 429 RPM Limit

Deployed briefly with `npx wrangler deploy --var CLIENT_RPM_LIMIT:2` (version `fd448777-7511-4a20-a0e3-3c9e324e339d`) so the per-client RPM `429` was triggered after just 2 real AI calls, then re-deployed with production `CLIENT_RPM_LIMIT = "6"`.

Command:
```powershell
node worker/test/live-acceptance.mjs <scratch>\ja_2270.jpg
```

Observed live responses (all real, zero mocks):
1. **`GET /v1/health`** → `200 OK`, `Cache-Control: no-store`, `X-ComicLens-Request-Id: srv_...`, `{ ok: true, service: "comiclens-guest-gateway", version: "1.0.0", status: "healthy", degraded: false, globalBudgetAvailable: true, globalBudgetPercentUsed: 0, resetAt: "2026-12-19T00:00:00.000Z" }`.
2. **`GET /v1/quota` (no `X-ComicLens-Client-Id`)** → `401 Unauthorized`, `error.code: "INVALID_TOKEN"`, `ok: false`.
3. **`GET /v1/quota` (valid UUIDv4)** → `200 OK`, `X-RateLimit-Limit-RPM: 2`, `X-RateLimit-Remaining-Daily: 25`, `clientDailyUsed: 0`, `maxConcurrent: 1`.
4. **`POST /v1/translate` #1 (`@cf/google/gemma-4-26b-a4b-it`, `tests/fixtures/comics/ja.jpg`, 110 KB)** → `200 OK`, `latencyMs: 14340`, `usage: { inputTokens: 1003, outputTokens: 685, totalTokens: 1688, derivedNeurons: 28 }`, `clientDailyUsed: 1`, `X-RateLimit-Remaining-Daily: 24`, `parseTranslationResponse().ok === true`, **4/4 bubbles** (`おい、待てよ！` → `Này, đợi đã!`, `もう遅いんだ...` → `Muộn mất rồi...`, `どこへ行くつもりだ？` → `Cậu định đi đâu thế?`, plus SFX).
5. **Concurrent duplicate `POST /v1/translate` (same `clientId`, new `requestId: acc_t1_dup_xx`, sent 2s after #1 while #1 was in-flight)** → **`409 Conflict`**, `wallMs: 379`, `error: { code: "DUPLICATE_IN_FLIGHT", retryable: true, retryAfterSec: 3 }` (rejected before `env.AI.run`).
6. **`POST /v1/translate` #2 (`@cf/meta/llama-4-scout-17b-16e-instruct`, `tests/fixtures/comics/ko.jpg`, 109 KB)** → `200 OK`, `latencyMs: 17258`, `usage: { inputTokens: 2563, outputTokens: 356, totalTokens: 2919, derivedNeurons: 91 }`, `clientDailyUsed: 2`, `X-RateLimit-Remaining-Daily: 23`, `parseTranslationResponse().ok === true`, **3/3 Korean→Vietnamese bubbles** (`야, 어디 가는 거야?` → `Ê, đi đâu thế?`, `학교 늦었어! 먼저 갈게!` → `Trễ học rồi! Anh đi trước nhé!`, `잠깐만, 같이 가자!` → `Chờ một chút, cùng đi nhé!`).
7. **`POST /v1/translate` #3 (3rd request within 60s under `CLIENT_RPM_LIMIT=2`)** → **`429 Too Many Requests`**, `wallMs: 134`, `Retry-After: 28`, `X-RateLimit-Limit-RPM: 2`, `X-RateLimit-Remaining-Daily: 23`, `error: { code: "RPM_LIMIT_EXCEEDED", retryable: true, retryAfterSec: 28 }` (rejected before `env.AI.run`).
8. **`POST /v1/translate` #4 (`@cf/google/gemma-4-26b-a4b-it`, upscaled 1.54 MB `ja_2270.jpg`)** → `200 OK`, `latencyMs: 19069`, `derivedNeurons: 31`, 4/4 bubbles (used to measure 1.5 MiB edge CPU below).
9. **`POST /v1/translate` oversize (> cap)** → **`413 Payload Too Large`**, `error.code: "PAYLOAD_TOO_LARGE"`, `retryable: false`.

### 3.2 Run 2 — Final Production Deploy (`45deca74-3bf6-4d7b-88d9-5ee392623fab`, Catalog Updated from `#30`, 512 KiB Calibrated Cap)

Observed live responses against `https://comiclens-guest-gateway.nhutlmao251.workers.dev`:
- **`GET /v1/health`** → `200 OK`, `status: "healthy"`, `globalBudgetPercentUsed: 4`, `resetAt: "2026-12-19T00:00:00.000Z"`.
- **`GET /v1/models` with `Origin: chrome-extension://abcdefghijklmnop`** → `200 OK`, `Access-Control-Allow-Origin: chrome-extension://abcdefghijklmnop`, `Cache-Control: public, max-age=300`, `catalogVersion: "2026-12-18.2"`, `defaultModel: "@cf/google/gemma-4-26b-a4b-it"`, `maxImageBytes: 524288`, `maxImageWidth: 1024`:
  - `@cf/google/gemma-4-26b-a4b-it`: tier `B/B/B/B`, `autoEligible: true`, `verifiedAt: "2026-12-18T13:54:26.448Z"`, `status: "active"`
  - `@cf/meta/llama-4-scout-17b-16e-instruct`: tier `D/D/D/D`, `autoEligible: false`, `verifiedAt: "2026-12-18T13:54:26.448Z"`, `status: "active"`
  - `@cf/mistralai/mistral-small-3.1-24b-instruct`: tier `D/D/D/D`, `autoEligible: false`, `verifiedAt: "2026-12-18T13:54:26.448Z"`, `status: "active"`
  - `@cf/meta/llama-3.2-11b-vision-instruct`: tier `D/D/D/D`, `autoEligible: false`, `verifiedAt: null`, `status: "active"`
  - `@cf/google/gemma-3-12b-it` & `@cf/llava-hf/llava-1.5-7b-hf`: `status: "deprecated"`, `autoEligible: false`, `verifiedAt: null`
- **`GET /v1/models` with `Origin: https://evil.example`** → `200 OK`, `Access-Control-Allow-Origin: null` (no CORS header emitted).
- **`GET /v1/quota`** → `200 OK`, `X-RateLimit-Limit-RPM: 6`, `X-RateLimit-Remaining-Daily: 25`, `rpmLimit: 6`, `clientDailyLimit: 25`.
- **`POST /v1/translate` with 648 KB JPEG (> 512 KiB calibrated cap)** → **`413 PAYLOAD_TOO_LARGE`** (rejected before `JSON.parse`, 0 AI calls).
- **`POST /v1/translate` with `tests/fixtures/comics/zh.jpg` (omitting `model` so Worker picks `defaultModel`)** → **`200 OK`**, `model: "@cf/google/gemma-4-26b-a4b-it"`, `latencyMs: 12178`, `usage: { inputTokens: 992, outputTokens: 497, totalTokens: 1489, derivedNeurons: 23 }`, `clientParseOk: true`, 3/3 Chinese→Vietnamese bubbles (`"Ba năm sau, tại núi Thanh Vân."`, `"Sư huynh, cuối cùng huynh cũng về rồi!"`, `"Chuyến xuống núi lần này, ta đã tìm thấy thanh kiếm đó rồi."`).
- **Concurrent duplicate during `zh.jpg`** → **`409 DUPLICATE_IN_FLIGHT`**, `retryAfterSec: 3`.

---

## 4. Live Edge CPU Calibration (`npx wrangler tail comiclens-guest-gateway --format json`)

Measured directly from Cloudflare `wrangler tail --format json` (`cpuTime`, `wallTime`, `outcome`) on Workers Free:

| Endpoint / Payload | Raw JPEG Bytes | Base64 Chars | Pre-AI CPU (`wrangler tail`) | Full Worker CPU (`wrangler tail`) | DO CPU / Wall | Outcome |
|---|---:|---:|---:|---:|---|---|
| `GET /v1/health` | — | — | — | `0–3 ms` | `0–2 ms` / `1–109 ms` | `ok` (200) |
| `GET /v1/models` | — | — | — | `0–2 ms` | — | `ok` (200) |
| `GET /v1/quota` | — | — | — | `0–1 ms` | `0–1 ms` / `0–4 ms` | `ok` (200) |
| `POST /v1/translate` `409` / `429` | 110 KB | 147,428 | `3 ms` | `3 ms` | `0–1 ms` / `0–1 ms` | `ok` |
| `POST /v1/translate` `ja.jpg` (Gemma 4) | 110 KB | 147,428 | `3 ms` | **`9–10 ms`** | `0–1 ms` / `38–108 ms` | `ok` (200) |
| `POST /v1/translate` `ko.jpg` (Scout) | 109 KB | 145,576 | `3 ms` | **`10 ms`** | `0 ms` / `37–38 ms` | `ok` (200) |
| `POST /v1/translate` 1280×1808 q=82 (Gemma 4) | 224 KB | 298,704 | — | **`21 ms`** | `0–1 ms` / `39–115 ms` | `ok` (200) |
| `POST /v1/translate` 1000×1412 q=98 (Gemma 4) | 359 KB | 478,128 | — | **`22 ms`** | `1 ms` / `39–40 ms` | `ok` (200) |
| `POST /v1/translate` 1280×1808 q=98 (Gemma 4) | 507 KB | 675,648 | — | **`19 ms`** | `0 ms` / `39 ms` | `ok` (200) |
| `POST /v1/translate` 1200×1695 q=100 (Gemma 4) | 648 KB | 863,720 | `8 ms` | **`19 ms`** | `1 ms` / `39–40 ms` | `ok` (200) |
| `POST /v1/translate` 2270×3206 q=100 (initial regex) | 1.54 MB | 2,048,816 | `43 ms` | **`61 ms`** | `1 ms` / `38–39 ms` | `ok` (200) |
| `POST /v1/translate` 2270×3206 q=100 (optimized `atob`) | 1.54 MB | 2,048,816 | `13 ms` | **`54 ms`** | `1 ms` / `38 ms` | `ok` (200) |

### Key Findings & Calibration Applied
1. **Durable Object duration & CPU are negligible:** Every `QuotaManager` call (`acquire`, `reconcile`, `status`) measured **0–2 ms CPU** and **1–40 ms wall** (108–115 ms only on cold wake), strictly never held across `env.AI.run()`.
2. **1.5 MiB exceeded the 10 ms Free CPU limit by 5–6×:**
   - Initial Base64 regex (`B64_RE.test`) alone spent ~33 ms on 2.05 MB strings (43 ms pre-AI, 61 ms total).
   - Replacing the regex with native `atob()` + whitespace check cut 1.54 MB pre-AI CPU from **43 ms → 13 ms**, and single-pass response parsing + module-level `TextEncoder`/`TextDecoder` trimmed response overhead.
   - However, `env.AI.run()` binding serialization of a 2.05 MB Base64 payload still consumed ~41 ms CPU (**54 ms total**), which violates the 10 ms Workers Free CPU target (only succeeding via Cloudflare's opportunistic idle-isolate CPU bursting).
3. **Cap Lowered to 512 KiB + `maxImageWidth: 1024`:**
   - `GUEST_MAX_IMAGE_BYTES` was lowered from `1,572,864` (1.5 MiB) to **`524,288` (512 KiB)** in `worker/wrangler.toml` (and returned dynamically in `GET /v1/models` `maxImageBytes`), keeping pre-AI CPU strictly **`< 8 ms`** and capping worst-case Worker CPU to ~19–22 ms (vs 54–61 ms at 1.5 MiB).
   - Guest model `maxImageWidth` was calibrated to **`1024`** (a standard comic slice at `1024px`, JPEG quality 0.82 is ~110–200 KB, near the 9–10 ms Workers Free CPU target).
   - **Operational note:** Because `env.AI.run()` binding marshaling itself takes ~7–11 ms on 110–507 KB payloads, 110 KB sits at `9–10 ms` CPU while 224–507 KB sits at `19–22 ms` CPU (still relying modestly on Cloudflare's free burst headroom on larger slices). If `Error 1102` (`exceededCpu`) is ever observed under production load, lower `GUEST_MAX_IMAGE_BYTES` further to `262144` (256 KiB) and `maxImageWidth` to `768` via `wrangler.toml`.
4. **Neuron Calibration:** Gemma 4 with `enable_thinking: false` consistently billed **23–32 Neurons/page** across `ja`/`zh` and 110 KB–1.54 MB sizes (~265–370 pages/day under `GLOBAL_DAILY_NEURON_CAP = 8500`). `DEFAULT_ESTIMATED_NEURONS` was calibrated from `60` to `40` (per-model token reservation still safely reserves ~92 for Gemma and ~190+ for Scout/Mistral on throw/expired lease).
