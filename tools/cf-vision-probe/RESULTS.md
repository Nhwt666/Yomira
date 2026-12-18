# Phase 1: live Cloudflare Workers AI Vision probe results

Date: 2026-12-18. Account: Workers Free (`746899ee…dd38`).
Every number below comes from a real `env.AI.run` call made through `npx wrangler dev` (local server; the AI binding runs on the user's account). Nothing was deployed and no mocks were used.

- Raw responses and per-call metrics: [results.json](results.json), [results-gemma-repeat.json](results-gemma-repeat.json), [smoke.json](smoke.json) (Gemma with thinking on), [smoke-nothink.json](smoke-nothink.json)
- Fixtures: [tests/fixtures/comics/](../../tests/fixtures/comics/) contains 4 pages (ja vertical RTL with SFX, ko, zh, en). They are rendered with real Windows CJK/Latin fonts through headless Chrome. Each page has a ground-truth JSON whose boxes were measured from the live DOM.
- Reproduce:
  1. `node tools/cf-vision-probe/gen-fixtures.mjs`
  2. `cd tools/cf-vision-probe && npx wrangler dev --port 8787 --ip 127.0.0.1`
  3. `node tools/cf-vision-probe/run-probe.mjs --schema true --max-tokens 4096 --no-thinking`
- Scorer self-check: `node tools/cf-vision-probe/score.selftest.mjs`

**Budget used:** 20 real calls and about 1,183 Neurons, out of 10,000/day. The 2 earliest smoke calls (≈130 Neurons) were later overwritten in `results.json`; the other 18 are on file. Every call returned HTTP 200.

## Method

- **Prompt:** the extension's real `buildTranslationPrompt` and `RESPONSE_JSON_SCHEMA`, imported unchanged into the probe Worker. Settings: `response_format: {type:"json_schema"}`, `max_tokens` 4096, temperature 0.2. Images were JPEG base64 data URIs, 800×1130, about 110 KB each.
- **Parsing:** every response went through `src/core/response-parser.js` `parseTranslationResponse`.
- **Matching:** each ground-truth line is paired one-to-one with a predicted bubble by OCR text similarity (threshold ≥ 0.5). Boxes are scored only on correctly paired lines, so a box that is right in position but carries the wrong text gets no credit.
- **Metrics:**
  - `detect`: lines found divided by ground-truth lines.
  - `ocr`: mean text similarity.
  - `IoU≥.5`: share of lines whose `text_box` IoU is at least 0.5.
  - `center`: share of lines whose predicted text_box centre falls inside the true bubble. This is what Callout placement needs.
  - `order`: share of line pairs in the correct relative reading order.
  - `vi`: Vietnamese diacritics present.
- **Neurons:** taken from `usage.neurons`, which Workers AI returns.

## Results

| Model | Page | Lat (s) | Neurons | GT/pred | detect | ocr | IoU≥.5 | center | order | vi |
|---|---|---|---|---|---|---|---|---|---|---|
| gemma-4-26b-a4b-it | ja | 16.2 / 9.5 | 26.9 / 27.4 | 4/4 | 1 / 1 | 1 / 1 | .50 / .25 | 1 / 1 | .83 / 1 | ✅ |
| gemma-4-26b-a4b-it | ko | 11.0 / 14.0 | 20.2 / 23.9 | 3/3 | 1 / 1 | 1 / 1 | 0 / 0 | 1 / 1 | 1 / 1 | ✅ |
| gemma-4-26b-a4b-it | zh | 14.3 / 11.2 | 28.4 / 20.5 | 3/3 | 1 / 1 | 1 / 1 | .67 / .67 | 1 / 1 | 1 / 1 | ✅ |
| gemma-4-26b-a4b-it | en | 10.7 / 30.3 | 22.8 / 22.8 | 3/3 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | 1 / 1 | ✅ |
| llama-4-scout-17b-16e | ja | 11.1 | 89.0 | 4/**0** | 0 | – | 0 | 0 | – | ❌ |
| llama-4-scout-17b-16e | ko | 11.2 | 90.4 | 3/3 | 1 | 1 | 0 | 0 | 1 | ✅ |
| llama-4-scout-17b-16e | zh | 13.9 | 88.4 | 3/2 | .67 | 1 | 0 | 0 | 1 | ✅ |
| llama-4-scout-17b-16e | en | 15.4 | 90.3 | 3/2 | .67 | 1 | 0 | 0 | 1 | ✅ |
| mistral-small-3.1-24b | ja | 13.1 | 103.5 | 4/4 | .75 | .96 | 0 | 0 | .67 | ✅ |
| mistral-small-3.1-24b | ko | 11.6 | 97.3 | 3/3 | 1 | .96 | 0 | 0 | .67 | ✅ |
| mistral-small-3.1-24b | zh | 11.5 | 96.6 | 3/3 | 1 | 1 | 0 | 0 | 1 | ✅ |
| mistral-small-3.1-24b | en | 12.6 | 97.1 | 3/3 | 1 | 1 | 0 | 0 | 1 | ✅ |

Gemma rows show run 1 / run 2. Gemma returned valid JSON in 8 of 8 runs; median latency was about 12.6 s, with one outlier at 30.3 s; median usage was 23.9 Neurons/page (maximum 28.4), with about 992 prompt and 546 completion tokens. Scout used about 90 Neurons per page (2,563 prompt tokens) and Mistral about 97–103 (2,022 prompt tokens).

## Findings

1. **Gemma 4 thinks by default, and you pay for it.** With thinking on (en page): 2,783 completion tokens, of which only about 500 were visible, 74 s, 84.9 Neurons. At `max_tokens` 2048 the output was truncated and parsing failed with INVALID_JSON, both with and without the schema. Passing `chat_template_kwargs: {enable_thinking: false}` cut this to 504 tokens, 9.8 s and 22.8 Neurons, with perfect scores. **The gateway must send `enable_thinking: false` and `max_tokens` ≥ 2048.**
2. **Gemma responses come back OpenAI-shaped** (`choices[0].message.content`), not as `{response}`. `usage.neurons` is present and equals tokens × the derived rate (9,091 in and 27,273 out per 1M tokens), so the gateway can bill from `usage.neurons` directly.
3. **Llama 4 Scout's boxes are unusable.** It returned `[0,0,0,0]` or other degenerate or garbled boxes on all 4 pages, and its correct-line centre hit rate was 0. On ja every box was `[0,0,0,0]`. The parser dropped all of them and returned **`ok:true` with 0 bubbles, which the extension would show as an empty page.** This is the "error ≠ empty page" rule from plan L99, broken: see "Parser issue" below.
4. **Mistral Small 3.1 reads and translates well but does not localize.** Its boxes look like coarse guesses (centre hit 0 on every page). It also made ja OCR mistakes: ドン read as どん (miss), どこへ行くつもりだ read as どこ行くもりだ. Some translations were wrong, e.g. 师兄 rendered as "Thầy trò".
5. **Gemma's boxes are good enough for Callout but borderline for Smart Mask.** Centre hit was 100% on all pages; mean text_box IoU was 0.34–0.72 (ko was the weakest at about 0.34–0.41). Smart Mask will often fall back to Callout on ko-style pages, as designed. Translations sounded natural and kept honorifics where the context called for them (sư huynh/huynh, ta).
6. **Capacity at Gemma's rate (thinking off):** about 24–28 Neurons/page means roughly 320–400 pages/day under a 9,000-Neuron safety cap.

## Recommended catalog values (provisional)

| Model | ja | ko | zh | en | autoEligible | Notes |
|---|---|---|---|---|---|---|
| `@cf/google/gemma-4-26b-a4b-it` | B | B | B | B | **true** (guest_free; requires `enable_thinking:false`) | Only model with usable boxes. Rated B rather than A/S because the sample is 1–2 clean synthetic pages per language. Upgrade after the 40-page real benchmark (plan L154). |
| `@cf/meta/llama-4-scout-17b-16e-instruct` | D | D | D | D | false | Degenerate boxes; ja came back as an empty page; costs 3.8× Gemma. |
| `@cf/mistralai/mistral-small-3.1-24b-instruct` | D | D | D | D | false | No usable localization; ja OCR errors; costs 4× Gemma. |
| `@cf/meta/llama-3.2-11b-vision-instruct` | – | – | – | – | false | Not tested: it requires a Meta license agreement, which was not given on the user's behalf. |

`verifiedAt` for gemma, scout and mistral is 2026-12-18 (these probe runs).

## Parser issue (outside my ownership, for the owner of `src/core/response-parser.js`)

`parseTranslationResponse` returns `ok:true, bubbles:[]` when the model returned bubbles but every one failed box validation (real case: scout on ja, 3 bubbles all with `[0,0,0,0]`). The page then caches as having no text. Suggested fix: if `parsed.bubbles.length > 0` and `validBubbles.length === 0`, return `ok:false` with code `ALL_BUBBLES_INVALID`. This keeps "error ≠ empty page".

## Limits

- 4 synthetic pages: clean, with printed fonts and simple art. Real scans (screentone, handwritten SFX, small text) will score lower.
- At most 2 runs per model and page, so this shows direction, not statistics.
- Latency was measured from Vietnam through `wrangler dev`.
