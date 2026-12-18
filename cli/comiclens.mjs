#!/usr/bin/env node
// ComicLens AI — One-Command Open Source CLI (`comiclens install | doctor | providers | update | pack`).
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GUEST_GATEWAY_URL } from '../src/core/model-catalog.js';
import { BUILTIN_PROVIDERS, listProviders } from '../src/core/provider-registry.js';
import { checkForUpdate } from '../src/core/updater.js';
import { copyCleanExtension, packRelease } from '../scripts/pack-release.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

function getFlag(args, name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const hasFlag = (args, name) => args.includes(`--${name}`);

export function defaultInstallDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'ComicLensAI', 'extension');
  }
  return join(homedir(), '.local', 'share', 'comiclens-ai', 'extension');
}

export function detectBrowsers() {
  if (process.platform !== 'win32') return [];
  const candidates = [
    { id: 'chrome', name: 'Google Chrome', url: 'chrome://extensions', paths: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'] },
    { id: 'edge', name: 'Microsoft Edge', url: 'edge://extensions', paths: ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'] },
    { id: 'brave', name: 'Brave', url: 'brave://extensions', paths: ['C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe'] }
  ];
  const found = [];
  for (const c of candidates) {
    const exe = c.paths.find(existsSync);
    if (exe) found.push({ id: c.id, name: c.name, url: c.url, exe });
  }
  return found;
}

function copyPathToClipboard(text) {
  if (process.platform !== 'win32') return false;
  try {
    execFileSync('clip.exe', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

async function probeEndpoint(url, timeoutMs = 4000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status, data: await res.json().catch(() => null) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

async function cmdInstall(args) {
  const targetDir = resolve(getFlag(args, 'dir', defaultInstallDir()));
  const dryRun = hasFlag(args, 'dry-run');
  const noOpen = hasFlag(args, 'no-open') || dryRun;
  const offline = hasFlag(args, 'offline') || dryRun;
  const preferredBrowser = getFlag(args, 'browser', '');

  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  const version = manifest.version || '1.0.0';

  console.log(`\n=== Yomira (ComicLens AI) v${version} — Trình cài đặt một lệnh ===`);
  console.log(`• Thư mục extension: ${targetDir}`);
  console.log(`• Chế độ mặc định:   ⭐ Auto (Free Guest Cloudflare: Gemma 4 26B + Qwen 3.8 27B fallback)`);

  if (dryRun) {
    console.log('• [DRY-RUN] Bỏ qua sao chép file, clipboard và mở trình duyệt.');
    return { ok: true, dryRun: true, targetDir, version };
  }

  copyCleanExtension(ROOT, targetDir);
  console.log('✓ Đã giải nén & chuẩn bị thư mục extension sạch (chỉ gồm manifest, src, assets, LICENSE).');

  if (!offline) {
    const health = await probeEndpoint(`${DEFAULT_GUEST_GATEWAY_URL}/v1/health`, 6000);
    if (health.ok) {
      console.log(
        `✓ Cổng Free Guest trực tuyến (mode=${health.data?.quotaMode || 'normal'}, ngân sách đã dùng ${health.data?.globalBudgetPercentUsed ?? 0}%).`
      );
    } else {
      console.log('⚠ Chưa kết nối được cổng Free Guest ngay lúc này (bạn vẫn có thể cài và dùng OpenRouter/API/Local AI).');
    }
  }

  const copied = copyPathToClipboard(targetDir);
  if (copied) console.log('✓ Đã tự động copy đường dẫn extension vào Clipboard.');

  const browsers = detectBrowsers();
  const chosen = (preferredBrowser && browsers.find((b) => b.id === preferredBrowser)) || browsers[0] || null;
  if (!noOpen && chosen) {
    try {
      const child = spawn(chosen.exe, [chosen.url], { detached: true, stdio: 'ignore' });
      child.unref();
      console.log(`✓ Đã mở ${chosen.name} (${chosen.url}).`);
    } catch {
      console.log(`• Hãy mở ${chosen.url} trên ${chosen.name}.`);
    }
  }

  console.log('\nBước xác nhận cuối (bắt buộc bởi Chrome/Edge với bản cài từ GitHub):');
  console.log('  1. Bật công tắc "Developer mode" (Chế độ nhà phát triển) ở góc trên.');
  console.log('  2. Bấm "Load unpacked" (Tải tiện ích đã giải nén) và dán đường dẫn:');
  console.log(`     ${targetDir}`);
  console.log('  3. Mở Popup Yomira → bấm "Đồng ý & bật Free Guest" → mở truyện và dịch ngay!\n');
  return { ok: true, targetDir, version, browser: chosen?.id || null };
}

async function cmdDoctor() {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  console.log(`\n=== Yomira CLI Doctor (v${manifest.version}) ===`);
  const health = await probeEndpoint(`${DEFAULT_GUEST_GATEWAY_URL}/v1/health`, 6000);
  const models = await probeEndpoint(`${DEFAULT_GUEST_GATEWAY_URL}/v1/models`, 6000);
  console.log(
    `1. Cloudflare Free Gateway: ${health.ok ? `OK (${health.data?.status}, mode=${health.data?.quotaMode}, used=${health.data?.globalBudgetPercentUsed}%)` : `UNREACHABLE (${health.error || health.status})`}`
  );
  if (models.ok && Array.isArray(models.data?.models)) {
    const autoModels = models.data.models.filter((m) => m.autoEligible).map((m) => `${m.id} [Tier ${m.tier?.ja}]`);
    console.log(`2. Verified Auto Models:    ${autoModels.join(', ') || '(none)'}`);
  }
  const ollama = await probeEndpoint('http://127.0.0.1:11434/api/tags', 1500);
  const lmStudio = await probeEndpoint('http://127.0.0.1:1234/v1/models', 1500);
  console.log(`3. Local AI (Ollama):       ${ollama.ok ? 'Phát hiện đang chạy (127.0.0.1:11434)' : 'Chưa chạy'}`);
  console.log(`4. Local AI (LM Studio):    ${lmStudio.ok ? 'Phát hiện đang chạy (127.0.0.1:1234)' : 'Chưa chạy'}`);
  const browsers = detectBrowsers();
  console.log(`5. Trình duyệt hỗ trợ:      ${browsers.map((b) => b.name).join(', ') || '(chưa tìm thấy)'}\n`);
}

function cmdProviders() {
  console.log('\nYomira — Hệ sinh thái Provider (Open Source)');
  const groups = [
    ['🟢 Free Providers', 'free'],
    ['🔵 Free Login', 'free_login'],
    ['🟣 Personal API', 'personal_api'],
    ['💻 Local AI', 'local_ai']
  ];
  for (const [label, cat] of groups) {
    console.log(`\n${label}`);
    for (const p of listProviders({ category: cat, includePlanned: true })) {
      const tag = p.status === 'planned' ? '[Tương lai]' : p.verifiedAt ? '[Đã kiểm chứng]' : '[Tùy chọn]';
      console.log(`  - ${p.name} (${p.id}) ${tag}${p.defaultModel ? ` · ${p.defaultModel}` : ''}`);
    }
  }
  console.log(`\nTổng cộng: ${BUILTIN_PROVIDERS.length} built-in providers. Đóng góp nguồn mới tại src/core/community-providers.js.\n`);
}

async function cmdUpdate(args) {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  const res = await checkForUpdate({ currentVersion: manifest.version });
  if (res.ok) {
    console.log(
      res.hasUpdate
        ? `Phát hiện bản mới v${res.latestVersion} (hiện tại v${res.currentVersion}): ${res.releaseUrl}`
        : `Bạn đang ở bản mới nhất (v${res.currentVersion}).`
    );
  } else {
    console.log(`Kiểm tra bản phát hành online: ${res.error}`);
  }
  if (!hasFlag(args, 'check-only')) {
    await cmdInstall(args);
  }
}

function printHelp() {
  console.log(`Yomira CLI (comiclens) — Dịch truyện tranh Open Source (Cài 1 lệnh, dùng ngay)

Cách dùng:
  comiclens install [--dir <path>] [--browser chrome|edge|brave] [--no-open] [--dry-run]
  comiclens doctor       Kiểm tra kết nối Free Gateway, Auto Models & Local AI
  comiclens providers    Xem danh sách hệ sinh thái Provider tích hợp sẵn
  comiclens update       Kiểm tra phiên bản mới và làm mới thư mục extension
  comiclens pack         Đóng gói bản phát hành GitHub Release (.zip + SHA-256)
`);
}

const [cmd = 'help', ...rest] = process.argv.slice(2);
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (cmd === 'install') await cmdInstall(rest);
  else if (cmd === 'doctor') await cmdDoctor();
  else if (cmd === 'providers') cmdProviders();
  else if (cmd === 'update') await cmdUpdate(rest);
  else if (cmd === 'pack') {
    const outDir = resolve(getFlag(rest, 'out', join(ROOT, 'dist')));
    const res = packRelease({ rootDir: ROOT, outDir });
    console.log(`✓ Đã đóng gói ${res.zipName} (${(res.sizeBytes / 1024).toFixed(1)} KiB) — SHA-256: ${res.sha256}`);
  } else {
    printHelp();
  }
}
