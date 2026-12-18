// Benchmarks src/core/box-refiner.js against real saved Vision LLM predictions on real rendered comic JPEGs.
// Decodes real JPEG pixels inside headless Chrome (<canvas> getImageData) and runs the real ES module.
// Usage: node tools/phase5-verify/eval-box-refiner.mjs [results-file]
import http from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranslationResponse } from '../../src/core/response-parser.js';
import { iou, score } from '../cf-vision-probe/run-probe.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX = join(ROOT, 'tests/fixtures/comics');

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(existsSync);
if (!CHROME) throw new Error('Chrome/Edge executable not found');

/**
 * Runs real src/core/box-refiner.js inside headless Chrome on real decoded JPEG pixels.
 * @param {Array<{ id: string, imagePath: string, bubbles: Array }>} tasks
 * @returns {Promise<Record<string, { refinedBubbles: Array, stats: Array }>>}
 */
export async function refineTasksInChrome(tasks) {
  const imageMap = new Map();
  const payload = tasks.map((t, idx) => {
    const imgKey = `/img/${idx}.jpg`;
    imageMap.set(imgKey, readFileSync(t.imagePath));
    return { id: t.id, imgUrl: imgKey, bubbles: t.bubbles };
  });

  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<pre id="out"></pre>
<script type="module">
import { refineSingleBubbleBox } from '/src/core/box-refiner.js';

const tasks = ${JSON.stringify(payload)};

async function decodeImage(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  return { rgba: data, width: c.width, height: c.height };
}

const results = {};
const imgCache = new Map();
(async () => {
  try {
    for (const t of tasks) {
      let decoded = imgCache.get(t.imgUrl);
      if (!decoded) {
        decoded = await decodeImage(t.imgUrl);
        imgCache.set(t.imgUrl, decoded);
      }
      const refinedBubbles = [];
      const stats = [];
      for (const b of t.bubbles) {
        const r = refineSingleBubbleBox({
          rgba: decoded.rgba,
          imgWidth: decoded.width,
          imgHeight: decoded.height,
          bubble: b
        });
        refinedBubbles.push(r.bubble);
        stats.push({ refined: r.refined, reason: r.reason });
      }
      results[t.id] = { refinedBubbles, stats };
    }
    document.getElementById('out').textContent = JSON.stringify({ ok: true, results });
    await fetch('/done', { method: 'POST', body: JSON.stringify({ ok: true, results }) });
  } catch (err) {
    const msg = String(err && err.stack || err);
    document.getElementById('out').textContent = JSON.stringify({ ok: false, error: msg });
    await fetch('/done', { method: 'POST', body: JSON.stringify({ ok: false, error: msg }) });
  }
})();
</script></body></html>`;

  let doneResolve;
  const donePromise = new Promise((r) => { doneResolve = r; });

  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.url === '/src/core/box-refiner.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(readFileSync(join(ROOT, 'src/core/box-refiner.js')));
      return;
    }
    if (req.url === '/done' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
        try { doneResolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { doneResolve({ ok: false, error: String(e) }); }
      });
      return;
    }
    if (imageMap.has(req.url)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(imageMap.get(req.url));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const profileDir = mkdtempSync(join(tmpdir(), 'comiclens-refiner-'));
  const child = execFile(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profileDir}`,
      `http://127.0.0.1:${port}/`
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 },
    (err, _so, se) => {
      if (err && !err.killed) console.error('[chrome stderr]', se?.slice(0, 500));
    }
  );
  try {
    const out = await Promise.race([
      donePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Chrome box-refiner timed out')), 20_000))
    ]);
    if (!out.ok) throw new Error(`Chrome error: ${out.error}`);
    return out.results;
  } finally {
    try { child.kill(); } catch {}
    server.closeAllConnections?.();
    server.close();
    try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

export function scoreWithBubbleIoU(gtItems, bubbles) {
  const base = score(gtItems, bubbles);
  // Also compute bubble_box IoU on non-SFX items for Smart Mask evaluation
  const nonSfxGt = gtItems.filter((g) => g.bubble_box);
  let bIoUSum = 0;
  let bIoU50 = 0;
  let matchedBubbleCount = 0;
  for (const g of nonSfxGt) {
    let best = 0;
    for (const p of bubbles) {
      if (!p.bubble_box) continue;
      const v = iou(g.bubble_box, p.bubble_box);
      if (v > best) best = v;
    }
    if (best > 0) {
      matchedBubbleCount++;
      bIoUSum += best;
      if (best >= 0.5) bIoU50++;
    }
  }
  return {
    ...base,
    meanBubbleIoU: nonSfxGt.length ? +(bIoUSum / nonSfxGt.length).toFixed(3) : 0,
    bubbleIoU50: nonSfxGt.length ? +(bIoU50 / nonSfxGt.length).toFixed(3) : 0
  };
}

async function main() {
  const targetFile = process.argv[2]
    ? resolve(ROOT, process.argv[2])
    : join(ROOT, 'tools/cf-vision-probe/results-gemma-repeat.json');
  const data = JSON.parse(readFileSync(targetFile, 'utf8'));

  const tasks = [];
  const meta = [];

  for (const r of data.results || []) {
    const gt = JSON.parse(readFileSync(join(FIX, `${r.lang}.gt.json`), 'utf8'));
    const goodAttempt = (r.attempts || []).find((a) => a.httpStatus === 200 && a.parseOk);
    if (!goodAttempt) continue;
    const parsed = parseTranslationResponse(goodAttempt.rawText, { direction: gt.direction });
    if (!parsed.ok) continue;
    const id = `${r.lang}::${r.model}`;
    tasks.push({ id, imagePath: join(FIX, gt.image), bubbles: parsed.bubbles });
    meta.push({ id, lang: r.lang, model: r.model, gt, rawBubbles: parsed.bubbles });
  }

  const refinedMap = await refineTasksInChrome(tasks);

  let totGt = 0;
  let before50 = 0;
  let after50 = 0;
  let beforeBubble50 = 0;
  let afterBubble50 = 0;
  let totNonSfx = 0;

  console.log(`\n=== Box Refiner Before vs After (${targetFile}) ===`);
  for (const m of meta) {
    const before = scoreWithBubbleIoU(m.gt.items, m.rawBubbles);
    const { refinedBubbles, stats } = refinedMap[m.id];
    const after = scoreWithBubbleIoU(m.gt.items, refinedBubbles);

    const nonSfx = m.gt.items.filter((x) => x.bubble_box).length;
    totGt += m.gt.items.length;
    totNonSfx += nonSfx;
    before50 += Math.round(before.boxIoU50 * m.gt.items.length);
    after50 += Math.round(after.boxIoU50 * m.gt.items.length);
    beforeBubble50 += Math.round(before.bubbleIoU50 * nonSfx);
    afterBubble50 += Math.round(after.bubbleIoU50 * nonSfx);

    console.log(
      `${m.lang.padEnd(3)} ${m.model} | ` +
      `textIoU: ${before.meanTextIoU.toFixed(3)} -> ${after.meanTextIoU.toFixed(3)} | ` +
      `textIoU>=0.5: ${(before.boxIoU50 * 100).toFixed(1)}% -> ${(after.boxIoU50 * 100).toFixed(1)}% | ` +
      `bubbleIoU: ${before.meanBubbleIoU.toFixed(3)} -> ${after.meanBubbleIoU.toFixed(3)} | ` +
      `reasons=[${stats.map((s) => s.reason).join(',')}]`
    );
    for (let i = 0; i < before.matched.length; i++) {
      const bm = before.matched[i];
      const am = after.matched[i];
      console.log(`    "${bm.gt.slice(0, 18)}" textIoU ${bm.textIoU} -> ${am?.textIoU}`);
    }
  }
  console.log(
    `TOTAL (${meta.length} runs): textIoU>=0.5 ${before50}/${totGt} (${((before50 / totGt) * 100).toFixed(1)}%) -> ` +
    `${after50}/${totGt} (${((after50 / totGt) * 100).toFixed(1)}%) | ` +
    `bubbleIoU>=0.5 ${beforeBubble50}/${totNonSfx} -> ${afterBubble50}/${totNonSfx}\n`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
