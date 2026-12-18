// Real Chrome 159 Full E2E Matrix on extracted dist/comiclens-ai-v1.0.0.zip (ZERO mocks, ZERO bypasses).
// Tests: Fresh install, DB v1->v2 IndexedDB upgrade, live Guest Free on ja.jpg + mixed flat/textured page
// (proving simultaneous Smart Mask + individual Callout fallback in Mode 2), 20-cycle rapid mode+SFX switch
// across 1280px/480px viewports & 75%/100%/150% zoom, offline, reload, SW restart, multi-tab, and Edge presence.
// Usage: node tools/phase5-verify/e2e-v2-chrome.mjs --artifacts <dir>
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX_JA = join(ROOT, 'tests/fixtures/comics/ja.jpg');
const ZIP_PATH = join(ROOT, 'dist/comiclens-ai-v1.0.0.zip');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9245;
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ARTIFACTS = resolve(arg('artifacts', join(ROOT, 'tools/phase5-verify/artifacts')));
mkdirSync(ARTIFACTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractZipToTemp(zipPath) {
  const dir = mkdtempSync(join(tmpdir(), 'comiclens-e2e-zip-'));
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

async function waitFor(fn, timeoutMs = 25_000, stepMs = 250) {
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
 * Generates a real 800x920 JPEG mixed comic page via headless Chrome <canvas>:
 * - Top panel: crisp flat white speech bubble ("Hold on! Are you leaving already?") -> Smart Mask SAFE
 * - Bottom panel: high-frequency dark cross-hatched hair/artwork with white outlined text directly on hair
 *   ("I have to go now!") -> Smart Mask UNSAFE (triggers individual Callout fallback!)
 */
async function generateMixedPageJpeg() {
  const html = `<!doctype html><html><body><canvas id="c" width="800" height="920"></canvas>
  <script>
  const c = document.getElementById('c');
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 800, 920);

  // Panel 1 (top): Clean white speech bubble on light-gray background
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(24, 24, 752, 410);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4;
  ctx.strokeRect(24, 24, 752, 410);

  // Flat white oval speech bubble
  ctx.beginPath();
  ctx.ellipse(270, 185, 210, 110, 0, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.lineWidth = 4;
  ctx.strokeStyle = '#0f172a';
  ctx.stroke();

  ctx.fillStyle = '#111827';
  ctx.font = 'bold 28px Arial, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Hold on! Are you', 270, 175);
  ctx.fillText('leaving already?', 270, 212);

  // Second flat white rectangular narration box
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(500, 270, 245, 130);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 3;
  ctx.strokeRect(500, 270, 245, 130);
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 24px Arial, sans-serif';
  ctx.fillText('Rain began to fall', 622, 326);
  ctx.fillText('outside the gate.', 622, 360);

  // Panel 2 (bottom): Dense textured artwork / dark hair strands with text directly over artwork
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(24, 464, 752, 430);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4;
  ctx.strokeRect(24, 464, 752, 430);

  // Draw dense high-contrast hair/hatching lines across the whole bottom panel
  for (let i = 0; i < 160; i++) {
    ctx.strokeStyle = i % 2 === 0 ? '#f8fafc' : '#38bdf8';
    ctx.lineWidth = (i % 3) + 1;
    ctx.beginPath();
    ctx.moveTo(24 + i * 5, 464);
    ctx.bezierCurveTo(60 + i * 5, 620, 10 + i * 5, 760, 44 + i * 5, 894);
    ctx.stroke();
  }
  for (let y = 480; y < 890; y += 14) {
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(24, y);
    ctx.lineTo(776, y + 10);
    ctx.stroke();
  }

  // Dialogue text placed directly over the busy textured hair/artwork (no flat bubble!)
  ctx.font = 'bold 34px Arial, sans-serif';
  ctx.lineWidth = 6;
  ctx.strokeStyle = '#000000';
  ctx.strokeText('I have to go now!', 400, 675);
  ctx.fillStyle = '#ffffff';
  ctx.fillText('I have to go now!', 400, 675);

  const b64 = c.toDataURL('image/jpeg', 0.92).split(',')[1];
  fetch('/done', { method: 'POST', body: b64 });
  </script></body></html>`;

  let resolveB64;
  const p = new Promise((r) => { resolveB64 = r; });
  const srv = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } else if (req.url === '/done' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { res.writeHead(200); res.end('ok'); resolveB64(Buffer.concat(chunks).toString('utf8')); });
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const profileDir = mkdtempSync(join(tmpdir(), 'comiclens-mixedgen-'));
  const child = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profileDir}`, `http://127.0.0.1:${srv.address().port}/`
  ], { stdio: 'ignore' });
  try {
    const b64 = await Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('mixedgen timeout')), 15_000))]);
    return Buffer.from(b64, 'base64');
  } finally {
    try { child.kill(); } catch {}
    srv.closeAllConnections?.();
    srv.close();
    await sleep(300);
    try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

function startReaderServer(jaBytes, mixedBytes) {
  const pageHtml = (title, imgSrc) => `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
    <style>
      *{box-sizing:border-box}
      body{margin:0;padding:16px 0 140px;background:#0b0f19;color:#e2e8f0;font:14px system-ui,sans-serif;text-align:center}
      h1{font-size:14px;color:#38bdf8;margin:0 0 12px;padding:0 12px}
      #manga-1{display:block;margin:0 auto;max-width:100%;width:540px;height:auto;border-radius:4px}
    </style></head><body>
    <h1>${title}</h1>
    <img id="manga-1" src="${imgSrc}" alt="Comic Page">
    </body></html>`;

  const server = http.createServer((req, res) => {
    if (req.url === '/ja.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(jaBytes);
    } else if (req.url === '/mixed.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(mixedBytes);
    } else if (req.url?.includes('/mixed')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml('ComicLens v2 E2E — Mixed Flat + Textured Page', '/mixed.jpg'));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(pageHtml('ComicLens v2 E2E — ja.jpg', '/ja.jpg'));
    }
  });
  return new Promise((resolveSrv) => {
    server.listen(0, '127.0.0.1', () => resolveSrv({ server, port: server.address().port }));
  });
}

async function activateOnTab({ browserCdp, extId, popupUrl, readerUrl, port, consoleErrors }) {
  const { targetInfos: allTargets } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tabTarget = allTargets.find((t) => t.url === readerUrl) || allTargets.find((t) => (t.url || '').includes('127.0.0.1'));
  if (!tabTarget) throw new Error(`Tab target not found for ${readerUrl}`);
  await browserCdp.send('Extensions.triggerAction', { id: extId, targetId: tabTarget.targetId });
  const actionPopupTarget = await waitFor(async () => {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
    return list.find((t) => t.url === popupUrl);
  }, 8_000, 150);
  const actionPopupCdp = await connectCdp(actionPopupTarget.webSocketDebuggerUrl);
  try {
    await actionPopupCdp.send('Runtime.enable');
    actionPopupCdp.on('Runtime.exceptionThrown', (p) => consoleErrors.popup.push(`exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`));
    await sleep(400);
    await actionPopupCdp.eval(`document.getElementById('btn-activate').click()`);
    await sleep(300);
  } finally {
    actionPopupCdp.close();
  }
}

async function clickToolbarButton(readerCdp, labelSubstring) {
  return readerCdp.eval(`(() => {
    const sr = document.getElementById('comiclens-toolbar-host')?.shadowRoot;
    if (!sr) return false;
    const btn = [...sr.querySelectorAll('button')].find(b => (b.textContent || '').includes(${JSON.stringify(labelSubstring)}));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
}

async function waitForTranslationDone(readerCdp, timeoutMs = 70_000) {
  return waitFor(async () => readerCdp.eval(`(() => {
    const sr = document.getElementById('comiclens-toolbar-host')?.shadowRoot;
    const status = sr?.querySelector('.cl-status')?.textContent || '';
    const overlayRoot = document.querySelector('.comiclens-overlay-root');
    const text = overlayRoot ? overlayRoot.textContent.trim() : '';
    const busy = /Đang chuẩn bị|Đang xếp hàng|Đang dịch|Đang chờ/i;
    if (overlayRoot && text.length > 12 && !busy.test(status) && !busy.test(text) && !/Lỗi|Hết quota/i.test(status)) {
      return { status, textSample: text.slice(0, 350), childCount: overlayRoot.children.length };
    }
    if (/Lỗi|Hết quota|Thất bại/i.test(status)) {
      return { failed: true, status, textSample: text.slice(0, 200) };
    }
    return null;
  })()`), timeoutMs, 400);
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);
  if (!existsSync(ZIP_PATH)) throw new Error(`ZIP not found at ${ZIP_PATH}`);

  const msedgePaths = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
  ];
  const msedgeInstalled = msedgePaths.some(existsSync);

  console.log('Generating mixed flat-bubble + textured-hair test page...');
  const jaBytes = readFileSync(FIX_JA);
  const mixedBytes = await generateMixedPageJpeg();
  const { server, port: httpPort } = await startReaderServer(jaBytes, mixedBytes);

  const extDir = extractZipToTemp(ZIP_PATH);
  const userDataDir = mkdtempSync(join(tmpdir(), 'comiclens-e2e-v2-'));
  const chromeProc = spawn(CHROME, [
    '--headless=new',
    '--window-size=1280,960',
    `--remote-debugging-port=${PORT}`,
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    'about:blank'
  ], { stdio: 'ignore' });

  const consoleErrors = { sw: [], popup: [], reader: [], tab2: [] };
  const swGatewayRequests = [];
  const screenshots = [];
  const report = {
    startedAt: new Date().toISOString(),
    zipPath: 'dist/comiclens-ai-v1.0.0.zip',
    msedgeInstalled,
    checks: {},
    consoleErrors,
    swGatewayRequests,
    screenshots
  };

  const attachErrorWatch = (client, bucket) => {
    client.on('Runtime.exceptionThrown', (p) => bucket.push(`exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`));
    client.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') bucket.push(`console.error: ${(p.args || []).map((a) => a.value ?? a.description).join(' ')}`);
    });
  };

  let browserCdp, swCdp, popupCdp, readerCdp, tab2Cdp;
  try {
    const ver = await waitFor(async () => {
      try { return await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()); } catch { return null; }
    }, 15_000, 250);
    report.chromeVersion = ver.Browser;

    browserCdp = await connectCdp(ver.webSocketDebuggerUrl);
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    const extId = loaded.id;
    report.extId = extId;
    console.log(`Loaded extracted ZIP extension: ${extId} (${ver.Browser})`);

    const attachSw = async () => {
      const swTarget = await waitFor(async () => {
        const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
        return list.find((t) => t.type === 'service_worker' && t.url.includes(extId));
      }, 10_000);
      const client = await connectCdp(swTarget.webSocketDebuggerUrl);
      await client.send('Runtime.enable');
      await client.send('Network.enable');
      attachErrorWatch(client, consoleErrors.sw);
      client.on('Network.requestWillBeSent', (p) => {
        const u = p.request?.url || '';
        if (u.includes('comiclens-guest-gateway.nhutlmao251.workers.dev') || u.includes('openrouter.ai')) {
          swGatewayRequests.push({ ts: Date.now(), method: p.request.method, url: u });
        }
      });
      return { client, targetId: swTarget.id };
    };

    let swConn = await attachSw();
    swCdp = swConn.client;

    // 1. Fresh install check + DB v1 -> v2 IndexedDB migration check in Popup extension context
    const popupUrl = `chrome-extension://${extId}/src/popup/popup.html`;
    const { targetId: popupTargetId } = await browserCdp.send('Target.createTarget', { url: popupUrl });
    const popupTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === popupTargetId);
    });
    popupCdp = await connectCdp(popupTarget.webSocketDebuggerUrl);
    await popupCdp.send('Runtime.enable');
    attachErrorWatch(popupCdp, consoleErrors.popup);
    await sleep(700);

    const freshState = await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })`);
    const fs = freshState.settings;
    report.checks.freshInstall = {
      ok: fs.activeLane === 'guest_free' && fs.consentedLanes?.guest_free === false &&
          !fs.apiKeys?.gemini && !fs.apiKeys?.openrouter && !fs.apiKeys?.custom &&
          swGatewayRequests.length === 0,
      activeLane: fs.activeLane,
      consentedLanes: fs.consentedLanes,
      zeroKeys: !fs.apiKeys?.gemini && !fs.apiKeys?.openrouter && !fs.apiKeys?.custom,
      zeroNetworkBeforeOptIn: swGatewayRequests.length === 0
    };
    console.log('1. Fresh install:', JSON.stringify(report.checks.freshInstall));

    // 2. Real Chrome IndexedDB v1 -> v2 upgrade check (zero data loss)
    // Stop SW briefly so it releases any open ComicLensDB handle before we seed a genuine v1 DB
    try { await browserCdp.send('Target.closeTarget', { targetId: swConn.targetId }); } catch {}
    swCdp.close();
    swCdp = null;
    await sleep(400);

    const dbUpgrade = await popupCdp.eval(`(async () => {
      const cacheDb = await import('/src/background/cache-db.js');
      cacheDb.resetDBConnection();
      await new Promise((res, rej) => {
        const req = indexedDB.deleteDatabase('ComicLensDB');
        req.onsuccess = () => res();
        req.onerror = () => rej(req.error);
        req.onblocked = () => res();
      });

      // Create genuine v1 DB with sample Glossary + translationCache
      await new Promise((res, rej) => {
        const req = indexedDB.open('ComicLensDB', 1);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          const tc = db.createObjectStore('translationCache', { keyPath: 'cacheKey' });
          tc.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
          tc.createIndex('seriesId', 'seriesId', { unique: false });
          const jobs = db.createObjectStore('jobs', { keyPath: 'jobId' });
          jobs.createIndex('status', 'status', { unique: false });
          jobs.createIndex('chapterKey', 'chapterKey', { unique: false });
          jobs.createIndex('updatedAt', 'updatedAt', { unique: false });
          db.createObjectStore('seriesMemory', { keyPath: 'seriesId' });
          const cp = db.createObjectStore('chapterProgress', { keyPath: 'key' });
          cp.createIndex('seriesId', 'seriesId', { unique: false });
          db.createObjectStore('meta', { keyPath: 'key' });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['seriesMemory', 'translationCache'], 'readwrite');
          tx.objectStore('seriesMemory').put({
            seriesId: 'series_v1_test',
            glossary: [{ source: '青云山', target: 'Thanh Vân Sơn', locked: true }],
            characters: [{ id: 'c01', name: 'Kenji' }],
            relationships: []
          });
          tx.objectStore('translationCache').put({
            cacheKey: 'v1_cache_key_001',
            seriesId: 'series_v1_test',
            bubbles: [{ original: 'test', translation: 'thử nghiệm' }],
            lastAccessAt: Date.now()
          });
          tx.oncomplete = () => { db.close(); res(); };
          tx.onerror = () => rej(tx.error);
        };
        req.onerror = () => rej(req.error);
      });

      // Now trigger real v1 -> v2 upgrade via cache-db.js
      cacheDb.resetDBConnection();
      const series = await cacheDb.getSeriesMemory('series_v1_test');
      const cached = await cacheDb.getCachedTranslation('v1_cache_key_001');
      const stores = await new Promise((res, rej) => {
        const req = indexedDB.open('ComicLensDB');
        req.onsuccess = () => {
          const db = req.result;
          const out = { version: db.version, storeNames: [...db.objectStoreNames] };
          db.close();
          res(out);
        };
        req.onerror = () => rej(req.error);
      });

      // Clean up test records so subsequent E2E tests start cleanly
      await cacheDb.clearSeriesData('series_v1_test');
      cacheDb.resetDBConnection();
      return {
        version: stores.version,
        hasNewV2Stores: ['relation_events', 'geometry_cache', 'repair_states'].every((s) => stores.storeNames.includes(s)),
        glossaryPreserved: series?.glossary?.[0]?.target === 'Thanh Vân Sơn' && series?.glossary?.[0]?.locked === true,
        cachePreserved: cached?.bubbles?.[0]?.translation === 'thử nghiệm',
        storeNames: stores.storeNames
      };
    })()`);
    report.checks.dbV1ToV2Upgrade = {
      ok: dbUpgrade.version === 2 && dbUpgrade.hasNewV2Stores && dbUpgrade.glossaryPreserved && dbUpgrade.cachePreserved,
      ...dbUpgrade
    };
    console.log('2. DB v1 -> v2 upgrade:', JSON.stringify(report.checks.dbV1ToV2Upgrade));

    // Wake SW back up and re-attach network/error watcher
    await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })`);
    swConn = await attachSw();
    swCdp = swConn.client;

    // 3. Opt in to Guest Free
    await popupCdp.eval(`document.getElementById('btn-guest-optin').click()`);
    await waitFor(async () => {
      const st = await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })`);
      return st.settings?.consentedLanes?.guest_free === true;
    }, 8_000, 200);
    await browserCdp.send('Target.closeTarget', { targetId: popupTargetId });
    popupCdp.close();
    popupCdp = null;

    // 4. Open ja.jpg reader tab, activate, translate live (API Call #1)
    const jaUrl = `http://127.0.0.1:${httpPort}/manga/e2e-v2/chapter-1`;
    const { targetId: readerTargetId } = await browserCdp.send('Target.createTarget', { url: jaUrl });
    const readerTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === readerTargetId);
    });
    readerCdp = await connectCdp(readerTarget.webSocketDebuggerUrl);
    await readerCdp.send('Page.enable');
    await readerCdp.send('Runtime.enable');
    await readerCdp.send('Network.enable');
    attachErrorWatch(readerCdp, consoleErrors.reader);
    await readerCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
    await readerCdp.send('Page.bringToFront');
    await waitFor(async () => readerCdp.eval(`(() => { const img = document.getElementById('manga-1'); return img && img.complete && img.naturalWidth === 800; })()`), 10_000);

    await activateOnTab({ browserCdp, extId, popupUrl, readerUrl: jaUrl, port: PORT, consoleErrors });
    await waitFor(async () => readerCdp.eval(`Boolean(document.getElementById('comiclens-toolbar-host')?.shadowRoot)`), 10_000);
    await sleep(400);

    await clickToolbarButton(readerCdp, 'Dịch trang');
    const jaDone = await waitForTranslationDone(readerCdp, 70_000);
    if (jaDone.failed) throw new Error(`ja.jpg translation failed: ${jaDone.status}`);
    await sleep(700);

    const callsAfterJa = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    const shotMode1 = join(ARTIFACTS, 'e2e-v2-mode1-callout.png');
    writeFileSync(shotMode1, Buffer.from((await readerCdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    screenshots.push({ path: shotMode1, description: 'Real Chrome 159 extracted ZIP Mode 1 (Callout) on ja.jpg at 1280px' });

    report.checks.liveGuestJa = {
      ok: callsAfterJa === 1 && jaDone.textSample.length > 10,
      translateCalls: callsAfterJa,
      ...jaDone
    };
    console.log('3. Live Guest Free ja.jpg:', JSON.stringify(report.checks.liveGuestJa));

    // 5. 20-cycle rapid mode switch (Original -> Callout -> Smart Mask -> Original + SFX toggle)
    // across 1280px & 480px viewports + 75%, 100%, 150% zoom!
    const matrixConfigs = [
      { width: 1280, height: 960, dpr: 1, zoom: 1.0, cycles: 8 },
      { width: 1280, height: 960, dpr: 1, zoom: 0.75, cycles: 4 },
      { width: 1280, height: 960, dpr: 1, zoom: 1.5, cycles: 4 },
      { width: 480, height: 860, dpr: 1, zoom: 1.0, cycles: 4 }
    ];
    let totalCycles = 0;
    let maxOverlayRoots = 0;
    let horizontalOverflowCount = 0;
    const overflowDetails = [];

    for (const cfg of matrixConfigs) {
      await readerCdp.send('Emulation.setDeviceMetricsOverride', {
        width: cfg.width, height: cfg.height, deviceScaleFactor: cfg.dpr, mobile: cfg.width <= 480
      });
      await readerCdp.eval(`document.documentElement.style.zoom = '${cfg.zoom}'`);
      await sleep(250);

      for (let c = 0; c < cfg.cycles; c++) {
        await clickToolbarButton(readerCdp, 'Bản gốc');
        await clickToolbarButton(readerCdp, 'Callout');
        await clickToolbarButton(readerCdp, 'Đè chữ');
        await clickToolbarButton(readerCdp, 'SFX');
        await clickToolbarButton(readerCdp, 'SFX');
        await clickToolbarButton(readerCdp, 'Bản gốc');
        totalCycles++;
      }
      // Measure baseline scrollWidth with overlay in Mode 0 (Original) vs Mode 1 (Callout)
      // so Chrome's CSS zoom scaling of body doesn't create a false overflow signal
      await clickToolbarButton(readerCdp, 'Bản gốc');
      await sleep(150);
      const baseSw = await readerCdp.eval(`document.documentElement.scrollWidth`);
      await clickToolbarButton(readerCdp, 'Callout');
      await sleep(300);

      const layout = await readerCdp.eval(`(() => {
        const roots = document.querySelectorAll('.comiclens-overlay-root').length;
        const sw = document.documentElement.scrollWidth;
        const cw = document.documentElement.clientWidth;
        return { roots, scrollWidth: sw, clientWidth: cw, baseScrollWidth: ${baseSw}, overflow: sw > Math.max(cw, ${baseSw}) + 1 };
      })()`);
      if (layout.roots > maxOverlayRoots) maxOverlayRoots = layout.roots;
      if (layout.overflow) {
        horizontalOverflowCount++;
        overflowDetails.push({ cfg, ...layout });
      }

      if (cfg.width === 480) {
        const shotNarrow = join(ARTIFACTS, 'e2e-v2-narrow-480.png');
        writeFileSync(shotNarrow, Buffer.from((await readerCdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
        screenshots.push({ path: shotNarrow, description: 'Real Chrome 159 extracted ZIP Mode 1 Callout at 480px narrow viewport (stacked bottom list, 0 horizontal overflow)' });
      }
    }

    // Reset viewport & zoom to 1280x960 @ 100%
    await readerCdp.eval(`document.documentElement.style.zoom = '1'`);
    await readerCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
    await sleep(250);

    const callsAfter20Cycles = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    report.checks.rapid20CycleMatrix = {
      ok: totalCycles === 20 && (callsAfter20Cycles - callsAfterJa) === 0 && maxOverlayRoots <= 1 && horizontalOverflowCount === 0,
      totalCycles,
      extraTranslateRequests: callsAfter20Cycles - callsAfterJa,
      maxOverlayRoots,
      horizontalOverflowCount,
      overflowDetails
    };
    console.log('4. 20-cycle rapid mode+SFX matrix:', JSON.stringify(report.checks.rapid20CycleMatrix));

    // 6. Reload check (cache hit -> 0 extra translate requests)
    await readerCdp.send('Page.reload');
    await waitFor(async () => readerCdp.eval(`(() => { const img = document.getElementById('manga-1'); return img && img.complete && img.naturalWidth === 800; })()`), 10_000);
    await activateOnTab({ browserCdp, extId, popupUrl, readerUrl: jaUrl, port: PORT, consoleErrors });
    await waitFor(async () => readerCdp.eval(`Boolean(document.getElementById('comiclens-toolbar-host')?.shadowRoot)`), 10_000);
    await sleep(300);
    await clickToolbarButton(readerCdp, 'Dịch trang');
    await waitForTranslationDone(readerCdp, 20_000);
    const callsAfterReload = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    report.checks.reloadCacheHit = {
      ok: (callsAfterReload - callsAfterJa) === 0,
      extraTranslateRequests: callsAfterReload - callsAfterJa
    };
    console.log('5. Reload cache hit:', JSON.stringify(report.checks.reloadCacheHit));

    // 7. Offline check (mode switching still works offline with 0 crashes)
    await readerCdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
    await clickToolbarButton(readerCdp, 'Đè chữ');
    await sleep(300);
    await clickToolbarButton(readerCdp, 'Callout');
    await sleep(300);
    const offlineOk = await readerCdp.eval(`Boolean(document.querySelector('.comiclens-overlay-root')?.textContent?.trim().length > 10)`);
    await readerCdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    report.checks.offlineModeSwitch = { ok: offlineOk };
    console.log('6. Offline mode switch:', JSON.stringify(report.checks.offlineModeSwitch));

    // 8. Mixed page (flat white bubbles + textured hair/artwork text) -> live Guest Free (API Call #2)
    // Proves Mode 2 renders simultaneous Smart Mask + individual Callout fallback!
    const mixedUrl = `http://127.0.0.1:${httpPort}/manga/e2e-v2/mixed`;
    await readerCdp.send('Page.navigate', { url: mixedUrl });
    await waitFor(async () => readerCdp.eval(`(() => { const img = document.getElementById('manga-1'); return img && img.complete && img.naturalWidth === 800 && location.pathname.includes('mixed'); })()`), 10_000);
    await activateOnTab({ browserCdp, extId, popupUrl, readerUrl: mixedUrl, port: PORT, consoleErrors });
    await waitFor(async () => readerCdp.eval(`Boolean(document.getElementById('comiclens-toolbar-host')?.shadowRoot)`), 10_000);
    await sleep(400);
    // Respect gateway RPM spacing (>= 11s since first live call)
    await sleep(2000);
    await clickToolbarButton(readerCdp, 'Dịch trang');
    const mixedDone = await waitForTranslationDone(readerCdp, 70_000);
    if (mixedDone.failed) throw new Error(`Mixed page translation failed: ${mixedDone.status}`);
    await sleep(600);
    await clickToolbarButton(readerCdp, 'Đè chữ');
    await sleep(900);

    const mixedInspect = await readerCdp.eval(`(() => {
      const root = document.querySelector('.comiclens-overlay-root');
      if (!root) return { masks: 0, callouts: 0 };
      const masks = root.querySelectorAll('[data-comiclens-role="mask"]').length;
      const callouts = root.querySelectorAll('[data-comiclens-role="callout-card"], [data-comiclens-role="callout-list-item"]').length;
      const roles = [...new Set([...root.querySelectorAll('[data-comiclens-role]')].map(el => el.getAttribute('data-comiclens-role')))];
      return { masks, callouts, childCount: root.children.length, roles, textSample: root.textContent.trim().slice(0, 350) };
    })()`);

    const shotMode2 = join(ARTIFACTS, 'e2e-v2-mode2-smartmask.png');
    writeFileSync(shotMode2, Buffer.from((await readerCdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    screenshots.push({ path: shotMode2, description: 'Real Chrome 159 extracted ZIP Mode 2 (Smart Mask) on mixed page showing simultaneous Smart Mask on flat white bubbles + individual Callout fallback on textured hair/artwork' });

    const callsAfterMixed = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    const mixedDbDiag = await swCdp.eval(`(async () => {
      const db = await new Promise((res, rej) => { const r = indexedDB.open('ComicLensDB', 2); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const readAll = (s) => new Promise((res) => { const tx = db.transaction(s, 'readonly'); const req = tx.objectStore(s).getAll(); req.onsuccess = () => res(req.result || []); });
      const repairs = await readAll('repair_states');
      const geos = await readAll('geometry_cache');
      db.close();
      return {
        repairs: repairs.map(r => ({ key: r.key, status: r.status, requested: r.requested, resolved: r.resolved, unresolved: r.unresolved })),
        geoCounts: geos.map(g => ({ img: g.imageHash?.slice(0, 8), regions: (g.regions || []).map(rg => ({ id: rg.regionId, box: rg.box, score: rg.detectorScore, isSfxLike: rg.isSfxLike })) }))
      };
    })()`).catch((e) => ({ err: String(e) }));
    const mixedCalls = callsAfterMixed - callsAfterReload;
    const mixedGeo = (mixedDbDiag.geoCounts || []).find((g) => (g.regions || []).length === 3);
    report.checks.mixedPageMode2Simultaneous = {
      ok:
        mixedInspect.masks === 2 &&
        mixedInspect.callouts === 1 &&
        mixedCalls === 1 &&
        (mixedDbDiag.repairs?.length || 0) === 0 &&
        (mixedGeo?.regions?.length || 0) === 3,
      mixedCalls,
      translateCallsTotal: callsAfterMixed,
      ...mixedInspect,
      mixedDbDiag
    };
    console.log('7. Mixed page Mode 2 (Smart Mask + Callout fallback):', JSON.stringify(report.checks.mixedPageMode2Simultaneous));

    // Low-height viewport toolbar clamp check (1280x540)
    await readerCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 540, deviceScaleFactor: 1, mobile: false });
    await sleep(180);
    await clickToolbarButton(readerCdp, '⚙');
    await sleep(150);
    const optRect = await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host')?.shadowRoot;
      const shell = sr?.querySelector('.cl-shell')?.getBoundingClientRect();
      return { top: shell?.top ?? -1, bottom: shell?.bottom ?? -1 };
    })()`);
    await clickToolbarButton(readerCdp, 'Glossary');
    await sleep(200);
    const glRect = await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host')?.shadowRoot;
      const shell = sr?.querySelector('.cl-shell')?.getBoundingClientRect();
      const drawer = sr?.querySelector('.cl-drawer')?.getBoundingClientRect();
      const optsOpen = sr?.querySelector('.cl-options')?.classList.contains('open');
      return { shellTop: shell?.top ?? -1, drawerTop: drawer?.top ?? -1, optsOpen: Boolean(optsOpen), vwOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    })()`);
    await clickToolbarButton(readerCdp, 'Glossary');
    await readerCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
    await sleep(150);
    report.checks.shortViewportToolbarClamp = {
      ok: optRect.top >= 0 && glRect.shellTop >= 0 && glRect.drawerTop >= 0 && !glRect.optsOpen && !glRect.vwOverflow,
      optRect,
      glRect
    };
    console.log('7b. Short viewport toolbar clamp (1280x540):', JSON.stringify(report.checks.shortViewportToolbarClamp));

    // 9. Multi-tab check (open 2nd tab with ja.jpg, activate, verify clean coexistence)
    const { targetId: tab2Id } = await browserCdp.send('Target.createTarget', { url: jaUrl });
    const tab2Target = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === tab2Id);
    });
    tab2Cdp = await connectCdp(tab2Target.webSocketDebuggerUrl);
    await tab2Cdp.send('Page.enable');
    await tab2Cdp.send('Runtime.enable');
    attachErrorWatch(tab2Cdp, consoleErrors.tab2);
    await tab2Cdp.send('Page.bringToFront');
    await waitFor(async () => tab2Cdp.eval(`(() => { const img = document.getElementById('manga-1'); return img && img.complete && img.naturalWidth === 800; })()`), 10_000);
    await activateOnTab({ browserCdp, extId, popupUrl, readerUrl: jaUrl, port: PORT, consoleErrors });
    await waitFor(async () => tab2Cdp.eval(`Boolean(document.getElementById('comiclens-toolbar-host')?.shadowRoot)`), 10_000);
    await clickToolbarButton(tab2Cdp, 'Dịch trang');
    const tab2Done = await waitForTranslationDone(tab2Cdp, 20_000);
    const callsAfterTab2 = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    report.checks.multiTabCoexistence = {
      ok: !tab2Done.failed && (callsAfterTab2 - callsAfterMixed) === 0,
      extraTranslateRequests: callsAfterTab2 - callsAfterMixed,
      tab2TextLen: tab2Done.textSample?.length || 0
    };
    console.log('8. Multi-tab check:', JSON.stringify(report.checks.multiTabCoexistence));

    // 10. SW restart check (terminate SW target, wake via popup, verify settings persist)
    try { await browserCdp.send('Target.closeTarget', { targetId: swConn.targetId }); } catch {}
    swCdp.close();
    swCdp = null;
    await sleep(600);
    const { targetId: pop2Id } = await browserCdp.send('Target.createTarget', { url: popupUrl });
    const pop2Target = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === pop2Id);
    });
    popupCdp = await connectCdp(pop2Target.webSocketDebuggerUrl);
    await popupCdp.send('Runtime.enable');
    const afterRestart = await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })`);
    report.checks.swRestartPersistence = {
      ok: afterRestart?.settings?.consentedLanes?.guest_free === true,
      consentedGuestAfterRestart: afterRestart?.settings?.consentedLanes?.guest_free === true
    };
    console.log('9. SW restart persistence:', JSON.stringify(report.checks.swRestartPersistence));

    report.checks.zeroConsoleErrors = {
      ok: consoleErrors.sw.length === 0 && consoleErrors.popup.length === 0 && consoleErrors.reader.length === 0 && consoleErrors.tab2.length === 0,
      counts: { sw: consoleErrors.sw.length, popup: consoleErrors.popup.length, reader: consoleErrors.reader.length, tab2: consoleErrors.tab2.length }
    };
    report.allPassed = Object.values(report.checks).every((c) => c.ok !== false);
    report.finishedAt = new Date().toISOString();
    writeFileSync(join(HERE, 'e2e-v2-results.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('E2E V2 ALL PASSED:', report.allPassed, 'Live /v1/translate calls:', callsAfterTab2);
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    tab2Cdp?.close();
    popupCdp?.close();
    readerCdp?.close();
    swCdp?.close();
    browserCdp?.close();
    chromeProc.kill();
    server.close();
    await sleep(800);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    try { rmSync(extDir, { recursive: true, force: true }); } catch {}
  }
}

await main();
