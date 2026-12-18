// Real Chrome 159 Load Unpacked E2E verification for ComicLens AI (ZERO mocks, ZERO permission bypasses).
// Uses official Chrome CDP Extensions.loadUnpacked + Extensions.triggerAction (activeTab) + real Popup & Shadow DOM clicks
// against the live deployed Cloudflare Free Guest Gateway.
// Usage: node tools/phase5-verify/e2e-chrome.mjs --artifacts <dir>
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX_JA = join(ROOT, 'tests/fixtures/comics/ja.jpg');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9235;
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const ARTIFACTS = resolve(arg('artifacts', HERE));
mkdirSync(ARTIFACTS, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
        ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
      });
      if (r.exceptionDetails) {
        const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'Runtime exception';
        throw new Error(desc);
      }
      return r.result?.value;
    },
    close: () => { try { ws.close(); } catch {} }
  };
}

async function waitFor(fn, timeoutMs = 20_000, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(stepMs);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms), last=${JSON.stringify(last)}`);
}

function startReaderServer() {
  const jaBytes = readFileSync(FIX_JA);
  const html = `<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>ComicLens E2E Reader</title>
    <style>
      body{margin:0;padding:24px 0 120px;background:#0b0f19;color:#e2e8f0;font:14px system-ui,sans-serif;text-align:center}
      h1{font-size:15px;color:#38bdf8;margin:0 0 14px}
      #manga-1{display:block;margin:0 auto;width:540px;height:auto;border-radius:4px;box-shadow:0 12px 36px rgba(0,0,0,.6)}
    </style></head><body>
    <h1>ComicLens AI — Phase 5 Live Chrome 159 E2E (ja.jpg · Deployed Cloudflare Free Guest Gateway)</h1>
    <img id="manga-1" src="/ja.jpg" alt="Manga Page 1">
    </body></html>`;
  const server = http.createServer((req, res) => {
    if (req.url === '/ja.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(jaBytes);
    } else {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    }
  });
  return new Promise((resolveSrv) => {
    server.listen(0, '127.0.0.1', () => resolveSrv({ server, port: server.address().port }));
  });
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);
  const { server, port } = await startReaderServer();
  const readerUrl = `http://127.0.0.1:${port}/manga/e2e-demo/chapter-1`;
  const userDataDir = mkdtempSync(join(tmpdir(), 'comiclens-p5-e2e-'));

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

  const consoleErrors = { sw: [], popup: [], reader: [] };
  const swGatewayRequests = [];
  const oauthObservedUrls = [];
  const screenshots = [];
  const report = { startedAt: new Date().toISOString(), readerUrl, checks: {}, consoleErrors, swGatewayRequests, oauthObservedUrls, screenshots };

  const attachErrorWatch = (client, bucket) => {
    client.on('Runtime.exceptionThrown', (p) => bucket.push(`exception: ${p.exceptionDetails?.exception?.description || p.exceptionDetails?.text}`));
    client.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') bucket.push(`console.error: ${p.args?.map((a) => a.value ?? a.description).join(' ')}`); });
  };

  let browserCdp, swCdp, popupCdp, readerCdp, actionPopupCdp;
  try {
    const ver = await waitFor(async () => {
      try { return await fetch(`http://127.0.0.1:${PORT}/json/version`).then((r) => r.json()); } catch { return null; }
    }, 15_000, 300);
    report.chromeVersion = ver.Browser;

    browserCdp = await connectCdp(ver.webSocketDebuggerUrl);
    await browserCdp.send('Target.setDiscoverTargets', { discover: true });
    browserCdp.on('Target.targetCreated', (p) => {
      const u = p.targetInfo?.url || '';
      if (u.startsWith('https://openrouter.ai/auth')) oauthObservedUrls.push({ targetId: p.targetInfo.targetId, url: u });
    });
    browserCdp.on('Target.targetInfoChanged', (p) => {
      const u = p.targetInfo?.url || '';
      if (u.startsWith('https://openrouter.ai/auth') && !oauthObservedUrls.some((x) => x.url === u)) {
        oauthObservedUrls.push({ targetId: p.targetInfo.targetId, url: u });
      }
    });

    // 1. Load unpacked extension via official Chrome CDP Extensions.loadUnpacked
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: ROOT });
    const extId = loaded.id;
    report.extId = extId;
    console.log(`Loaded unpacked extension: ${extId} (${ver.Browser})`);

    const swTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.type === 'service_worker' && t.url.includes(extId));
    }, 10_000);
    swCdp = await connectCdp(swTarget.webSocketDebuggerUrl);
    await swCdp.send('Runtime.enable');
    await swCdp.send('Network.enable');
    attachErrorWatch(swCdp, consoleErrors.sw);
    swCdp.on('Network.requestWillBeSent', (p) => {
      const u = p.request?.url || '';
      if (u.includes('comiclens-guest-gateway.nhutlmao251.workers.dev') || u.includes('openrouter.ai')) {
        swGatewayRequests.push({ ts: Date.now(), method: p.request.method, url: u });
      }
    });

    // 2. Open Popup UI & verify fresh install (guest_free unconsented, zero keys, zero network calls) + 4 lanes
    const popupUrl = `chrome-extension://${extId}/src/popup/popup.html`;
    const { targetId: popupTargetId } = await browserCdp.send('Target.createTarget', { url: popupUrl });
    const popupTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === popupTargetId);
    });
    popupCdp = await connectCdp(popupTarget.webSocketDebuggerUrl);
    await popupCdp.send('Page.enable');
    await popupCdp.send('Runtime.enable');
    attachErrorWatch(popupCdp, consoleErrors.popup);
    await popupCdp.send('Emulation.setDeviceMetricsOverride', { width: 460, height: 860, deviceScaleFactor: 1, mobile: false });
    await sleep(1000);

    const freshState = await popupCdp.eval(`(async () => {
      const res = await chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' });
      const perms = {
        gateway: await chrome.permissions.contains({ origins: ['https://comiclens-guest-gateway.nhutlmao251.workers.dev/*'] }),
        openrouter: await chrome.permissions.contains({ origins: ['https://openrouter.ai/*'] })
      };
      const laneOptions = [...document.querySelectorAll('#sel-lane option')].map(o => o.value);
      return { res, perms, selLane: document.getElementById('sel-lane')?.value, laneOptions, guestVisible: !document.getElementById('wrap-guest')?.classList.contains('hidden') };
    })()`);
    const fs = freshState.res.settings;
    report.checks.freshInstall = {
      ok: fs.activeLane === 'guest_free' && fs.consentedLanes?.guest_free === false && (fs.permittedLanes || []).length === 0 &&
          !fs.apiKeys?.gemini && !fs.apiKeys?.openrouter && !fs.apiKeys?.custom && !fs.openrouterOAuth?.connected &&
          /^[a-f0-9-]{36}$/.test(fs.guestClientId || '') && swGatewayRequests.length === 0 &&
          freshState.perms.gateway && freshState.perms.openrouter,
      activeLane: fs.activeLane,
      consentedLanes: fs.consentedLanes,
      permittedLanes: fs.permittedLanes,
      zeroKeys: !fs.apiKeys?.gemini && !fs.apiKeys?.openrouter && !fs.apiKeys?.custom && !fs.openrouterOAuth?.connected,
      zeroNetworkCallsBeforeOptIn: swGatewayRequests.length === 0,
      manifestHostPermissions: freshState.perms,
      laneOptions: freshState.laneOptions
    };
    console.log('Fresh install check:', JSON.stringify(report.checks.freshInstall));

    // Screenshot 1: Fresh Popup UI (guest_free unconsented)
    const shot1 = join(ARTIFACTS, 'e2e-01-popup-fresh.png');
    const s1Data = await popupCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(shot1, Buffer.from(s1Data.data, 'base64'));
    screenshots.push({ path: shot1, description: 'Real Chrome 159 fresh install Popup UI (guest_free unconsented, zero API keys)' });

    // Verify all 4 Popup lane toggles
    const laneSwitchCheck = await popupCdp.eval(`(() => {
      const sel = document.getElementById('sel-lane');
      const out = {};
      for (const lane of ['guest_free', 'openrouter_oauth', 'byok', 'local_ai']) {
        sel.value = lane;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        out[lane] = {
          guest: !document.getElementById('wrap-guest').classList.contains('hidden'),
          oauth: !document.getElementById('wrap-oauth').classList.contains('hidden'),
          byok: !document.getElementById('wrap-byok').classList.contains('hidden'),
          endpoint: !document.getElementById('wrap-endpoint').classList.contains('hidden')
        };
      }
      return out;
    })()`);
    report.checks.popupLaneUI = {
      ok: laneSwitchCheck.guest_free.guest && laneSwitchCheck.openrouter_oauth.oauth && laneSwitchCheck.byok.byok && laneSwitchCheck.local_ai.byok && laneSwitchCheck.local_ai.endpoint,
      visibility: laneSwitchCheck
    };
    console.log('Popup lane UI check:', JSON.stringify(report.checks.popupLaneUI));

    // 3. Real click on #btn-or-connect -> verify chrome.identity.launchWebAuthFlow opens exact OpenRouter OAuth PKCE URL (do NOT bypass login)
    await popupCdp.eval(`(() => {
      const sel = document.getElementById('sel-lane');
      sel.value = 'openrouter_oauth';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-or-connect').click();
    })()`);
    const observed = await waitFor(async () => {
      if (oauthObservedUrls[0]) return oauthObservedUrls[0];
      const { targetInfos } = await browserCdp.send('Target.getTargets');
      const hit = targetInfos.find((t) => (t.url || '').includes('openrouter.ai/auth'));
      if (hit) return { targetId: hit.targetId, url: hit.url, type: hit.type };
      const st = await popupCdp.eval(`document.getElementById('global-status')?.textContent || ''`);
      if (/thất bại|hủy|không/i.test(st)) return { earlyStatus: st, targets: targetInfos.map((t) => ({ type: t.type, url: t.url })) };
      return null;
    }, 10_000, 200);
    console.log('OAuth observed raw:', JSON.stringify(observed));
    if (observed.url) {
      const authU = new URL(observed.url);
      const expectedCb = `https://${extId}.chromiumapp.org/openrouter-callback`;
      // Cancel login cleanly by closing the auth window (never bypass login)
      try { await browserCdp.send('Target.closeTarget', { targetId: observed.targetId }); } catch {}
      await sleep(600);
      const afterCancel = await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_OPENROUTER_OAUTH_STATUS' })`);
      report.checks.openRouterOAuthPKCE = {
        ok: authU.origin === 'https://openrouter.ai' && authU.pathname === '/auth' &&
            authU.searchParams.get('callback_url') === expectedCb &&
            authU.searchParams.get('code_challenge_method') === 'S256' &&
            /^[A-Za-z0-9_-]{43}$/.test(authU.searchParams.get('code_challenge') || '') &&
            afterCancel.connected === false,
        authorizeOriginPath: authU.origin + authU.pathname,
        callbackUrl: authU.searchParams.get('callback_url'),
        codeChallengeMethod: authU.searchParams.get('code_challenge_method'),
        codeChallengeLength: (authU.searchParams.get('code_challenge') || '').length,
        connectedAfterCancel: afterCancel.connected
      };
    } else {
      report.checks.openRouterOAuthPKCE = { ok: false, ...observed };
    }
    console.log('OpenRouter OAuth PKCE check:', JSON.stringify(report.checks.openRouterOAuthPKCE));

    // 4. Real click on #btn-guest-optin -> verify Guest mode opted in cleanly
    await popupCdp.eval(`(() => {
      const sel = document.getElementById('sel-lane');
      sel.value = 'guest_free';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('btn-guest-optin').click();
    })()`);
    const optedIn = await waitFor(async () => {
      const st = await popupCdp.eval(`chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })`);
      return st.settings?.consentedLanes?.guest_free === true ? st.settings : null;
    }, 8_000, 200);
    report.checks.guestOptIn = {
      ok: optedIn.activeLane === 'guest_free' && optedIn.consentedLanes.guest_free === true,
      activeLane: optedIn.activeLane,
      consentedLanes: optedIn.consentedLanes,
      permittedLanes: optedIn.permittedLanes
    };
    console.log('Guest opt-in check:', JSON.stringify(report.checks.guestOptIn));
    await browserCdp.send('Target.closeTarget', { targetId: popupTargetId });
    popupCdp.close();
    popupCdp = null;

    // 5. Open real local reader tab serving ja.jpg, trigger extension action (grants activeTab legitimately!), click #btn-activate
    const { targetId: readerTargetId } = await browserCdp.send('Target.createTarget', { url: readerUrl });
    const readerTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.id === readerTargetId);
    });
    readerCdp = await connectCdp(readerTarget.webSocketDebuggerUrl);
    await readerCdp.send('Page.enable');
    await readerCdp.send('Runtime.enable');
    attachErrorWatch(readerCdp, consoleErrors.reader);
    await readerCdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false });
    await readerCdp.send('Page.bringToFront');
    await waitFor(async () => readerCdp.eval(`(() => { const img = document.getElementById('manga-1'); return img && img.complete && img.naturalWidth === 800; })()`), 10_000);

    // Official CDP Extensions.triggerAction requires the 'tab' targetId (not 'page' targetId) — grants activeTab & opens real popup!
    const { targetInfos: allTargets } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
    const readerTabTarget = allTargets.find((t) => t.url === readerUrl) || allTargets.find((t) => (t.url || '').includes('127.0.0.1'));
    if (!readerTabTarget) throw new Error(`Reader tab target not found: ${JSON.stringify(allTargets)}`);
    await browserCdp.send('Extensions.triggerAction', { id: extId, targetId: readerTabTarget.targetId });
    const actionPopupTarget = await waitFor(async () => {
      const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then((r) => r.json());
      return list.find((t) => t.url === popupUrl);
    }, 8_000, 150);
    actionPopupCdp = await connectCdp(actionPopupTarget.webSocketDebuggerUrl);
    await actionPopupCdp.send('Runtime.enable');
    attachErrorWatch(actionPopupCdp, consoleErrors.popup);
    await sleep(500);
    // Click real "Bật trên tab này" (#btn-activate) in the activeTab-granted extension popup!
    await actionPopupCdp.eval(`document.getElementById('btn-activate').click()`);
    console.log('Clicked #btn-activate via Extensions.triggerAction (activeTab)');

    // Wait for Shadow DOM Floating Toolbar to mount in reader tab
    await waitFor(async () => readerCdp.eval(`Boolean(document.getElementById('comiclens-toolbar-host')?.shadowRoot)`), 10_000);
    await sleep(600);
    actionPopupCdp?.close();
    actionPopupCdp = null;

    // 6. Click "Dịch trang" inside Floating Toolbar Shadow DOM -> REAL Cloudflare Free Guest Gateway call!
    const clickedTranslate = await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host').shadowRoot;
      const btn = [...sr.querySelectorAll('button')].find(b => b.textContent.trim() === 'Dịch trang');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    console.log('Clicked Dịch trang:', clickedTranslate);

    const calloutRender = await waitFor(async () => readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host')?.shadowRoot;
      const status = sr?.querySelector('.cl-status')?.textContent || '';
      const overlayRoot = document.querySelector('.comiclens-overlay-root');
      const text = overlayRoot ? overlayRoot.textContent.trim() : '';
      const busy = /Đang chuẩn bị|Đang xếp hàng|Đang dịch|Đang chờ/i;
      // Wait until real translation cards are rendered (not the loading badge!)
      if (overlayRoot && text.length > 15 && !busy.test(status) && !busy.test(text) && !/Lỗi|Hết quota/i.test(status)) {
        const calloutCards = overlayRoot.querySelectorAll('.cl-callout-card, .cl-callout, .cl-callout-box, .cl-bubble-callout').length;
        return { status, textSample: text.slice(0, 350), childCount: overlayRoot.children.length, calloutCards };
      }
      if (/Lỗi|Hết quota|Thất bại/i.test(status)) {
        return { failed: true, status, textSample: text.slice(0, 200) };
      }
      return null;
    })()`), 65_000, 500);
    if (calloutRender.failed) throw new Error(`Translation failed in browser: ${calloutRender.status}`);
    await sleep(800);

    const translateCallsAfterDone = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    const modelsCallsAfterDone = swGatewayRequests.filter((r) => r.url.includes('/v1/models')).length;
    report.checks.mode1Callout = {
      ok: translateCallsAfterDone === 1 && modelsCallsAfterDone >= 1 && calloutRender.textSample.length > 8,
      translateCalls: translateCallsAfterDone,
      modelsCalls: modelsCallsAfterDone,
      ...calloutRender
    };
    console.log('Mode 1 Callout rendered:', JSON.stringify(report.checks.mode1Callout));

    // Screenshot 2: Mode 1 (Callout) full window
    const shot2 = join(ARTIFACTS, 'e2e-02-mode1-callout.png');
    const s2Data = await readerCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(shot2, Buffer.from(s2Data.data, 'base64'));
    screenshots.push({ path: shot2, description: 'Real Chrome 159 E2E Mode 1 (Callout) translated live via deployed Cloudflare Free Guest Gateway' });

    // 7. Switch to Mode 2 (Smart Mask) -> verify 0 extra /v1/translate requests!
    await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host').shadowRoot;
      const btn = [...sr.querySelectorAll('button')].find(b => b.textContent.includes('Đè chữ'));
      btn?.click();
    })()`);
    await sleep(900);
    const maskRender = await readerCdp.eval(`(() => {
      const overlayRoot = document.querySelector('.comiclens-overlay-root');
      return { childCount: overlayRoot?.children.length || 0, textSample: (overlayRoot?.textContent || '').trim().slice(0, 300) };
    })()`);
    const translateCallsAfterMask = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    report.checks.mode2SmartMask = {
      ok: maskRender.textSample.length > 8 && translateCallsAfterMask === translateCallsAfterDone,
      extraTranslateCalls: translateCallsAfterMask - translateCallsAfterDone,
      ...maskRender
    };
    console.log('Mode 2 Smart Mask rendered:', JSON.stringify(report.checks.mode2SmartMask));

    // Screenshot 3: Mode 2 (Smart Mask) full window
    const shot3 = join(ARTIFACTS, 'e2e-03-mode2-smartmask.png');
    const s3Data = await readerCdp.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(shot3, Buffer.from(s3Data.data, 'base64'));
    screenshots.push({ path: shot3, description: 'Real Chrome 159 E2E Mode 2 (Smart Mask) switched with 0 extra AI requests' });

    // 8. Switch Mode 0 (Original) -> Mode 1 -> Mode 2 -> verify overlays hide in Mode 0 & 0 extra requests!
    await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host').shadowRoot;
      [...sr.querySelectorAll('button')].find(b => b.textContent.includes('Bản gốc'))?.click();
    })()`);
    await sleep(400);
    const origCheck = await readerCdp.eval(`(() => {
      const r = document.querySelector('.comiclens-overlay-root');
      if (!r || getComputedStyle(r).display === 'none') return { translationHidden: true, remainingText: '' };
      const txt = r.textContent.trim();
      // Mode 0 keeps only the page status badge ("Đã dịch ↻ Dịch lại"); all callouts/masks/SFX must be hidden.
      const stripped = txt.replace(/Đã dịch|↻\\s*Dịch lại/g, '').trim();
      return { translationHidden: stripped.length === 0, remainingText: stripped };
    })()`);
    await readerCdp.eval(`(() => {
      const sr = document.getElementById('comiclens-toolbar-host').shadowRoot;
      const clickTxt = (t) => [...sr.querySelectorAll('button')].find(b => b.textContent.includes(t))?.click();
      clickTxt('Callout');
      clickTxt('Đè chữ');
    })()`);
    await sleep(400);
    const translateCallsFinal = swGatewayRequests.filter((r) => r.url.includes('/v1/translate')).length;
    report.checks.modeSwitchZeroRequests = {
      ok: origCheck.translationHidden && translateCallsFinal === translateCallsAfterDone,
      originalModeTranslationHidden: origCheck.translationHidden,
      originalModeRemainingNonBadgeText: origCheck.remainingText,
      translateCallsTotal: translateCallsFinal,
      extraRequestsOnModeSwitch: translateCallsFinal - translateCallsAfterDone
    };
    report.checks.zeroConsoleErrors = {
      ok: consoleErrors.sw.length === 0 && consoleErrors.popup.length === 0 && consoleErrors.reader.length === 0,
      counts: { sw: consoleErrors.sw.length, popup: consoleErrors.popup.length, reader: consoleErrors.reader.length }
    };
    report.allPassed = Object.values(report.checks).every((c) => c.ok !== false);
    report.finishedAt = new Date().toISOString();
    writeFileSync(join(HERE, 'e2e-results.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('E2E ALL PASSED:', report.allPassed, JSON.stringify({
      translateCallsFinal, modelsCallsAfterDone, consoleErrors: report.checks.zeroConsoleErrors.counts
    }));
    if (!report.allPassed) process.exitCode = 1;
  } finally {
    swCdp?.close(); popupCdp?.close(); actionPopupCdp?.close(); readerCdp?.close(); browserCdp?.close();
    chromeProc.kill();
    server.close();
    await sleep(800);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

await main();
