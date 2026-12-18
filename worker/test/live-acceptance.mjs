// Live acceptance against the DEPLOYED gateway (real Workers AI calls, no mocks).
// Usage: node worker/test/live-acceptance.mjs [bigJpegPath]
// Expects the deploy to use `--var CLIENT_RPM_LIMIT:2` so the RPM 429 is reachable with only 2 AI calls.
// AI calls made: 3 (gemma ja, scout ko, gemma 1.5 MiB). Everything else is rejected before env.AI.run.
import { readFileSync } from 'node:fs';
import { buildTranslationPrompt } from '../../src/core/prompt-builder.js';
import { parseTranslationResponse } from '../../src/core/response-parser.js';

const BASE = process.env.GATEWAY_URL || 'https://comiclens-guest-gateway.nhutlmao251.workers.dev';
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const SCOUT = '@cf/meta/llama-4-scout-17b-16e-instruct';
const fixture = (name) => readFileSync(new URL(`../../tests/fixtures/comics/${name}`, import.meta.url)).toString('base64');
const clientX = crypto.randomUUID();
const clientY = crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickHeaders(res) {
  const keep = ['x-comiclens-request-id', 'retry-after', 'x-ratelimit-limit-rpm', 'x-ratelimit-remaining-daily', 'cache-control'];
  return Object.fromEntries(keep.filter((k) => res.headers.has(k)).map((k) => [k, res.headers.get(k)]));
}

async function get(path, clientId) {
  const res = await fetch(BASE + path, { headers: clientId ? { 'X-ComicLens-Client-Id': clientId } : {}, redirect: 'error' });
  return { status: res.status, headers: pickHeaders(res), body: await res.json() };
}

async function translate(label, { clientId, requestId, model, imageBase64, direction = 'rtl', languageHint = 'auto' }) {
  const { systemInstruction, userText } = buildTranslationPrompt({ direction });
  const payload = JSON.stringify({ requestId, model, schemaType: 'full', languageHint, direction, stylePreset: 'auto', systemInstruction, userText, imageBase64, mimeType: 'image/jpeg' });
  const t0 = Date.now();
  const res = await fetch(`${BASE}/v1/translate`, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-ComicLens-Client-Id': clientId, 'X-ComicLens-Request-Id': requestId, 'X-ComicLens-Ext-Version': '1.0.0' },
    body: payload
  });
  const body = await res.json();
  const summary = { label, status: res.status, wallMs: Date.now() - t0, bodyBytes: payload.length, headers: pickHeaders(res) };
  if (body.ok) {
    const parsed = parseTranslationResponse(body.rawText, { direction });
    Object.assign(summary, {
      model: body.model, latencyMs: body.latencyMs, usage: body.usage, quota: body.quota,
      clientParserOk: parsed.ok, bubbles: parsed.bubbles?.length,
      sample: parsed.bubbles?.slice(0, 3).map((b) => ({ original: b.original, translation: b.translation, text_box: b.text_box }))
    });
  } else {
    summary.error = body.error;
    summary.quota = body.quota;
  }
  console.log(JSON.stringify(summary, null, 2));
  return summary;
}

console.log('# health', JSON.stringify(await get('/v1/health'), null, 2));
const models = await get('/v1/models');
console.log('# models', JSON.stringify({ status: models.status, headers: models.headers, defaultModel: models.body.defaultModel, maxImageBytes: models.body.maxImageBytes, models: models.body.models.map((m) => [m.id, m.status, m.autoEligible, m.verifiedAt]) }, null, 2));
console.log('# quota X (before)', JSON.stringify(await get('/v1/quota', clientX), null, 2));
console.log('# quota without client id', JSON.stringify(await get('/v1/quota'), null, 2));

// 1 + duplicate while in flight (same client, new requestId) -> 409 without an AI call.
const first = translate('T1 gemma ja.jpg', { clientId: clientX, requestId: 'acc_t1_gemma_ja', model: GEMMA, imageBase64: fixture('ja.jpg'), languageHint: 'ja' });
await sleep(2000);
await translate('DUP same client while T1 in flight', { clientId: clientX, requestId: 'acc_t1_dup_xx', model: GEMMA, imageBase64: fixture('ja.jpg') });
await first;
await translate('T2 scout ko.jpg', { clientId: clientX, requestId: 'acc_t2_scout_ko', model: SCOUT, imageBase64: fixture('ko.jpg'), direction: 'ltr', languageHint: 'ko' });
await translate('T3 third request inside 60 s (RPM=2) -> 429', { clientId: clientX, requestId: 'acc_t3_rpm_xx', model: GEMMA, imageBase64: fixture('en.jpg'), direction: 'ltr' });
console.log('# quota X (after)', JSON.stringify(await get('/v1/quota', clientX), null, 2));

const bigPath = process.argv[2];
if (bigPath) {
  const big = readFileSync(bigPath).toString('base64');
  await translate('V1 1.5 MiB payload, unsupported model (parse+validate only, no AI)', { clientId: clientY, requestId: 'acc_v1_big_nomodel', model: '@cf/none/not-a-model', imageBase64: big });
  await translate('C1 gemma 1.5 MiB payload (CPU measure)', { clientId: clientY, requestId: 'acc_c1_gemma_big', model: GEMMA, imageBase64: big, languageHint: 'ja' });
  await translate('O1 oversize image (> 1.5 MiB) -> 413', { clientId: clientY, requestId: 'acc_o1_oversize', model: GEMMA, imageBase64: big + 'A'.repeat(56_000) });
}
console.log('# health (end)', JSON.stringify(await get('/v1/health'), null, 2));
