# ComicLens AI v2 — Real Chrome 159 PP-OCRv5 & Fair A/B/C Benchmark

Date: 2026-12-18T17:53:36.265Z
Chrome: `Chrome/159.0.8154.112` · Artifact: `dist/comiclens-ai-v1.0.0.zip` (extracted & loaded via CDP `Extensions.loadUnpacked`)
Fixed Vision source (shared identically by A and B): `tools/cf-vision-probe/results-gemma-repeat.json` (`@cf/google/gemma-4-26b-a4b-it`)

> **Honest Scope Notice:** This benchmark evaluates the **4 synthetic multi-language pages** (`ja`, `ko`, `zh`, `en` from the 12-page synthetic fixture suite rendered at 800×1130 with system fonts). It is **NOT** the 40-page real copyrighted comic scan acceptance dataset defined in `docs/ocr-context-rendering-plan.md` §8 (which remains an open post-release validation gate).

## 1. Real Chrome 159 PP-OCRv5 ONNX Runtime (WebGPU vs CPU WASM Fallback)

| Run Mode | Actual Backend | Startup ms | Inference p50 ms | Inference p95 ms | Peak JS Heap | CSP Errors | External/CDN Reqs | Console Errors |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Default (WebGPU preferred) | `webgpu` | 1017.1 ms | 84 ms | 1636.6 ms | 1.44 MiB | 0 | 0 | 0 |
| Forced CPU WASM (`--disable-gpu`) | `wasm` | 681.4 ms | 512 ms | 649.5 ms | 1.44 MiB | 0 | 0 | 0 |

- **ZIP Size Delta:** Before `174.2 KiB` → After **`11.44 MiB`** compressed (`11,994,999 B`, `32.82 MiB` uncompressed including vendored PP-OCRv5 ONNX + ORT WebGPU/WASM runtime; zero CDN dependencies).

## 2. Fair A vs B Comparison (Identical Fixed Vision Outputs)

- **A (Baseline):** Raw Vision + existing pixel `box-refiner.js` (no local detector).
- **B (+ Local PP-OCRv5 Detector):** Real Chrome 159 PP-OCRv5 detections + `text-regions.js` line grouping & Vision↔Detector reconciliation + upgraded `box-refiner.js`.

| Lang | Prec / Rec (A→B) | Text IoU≥0.5 (A→B) | Mean Text IoU (A→B) | Bubble IoU≥0.5 (A→B) | Mean Bubble IoU (A→B) | Order Acc (A→B) | Smart Mask Safe % (A→B) | Callout Fallback % (A→B) | OCR Lines / Regions | OCR Lat (Default / WASM) |
|---|---|---|---|---|---|---|---|---|---:|---|
| `ja` | 100.0%/100.0% → 100.0%/100.0% | 100.0% → **100.0%** | 0.783 → **0.783** | 100.0% → **100.0%** | 0.940 → **0.940** | 100.0% → 100.0% | 100% → 100% | 0% → 0% | 4 / 4 | 1636.6 ms / 649.5 ms |
| `ko` | 100.0%/100.0% → 100.0%/100.0% | 100.0% → **100.0%** | 0.805 → **0.805** | 100.0% → **100.0%** | 0.936 → **0.947** | 100.0% → 100.0% | 100% → 100% | 0% → 0% | 5 / 3 | 96.6 ms / 512 ms |
| `zh` | 100.0%/100.0% → 100.0%/100.0% | 100.0% → **100.0%** | 0.726 → **0.726** | 100.0% → **100.0%** | 0.933 → **0.933** | 100.0% → 100.0% | 100% → 100% | 0% → 0% | 5 / 3 | 84 ms / 506 ms |
| `en` | 100.0%/100.0% → 100.0%/100.0% | 100.0% → **100.0%** | 0.731 → **0.731** | 100.0% → **100.0%** | 0.940 → **0.940** | 100.0% → 100.0% | 100% → 100% | 0% → 0% | 6 / 3 | 83.5 ms / 638.9 ms |
| **TOTAL** | **100.0%/100.0% → 100.0%/100.0%** | **13/13 (100.0%) → 13/13 (100.0%)** | **0.763 → 0.763** | **12/12 → 12/12** | **0.937 → 0.940** | **100.0% → 100.0%** | **100% → 100%** | **0% → 0%** | — | p50 84 / 512 ms |

## 3. C (+ Auto Missing-Text Recovery — Controlled Drop-1-Bubble Test)

| Lang | Dropped Bubble | Missing Detected? | Missing Candidates | False Positives | Collage Cells | Extra Repair Budget |
|---|---|---|---:|---:|---:|---|
| `ja` | `おい、待てよ！` | YES | 1 | 0 | 1 | <= 1 call/page |
| `ko` | `야, 어디 가는 거야?` | YES | 1 | 0 | 1 | <= 1 call/page |
| `zh` | `三年后，青云山。` | YES | 1 | 0 | 1 | <= 1 call/page |
| `en` | `Meanwhile, at the old lighthouse...` | YES | 1 | 0 | 1 | <= 1 call/page |

### Live Cloudflare Free Gateway Repair Verification (`ja` Dropped-Bubble Collage)
- HTTP Status: `200` · Wall latency: `2984 ms` · Extra API calls: `1` (strictly `<= 1`)
- Expected dropped original: `おい、待てよ！`
- Live recovered original: `おい、待てよ！` → Vietnamese: `Này, đợi đã!` (`parseOk: true`)

