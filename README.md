<div align="center">

# Yomira

### Context-Aware AI Manga, Manhwa, Manhua & Comic Translator Extension

*Read raw comics naturally in Vietnamese — with local WebGPU/WASM OCR, 4-layer Timeline Character Memory, per-bubble Smart Mask typesetting, and zero-key Free Guest AI out of the box.*

<br/>

[![CI](https://github.com/Nhwt666/Yomira/actions/workflows/ci.yml/badge.svg)](https://github.com/Nhwt666/Yomira/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-160%2F160%20passing-22c55e?style=flat-square)](docs/testing-guide.md)
[![Chrome E2E](https://img.shields.io/badge/Chrome%20159%20E2E-11%2F11%20verified-0ea5e9?style=flat-square)](tools/phase5-verify/e2e-v2-results.json)
[![Manifest V3](https://img.shields.io/badge/Chrome%20%2F%20Edge-Manifest%20V3-6366f1?style=flat-square)](manifest.json)
[![Local OCR](https://img.shields.io/badge/PP--OCRv5-WebGPU%20%2B%20WASM-f59e0b?style=flat-square)](docs/ocr-architecture.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)

[Features](#-key-features) • [Visual Showcase](#-visual-showcase) • [Architecture](#-architecture) • [Quick Start](#-quick-start) • [Providers](#-hybrid-provider-ecosystem) • [Verification](#-engineering-verification)

</div>

---

## Overview

**Yomira** *(engine: ComicLens AI)* is an open-source **Manifest V3** browser extension designed to solve the hardest problems in real-world comic translation — without requiring readers to install Python, CUDA, or buy API keys on day one:

- **Context & Emotion, not rigid word-for-word machine translation:** Tracks characters, directional pronoun pairs (`A → B` independent of `B → A`), temporary fight/scene emotions, and story chronology so characters stay consistent across chapters and never leak future plot spoilers when re-reading earlier chapters.
- **Hybrid Local + Vision OCR:** Bundles **PP-OCRv5 Mobile Detection (ONNX)** via **ONNX Runtime Web** (`WebGPU` `p50 = 84 ms` with automatic `WASM CPU` fallback `p50 = 512 ms`) completely inside the extension — **0 CDN script fetches**, **0 Python/Node runtime required for reading**.
- **Clean, Modern Tokyo Ghoul UI & Artwork-Safe Rendering:** Styled in a **Tokyo Ghoul** obsidian-black & crimson Kakugan theme with custom crimson icons, compact dark-glass **Yomira** reader bar (2 primary actions + 3-way mode switcher upfront, secondary tools & presets tucked cleanly inside the `⚙` drawer), and instant switching (`Alt+T` or hold `Alt` to peek original) between **Original**, **Floating Callout** (SVG leader lines & 480px mobile stacked mode), and **Smart Mask** (pixel-refined text bounds, inscribed-ellipse background sampling, and automatic per-bubble fallback to Callout over busy hair/artwork).

---

## Visual Showcase

> Captured directly on **Google Chrome 159** running the packaged MV3 extension against live Cloudflare Workers AI (`@cf/google/gemma-4-26b-a4b-it`) and local vendored `PP-OCRv5`.

<table>
  <tr>
    <td width="55%" align="center">
      <img src="docs/images/mode2-smart-mask.png" alt="Mode 2 Smart Mask with Per-Bubble Callout Fallback" />
      <br/>
      <sub><b>Mode 2 — Smart Mask + Per-Bubble Fallback:</b> Flat speech & narration bubbles are cleanly masked and re-typeset in Vietnamese, while dialogue over dense textured artwork automatically falls back individually to Callout (<code>#3</code>) without damaging the art.</sub>
    </td>
    <td width="45%" align="center">
      <img src="docs/images/mode1-callout.png" alt="Mode 1 Floating Callout on Vertical Japanese Manga" />
      <br/>
      <sub><b>Mode 1 — Floating Callout (Vertical RTL Manga):</b> Preserves 100% of original artwork with collision-free margin cards, SVG leader lines, emotion tags, and dedicated SFX rendering.</sub>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/images/narrow-480-callout.png" alt="480px Narrow Screen Stacked Callout Layout" width="360" />
      <br/>
      <sub><b>Responsive Narrow Viewport (480px):</b> Automatically switches to numbered badges and a stacked reading list with zero horizontal overflow across <code>75% / 100% / 150%</code> zoom.</sub>
    </td>
  </tr>
</table>

---

## Key Features

### 1. Hybrid OCR & Budgeted Auto Missing-Text Recovery
- **Local Text Detection (`PP-OCRv5_mobile_det_onnx`):** Runs inside an MV3 Offscreen Document + dedicated Web Worker (`WebGPU` primary, automatic `WASM CPU` fallback). Handles vertical Japanese RTL, Korean Manhwa, Chinese Manhua, English Comics, furigana suppression, and long-strip Webtoon slicing with overlap deduplication.
- **Texture & Screentone False-Positive Filter:** Pixel-level periodicity (post-trough row/column autocorrelation) and per-side outer-ring edge analysis filter out hatching, speedlines, wavy hair, and halftone screentone before triggering recovery.
- **Strictly `<= 1` Repair Budget:** Reconciles local detections with Vision AI output, packs only genuinely missing regions into a single compact collage, persists crash-safe per-region IndexedDB checkpoints (`requested` / `resolved` / `unresolved` / `recoveredBubbles`), and aborts upstream calls if checkpoint persistence fails.

### 2. 4-Layer Timeline Context Memory (IndexedDB v2)
- **Character Memory & Timeline Safety:** Stable IDs (never merges distinct characters by duplicate name) with timeline-stamped `firstSeen`, `nameHistory`, `aliases`, `roleHistory`, and `facts` — re-reading Chapter 5 never leaks identities revealed in Chapter 80; invalidated or `needsReview` page snapshots are skipped across intra-chapter and consecutive-chapter lookups, and retranslating a page atomically replaces stale AI events on that page while recomputing deterministic pre-page cache hashes.
- **Directed Relationship Memory:** Tracks `A → B` independently from `B → A` and rejects ungrounded relationship proposals lacking verified same-direction dialogue evidence on the page.
- **Scene Memory:** Isolates temporary emotions (fights, sarcasm, flashbacks) from long-term relationships so a single argument never overwrites how characters address each other.
- **Timeline Memory & User Locks:** Pre-page (`bubbleOrder = 0`), intra-page, and post-page resolution prevent same-page future events from leaking backward; user-locked Glossary terms and pronouns (`[KHÓA]`) are enforced with visual review warnings (`⚠`) and excluded from rolling context if violated.

### 3. Stable Multi-Mode Rendering Engine
- **Mode 0 (Original):** Restores the untouched page with zero lingering overlays (`Alt` peek / `Alt+T` toggle).
- **Mode 1 (Floating Callout):** Drag-adjustable cards, SVG leader lines, collision resolution, and narrow-screen stacked fallback.
- **Mode 2 (Smart Mask):** Pixel-level box refinement (`box-refiner.js`), flat & guarded gradient reconstruction, Vietnamese font fitting (`>= 12px`), per-bubble fallback on complex art or overflow, and independent instant SFX toggle (`0` extra AI requests).
- **Long Webtoon & Pre-Sliced Support:** Decodes one slice at a time (`samplePreSlicedRegionRgba`) for both texture/screentone filtering and background sampling, eliminating blind whole-page Callout fallbacks while keeping RAM usage bounded; deterministic 2D canvas pixel reads (`willReadFrequently: true`) keep reload image hashes and cache hits stable across GPU/CPU backing switches.

### 4. Privacy & MV3 Security by Design
- **Zero CDN executable code** — ONNX Runtime Web, WASM binaries, model weights, and fonts are vendored locally with SHA-256 verification (`assets/ocr/MANIFEST.json`).
- **Zero `innerHTML` / `eval` / `new Function`** across all extension source files.
- **Strict isolation:** API keys and OAuth tokens live exclusively in `TRUSTED_CONTEXTS` (`chrome.storage.local`), never exposed to page scripts; **Local Only** mode hard-blocks every cloud endpoint.

---

## Architecture

```mermaid
flowchart LR
  A["Comic Page (Manga / Webtoon)"] --> B["Image Pipeline & Slicer"]
  B --> C["Local PP-OCRv5 ONNX<br/>(WebGPU → WASM CPU)"]
  B --> D["Auto Model Router<br/>(Guest / OAuth / BYOK / Local)"]
  C --> E["Reconciliation &<br/>Texture/Screentone Filter"]
  D --> E
  E -->|Missing Regions| F["Budgeted Repair Collage<br/>(≤ 1 req / slice, IDB Checkpoint)"]
  E -->|Complete| G["4-Layer Timeline Memory &<br/>Relationship Policy Validator"]
  F --> G
  G --> H["IndexedDB v2 Atomic Commit<br/>(DONE / PARTIAL / NEEDS_REVIEW)"]
  H --> I["Overlay Renderer<br/>Mode 0 / Callout / Smart Mask / SFX"]
```

Deep-dive documentation:
- [OCR & Computer Vision Architecture](docs/ocr-architecture.md)
- [4-Layer Context & Timeline Memory Design](docs/context-memory.md)
- [API & Gateway Contract](docs/api-contract.md)
- [Testing & Verification Guide](docs/testing-guide.md)
- [Implementation Walkthrough & Bug-Fix Log](docs/walkthrough.md)

---

## Hybrid Provider Ecosystem

```text
Yomira (ComicLens AI)
├── ⭐ Auto — Default (verified Vision models with automatic same-lane failover)
├── 🟢 Free Guest ($0 Cloudflare Workers Free — zero API key required)
│   ├── @cf/google/gemma-4-26b-a4b-it   (#1 Primary · ~27 Neurons/page)
│   └── @cf/qwen/qwen3.8-27b            (#2 Verified Automatic Fallback)
├── 🔵 Free Login
│   └── OpenRouter OAuth PKCE (S256)    (auto-rotates verified :free Vision models)
├── 🟣 Personal API (BYOK — Advanced)
│   ├── Google Gemini API (Flash / Flash-Lite)
│   ├── OpenRouter API Key
│   ├── Pollinations.ai / GroqCloud / Custom OpenAI-compatible HTTPS Endpoint
└── 💻 Local AI (100% Offline · Strict Local-Only Mode)
    ├── Ollama    (http://127.0.0.1:11434)
    └── LM Studio (http://127.0.0.1:1234)
```

---

## Quick Start

### Option 1 — One-Command Install from GitHub (Zero Node.js, Zero Git Required)

Run **one command** directly in your terminal — it downloads the clean extension package (including bundled `PP-OCRv5` ONNX + WASM), extracts it to your local app folder, copies the extension path to your clipboard, and opens `chrome://extensions`:

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.ps1 | iex
```

**macOS / Linux:**

```bash
curl -fsSL https://raw.githubusercontent.com/Nhwt666/Yomira/main/install.sh | bash
```

Then complete Chrome/Edge's 1-time local load step:
1. Enable **Developer mode** (top right on `chrome://extensions`).
2. Click **Load unpacked**, press `Ctrl+V` (path is already copied!), and select the folder.
3. Click the **Extensions puzzle icon** in the toolbar and **Pin Yomira** so the crimson speech-bubble icon appears — then click it on any manga/comic page and hit **Dịch trang**.

### Option 2 — Local Clone / Developer CLI (Node.js >= 20)

```bash
git clone https://github.com/Nhwt666/Yomira.git
cd Yomira
.\install.ps1           # Or .\install.cmd on Windows / ./install.sh on macOS & Linux
npm run test:all        # Run all 160 automated tests (140 extension + 20 worker)
npm run pack:release    # Build dist/comiclens-ai-v1.0.0.zip + SHA256SUMS.txt + release-manifest.json
npm run doctor          # Check Guest Gateway health, Ollama/LM Studio, and browser setup
```

### Optional — Self-Host the `$0` Cloudflare Free Guest Gateway

Run your own free guest gateway using Cloudflare's free tier (10,000 Neurons/day + SQLite Durable Object, hard-capped at 8,500 Neurons/day in software):

```bash
cd worker
npx wrangler login --device
npx wrangler deploy
```

---

## Project Structure

```text
Yomira/
├── manifest.json            # Chrome / Edge Manifest V3 definition
├── src/
│   ├── background/          # MV3 Service Worker, Job Queue, IndexedDB v2, AI Client, OAuth, OCR Client
│   ├── content/             # Page Scanner, Overlay Renderer (Mode 0/1/2/SFX), Floating Toolbar
│   ├── core/                # Timeline Context Memory, Relationship Policy, Box Refiner, Text Regions, Router
│   ├── ocr/                 # Offscreen Document, Dedicated Web Worker, PP-OCRv5 DBNet Postprocess
│   └── popup/               # Extension Settings, Lane Selection & Glossary UI
├── assets/
│   ├── fonts/               # Local Vietnamese-complete comic fonts (.woff2)
│   └── ocr/                 # Vendored PP-OCRv5 ONNX + ONNX Runtime Web + SHA-256 MANIFEST & Licenses
├── worker/                  # Cloudflare Workers Free Guest Gateway + Durable Object QuotaManager
├── cli/                     # One-command installer & diagnostics CLI (`comiclens`)
├── scripts/                 # Reproducible MV3 release packager (`pack-release.mjs`)
├── tests/                   # 140 Extension tests (unit, integration, timeline DB, OCR/CV, rendering)
├── tools/                   # Live Vision probes, A/B/C benchmarks & Chrome CDP E2E verification
└── docs/                    # Architecture specs, API contract, benchmarks, walkthrough & showcase images
```

---

## Engineering Verification

| Verification Gate | Result | Evidence |
|---|---|---|
| **Automated Test Suite (`npm run test:all`)** | **160 / 160 PASS** (`140` extension + `20` worker) | `tests/*.test.js`, `worker/test/*.test.js` |
| **Static Security & Syntax Audit** | **49 / 49** files valid, **0** unsafe DOM/eval patterns, **0** CDN runtime scripts | `.github/workflows/ci.yml` |
| **Chrome 159 Extracted-ZIP E2E** | **11 / 11 PASS** (Fresh install, DB `v1→v2`, Live Guest AI, 20-cycle mode/zoom/480px matrix, Reload cache, Offline mode, Mixed Smart Mask + Callout, Short `540px` viewport clamp, Multi-tab, SW restart, `0` console errors) | [e2e-v2-results.json](tools/phase5-verify/e2e-v2-results.json) |
| **Local PP-OCRv5 Benchmarks (Chrome 159)** | WebGPU **`p50 = 84 ms`** · WASM CPU fallback **`p50 = 512 ms`** · Peak JS heap **`1.44 MiB`** | [BENCHMARK-ABC.md](tools/phase5-verify/BENCHMARK-ABC.md) |
| **Packaged Release Size (All-Inclusive Local OCR)** | **`11.47 MiB`** (`11,747.4 KiB` compressed ZIP, zero external runtime dependencies) | `npm run pack:release` |

### Current Scope & Known Limitations (Beta / Limited Testing)
- Benchmarks and E2E verification currently cover synthetic multi-language pages (`ja`/`ko`/`zh`/`en`) and mixed flat/textured pages; a full 40-page licensed real-scan benchmark and 50–100 page long-session RAM telemetry profile remain before Stable `v1.0.0`.
- Live browser E2E has been verified on Google Chrome 159; Microsoft Edge E2E and interactive live OpenRouter OAuth token exchange remain manual checks.

---

## Contributing & License

Contributions (especially verified free legal Vision providers and real-world manga rendering edge cases) are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

- **Project License:** [MIT](LICENSE)
- **Bundled Third-Party Licenses:** See [assets/ocr/NOTICE.txt](assets/ocr/NOTICE.txt) (`PP-OCRv5_mobile_det` — Apache-2.0, `ONNX Runtime Web` — MIT).
