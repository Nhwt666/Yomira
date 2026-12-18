import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILTIN_PROVIDERS,
  OPENROUTER_FREE_VISION_MODELS,
  validateProviderDescriptor,
  registerCommunityProvider,
  resetCommunityProviders,
  listProviders,
  getProviderPreset,
  fetchCommunityProviders
} from '../src/core/provider-registry.js';
import { selectFallbackModel } from '../src/core/model-router.js';
import { compareSemver, checkForUpdate } from '../src/core/updater.js';
import { packRelease } from '../scripts/pack-release.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('provider-registry exposes all 4 ecosystem categories and enforces HTTPS/loopback/verification gates', () => {
  resetCommunityProviders();
  assert.ok(listProviders({ category: 'free' }).some((p) => p.id === 'cloudflare_guest'));
  assert.ok(listProviders({ category: 'free_login' }).some((p) => p.id === 'openrouter_oauth'));
  assert.ok(listProviders({ category: 'personal_api' }).some((p) => p.id === 'pollinations'));
  assert.ok(listProviders({ category: 'local_ai' }).some((p) => p.id === 'ollama'));
  assert.ok(listProviders({ category: 'local_ai', includePlanned: true }).some((p) => p.id === 'webgpu'));
  assert.equal(listProviders({ category: 'local_ai', includePlanned: false }).some((p) => p.id === 'webgpu'), false);
  assert.equal(getProviderPreset('lm_studio')?.endpoint, 'http://127.0.0.1:1234/v1/chat/completions');

  // Reject insecure remote HTTP
  const badHttp = validateProviderDescriptor({
    id: 'bad_http',
    category: 'personal_api',
    lane: 'byok',
    provider: 'custom',
    authType: 'api_key',
    endpoint: 'http://evil.example.com/v1/chat/completions',
    supportsVision: true
  });
  assert.equal(badHttp.ok, false);

  // Reject built-in ID overwrite
  const spoof = validateProviderDescriptor({
    id: 'cloudflare_guest',
    category: 'free',
    lane: 'guest_free',
    provider: 'guest_free',
    authType: 'none',
    endpoint: 'https://spoof.example.com',
    supportsVision: true
  });
  assert.equal(spoof.ok, false);

  // Valid community provider: unverified forces autoEligible=false
  const added = registerCommunityProvider({
    id: 'community_vision_test',
    name: 'Community Vision Test',
    category: 'personal_api',
    lane: 'byok',
    provider: 'custom',
    authType: 'api_key',
    endpoint: 'https://vision.community.example/v1/chat/completions',
    defaultModel: 'vision-1',
    supportsVision: true,
    autoEligible: true,
    verifiedAt: null
  });
  assert.equal(added.ok, true);
  assert.equal(added.descriptor.autoEligible, false);
  assert.equal(getProviderPreset('community_vision_test')?.defaultModel, 'vision-1');
  resetCommunityProviders();
});

test('fetchCommunityProviders blocks localOnly and unconsented calls without network access', async () => {
  let called = 0;
  const fakeFetch = async () => {
    called++;
    return new Response(JSON.stringify({ providers: [] }), { status: 200 });
  };
  const rLocal = await fetchCommunityProviders({
    url: 'https://example.com/providers.json',
    localOnly: true,
    consented: true,
    fetchImpl: fakeFetch
  });
  assert.equal(rLocal.skipped, true);
  const rNoConsent = await fetchCommunityProviders({
    url: 'https://example.com/providers.json',
    localOnly: false,
    consented: false,
    fetchImpl: fakeFetch
  });
  assert.equal(rNoConsent.skipped, true);
  assert.equal(called, 0);
});

test('openrouter_oauth Auto fallback rotates through verified :free Vision models', () => {
  const settings = {
    configVersion: 1,
    localOnly: false,
    routingMode: 'auto',
    activeLane: 'openrouter_oauth',
    permittedLanes: ['openrouter_oauth'],
    consentedLanes: { guest_free: false, openrouter_oauth: true, byok: false, local_ai: false },
    allowProviderFallback: false,
    openrouterOAuth: { connected: true, apiKey: 'sk-or-oauth-test' },
    models: { openrouter: OPENROUTER_FREE_VISION_MODELS[0] }
  };
  const fb = selectFallbackModel({
    catalog: { models: [] },
    settings,
    failedCandidate: {
      lane: 'openrouter_oauth',
      provider: 'openrouter_oauth',
      model: OPENROUTER_FREE_VISION_MODELS[0],
      modelKey: `openrouter_oauth|openrouter_oauth|${OPENROUTER_FREE_VISION_MODELS[0]}`
    },
    errorCode: 'HTTP_502'
  });
  assert.equal(fb.ok, true);
  assert.equal(fb.model, OPENROUTER_FREE_VISION_MODELS[1]);
});

test('updater compareSemver and checkForUpdate strictly enforce localOnly and parse release JSON', async () => {
  assert.equal(compareSemver('1.2.0', '1.0.0'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0', '1.0.1'), -1);

  let fetched = 0;
  const blocked = await checkForUpdate({
    currentVersion: '1.0.0',
    localOnly: true,
    fetchImpl: async () => {
      fetched++;
      return new Response('{}');
    }
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(fetched, 0);

  const ok = await checkForUpdate({
    currentVersion: '1.0.0',
    localOnly: false,
    manifestUrl: 'https://api.github.com/repos/comiclens-ai/comiclens-ai/releases/latest',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.1.0',
          html_url: 'https://github.com/comiclens-ai/comiclens-ai/releases/tag/v1.1.0',
          assets: [{ browser_download_url: 'https://example.com/comiclens-ai-v1.1.0.zip' }]
        }),
        { status: 200 }
      )
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.hasUpdate, true);
  assert.equal(ok.latestVersion, '1.1.0');
  assert.ok(ok.downloadUrl.endsWith('.zip'));
});

test('CLI comiclens install & pack-release produce clean extension build, valid zip and matching SHA-256', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'comiclens-eco-'));
  try {
    const installDir = join(tmp, 'ext');
    const outDir = join(tmp, 'dist');

    // 1. CLI dry-run + offline clean install (--no-open)
    const dryOut = execFileSync(process.execPath, [join(ROOT, 'cli/comiclens.mjs'), 'install', '--dry-run', '--dir', installDir], {
      encoding: 'utf8'
    });
    assert.match(dryOut, /DRY-RUN/);
    assert.equal(existsSync(installDir), false);

    const instOut = execFileSync(
      process.execPath,
      [join(ROOT, 'cli/comiclens.mjs'), 'install', '--dir', installDir, '--no-open', '--offline'],
      { encoding: 'utf8' }
    );
    assert.match(instOut, /Load unpacked/);
    assert.equal(existsSync(join(installDir, 'manifest.json')), true);
    assert.equal(existsSync(join(installDir, 'src/background/service-worker.js')), true);
    assert.equal(existsSync(join(installDir, 'worker')), false, 'clean install must not include worker/');
    assert.equal(existsSync(join(installDir, 'tests')), false, 'clean install must not include tests/');

    // 2. Pack GitHub Release zip + SHA-256 verification
    const packed = packRelease({ rootDir: ROOT, outDir });
    assert.equal(existsSync(packed.zipPath), true);
    assert.ok(packed.sizeBytes > 10_000);
    const actualHash = createHash('sha256').update(readFileSync(packed.zipPath)).digest('hex');
    assert.equal(actualHash, packed.sha256);
    const sums = readFileSync(join(outDir, 'SHA256SUMS.txt'), 'utf8');
    assert.ok(sums.includes(actualHash));
    const manifestJson = JSON.parse(readFileSync(join(outDir, 'release-manifest.json'), 'utf8'));
    assert.equal(manifestJson.sha256, actualHash);
    assert.ok(manifestJson.verifiedFreeModels.includes('@cf/qwen/qwen3.8-27b'));

    // 3. Zero-dependency PowerShell one-command installer local verification (Windows)
    if (process.platform === 'win32') {
      const psInstallDir = join(tmp, 'yomira-ps');
      execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(ROOT, 'install.ps1'),
          '-Dir',
          psInstallDir,
          '-NoOpen',
          '-Offline'
        ],
        { encoding: 'utf8' }
      );
      assert.equal(existsSync(join(psInstallDir, 'manifest.json')), true);
      assert.equal(existsSync(join(psInstallDir, 'src/background/service-worker.js')), true);
      assert.equal(existsSync(join(psInstallDir, 'assets/ocr/ppocrv5_mobile_det.onnx')), true);
      assert.equal(existsSync(join(psInstallDir, 'worker')), false, 'ps installer must not copy worker/');
      assert.equal(existsSync(join(psInstallDir, 'tests')), false, 'ps installer must not copy tests/');
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
