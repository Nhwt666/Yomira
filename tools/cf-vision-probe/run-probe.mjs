// Runs every fixture page against each model via the local probe Worker (`npx wrangler dev`), scores the
// real responses with the extension's own parser, and writes results.json + RESULTS.md.
// Usage: node tools/cf-vision-probe/run-probe.mjs [--port 8787] [--models a,b] [--pages ja,ko]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranslationResponse } from '../../src/core/response-parser.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX = join(ROOT, 'tests/fixtures/comics');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg('port', '8787');
const MAX_CALLS = 30; // hard budget: stay far below 10k Neurons/day

// Neurons per 1M tokens. scout/mistral: published Workers AI pricing table.
// gemma-4: derived from published $/M at $0.011 per 1k Neurons (0.10 -> 9091, 0.30 -> 27273).
const RATES = {
  '@cf/google/gemma-4-26b-a4b-it': { in: 9091, out: 27273, source: 'derived from $0.10/$0.30 per M' },
  '@cf/meta/llama-4-scout-17b-16e-instruct': { in: 24545, out: 77273, source: 'published neurons/M' },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': { in: 31876, out: 50488, source: 'published neurons/M' }
};
const MODELS = arg('models', Object.keys(RATES).join(',')).split(',');
const PAGES = arg('pages', 'ja,ko,zh,en').split(',');
const MAX_TOKENS = Number(arg('max-tokens', '2048'));
const SCHEMA_MODES = arg('schema', 'true,false').split(',').map((s) => s === 'true');
const OUT_FILE = arg('out', 'results.json');
const THINKING_OFF = process.argv.includes('--no-thinking');

export function iou(a, b) {
  if (!a || !b) return 0;
  const [y1, x1, y2, x2] = a, [Y1, X1, Y2, X2] = b;
  const ih = Math.max(0, Math.min(y2, Y2) - Math.max(y1, Y1));
  const iw = Math.max(0, Math.min(x2, X2) - Math.max(x1, X1));
  const inter = ih * iw;
  const uni = (y2 - y1) * (x2 - x1) + (Y2 - Y1) * (X2 - X1) - inter;
  return uni > 0 ? inter / uni : 0;
}
const norm = (s) => String(s || '').normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
export function textSim(a, b) {
  const x = [...norm(a)], y = [...norm(b)];
  if (!x.length || !y.length) return 0;
  const dp = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++)
    dp[i][j] = x[i - 1] === y[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return (2 * dp[x.length][y.length]) / (x.length + y.length);
}
const VI = /[ăâđêôơưạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹáàãéèíìóòõúùý]/i;
const center = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const inside = (p, b) => b && p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];

// Match GT<->prediction one-to-one by OCR text (location-independent), then measure boxes on correct pairs.
// Matching by location instead would pair a misplaced box with the wrong line and hide localization errors.
export function score(gtItems, bubbles) {
  const pairs = [];
  gtItems.forEach((g, gi) => bubbles.forEach((p, pi) => {
    const sim = textSim(g.text, p.original);
    if (sim >= 0.5) pairs.push({ gi, pi, sim, tIoU: iou(g.text_box, p.text_box), hit: inside(center(p.text_box), g.bubble_box || g.text_box) });
  }));
  pairs.sort((a, b) => b.sim - a.sim || b.tIoU - a.tIoU);
  const usedG = new Set(), usedP = new Set(), matches = [];
  for (const m of pairs) {
    if (usedG.has(m.gi) || usedP.has(m.pi)) continue;
    usedG.add(m.gi); usedP.add(m.pi); matches.push(m);
  }
  matches.sort((a, b) => a.gi - b.gi);
  const mean = (f) => (matches.length ? +(matches.reduce((s, m) => s + f(m), 0) / matches.length).toFixed(3) : 0);
  // Order: fraction of matched GT pairs whose relative order is preserved in the prediction.
  let ok = 0, tot = 0;
  for (let a = 0; a < matches.length; a++) for (let b = a + 1; b < matches.length; b++) {
    tot++; if (Math.sign(matches[a].gi - matches[b].gi) === Math.sign(matches[a].pi - matches[b].pi)) ok++;
  }
  return {
    gtCount: gtItems.length, predCount: bubbles.length,
    detectRecall: +(matches.length / gtItems.length).toFixed(3),
    detectPrecision: bubbles.length ? +(matches.length / bubbles.length).toFixed(3) : 0,
    meanOcrSim: mean((m) => m.sim),
    meanTextIoU: mean((m) => m.tIoU),
    boxIoU50: +(matches.filter((m) => m.tIoU >= 0.5).length / gtItems.length).toFixed(3),
    boxCenterHit: +(matches.filter((m) => m.hit).length / gtItems.length).toFixed(3),
    orderAccuracy: tot ? +(ok / tot).toFixed(3) : (matches.length ? 1 : 0),
    vietnameseOk: bubbles.length > 0 && bubbles.every((b) => VI.test(b.translation) || norm(b.translation).length <= 4),
    matched: matches.map((m) => ({ gt: gtItems[m.gi].text, original: bubbles[m.pi].original, translation: bubbles[m.pi].translation, textIoU: +m.tIoU.toFixed(3), centerHit: m.hit, ocrSim: +m.sim.toFixed(3) })),
    unmatchedGt: gtItems.filter((_, i) => !usedG.has(i)).map((g) => g.text)
  };
}

// Pull model text + usage out of the different Workers AI response shapes.
export function extract(result) {
  if (!result || typeof result !== 'object') return { text: '', usage: null };
  let r = result.response ?? result.choices?.[0]?.message?.content ?? result.result?.response ?? '';
  if (r && typeof r === 'object') r = JSON.stringify(r);
  return { text: String(r || ''), usage: result.usage || null };
}

async function call(model, page, useSchema) {
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, imageBase64: readFileSync(join(FIX, page.image)).toString('base64'), mime: 'image/jpeg', direction: page.direction, useSchema, maxTokens: MAX_TOKENS, ...(THINKING_OFF ? { thinking: false } : {}) })
  });
  const body = await res.json().catch(() => ({}));
  return { httpStatus: res.status, wallMs: Date.now() - t0, body };
}

async function main() {
  const results = [];
  let calls = 0;
  for (const lang of PAGES) {
    const page = JSON.parse(readFileSync(join(FIX, `${lang}.gt.json`), 'utf8'));
    for (const model of MODELS) {
      const attempts = [];
      for (const useSchema of SCHEMA_MODES) {
        if (calls >= MAX_CALLS) break;
        calls++;
        const r = await call(model, page, useSchema);
        const { text, usage } = extract(r.body.result);
        const parsed = r.body.ok ? parseTranslationResponse(text, { direction: page.direction }) : null;
        const rate = RATES[model];
        // Workers AI reports actual billed neurons in usage.neurons; token x rate is the fallback estimate.
        const tokenEst = usage ? Math.round(((usage.prompt_tokens || 0) * rate.in + (usage.completion_tokens || 0) * rate.out) / 1e6) : null;
        const neurons = typeof usage?.neurons === 'number' ? +usage.neurons.toFixed(2) : tokenEst;
        const attempt = {
          useSchema, thinking: !THINKING_OFF, httpStatus: r.httpStatus, latencyMs: r.body.latencyMs ?? null, wallMs: r.wallMs,
          resultKeys: r.body.result && typeof r.body.result === 'object' ? Object.keys(r.body.result) : null,
          error: r.body.error || null, usage, neurons, neuronsSource: typeof usage?.neurons === 'number' ? 'usage.neurons' : 'token-rate-estimate', tokenRateEstimate: tokenEst,
          truncated: usage?.completion_tokens >= MAX_TOKENS,
          parseOk: !!parsed?.ok, parseError: parsed && !parsed.ok ? parsed.errorCode : null,
          score: parsed?.ok ? score(page.items, parsed.bubbles) : null,
          rawText: text
        };
        attempts.push(attempt);
        console.log(`${lang} ${model} schema=${useSchema} http=${r.httpStatus} parse=${attempt.parseOk ? 'ok' : attempt.parseError || attempt.error} neurons=${neurons}`);
        if (attempt.parseOk) break; // only fall back to no-schema when schema mode failed
      }
      results.push({ lang, model, attempts });
    }
  }
  const out = { generatedAt: new Date().toISOString(), totalCalls: calls, maxTokens: MAX_TOKENS, rates: RATES, results };
  writeFileSync(join(HERE, OUT_FILE), JSON.stringify(out, null, 2) + '\n');
  console.log(`done: ${calls} calls`);
}

// Re-score saved raw responses offline (no API calls) after scorer changes.
function rescore(file) {
  const data = JSON.parse(readFileSync(join(HERE, file), 'utf8'));
  for (const r of data.results) {
    const page = JSON.parse(readFileSync(join(FIX, `${r.lang}.gt.json`), 'utf8'));
    for (const a of r.attempts) {
      if (a.httpStatus !== 200) continue;
      const parsed = parseTranslationResponse(a.rawText, { direction: page.direction });
      a.parseOk = parsed.ok; a.parseError = parsed.ok ? null : parsed.errorCode;
      a.score = parsed.ok ? score(page.items, parsed.bubbles) : null;
    }
  }
  writeFileSync(join(HERE, file), JSON.stringify(data, null, 2) + '\n');
  return data;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--rescore')) { rescore(OUT_FILE); console.log(`rescored ${OUT_FILE}`); } else await main();
}
