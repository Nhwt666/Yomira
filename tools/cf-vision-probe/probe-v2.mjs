// Live Phase 5+ Vision Model & Compression Probe against real Cloudflare Workers AI (`env.AI.run`).
// Tests newly discovered Cloudflare-hosted Vision models (Qwen 3.8 27B, DeepSeek v4.1 Flash, Inkling 2 Small)
// plus live image compression trade-offs, scoring both RAW and Box-Refined IoU on real decoded pixels. ZERO mocks.
// Usage: node tools/cf-vision-probe/probe-v2.mjs [--port 8788]
import http from 'node:http';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranslationResponse } from '../../src/core/response-parser.js';
import { extract, score } from './run-probe.mjs';
import { refineTasksInChrome, scoreWithBubbleIoU } from '../phase5-verify/eval-box-refiner.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX = join(ROOT, 'tests/fixtures/comics');
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = arg('port', '8788');
const MAX_CALLS = 24;

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
].find(existsSync);

const CANDIDATES = [
  '@cf/qwen/qwen3.8-27b',
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/thinkingmachines/inkling-2-small'
];

let callCount = 0;

async function callProbe({ model, imageBase64, direction, useSchema = true, thinking = false, maxTokens = 2048 }) {
  if (callCount >= MAX_CALLS) throw new Error('MAX_CALLS budget reached');
  callCount++;
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, imageBase64, mime: 'image/jpeg', direction, useSchema, thinking, maxTokens })
  });
  const body = await res.json().catch(() => ({}));
  return { httpStatus: res.status, wallMs: Date.now() - t0, body };
}

async function callSmart({ model, page, imageBase64 }) {
  // Try thinking=false + schema=true first; fallback gracefully if a model dislikes chat_template_kwargs or json_schema
  const modes = [
    { useSchema: true, thinking: false },
    { useSchema: true, thinking: true },
    { useSchema: false, thinking: false },
    { useSchema: false, thinking: true }
  ];
  const attempts = [];
  for (const mode of modes) {
    const r = await callProbe({ model, imageBase64, direction: page.direction, ...mode });
    const { text, usage } = extract(r.body.result);
    const parsed = r.body.ok && text ? parseTranslationResponse(text, { direction: page.direction }) : null;
    const neurons = typeof usage?.neurons === 'number' ? +usage.neurons.toFixed(2) : null;
    const att = {
      ...mode,
      httpStatus: r.httpStatus,
      latencyMs: r.body.latencyMs ?? null,
      wallMs: r.wallMs,
      error: r.body.error || null,
      usage,
      neurons,
      parseOk: Boolean(parsed?.ok),
      parseError: parsed && !parsed.ok ? parsed.errorCode : null,
      rawScore: parsed?.ok ? scoreWithBubbleIoU(page.items, parsed.bubbles) : null,
      bubbles: parsed?.ok ? parsed.bubbles : null,
      rawText: text
    };
    attempts.push(att);
    console.log(
      `[probe] ${page.lang} ${model} schema=${mode.useSchema} think=${mode.thinking} ` +
      `http=${att.httpStatus} ms=${att.latencyMs} parse=${att.parseOk ? 'OK' : att.parseError || att.error?.slice(0, 80)} ` +
      `neurons=${neurons} recall=${att.rawScore?.detectRecall ?? '-'} hit=${att.rawScore?.boxCenterHit ?? '-'}`
    );
    if (att.parseOk) break;
    // Stop early if model clearly does not support image_url / vision or returned 404/no such model
    if (att.error && /no such model|not found|does not support|invalid model|5007/i.test(att.error)) break;
  }
  return attempts;
}

// Re-encode fixture JPEGs at target widths & JPEG qualities using real headless Chrome <canvas>
async function resizeJpegsInChrome(specs) {
  const imageMap = new Map();
  const tasks = specs.map((s, idx) => {
    const key = `/src/${idx}.jpg`;
    imageMap.set(key, readFileSync(s.path));
    return { id: s.id, imgUrl: key, maxWidth: s.maxWidth, quality: s.quality };
  });
  const html = `<!doctype html><html><body><script>
const tasks = ${JSON.stringify(tasks)};
(async () => {
  const out = {};
  for (const t of tasks) {
    const img = new Image();
    img.src = t.imgUrl;
    await img.decode();
    const scale = Math.min(1, t.maxWidth / img.naturalWidth);
    const w = Math.round(img.naturalWidth * scale);
    const h = Math.round(img.naturalHeight * scale);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    const dataUrl = c.toDataURL('image/jpeg', t.quality);
    out[t.id] = { width: w, height: h, base64: dataUrl.split(',')[1] };
  }
  await fetch('/done', { method: 'POST', body: JSON.stringify({ ok: true, out }) });
})().catch((e) => fetch('/done', { method: 'POST', body: JSON.stringify({ ok: false, error: String(e) }) }));
</script></body></html>`;

  let doneResolve;
  const donePromise = new Promise((r) => { doneResolve = r; });
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(html); return; }
    if (req.url === '/done' && req.method === 'POST') {
      const ch = [];
      req.on('data', (c) => ch.push(c));
      req.on('end', () => { res.writeHead(200); res.end('ok'); doneResolve(JSON.parse(Buffer.concat(ch).toString('utf8'))); });
      return;
    }
    if (imageMap.has(req.url)) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end(imageMap.get(req.url)); return; }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const profileDir = mkdtempSync(join(tmpdir(), 'comiclens-resize-'));
  const child = execFile(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${profileDir}`, `http://127.0.0.1:${port}/`], () => {});
  try {
    const res = await Promise.race([donePromise, new Promise((_, rej) => setTimeout(() => rej(new Error('resize timeout')), 20_000))]);
    if (!res.ok) throw new Error(res.error);
    return res.out;
  } finally {
    try { child.kill(); } catch {}
    server.closeAllConnections?.();
    server.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  const pages = Object.fromEntries(
    ['ja', 'ko', 'zh', 'en'].map((lang) => {
      const gt = JSON.parse(readFileSync(join(FIX, `${lang}.gt.json`), 'utf8'));
      const buf = readFileSync(join(FIX, gt.image));
      return [lang, { ...gt, imagePath: join(FIX, gt.image), imageBase64: buf.toString('base64'), imageBytes: buf.length }];
    })
  );

  // 1) Probe each new Cloudflare Vision model on `ja` first, then expand promising models to `ko`, `zh`, `en`
  const modelResults = [];
  const refineQueue = [];

  for (const model of CANDIDATES) {
    const jaAttempts = await callSmart({ model, page: pages.ja, imageBase64: pages.ja.imageBase64 });
    const jaGood = jaAttempts.find((a) => a.parseOk);
    modelResults.push({ lang: 'ja', model, attempts: jaAttempts });
    if (jaGood) {
      refineQueue.push({ id: `ja::${model}`, lang: 'ja', model, imagePath: pages.ja.imagePath, bubbles: jaGood.bubbles, attempt: jaGood });
    }
    // Expand to ko, zh, en if ja parsed cleanly with detectRecall >= 0.75
    if (jaGood && jaGood.rawScore && jaGood.rawScore.detectRecall >= 0.75) {
      for (const lang of ['ko', 'zh', 'en']) {
        const atts = await callSmart({ model, page: pages[lang], imageBase64: pages[lang].imageBase64 });
        const good = atts.find((a) => a.parseOk);
        modelResults.push({ lang, model, attempts: atts });
        if (good) {
          refineQueue.push({ id: `${lang}::${model}`, lang, model, imagePath: pages[lang].imagePath, bubbles: good.bubbles, attempt: good });
        }
      }
    }
  }

  // 2) Live compression benchmark on Gemma 4: 768px/q0.72 and 640px/q0.65 vs baseline 800px/orig on `ja` & `ko`
  const resized = await resizeJpegsInChrome([
    { id: 'ja_768_72', path: pages.ja.imagePath, maxWidth: 768, quality: 0.72 },
    { id: 'ko_768_72', path: pages.ko.imagePath, maxWidth: 768, quality: 0.72 },
    { id: 'ja_640_65', path: pages.ja.imagePath, maxWidth: 640, quality: 0.65 },
    { id: 'ko_640_65', path: pages.ko.imagePath, maxWidth: 640, quality: 0.65 }
  ]);

  const compressionResults = [];
  for (const [id, spec] of Object.entries(resized)) {
    const lang = id.startsWith('ja') ? 'ja' : 'ko';
    const page = pages[lang];
    const bytes = Math.floor((spec.base64.length * 3) / 4);
    const r = await callProbe({
      model: '@cf/google/gemma-4-26b-a4b-it',
      imageBase64: spec.base64,
      direction: page.direction,
      useSchema: true,
      thinking: false,
      maxTokens: 2048
    });
    const { text, usage } = extract(r.body.result);
    const parsed = r.body.ok && text ? parseTranslationResponse(text, { direction: page.direction }) : null;
    const rec = {
      id,
      lang,
      model: '@cf/google/gemma-4-26b-a4b-it',
      width: spec.width,
      height: spec.height,
      bytes,
      httpStatus: r.httpStatus,
      latencyMs: r.body.latencyMs ?? null,
      neurons: typeof usage?.neurons === 'number' ? +usage.neurons.toFixed(2) : null,
      usage,
      parseOk: Boolean(parsed?.ok),
      rawScore: parsed?.ok ? scoreWithBubbleIoU(page.items, parsed.bubbles) : null,
      bubbles: parsed?.ok ? parsed.bubbles : null
    };
    compressionResults.push(rec);
    if (parsed?.ok) {
      refineQueue.push({ id: `cmp::${id}`, lang, model: rec.model, imagePath: page.imagePath, bubbles: parsed.bubbles, attempt: rec });
    }
    console.log(
      `[compress] ${id} (${spec.width}x${spec.height}, ${(bytes / 1024).toFixed(1)} KiB) ` +
      `ms=${rec.latencyMs} neurons=${rec.neurons} parse=${rec.parseOk} ocr=${rec.rawScore?.meanOcrSim ?? '-'} hit=${rec.rawScore?.boxCenterHit ?? '-'}`
    );
  }

  // 3) Run real Chrome Box Refiner on every parsed live prediction to measure Refined IoU
  if (refineQueue.length > 0) {
    const refinedMap = await refineTasksInChrome(
      refineQueue.map((q) => ({ id: q.id, imagePath: q.imagePath, bubbles: q.bubbles }))
    );
    for (const q of refineQueue) {
      const ref = refinedMap[q.id];
      q.attempt.refinedScore = scoreWithBubbleIoU(pages[q.lang].items, ref.refinedBubbles);
      q.attempt.refineReasons = ref.stats.map((s) => s.reason);
      // Strip raw bubbles array from JSON summary to keep output compact
      delete q.attempt.bubbles;
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    totalCalls: callCount,
    modelResults,
    compressionResults
  };
  writeFileSync(join(HERE, 'results-v2.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`\nDONE: ${callCount} live calls written to tools/cf-vision-probe/results-v2.json`);
}

await main();
