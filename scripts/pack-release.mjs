#!/usr/bin/env node
// Packages a clean, production-only Chrome/Edge MV3 release zip + SHA256SUMS + release-manifest.json.
// Includes strictly manifest.json, src/, assets/, LICENSE (excludes worker/, tests/, tools/, cli/, dist/).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GUEST_GATEWAY_URL } from '../src/core/model-catalog.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, '..');

export const EXTENSION_ENTRIES = Object.freeze(['manifest.json', 'src', 'assets', 'LICENSE']);
export const REQUIRED_OCR_ASSETS = Object.freeze([
  'ppocrv5_mobile_det.onnx',
  'ppocrv5_mobile_det.yml',
  'ort.webgpu.bundle.min.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
  'LICENSE.txt',
  'NOTICE.txt',
  'MANIFEST.json'
]);

function measureDirBytes(dirPath) {
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += measureDirBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

function verifyAndMeasureOcrAssets(stageDir) {
  const ocrDir = join(stageDir, 'assets', 'ocr');
  if (!existsSync(ocrDir)) {
    throw new Error('Thiếu thư mục bắt buộc assets/ocr/ (ONNX model + WASM + LICENSE/NOTICE).');
  }
  const files = {};
  let totalBytes = 0;
  for (const name of REQUIRED_OCR_ASSETS) {
    const filePath = join(ocrDir, name);
    if (!existsSync(filePath)) {
      throw new Error(`Thiếu tài nguyên OCR bắt buộc trong assets/ocr/: ${name}`);
    }
    const size = statSync(filePath).size;
    files[name] = size;
    totalBytes += size;
  }
  return { totalBytes, files };
}

export function copyCleanExtension(rootDir, targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  for (const entry of EXTENSION_ENTRIES) {
    const srcPath = join(rootDir, entry);
    if (!existsSync(srcPath)) {
      if (entry === 'LICENSE') continue;
      throw new Error(`Thiếu thành phần bắt buộc của extension: ${entry}`);
    }
    cpSync(srcPath, join(targetDir, entry), { recursive: true });
  }
  const manifest = JSON.parse(readFileSync(join(targetDir, 'manifest.json'), 'utf8'));
  return { version: manifest.version || '1.0.0', manifest };
}

export function packRelease({ rootDir = DEFAULT_ROOT, outDir = join(DEFAULT_ROOT, 'dist') } = {}) {
  const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));
  const version = manifest.version || '1.0.0';
  const stageDir = join(outDir, `stage-v${version}`);
  const zipName = `comiclens-ai-v${version}.zip`;
  const zipPath = join(outDir, zipName);

  mkdirSync(outDir, { recursive: true });
  copyCleanExtension(rootDir, stageDir);
  const ocrAssets = verifyAndMeasureOcrAssets(stageDir);
  const uncompressedBytes = measureDirBytes(stageDir);
  if (existsSync(zipPath)) rmSync(zipPath, { force: true });

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${zipPath}' -Force`
      ],
      { stdio: 'pipe' }
    );
  } else {
    execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: stageDir, stdio: 'pipe' });
  }

  rmSync(stageDir, { recursive: true, force: true });
  const zipBuf = readFileSync(zipPath);
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  const sizeBytes = statSync(zipPath).size;

  writeFileSync(join(outDir, 'SHA256SUMS.txt'), `${sha256}  ${zipName}\n`, 'utf8');
  const releaseManifest = {
    name: 'comiclens-ai',
    version,
    releasedAt: new Date().toISOString(),
    zipName,
    sha256,
    sizeBytes,
    compressedBytes: sizeBytes,
    uncompressedBytes,
    ocrAssets,
    gatewayUrl: DEFAULT_GUEST_GATEWAY_URL,
    verifiedFreeModels: ['@cf/google/gemma-4-26b-a4b-it', '@cf/qwen/qwen3.8-27b']
  };
  writeFileSync(join(outDir, 'release-manifest.json'), JSON.stringify(releaseManifest, null, 2) + '\n', 'utf8');
  return { zipPath, zipName, sha256, sizeBytes, uncompressedBytes, ocrAssets, version, releaseManifest };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx > 0 ? resolve(process.argv[outIdx + 1]) : join(DEFAULT_ROOT, 'dist');
  const res = packRelease({ rootDir: DEFAULT_ROOT, outDir });
  console.log(`Packed ${res.zipName} (${(res.sizeBytes / 1024).toFixed(1)} KiB)`);
  console.log(`SHA-256: ${res.sha256}`);
  console.log(`Output:  ${outDir}`);
}
