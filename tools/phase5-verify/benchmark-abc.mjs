// Real Chrome 159 PP-OCRv5 ONNX Runtime (WebGPU + CPU WASM fallback) + Fair A/B/C Benchmark
// Loads the extracted dist/comiclens-ai-v1.0.0.zip via official CDP Extensions.loadUnpacked.
// Usage: node tools/phase5-verify/benchmark-abc.mjs [--skip-live-c]
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranslationResponse } from '../../src/core/response-parser.js';
import { buildMissingTextRepairPrompt } from '../../src/core/prompt-builder.js';
import { scoreWithBubbleIoU } from './eval-box-refiner.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX = join(ROOT, 'tests/fixtures/comics');
const ZIP_PATH = join(ROOT, 'dist/comiclens-ai-v1.0.0.zip');
const SAVED_VISION_PATH = join(ROOT, 'tools/cf-vision-probe/results-gemma-repeat.json');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const GATEWAY_URL = 'https://comiclens-guest-gateway.nhutlmao251.workers.dev/v1/translate';
const SKIP_LIVE_C = process.argv.includes('--skip-live-c');
const LANGS = ['ja', 'ko', 'zh', 'en'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx] * 10) / 10;
}

function extractZipToTemp(zipPath) {
  const dir = mkdtempSync(join(tmpdir(), 'comiclens-zip-'));
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`
  ], { stdio: 'pipe' });
  return dir;
}

async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (e) => {
    const d = JSON.parse(e.data);
    if (d.id && pending.has(d.id)) {
      const { res, rej } = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) rej(new Error(`${d.error.code}: ${d.error.message}`));
      else res(d.result);
    } else if (d.method) {
      for (const fn of listeners.get(d.method) || []) fn(d.params);
    }
  };
  return {
    send: (method, params = {}) => new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    }),
    on: (method, fn) => {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    eval: async (expression) => {
      const r = await new Promise((res, rej) => {
        const mid = ++id;
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({
          id: mid,
          method: 'Runtime.evaluate',
          params: { expression, awaitPromise: true, returnByValue: true }
        }));
      });
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Runtime exception');
      }
      return r.result?.value;
    },
    close: () => { try { ws.close(); } catch {} }
  };
}

async function waitFor(fn, timeoutMs = 20_000, stepMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms), last=${JSON.stringify(last)}`);
}

/**
 * Runs real PP-OCRv5 ONNX Runtime via the extension's offscreen document & detector-client.js
 * inside real Google Chrome 159 loaded from the extracted ZIP.
 */
async function runChromeOcrPass({ extDir, port, label, extraChromeArgs = [], preferWebGpu = true }) {
  const userDataDir = mkdtempSync(join(tmpdir(), `comiclens-ocr-${label}-`));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--window-size=1280,960',
    `--remote-debugging-port=${port}`,
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    ...extraChromeArgs,
    'about:blank'
  ], { stdio: 'ignore' });

  const consoleErrors = [];
  const cspErrors = [];
  const externalRequests = [];
  const offscreenTargets = [];
  let browserCdp, swCdp, offscreenCdp;

  const watchErrors = (client, tag) => {
    client.on('Runtime.exceptionThrown', (p) => {
      const msg = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || '';
      consoleErrors.push(`[${tag}] exception: ${msg}`);
      if (/Content Security Policy|CSP|wasm-unsafe-eval|Refused to/i.test(msg)) cspErrors.push(`[${tag}] ${msg}`);
    });
    client.on('Runtime.consoleAPICalled', (p) => {
      const msg = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (p.type === 'error') consoleErrors.push(`[${tag}] console.error: ${msg}`);
      if (/Content Security Policy|CSP|wasm-unsafe-eval|Refused to/i.test(msg)) cspErrors.push(`[${tag}] ${msg}`);
    });
    client.on('Log.entryAdded', (p) => {
      const txt = p.entry?.text || '';
      if (p.entry?.level === 'error') consoleErrors.push(`[${tag}] log.error: ${txt}`);
      if (/Content Security Policy|CSP|wasm-unsafe-eval|Refused to/i.test(txt)) cspErrors.push(`[${tag}] ${txt}`);
    });
    client.on('Network.requestWillBeSent', (p) => {
      const u = p.request?.url || '';
      if (/^https?:\/\//i.test(u) && !u.startsWith('http://127.0.0.1')) {
        externalRequests.push({ tag, url: u });
      }
    });
  };

  try {
    const ver = await waitFor(async () => {
      try { return await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()); } catch { return null; }
    }, 15_000, 250);

    browserCdp = await connectCdp(ver.webSocketDebuggerUrl);
    await browserCdp.send('Target.setDiscoverTargets', { discover: true });
    browserCdp.on('Target.targetCreated', (p) => {
      const u = p.targetInfo?.url || '';
      if (u.includes('src/ocr/offscreen.html')) offscreenTargets.push(p.targetInfo);
    });

    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    const extId = loaded.id;

    const swTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      return list.find((t) => t.type === 'service_worker' && t.url.includes(extId));
    }, 10_000);

    swCdp = await connectCdp(swTarget.webSocketDebuggerUrl);
    await swCdp.send('Runtime.enable');
    await swCdp.send('Network.enable');
    await swCdp.send('Log.enable').catch(() => {});
    watchErrors(swCdp, 'sw');

    // Initialize real offscreen PP-OCRv5 detector directly from the extension Service Worker
    const initResult = await swCdp.eval(`(async () => {
      const t0 = performance.now();
      const hasDoc = typeof chrome.offscreen?.hasDocument === 'function'
        ? await chrome.offscreen.hasDocument().catch(() => false)
        : false;
      if (!hasDoc) {
        await chrome.offscreen.createDocument({
          url: 'src/ocr/offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Run vendored local PP-OCRv5 text-line detector in a Web Worker'
        });
      }
      let res = await chrome.runtime.sendMessage({
        target: 'comiclens-ocr-offscreen',
        action: 'INIT',
        preferWebGpu: ${JSON.stringify(preferWebGpu)},
        timeoutMs: 45000
      });
      if ((!res || !res.ok) && ${JSON.stringify(preferWebGpu)}) {
        res = await chrome.runtime.sendMessage({
          target: 'comiclens-ocr-offscreen',
          action: 'INIT',
          preferWebGpu: false,
          timeoutMs: 45000
        });
      }
      const startupMs = Math.round((performance.now() - t0) * 10) / 10;
      return { res, startupMs };
    })()`);

    // Attach to the live offscreen document target to inspect CSP, network, and JS heap
    let peakJsHeapBytes = 0;
    const offTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      return list.find((t) => (t.url || '').includes('src/ocr/offscreen.html'));
    }, 5_000, 150).catch(() => null);

    if (offTarget?.webSocketDebuggerUrl) {
      offscreenCdp = await connectCdp(offTarget.webSocketDebuggerUrl);
      await offscreenCdp.send('Runtime.enable');
      await offscreenCdp.send('Network.enable');
      await offscreenCdp.send('Performance.enable').catch(() => {});
      await offscreenCdp.send('Log.enable').catch(() => {});
      watchErrors(offscreenCdp, 'offscreen');
    }

    const perLang = {};
    const latencies = [];

    for (const lang of LANGS) {
      const imgB64 = readFileSync(join(FIX, `${lang}.jpg`)).toString('base64');
      const detOut = await swCdp.eval(`(async () => {
        const t0 = performance.now();
        const r = await chrome.runtime.sendMessage({
          target: 'comiclens-ocr-offscreen',
          action: 'DETECT',
          jobId: 'qa_${label}_${lang}',
          imageVersion: 'v1_${lang}',
          sliceId: 's0',
          jpegBase64: ${JSON.stringify(imgB64)},
          timeoutMs: 45000
        });
        const wallMs = Math.round((performance.now() - t0) * 10) / 10;
        return { r, wallMs };
      })()`);

      if (offscreenCdp) {
        const metrics = await offscreenCdp.send('Performance.getMetrics').catch(() => ({ metrics: [] }));
        const heap = (metrics.metrics || []).find((m) => m.name === 'JSHeapUsedSize')?.value || 0;
        if (heap > peakJsHeapBytes) peakJsHeapBytes = heap;
      }
      const swMem = await swCdp.eval(`performance.memory?.usedJSHeapSize || 0`).catch(() => 0);
      if (swMem > peakJsHeapBytes) peakJsHeapBytes = swMem;

      const r = detOut.r;
      if (r?.ok) latencies.push(detOut.wallMs);
      perLang[lang] = {
        ok: Boolean(r?.ok),
        backend: r?.backend || initResult.res?.backend || 'unavailable',
        wallMs: detOut.wallMs,
        workerLatencyMs: r?.latencyMs ?? null,
        detectionCount: r?.detections?.length ?? 0,
        dims: r?.dims || null,
        detections: r?.detections || []
      };
    }

    await swCdp.eval(`chrome.runtime.sendMessage({ target: 'comiclens-ocr-offscreen', action: 'DISPOSE' }).catch(() => {}); chrome.offscreen?.closeDocument?.().catch(() => {});`).catch(() => {});

    return {
      label,
      chromeVersion: ver.Browser,
      extId,
      preferWebGpu,
      extraChromeArgs,
      initOk: Boolean(initResult.res?.ok),
      backend: initResult.res?.backend || 'unavailable',
      initError: initResult.res?.error || initResult.res?.code || null,
      startupMs: initResult.startupMs,
      inferenceP50Ms: percentile(latencies, 50),
      inferenceP95Ms: percentile(latencies, 95),
      peakJsHeapMiB: Math.round((peakJsHeapBytes / (1024 * 1024)) * 100) / 100,
      cspErrors,
      consoleErrors,
      externalRequests,
      perLang
    };
  } finally {
    offscreenCdp?.close();
    swCdp?.close();
    browserCdp?.close();
    chromeProc.kill();
    await sleep(600);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Runs A (Baseline pixel box-refiner), B (+ real PP-OCRv5 detector + text-regions + upgraded box-refiner),
 * and C (drop-1-bubble missing-text detection + collage builder) inside headless Chrome on real decoded JPEGs.
 */
async function evaluateABCInChrome({ tasks }) {
  const imageMap = new Map();
  const payload = tasks.map((t, idx) => {
    const imgKey = `/img/${idx}.jpg`;
    imageMap.set(imgKey, readFileSync(t.imagePath));
    return { ...t, imgUrl: imgKey };
  });

  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body>
<pre id="out"></pre>
<script type="module">
import { createSliceTransform, origPxBoxToFullNorm, fullNormBoxToOrigPx } from '/src/core/pipeline-contract.js';
import { mapDetectionsToOrigPx, groupLinesIntoTextRegions, reconcileVisionWithRegions } from '/src/core/text-regions.js';
import { refineBubblesWithPixels } from '/src/core/box-refiner.js';
import { analyzeBubbleBackground } from '/src/core/bubble-style.js';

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
  return { img, rgba: data, width: c.width, height: c.height };
}

function measureMaskSafety(bubbles, rgba, width, height) {
  let speechTotal = 0;
  let smartMaskSafe = 0;
  let calloutFallback = 0;
  const details = [];
  for (const b of bubbles) {
    if (b.type === 'sfx') continue;
    speechTotal++;
    const bg = analyzeBubbleBackground({
      rgba,
      imgWidth: width,
      imgHeight: height,
      bubbleBox: b.bubble_box || b.text_box,
      textBox: b.text_box || b.bubble_box,
      type: b.type || 'speech',
      enableEnhancedMask: true
    });
    if (bg.canSmartMask) smartMaskSafe++;
    else calloutFallback++;
    details.push({
      original: b.original,
      canSmartMask: Boolean(bg.canSmartMask),
      fillType: bg.maskFill?.type || null,
      reason: bg.fallbackReason || bg.reason || 'safe'
    });
  }
  return {
    speechTotal,
    smartMaskSafe,
    calloutFallback,
    smartMaskSafePct: speechTotal ? Math.round((smartMaskSafe / speechTotal) * 1000) / 10 : 0,
    calloutFallbackPct: speechTotal ? Math.round((calloutFallback / speechTotal) * 1000) / 10 : 0,
    details
  };
}

function buildCollageDataUrl(img, missingCandidates) {
  const pad = 18;
  const headerH = 26;
  const cellW = 280;
  const cellH = 240;
  const cols = Math.min(2, missingCandidates.length);
  const rows = Math.ceil(missingCandidates.length / cols);
  const W = cols * cellW + (cols + 1) * pad;
  const H = rows * (cellH + headerH) + (rows + 1) * pad;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(0, 0, W, H);

  const cellMap = [];
  missingCandidates.forEach((cand, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const x = pad + col * (cellW + pad);
    const y = pad + row * (cellH + headerH + pad);
    const id = 'R' + (idx + 1);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText(id, x + 4, y + 18);

    const [by1, bx1, by2, bx2] = cand.box;
    const margin = 28;
    const sx = Math.max(0, Math.floor(bx1 - margin));
    const sy = Math.max(0, Math.floor(by1 - margin));
    const sw = Math.min(img.naturalWidth - sx, Math.ceil(bx2 - bx1 + margin * 2));
    const sh = Math.min(img.naturalHeight - sy, Math.ceil(by2 - by1 + margin * 2));

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y + headerH, cellW, cellH);

    const scale = Math.min((cellW - 8) / Math.max(1, sw), (cellH - 8) / Math.max(1, sh));
    const dw = Math.round(sw * scale);
    const dh = Math.round(sh * scale);
    const dx = x + Math.floor((cellW - dw) / 2);
    const dy = y + headerH + Math.floor((cellH - dh) / 2);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x + 2, y + headerH + 2, cellW - 4, cellH - 4);
    ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);

    cellMap.push({
      id,
      regionId: cand.regionId,
      origBoxPx: cand.box,
      origBoxNorm: origPxBoxToFullNorm(cand.box, img.naturalWidth, img.naturalHeight),
      cropPx: [sy, sx, sy + sh, sx + sw],
      collageBoxNorm: origPxBoxToFullNorm([dy, dx, dy + dh, dx + dw], W, H)
    });
  });

  const dataUrl = c.toDataURL('image/jpeg', 0.9);
  return { jpegBase64: dataUrl.split(',')[1], width: W, height: H, cellMap };
}

(async () => {
  try {
    const out = {};
    for (const t of tasks) {
      const { img, rgba, width, height } = await decodeImage(t.imgUrl);

      // A (Baseline): Vision + existing pixel box-refiner (no local detector)
      const baselineBubbles = refineBubblesWithPixels({
        bubbles: structuredClone(t.visionBubbles),
        rgba,
        imgWidth: width,
        imgHeight: height,
        regions: null
      });
      const baselineMask = measureMaskSafety(baselineBubbles, rgba, width, height);

      // B (+ Local PP-OCRv5 Detector): map -> group -> reconcile -> upgraded box-refiner
      const dims = t.detectorDims || { origWidth: width, origHeight: height, scaledWidth: width, scaledHeight: height, padLeft: 0, padTop: 0, padRight: 0, padBottom: 0 };
      const transform = createSliceTransform({
        sliceId: 's0',
        sliceIndex: 0,
        origWidth: width,
        origHeight: height,
        cropX: 0,
        cropY: 0,
        cropWidth: width,
        cropHeight: height,
        scaledWidth: dims.scaledWidth,
        scaledHeight: dims.scaledHeight,
        padLeft: dims.padLeft || 0,
        padTop: dims.padTop || 0,
        padRight: dims.padRight || 0,
        padBottom: dims.padBottom || 0
      });
      const origLines = mapDetectionsToOrigPx(t.detections, transform);
      const { regions, furiganaLines } = groupLinesIntoTextRegions(origLines, {
        sliceId: 's0',
        sliceIndex: 0,
        rgba,
        imgWidth: width,
        imgHeight: height,
        origWidth: width,
        origHeight: height
      });
      const reconciled = reconcileVisionWithRegions({
        visionBubbles: structuredClone(t.visionBubbles),
        regions,
        origWidth: width,
        origHeight: height
      });
      const hybridBubbles = refineBubblesWithPixels({
        bubbles: reconciled.bubbles,
        rgba,
        imgWidth: width,
        imgHeight: height,
        regions: reconciled.regions
      });
      const hybridMask = measureMaskSafety(hybridBubbles, rgba, width, height);

      // C (Controlled drop-1-bubble test): drop first non-SFX speech bubble and verify missing-text detection
      const dropIdx = t.visionBubbles.findIndex((b) => b.type !== 'sfx');
      const droppedBubble = dropIdx >= 0 ? t.visionBubbles[dropIdx] : null;
      const partialVision = dropIdx >= 0
        ? t.visionBubbles.filter((_, i) => i !== dropIdx)
        : t.visionBubbles;
      const recDrop = reconcileVisionWithRegions({
        visionBubbles: structuredClone(partialVision),
        regions,
        origWidth: width,
        origHeight: height
      });

      const droppedTextPx = droppedBubble ? fullNormBoxToOrigPx(droppedBubble.text_box || droppedBubble.bubble_box, width, height) : null;
      let hitDropped = false;
      for (const mc of recDrop.missingCandidates) {
        if (!droppedTextPx) continue;
        const iy = Math.max(0, Math.min(droppedTextPx[2], mc.box[2]) - Math.max(droppedTextPx[0], mc.box[0]));
        const ix = Math.max(0, Math.min(droppedTextPx[3], mc.box[3]) - Math.max(droppedTextPx[1], mc.box[1]));
        if (ix * iy > 0) hitDropped = true;
      }

      const collage = recDrop.missingCandidates.length > 0
        ? buildCollageDataUrl(img, recDrop.missingCandidates)
        : null;

      out[t.lang] = {
        rawLineCount: origLines.length,
        regionCount: regions.length,
        furiganaSuppressed: furiganaLines.length,
        fullMatchMissingFalsePositives: reconciled.missingCandidates.length,
        baselineBubbles,
        baselineMask,
        hybridBubbles,
        hybridMask,
        dropTest: {
          droppedOriginal: droppedBubble?.original || null,
          droppedBubbleBox: droppedBubble?.bubble_box || null,
          missingCandidatesCount: recDrop.missingCandidates.length,
          hitDropped,
          falsePositives: Math.max(0, recDrop.missingCandidates.length - (hitDropped ? 1 : 0)),
          collageCellCount: collage?.cellMap?.length || 0,
          collage: t.lang === 'ja' ? collage : (collage ? { width: collage.width, height: collage.height, cellMap: collage.cellMap } : null)
        }
      };
    }
    await fetch('/done', { method: 'POST', body: JSON.stringify({ ok: true, results: out }) });
  } catch (err) {
    await fetch('/done', { method: 'POST', body: JSON.stringify({ ok: false, error: String(err?.stack || err) }) });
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
    if (req.url.startsWith('/src/')) {
      const filePath = join(ROOT, req.url.slice(1));
      if (existsSync(filePath)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(readFileSync(filePath));
        return;
      }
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
  const profileDir = mkdtempSync(join(tmpdir(), 'comiclens-abc-eval-'));
  const child = spawn(CHROME, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    `http://127.0.0.1:${port}/`
  ], { stdio: 'ignore' });

  try {
    const res = await Promise.race([
      donePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('evaluateABCInChrome timeout')), 25_000))
    ]);
    if (!res.ok) throw new Error(res.error);
    return res.results;
  } finally {
    try { child.kill(); } catch {}
    server.closeAllConnections?.();
    server.close();
    await sleep(400);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

async function runLiveRepairCall(jaDropCollage, droppedOriginal) {
  const prompt = buildMissingTextRepairPrompt({
    sourceLang: 'ja',
    stylePreset: 'slice_of_life',
    direction: 'rtl',
    cells: jaDropCollage.cellMap.map((c) => ({ cellId: c.id })),
    surroundingLines: [{ original: 'もう遅いんだ…', translation: 'Muộn mất rồi...' }]
  });
  const clientId = crypto.randomUUID().toLowerCase();
  const requestId = `qa_repair_${Date.now().toString(36)}`;
  const t0 = Date.now();
  const resp = await fetch(GATEWAY_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-ComicLens-Client-Id': clientId,
      'X-ComicLens-Request-Id': requestId,
      'X-ComicLens-Ext-Version': '1.0.0'
    },
    body: JSON.stringify({
      requestId,
      schemaType: 'full',
      languageHint: 'ja',
      direction: 'rtl',
      stylePreset: 'slice_of_life',
      systemInstruction: prompt.systemInstruction,
      userText: prompt.userText,
      imageBase64: jaDropCollage.jpegBase64,
      mimeType: 'image/jpeg'
    })
  });
  const wallMs = Date.now() - t0;
  const text = await resp.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const rawModelText = json?.rawText || json?.content || json?.text || json?.choices?.[0]?.message?.content || text;
  const parsed = parseTranslationResponse(rawModelText, { direction: 'rtl' });
  const recovered = parsed.ok && parsed.bubbles.length > 0 ? parsed.bubbles[0] : null;
  return {
    httpStatus: resp.status,
    wallMs,
    neurons: json?.usage?.derivedNeurons ?? json?.usage?.neurons ?? null,
    parseOk: parsed.ok,
    recoveredCount: parsed.ok ? parsed.bubbles.length : 0,
    expectedOriginal: droppedOriginal,
    recoveredOriginal: recovered?.original || null,
    recoveredTranslation: recovered?.translation || null,
    extraRepairCalls: 1
  };
}

function buildMarkdownReport(results) {
  const { ocrDefault, ocrCpuWasm, perLang, totals, liveRepairC, zipInfo } = results;
  const fmtPct = (v) => `${(v * 100).toFixed(1)}%`;

  const lines = [
    '# ComicLens AI v2 — Real Chrome 159 PP-OCRv5 & Fair A/B/C Benchmark',
    '',
    `Date: ${results.generatedAt}`,
    `Chrome: \`${ocrDefault.chromeVersion}\` · Artifact: \`dist/comiclens-ai-v1.0.0.zip\` (extracted & loaded via CDP \`Extensions.loadUnpacked\`)`,
    `Fixed Vision source (shared identically by A and B): \`tools/cf-vision-probe/results-gemma-repeat.json\` (\`@cf/google/gemma-4-26b-a4b-it\`)`,
    '',
    '> **Honest Scope Notice:** This benchmark evaluates the **4 synthetic multi-language pages** (`ja`, `ko`, `zh`, `en` from the 12-page synthetic fixture suite rendered at 800×1130 with system fonts). It is **NOT** the 40-page real copyrighted comic scan acceptance dataset defined in `docs/ocr-context-rendering-plan.md` §8 (which remains an open post-release validation gate).',
    '',
    '## 1. Real Chrome 159 PP-OCRv5 ONNX Runtime (WebGPU vs CPU WASM Fallback)',
    '',
    '| Run Mode | Actual Backend | Startup ms | Inference p50 ms | Inference p95 ms | Peak JS Heap | CSP Errors | External/CDN Reqs | Console Errors |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|',
    `| Default (WebGPU preferred) | \`${ocrDefault.backend}\` | ${ocrDefault.startupMs} ms | ${ocrDefault.inferenceP50Ms} ms | ${ocrDefault.inferenceP95Ms} ms | ${ocrDefault.peakJsHeapMiB} MiB | ${ocrDefault.cspErrors.length} | ${ocrDefault.externalRequests.length} | ${ocrDefault.consoleErrors.length} |`,
    `| Forced CPU WASM (\`--disable-gpu\`) | \`${ocrCpuWasm.backend}\` | ${ocrCpuWasm.startupMs} ms | ${ocrCpuWasm.inferenceP50Ms} ms | ${ocrCpuWasm.inferenceP95Ms} ms | ${ocrCpuWasm.peakJsHeapMiB} MiB | ${ocrCpuWasm.cspErrors.length} | ${ocrCpuWasm.externalRequests.length} | ${ocrCpuWasm.consoleErrors.length} |`,
    '',
    `- **ZIP Size Delta:** Before \`174.2 KiB\` → After **\`${(zipInfo.compressedBytes / (1024 * 1024)).toFixed(2)} MiB\`** compressed (\`${zipInfo.compressedBytes.toLocaleString()} B\`, \`${(zipInfo.uncompressedBytes / (1024 * 1024)).toFixed(2)} MiB\` uncompressed including vendored PP-OCRv5 ONNX + ORT WebGPU/WASM runtime; zero CDN dependencies).`,
    '',
    '## 2. Fair A vs B Comparison (Identical Fixed Vision Outputs)',
    '',
    '- **A (Baseline):** Raw Vision + existing pixel `box-refiner.js` (no local detector).',
    '- **B (+ Local PP-OCRv5 Detector):** Real Chrome 159 PP-OCRv5 detections + `text-regions.js` line grouping & Vision↔Detector reconciliation + upgraded `box-refiner.js`.',
    '',
    '| Lang | Prec / Rec (A→B) | Text IoU≥0.5 (A→B) | Mean Text IoU (A→B) | Bubble IoU≥0.5 (A→B) | Mean Bubble IoU (A→B) | Order Acc (A→B) | Smart Mask Safe % (A→B) | Callout Fallback % (A→B) | OCR Lines / Regions | OCR Lat (Default / WASM) |',
    '|---|---|---|---|---|---|---|---|---|---:|---|'
  ];

  for (const lang of LANGS) {
    const r = perLang[lang];
    lines.push(
      `| \`${lang}\` | ${fmtPct(r.A.score.detectPrecision)}/${fmtPct(r.A.score.detectRecall)} → ${fmtPct(r.B.score.detectPrecision)}/${fmtPct(r.B.score.detectRecall)} ` +
      `| ${fmtPct(r.A.score.boxIoU50)} → **${fmtPct(r.B.score.boxIoU50)}** ` +
      `| ${r.A.score.meanTextIoU.toFixed(3)} → **${r.B.score.meanTextIoU.toFixed(3)}** ` +
      `| ${fmtPct(r.A.score.bubbleIoU50)} → **${fmtPct(r.B.score.bubbleIoU50)}** ` +
      `| ${r.A.score.meanBubbleIoU.toFixed(3)} → **${r.B.score.meanBubbleIoU.toFixed(3)}** ` +
      `| ${fmtPct(r.A.score.orderAccuracy)} → ${fmtPct(r.B.score.orderAccuracy)} ` +
      `| ${r.A.mask.smartMaskSafePct}% → ${r.B.mask.smartMaskSafePct}% ` +
      `| ${r.A.mask.calloutFallbackPct}% → ${r.B.mask.calloutFallbackPct}% ` +
      `| ${r.detectorStats.rawLineCount} / ${r.detectorStats.regionCount} ` +
      `| ${ocrDefault.perLang[lang].wallMs} ms / ${ocrCpuWasm.perLang[lang].wallMs} ms |`
    );
  }

  lines.push(
    `| **TOTAL** | **${fmtPct(totals.A.precision)}/${fmtPct(totals.A.recall)} → ${fmtPct(totals.B.precision)}/${fmtPct(totals.B.recall)}** ` +
    `| **${totals.A.textIoU50Count}/${totals.gtCount} (${fmtPct(totals.A.textIoU50Rate)}) → ${totals.B.textIoU50Count}/${totals.gtCount} (${fmtPct(totals.B.textIoU50Rate)})** ` +
    `| **${totals.A.meanTextIoU.toFixed(3)} → ${totals.B.meanTextIoU.toFixed(3)}** ` +
    `| **${totals.A.bubbleIoU50Count}/${totals.nonSfxCount} → ${totals.B.bubbleIoU50Count}/${totals.nonSfxCount}** ` +
    `| **${totals.A.meanBubbleIoU.toFixed(3)} → ${totals.B.meanBubbleIoU.toFixed(3)}** ` +
    `| **${fmtPct(totals.A.orderAccuracy)} → ${fmtPct(totals.B.orderAccuracy)}** ` +
    `| **${totals.A.smartMaskSafePct}% → ${totals.B.smartMaskSafePct}%** ` +
    `| **${totals.A.calloutFallbackPct}% → ${totals.B.calloutFallbackPct}%** | — | p50 ${ocrDefault.inferenceP50Ms} / ${ocrCpuWasm.inferenceP50Ms} ms |`,
    '',
    '## 3. C (+ Auto Missing-Text Recovery — Controlled Drop-1-Bubble Test)',
    '',
    '| Lang | Dropped Bubble | Missing Detected? | Missing Candidates | False Positives | Collage Cells | Extra Repair Budget |',
    '|---|---|---|---:|---:|---:|---|'
  );

  for (const lang of LANGS) {
    const d = perLang[lang].C_dropTest;
    lines.push(
      `| \`${lang}\` | \`${d.droppedOriginal}\` | ${d.hitDropped ? 'YES' : 'NO'} | ${d.missingCandidatesCount} | ${d.falsePositives} | ${d.collageCellCount} | <= 1 call/page |`
    );
  }

  lines.push('');
  if (liveRepairC) {
    lines.push(
      '### Live Cloudflare Free Gateway Repair Verification (`ja` Dropped-Bubble Collage)',
      `- HTTP Status: \`${liveRepairC.httpStatus}\` · Wall latency: \`${liveRepairC.wallMs} ms\` · Extra API calls: \`${liveRepairC.extraRepairCalls}\` (strictly \`<= 1\`)`,
      `- Expected dropped original: \`${liveRepairC.expectedOriginal}\``,
      `- Live recovered original: \`${liveRepairC.recoveredOriginal}\` → Vietnamese: \`${liveRepairC.recoveredTranslation}\` (\`parseOk: ${liveRepairC.parseOk}\`)`
    );
  } else {
    lines.push('- Live Cloudflare repair call skipped (`--skip-live-c` or no collage candidates).');
  }

  lines.push('');
  return lines.join('\n');
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);
  if (!existsSync(ZIP_PATH)) throw new Error(`ZIP not found at ${ZIP_PATH}`);

  const extDir = extractZipToTemp(ZIP_PATH);
  const zipStat = statSync(ZIP_PATH);
  const relManifest = JSON.parse(readFileSync(join(ROOT, 'dist/release-manifest.json'), 'utf8'));

  try {
    console.log('1/4 Running Chrome 159 PP-OCRv5 (Default / WebGPU preferred) on extracted ZIP...');
    const ocrDefault = await runChromeOcrPass({
      extDir,
      port: 9241,
      label: 'default',
      extraChromeArgs: [],
      preferWebGpu: true
    });
    console.log('Default OCR:', JSON.stringify({
      backend: ocrDefault.backend, startupMs: ocrDefault.startupMs,
      p50: ocrDefault.inferenceP50Ms, p95: ocrDefault.inferenceP95Ms,
      heapMiB: ocrDefault.peakJsHeapMiB, cspErrors: ocrDefault.cspErrors.length,
      externalRequests: ocrDefault.externalRequests.length, consoleErrors: ocrDefault.consoleErrors.length,
      counts: Object.fromEntries(LANGS.map((l) => [l, ocrDefault.perLang[l].detectionCount]))
    }));

    console.log('2/4 Running Chrome 159 PP-OCRv5 (Forced CPU WASM fallback: --disable-gpu --disable-webgpu)...');
    const ocrCpuWasm = await runChromeOcrPass({
      extDir,
      port: 9242,
      label: 'cpu-wasm',
      extraChromeArgs: ['--disable-gpu', '--disable-webgpu'],
      preferWebGpu: true
    });
    console.log('CPU WASM OCR:', JSON.stringify({
      backend: ocrCpuWasm.backend, startupMs: ocrCpuWasm.startupMs,
      p50: ocrCpuWasm.inferenceP50Ms, p95: ocrCpuWasm.inferenceP95Ms,
      heapMiB: ocrCpuWasm.peakJsHeapMiB, cspErrors: ocrCpuWasm.cspErrors.length,
      externalRequests: ocrCpuWasm.externalRequests.length, consoleErrors: ocrCpuWasm.consoleErrors.length,
      counts: Object.fromEntries(LANGS.map((l) => [l, ocrCpuWasm.perLang[l].detectionCount]))
    }));

    console.log('3/4 Running Fair A/B/C Evaluation on fixed Vision outputs + real Chrome PP-OCRv5 detections...');
    const savedVision = JSON.parse(readFileSync(SAVED_VISION_PATH, 'utf8'));
    const tasks = [];
    const gtMap = {};
    for (const lang of LANGS) {
      const gt = JSON.parse(readFileSync(join(FIX, `${lang}.gt.json`), 'utf8'));
      gtMap[lang] = gt;
      const entry = (savedVision.results || []).find((r) => r.lang === lang);
      const goodAttempt = (entry?.attempts || []).find((a) => a.httpStatus === 200 && a.parseOk);
      if (!goodAttempt) throw new Error(`Missing saved Vision attempt for ${lang}`);
      const parsed = parseTranslationResponse(goodAttempt.rawText, { direction: gt.direction });
      if (!parsed.ok) throw new Error(`Failed parsing saved Vision output for ${lang}`);
      const detSource = ocrDefault.perLang[lang].ok ? ocrDefault.perLang[lang] : ocrCpuWasm.perLang[lang];
      tasks.push({
        lang,
        imagePath: join(FIX, gt.image),
        visionBubbles: parsed.bubbles,
        detections: detSource.detections,
        detectorDims: detSource.dims
      });
    }

    const evalOut = await evaluateABCInChrome({ tasks });

    const perLang = {};
    let gtCount = 0;
    let nonSfxCount = 0;
    const sumA = { textIoU50: 0, textIoU: 0, bubbleIoU50: 0, bubbleIoU: 0, order: 0, prec: 0, rec: 0, maskSafe: 0, maskTotal: 0 };
    const sumB = { textIoU50: 0, textIoU: 0, bubbleIoU50: 0, bubbleIoU: 0, order: 0, prec: 0, rec: 0, maskSafe: 0, maskTotal: 0 };

    for (const lang of LANGS) {
      const gt = gtMap[lang];
      const ev = evalOut[lang];
      const scoreA = scoreWithBubbleIoU(gt.items, ev.baselineBubbles);
      const scoreB = scoreWithBubbleIoU(gt.items, ev.hybridBubbles);

      const nGt = gt.items.length;
      const nNonSfx = gt.items.filter((x) => x.bubble_box).length;
      gtCount += nGt;
      nonSfxCount += nNonSfx;

      sumA.textIoU50 += Math.round(scoreA.boxIoU50 * nGt);
      sumA.textIoU += scoreA.meanTextIoU * nGt;
      sumA.bubbleIoU50 += Math.round(scoreA.bubbleIoU50 * nNonSfx);
      sumA.bubbleIoU += scoreA.meanBubbleIoU * nNonSfx;
      sumA.order += scoreA.orderAccuracy;
      sumA.prec += scoreA.detectPrecision;
      sumA.rec += scoreA.detectRecall;
      sumA.maskSafe += ev.baselineMask.smartMaskSafe;
      sumA.maskTotal += ev.baselineMask.speechTotal;

      sumB.textIoU50 += Math.round(scoreB.boxIoU50 * nGt);
      sumB.textIoU += scoreB.meanTextIoU * nGt;
      sumB.bubbleIoU50 += Math.round(scoreB.bubbleIoU50 * nNonSfx);
      sumB.bubbleIoU += scoreB.meanBubbleIoU * nNonSfx;
      sumB.order += scoreB.orderAccuracy;
      sumB.prec += scoreB.detectPrecision;
      sumB.rec += scoreB.detectRecall;
      sumB.maskSafe += ev.hybridMask.smartMaskSafe;
      sumB.maskTotal += ev.hybridMask.speechTotal;

      perLang[lang] = {
        detectorStats: {
          rawLineCount: ev.rawLineCount,
          regionCount: ev.regionCount,
          furiganaSuppressed: ev.furiganaSuppressed,
          fullMatchMissingFalsePositives: ev.fullMatchMissingFalsePositives
        },
        A: { score: scoreA, mask: ev.baselineMask },
        B: { score: scoreB, mask: ev.hybridMask },
        C_dropTest: {
          ...ev.dropTest,
          collage: ev.dropTest.collage ? {
            width: ev.dropTest.collage.width,
            height: ev.dropTest.collage.height,
            cellMap: ev.dropTest.collage.cellMap
          } : null
        }
      };
    }

    let liveRepairC = null;
    if (!SKIP_LIVE_C && evalOut.ja?.dropTest?.collage?.jpegBase64) {
      console.log('4/4 Running 1 live Cloudflare Free Gateway repair call on ja dropped-bubble collage...');
      liveRepairC = await runLiveRepairCall(evalOut.ja.dropTest.collage, evalOut.ja.dropTest.droppedOriginal);
      console.log('Live Repair C:', JSON.stringify(liveRepairC));
    }

    const totals = {
      gtCount,
      nonSfxCount,
      A: {
        precision: sumA.prec / LANGS.length,
        recall: sumA.rec / LANGS.length,
        textIoU50Count: sumA.textIoU50,
        textIoU50Rate: sumA.textIoU50 / gtCount,
        meanTextIoU: sumA.textIoU / gtCount,
        bubbleIoU50Count: sumA.bubbleIoU50,
        meanBubbleIoU: sumA.bubbleIoU / nonSfxCount,
        orderAccuracy: sumA.order / LANGS.length,
        smartMaskSafePct: Math.round((sumA.maskSafe / Math.max(1, sumA.maskTotal)) * 1000) / 10,
        calloutFallbackPct: Math.round(((sumA.maskTotal - sumA.maskSafe) / Math.max(1, sumA.maskTotal)) * 1000) / 10
      },
      B: {
        precision: sumB.prec / LANGS.length,
        recall: sumB.rec / LANGS.length,
        textIoU50Count: sumB.textIoU50,
        textIoU50Rate: sumB.textIoU50 / gtCount,
        meanTextIoU: sumB.textIoU / gtCount,
        bubbleIoU50Count: sumB.bubbleIoU50,
        meanBubbleIoU: sumB.bubbleIoU / nonSfxCount,
        orderAccuracy: sumB.order / LANGS.length,
        smartMaskSafePct: Math.round((sumB.maskSafe / Math.max(1, sumB.maskTotal)) * 1000) / 10,
        calloutFallbackPct: Math.round(((sumB.maskTotal - sumB.maskSafe) / Math.max(1, sumB.maskTotal)) * 1000) / 10
      }
    };

    const results = {
      generatedAt: new Date().toISOString(),
      scopeNote: '4 synthetic pages (ja, ko, zh, en) from 12-page fixture suite; 40 real comic scans remain open.',
      zipInfo: {
        beforeBytes: 178380,
        compressedBytes: zipStat.size,
        uncompressedBytes: relManifest.uncompressedBytes,
        sha256: relManifest.sha256
      },
      ocrDefault,
      ocrCpuWasm,
      perLang,
      totals,
      liveRepairC
    };

    writeFileSync(join(HERE, 'abc-results.json'), JSON.stringify(results, null, 2) + '\n');
    writeFileSync(join(HERE, 'BENCHMARK-ABC.md'), buildMarkdownReport(results) + '\n');
    console.log('Saved abc-results.json and BENCHMARK-ABC.md');
  } finally {
    try { rmSync(extDir, { recursive: true, force: true }); } catch {}
  }
}

await main();
