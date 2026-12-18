import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, {
  validateTranslateBody, computeBilling, readAiResult, corsHeaders, buildAiInput, estimateReservation
} from '../src/index.js';
import { MODELS, DEFAULT_MODEL, findCallableModel } from '../src/catalog.js';
import { makeEnv, makeExecCtx } from './helpers.js';

const BASE = 'https://comiclens-guest-gateway.nhutlmao251.workers.dev';
const CLIENT = '550e8400-e29b-41d4-a716-446655440000';
const GEMMA = '@cf/google/gemma-4-26b-a4b-it';
const JPEG_B64 = readFileSync(new URL('../../tests/fixtures/comics/en.jpg', import.meta.url)).toString('base64');
const GOOD_OUTPUT = JSON.stringify({
  bubbles: [{
    order: 1, bubble_box: [100, 100, 300, 400], text_box: [120, 120, 280, 380], type: 'speech', emotion: 'neutral',
    speakerId: 'c01', listenerId: 'c02', confidence: 0.9, original: 'Hello!', translation: 'Xin chào!'
  }],
  memory_update: { scene_summary: 'Chào hỏi.', characters: [], relationships: [] }
});
const okAi = () => ({
  choices: [{ message: { content: GOOD_OUTPUT }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 990, completion_tokens: 504, neurons: 22.8 }
});

function body(extra = {}) {
  return {
    requestId: 'req_job1_s0_a0', model: GEMMA, schemaType: 'full', languageHint: 'en', direction: 'ltr',
    stylePreset: 'auto', systemInstruction: 'Bạn là biên dịch viên.', userText: 'Dịch trang này.',
    imageBase64: JPEG_B64, mimeType: 'image/jpeg', ...extra
  };
}

function post(payload, headers = {}) {
  const text = JSON.stringify(payload);
  return new Request(`${BASE}/v1/translate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)),
      'X-ComicLens-Client-Id': CLIENT, ...headers
    },
    body: text
  });
}

async function call(env, request) {
  const ctx = makeExecCtx();
  const res = await worker.fetch(request, env, ctx);
  await Promise.all(ctx.pending);
  return { res, json: res.status === 204 ? null : await res.json() };
}

test('catalog: nothing auto-eligible or default without live verification', () => {
  for (const m of MODELS) {
    if (m.verifiedAt === null || m.status !== 'active' || m.supportsVision !== true) assert.equal(m.autoEligible, false, m.id);
    for (const t of Object.values(m.tier)) assert.match(t, /^[SABCD]$/);
    assert.equal(m.lane, 'guest_free');
  }
  if (DEFAULT_MODEL) assert.equal(MODELS.find((m) => m.id === DEFAULT_MODEL)?.autoEligible, true);
  assert.equal(findCallableModel('@cf/google/gemma-3-12b-it'), null);
  assert.equal(findCallableModel('@cf/llava-hf/llava-1.5-7b-hf'), null);
});

test('validateTranslateBody accepts a real comic JPEG and rejects bad input', () => {
  const ok = validateTranslateBody(body(), null);
  assert.equal(ok.ok, true);
  assert.equal(ok.value.imageBase64, JPEG_B64);
  const code = (b, h = null) => validateTranslateBody(b, h).code;
  assert.equal(code(body({ requestId: undefined })), 'INVALID_REQUEST');
  assert.equal(code(body(), 'req_other_header'), 'INVALID_REQUEST');
  assert.equal(validateTranslateBody(body({ requestId: undefined }), 'req_from_header').value.requestId, 'req_from_header');
  assert.equal(code(body({ direction: 'up' })), 'INVALID_REQUEST');
  assert.equal(code(body({ systemInstruction: '  ' })), 'INVALID_REQUEST');
  assert.equal(code(body({ imageBase64: `data:image/jpeg;base64,${JPEG_B64}` })), 'INVALID_IMAGE_ENCODING');
  assert.equal(code(body({ imageBase64: 'iVBORw0KGgo=' })), 'INVALID_IMAGE_ENCODING');
  assert.equal(code(body({ imageBase64: '/9j/4AA*' })), 'INVALID_IMAGE_ENCODING');
  assert.equal(code(body({ imageBase64: '/9j/4AA ' })), 'INVALID_IMAGE_ENCODING');
  assert.equal(code(body({ imageBase64: '/9j/4AA\n' })), 'INVALID_IMAGE_ENCODING');
  assert.equal(code(body({ mimeType: 'image/png' })), 'INVALID_REQUEST');
  const big = validateTranslateBody(body({ imageBase64: '/9j/' + 'A'.repeat(699_052) }), null);
  assert.deepEqual([big.status, big.code], [413, 'PAYLOAD_TOO_LARGE']);
  const atCap = validateTranslateBody(body({ imageBase64: '/9j/' + 'A'.repeat(699_044) }), null);
  assert.equal(atCap.ok, true);
  assert.equal(code(body({ userText: 'ă'.repeat(8193) })), 'PAYLOAD_TOO_LARGE');
  assert.equal(validateTranslateBody(body({ imageBase64: null }), null).value.imageBase64, null);
});

test('computeBilling never undercounts', () => {
  assert.deepEqual(computeBilling({ invoked: false, reservedNeurons: 90 }), { billedUpstream: false, billedNeurons: 0, derivedNeurons: 0 });
  const ok = computeBilling({ invoked: true, usageOk: true, modelId: GEMMA, inputTokens: 990, outputTokens: 504, reportedNeurons: 22.8, reservedNeurons: 90 });
  assert.equal(ok.billedNeurons, 23); // ceil(990*9091/1e6 + 504*27273/1e6) = 23
  assert.equal(computeBilling({ invoked: true, usageOk: true, modelId: GEMMA, inputTokens: 1, outputTokens: 0, reservedNeurons: 90 }).billedNeurons, 1);
  assert.equal(computeBilling({ invoked: true, usageOk: true, modelId: GEMMA, inputTokens: 10, outputTokens: 10, reportedNeurons: 40, reservedNeurons: 90 }).billedNeurons, 40);
  assert.equal(computeBilling({ invoked: true, usageOk: false, modelId: GEMMA, reservedNeurons: 90 }).billedNeurons, 90);
});

test('readAiResult handles OpenAI-shaped and legacy Workers AI shapes', () => {
  const a = readAiResult(okAi());
  assert.equal(a.rawText, GOOD_OUTPUT);
  assert.deepEqual([a.finishReason, a.inputTokens, a.outputTokens, a.reportedNeurons], ['stop', 990, 504, 22.8]);
  const b = readAiResult({ response: { bubbles: [] }, usage: {} });
  assert.equal(b.rawText, '{"bubbles":[]}');
  assert.equal(readAiResult(undefined).rawText, '');
});

test('buildAiInput: data URI, json_schema, gemma thinking off; reservation >= floor', () => {
  const v = validateTranslateBody(body(), null).value;
  const input = buildAiInput(v, GEMMA, 2048);
  assert.ok(input.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,/9j/'));
  assert.equal(input.response_format.type, 'json_schema');
  assert.deepEqual(input.chat_template_kwargs, { enable_thinking: false });
  assert.equal(buildAiInput(v, '@cf/meta/llama-4-scout-17b-16e-instruct', 2048).chat_template_kwargs, undefined);
  assert.ok(estimateReservation(GEMMA, { textBytes: 4000, hasImage: true, maxOutputTokens: 2048, floor: 60 }) >= 60);
});

test('CORS only for chrome-extension origins', () => {
  assert.equal(corsHeaders('chrome-extension://abcdefghijklmnop')['Access-Control-Allow-Origin'], 'chrome-extension://abcdefghijklmnop');
  assert.deepEqual(corsHeaders('https://evil.example'), {});
  assert.deepEqual(corsHeaders(null), {});
});

test('routes: health, models, quota, 404/405, preflight', async () => {
  const env = makeEnv({ ai: okAi });
  const h = await call(env, new Request(`${BASE}/v1/health`));
  assert.equal(h.res.status, 200);
  assert.equal(h.json.status, 'healthy');
  assert.equal(h.res.headers.get('Cache-Control'), 'no-store');
  const m = await call(env, new Request(`${BASE}/v1/models`));
  assert.equal(m.res.headers.get('Cache-Control'), 'public, max-age=300');
  assert.equal(m.json.defaultModel, GEMMA);
  assert.equal(m.json.maxImageBytes, 524288);
  const q401 = await call(env, new Request(`${BASE}/v1/quota`));
  assert.deepEqual([q401.res.status, q401.json.error.code, q401.json.ok], [401, 'INVALID_TOKEN', false]);
  const q = await call(env, new Request(`${BASE}/v1/quota`, { headers: { 'X-ComicLens-Client-Id': CLIENT } }));
  assert.equal(q.json.quota.clientDailyRemaining, 25);
  assert.equal(q.res.headers.get('X-RateLimit-Limit-RPM'), '6');
  assert.equal((await call(env, new Request(`${BASE}/v1/nope`))).res.status, 404);
  assert.equal((await call(env, new Request(`${BASE}/v1/translate`))).res.status, 405);
  const pre = await call(env, new Request(`${BASE}/v1/translate`, { method: 'OPTIONS', headers: { Origin: 'chrome-extension://abc' } }));
  assert.equal(pre.res.status, 204);
  assert.equal(pre.res.headers.get('Access-Control-Allow-Origin'), 'chrome-extension://abc');
  assert.equal(env.calls.length, 0);
});

test('translate success returns rawText, usage and updated quota', async () => {
  const env = makeEnv({ ai: okAi });
  const { res, json } = await call(env, post(body(), { 'X-ComicLens-Request-Id': 'req_job1_s0_a0' }));
  assert.equal(res.status, 200);
  assert.equal(json.rawText, GOOD_OUTPUT);
  assert.equal(json.parsed.bubbles[0].translation, 'Xin chào!');
  assert.equal(json.usage.derivedNeurons, 23);
  assert.equal(json.quota.clientDailyUsed, 1);
  assert.equal(res.headers.get('X-ComicLens-Request-Id'), 'req_job1_s0_a0');
  assert.equal(res.headers.get('X-RateLimit-Remaining-Daily'), '24');
});

test('translate failures map to contract codes and bill conservatively', async () => {
  const env = makeEnv({ ai: () => { throw new Error('AiError: 3040: capacity'); } });
  const e502 = await call(env, post(body()));
  assert.deepEqual([e502.res.status, e502.json.error.code, e502.json.error.retryable], [502, 'UPSTREAM_AI_ERROR', true]);
  assert.equal(e502.json.quota.clientDailyUsed, 1); // invoked -> billed reservation

  const trunc = makeEnv({ ai: () => ({ choices: [{ message: { content: '{"bubbles":[' }, finish_reason: 'length' }], usage: { prompt_tokens: 900, completion_tokens: 2048 } }) });
  assert.equal((await call(trunc, post(body()))).json.error.code, 'TRUNCATED_OUTPUT');
  const junk = makeEnv({ ai: () => ({ choices: [{ message: { content: 'not json' }, finish_reason: 'stop' }], usage: { prompt_tokens: 900, completion_tokens: 20 } }) });
  assert.deepEqual([(await call(junk, post(body()))).res.status, (await call(junk, post(body({ requestId: 'req_job1_s0_a1' })))).json.error.code], [422, 'MODEL_OUTPUT_INVALID']);
  const badBoxes = makeEnv({
    ai: () => ({
      choices: [{ message: { content: JSON.stringify({ bubbles: [{ order: 1, text_box: [0, 0, 0, 0], type: 'speech', emotion: 'neutral', speakerId: 'u', listenerId: 'u', confidence: 0.5, original: 'x', translation: 'y' }], memory_update: { scene_summary: '', characters: [], relationships: [] } }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 900, completion_tokens: 50 }
    })
  });
  assert.equal((await call(badBoxes, post(body()))).json.error.code, 'MODEL_OUTPUT_INVALID');
  const cf = makeEnv({ ai: () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); } });
  const cap = await call(cf, post(body()));
  assert.deepEqual([cap.res.status, cap.json.error.code], [429, 'DAILY_BUDGET_CAP']);
  assert.ok(Number(cap.res.headers.get('Retry-After')) > 0);
});

test('translate rejects before any AI call: model, size, encoding, client id; default model works when omitted', async () => {
  const env = makeEnv({ ai: okAi });
  assert.equal((await call(env, post(body({ model: '@cf/google/gemma-3-12b-it' })))).json.error.code, 'UNSUPPORTED_MODEL');
  assert.equal((await call(env, post(body({ imageBase64: 'AAAA' })))).json.error.code, 'INVALID_IMAGE_ENCODING');
  assert.equal((await call(env, post(body(), { 'X-ComicLens-Client-Id': 'NOT-A-UUID' }))).res.status, 401);
  const huge = new Request(`${BASE}/v1/translate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': '2359297', 'X-ComicLens-Client-Id': CLIENT }, body: '{}'
  });
  assert.equal((await call(env, huge)).res.status, 413);
  assert.equal(env.calls.length, 0);
  const q = await call(env, new Request(`${BASE}/v1/quota`, { headers: { 'X-ComicLens-Client-Id': CLIENT } }));
  assert.equal(q.json.quota.clientDailyUsed, 0);
  // Omitting model selects verified DEFAULT_MODEL, and omitting Content-Length (chunked/HTTP2) succeeds.
  const noLen = new Request(`${BASE}/v1/translate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ComicLens-Client-Id': CLIENT },
    body: JSON.stringify(body({ model: undefined }))
  });
  const ok = await call(env, noLen);
  assert.equal(ok.res.status, 200);
  assert.equal(ok.json.model, GEMMA);
});

test('concurrent duplicate from same client -> 409 while first is in flight', async () => {
  let release;
  const env = makeEnv({ ai: () => new Promise((r) => { release = () => r(okAi()); }) });
  const first = call(env, post(body()));
  await new Promise((r) => setTimeout(r, 20));
  const dup = await call(env, post(body({ requestId: 'req_job1_s1_a0' })));
  assert.deepEqual([dup.res.status, dup.json.error.code, dup.json.error.retryAfterSec], [409, 'DUPLICATE_IN_FLIGHT', 3]);
  release();
  assert.equal((await first).res.status, 200);
});
