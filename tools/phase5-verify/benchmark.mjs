// Real 12-page multi-language live benchmark against the deployed Cloudflare Free Guest Gateway.
// Runs 3 consecutive story pages (p1 -> p2 -> p3) per language (ja/ko/zh/en) with rolling
// seriesMemory + chapterContext (sceneSummary + last 4 lines), respecting RPM=6. ZERO mocks.
// Usage: node tools/phase5-verify/benchmark.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { buildTranslationPrompt } from '../../src/core/prompt-builder.js';
import { parseTranslationResponse } from '../../src/core/response-parser.js';
import { createEmptySeriesMemory, mergeSeriesMemory, MAX_RECENT_LINES } from '../../src/core/context-memory.js';
import { score } from '../cf-vision-probe/run-probe.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const FIX = join(ROOT, 'tests/fixtures/comics');
const GATEWAY = 'https://comiclens-guest-gateway.nhutlmao251.workers.dev';
const MIN_INTERVAL_MS = 11_000; // <= 5.45 RPM, strictly under gateway RPM=6

const STORIES = [
  { lang: 'ja', direction: 'rtl', stylePreset: 'slice_of_life', pages: ['ja', 'ja-p2', 'ja-p3'] },
  { lang: 'ko', direction: 'ltr', stylePreset: 'slice_of_life', pages: ['ko', 'ko-p2', 'ko-p3'] },
  { lang: 'zh', direction: 'ltr', stylePreset: 'wuxia', pages: ['zh', 'zh-p2', 'zh-p3'] },
  { lang: 'en', direction: 'ltr', stylePreset: 'mystery', pages: ['en', 'en-p2', 'en-p3'] }
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

async function callGateway({ clientId, requestId, lang, direction, stylePreset, systemInstruction, userText, imageBase64 }) {
  const t0 = Date.now();
  const res = await fetch(`${GATEWAY}/v1/translate`, {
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
      languageHint: lang,
      direction,
      stylePreset,
      systemInstruction,
      userText,
      imageBase64,
      mimeType: 'image/jpeg'
    })
  });
  const body = await res.json().catch(() => ({}));
  return { httpStatus: res.status, wallMs: Date.now() - t0, retryAfter: Number(res.headers.get('Retry-After')) || 0, body };
}

async function main() {
  const clientId = crypto.randomUUID().toLowerCase();
  const runTag = Date.now().toString(36).slice(-6);
  const health = await fetch(`${GATEWAY}/v1/health`).then((r) => r.json());
  const modelsCatalog = await fetch(`${GATEWAY}/v1/models`).then((r) => r.json());
  console.log(`gateway=${GATEWAY} health=${health.status} defaultModel=${modelsCatalog.defaultModel} clientId=${clientId}`);

  const records = [];
  let lastStart = 0;

  for (const story of STORIES) {
    let seriesMemory = createEmptySeriesMemory(`bench/${story.lang}`);
    let chapterContext = { sceneSummary: '', recentLines: [] };

    for (let idx = 0; idx < story.pages.length; idx++) {
      const pageId = story.pages[idx];
      const gt = JSON.parse(readFileSync(join(FIX, `${pageId}.gt.json`), 'utf8'));
      const imgBuf = readFileSync(join(FIX, gt.image));
      const imageBase64 = imgBuf.toString('base64');
      const { systemInstruction, userText } = buildTranslationPrompt({
        direction: story.direction,
        stylePreset: story.stylePreset,
        seriesMemory,
        chapterContext: chapterContext.sceneSummary || chapterContext.recentLines.length ? chapterContext : null,
        includeSfx: true
      });

      const waitMs = Math.max(0, MIN_INTERVAL_MS - (Date.now() - lastStart));
      if (waitMs > 0 && lastStart > 0) await sleep(waitMs);

      let attempt = 0;
      let res;
      let reqId;
      while (attempt < 2) {
        attempt++;
        reqId = `p5_${pageId.replace('-', '_')}_${runTag}_a${attempt}`;
        lastStart = Date.now();
        res = await callGateway({
          clientId, requestId: reqId, lang: story.lang, direction: story.direction,
          stylePreset: story.stylePreset, systemInstruction, userText, imageBase64
        });
        if (res.httpStatus === 429 && attempt < 2) {
          const delay = Math.max(res.retryAfter, 11) * 1000;
          console.log(`  429 on ${pageId}, waiting ${delay}ms...`);
          await sleep(delay);
          continue;
        }
        break;
      }

      const rawText = res.body?.rawText || '';
      const knownIds = seriesMemory.characters.map((c) => c.id);
      const parsed = res.httpStatus === 200 && rawText
        ? parseTranslationResponse(rawText, { direction: story.direction, knownCharacterIds: knownIds })
        : null;
      const metrics = parsed?.ok ? score(gt.items, parsed.bubbles) : null;
      const contextIn = {
        sceneSummary: chapterContext.sceneSummary,
        recentLineCount: chapterContext.recentLines.length,
        knownCharacters: seriesMemory.characters.map((c) => `${c.id}:${c.name}`)
      };

      // Roll forward seriesMemory + chapterContext (sceneSummary + last 4 lines) for next page
      if (parsed?.ok) {
        seriesMemory = mergeSeriesMemory(seriesMemory, parsed.memoryUpdate);
        const newSummary = (parsed.memoryUpdate?.scene_summary || '').trim();
        chapterContext = {
          sceneSummary: newSummary || chapterContext.sceneSummary,
          recentLines: [
            ...chapterContext.recentLines,
            ...parsed.bubbles.map((b) => ({
              speakerId: b.speakerId || 'unknown',
              listenerId: b.listenerId || 'unknown',
              translation: b.translation
            }))
          ].slice(-MAX_RECENT_LINES)
        };
      }

      const rec = {
        lang: story.lang,
        pageIndex: idx + 1,
        pageId,
        requestId: reqId,
        imageBytes: imgBuf.length,
        httpStatus: res.httpStatus,
        model: res.body?.model || null,
        latencyMs: res.body?.latencyMs ?? null,
        wallMs: res.wallMs,
        usage: res.body?.usage || null,
        quota: res.body?.quota || null,
        error: res.body?.error || null,
        parseOk: Boolean(parsed?.ok),
        parseError: parsed && !parsed.ok ? parsed.errorCode : null,
        contextIn,
        memoryUpdate: parsed?.ok ? parsed.memoryUpdate : null,
        metrics
      };
      records.push(rec);
      console.log(
        `${pageId.padEnd(5)} http=${rec.httpStatus} parse=${rec.parseOk ? 'ok' : rec.parseError || rec.error?.code} ` +
        `lat=${rec.latencyMs}ms neurons=${rec.usage?.derivedNeurons ?? '?'} ` +
        `det=${metrics ? `${metrics.detectRecall}(${metrics.predCount}/${metrics.gtCount})` : '-'} ` +
        `ocr=${metrics?.meanOcrSim ?? '-'} hit=${metrics?.boxCenterHit ?? '-'} iou50=${metrics?.boxIoU50 ?? '-'} ord=${metrics?.orderAccuracy ?? '-'}`
      );
    }
  }

  const okRecs = records.filter((r) => r.httpStatus === 200 && r.parseOk && r.metrics);
  const latencies = okRecs.map((r) => r.latencyMs).filter((n) => typeof n === 'number');
  const totalNeurons = records.reduce((s, r) => s + (r.usage?.derivedNeurons || 0), 0);

  const byLang = {};
  for (const s of STORIES) {
    const lr = records.filter((r) => r.lang === s.lang);
    const lok = lr.filter((r) => r.parseOk && r.metrics);
    const avg = (fn) => (lok.length ? +(lok.reduce((a, r) => a + fn(r), 0) / lok.length).toFixed(3) : 0);
    const llats = lok.map((r) => r.latencyMs);
    byLang[s.lang] = {
      pages: lr.length,
      jsonValidRate: +(lok.length / lr.length).toFixed(3),
      detectRecall: avg((r) => r.metrics.detectRecall),
      meanOcrSim: avg((r) => r.metrics.meanOcrSim),
      boxCenterHit: avg((r) => r.metrics.boxCenterHit),
      boxIoU50: avg((r) => r.metrics.boxIoU50),
      meanTextIoU: avg((r) => r.metrics.meanTextIoU),
      orderAccuracy: avg((r) => r.metrics.orderAccuracy),
      vietnameseOkRate: avg((r) => (r.metrics.vietnameseOk ? 1 : 0)),
      medianLatencyMs: pct(llats, 50),
      p95LatencyMs: pct(llats, 95),
      totalNeurons: lr.reduce((a, r) => a + (r.usage?.derivedNeurons || 0), 0)
    };
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    gateway: GATEWAY,
    defaultModel: modelsCatalog.defaultModel,
    catalogVersion: modelsCatalog.catalogVersion,
    totalPages: records.length,
    succeededPages: okRecs.length,
    jsonValidRate: +(okRecs.length / records.length).toFixed(3),
    medianLatencyMs: pct(latencies, 50),
    p95LatencyMs: pct(latencies, 95),
    totalNeurons,
    byLang,
    records
  };

  writeFileSync(join(HERE, 'results.json'), JSON.stringify(summary, null, 2) + '\n');
  console.log(`BENCHMARK DONE: ${okRecs.length}/${records.length} ok, totalNeurons=${totalNeurons}, medianLat=${summary.medianLatencyMs}ms, p95Lat=${summary.p95LatencyMs}ms`);
}

await main();
