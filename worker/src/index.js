// ComicLens Free Guest Gateway (Cloudflare Workers Free). Contract: docs/api-contract.md §0–§3.
import { RESPONSE_JSON_SCHEMA, DETECT_ONLY_JSON_SCHEMA } from '../../src/core/prompt-builder.js';
import { parseTranslationResponse } from '../../src/core/response-parser.js';
import { catalogResponse, findCallableModel, DEFAULT_MODEL, MODEL_RUNTIME, MAX_RATES } from './catalog.js';
import { limitsFromEnv } from './quota.js';

export { QuotaManager } from './quota.js';

export const SERVICE_VERSION = '1.0.0';
export const MAX_BODY_BYTES = 2_359_296; // 2.25 MiB hard ceiling
const MAX_IMAGE_BYTES_CEILING = 1_572_864; // 1.5 MiB contract ceiling
const DEFAULT_MAX_IMAGE_BYTES = 524_288; // 512 KiB calibrated against Workers Free 10 ms CPU limit
const MAX_SYSTEM_BYTES = 8192;
const MAX_USER_BYTES = 16_384;
// Upper-bound guess for vision tokens of one slice; only sizes the pre-call reservation.
const IMAGE_TOKEN_ESTIMATE = 2500;

const CLIENT_ID_RE = /^[a-f0-9-]{36}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const LANGS = new Set(['ja', 'ko', 'zh', 'en', 'auto']);
const DIRECTIONS = new Set(['rtl', 'ltr', 'auto']);
const STYLES = new Set(['auto', 'slice_of_life', 'wuxia', 'comedy', 'mystery']);
const RETRYABLE = new Set([
  'DUPLICATE_IN_FLIGHT', 'MODEL_OUTPUT_INVALID', 'TRUNCATED_OUTPUT', 'RPM_LIMIT_EXCEEDED',
  'UPSTREAM_AI_ERROR', 'SERVICE_UNAVAILABLE', 'UPSTREAM_TIMEOUT'
]);
const MESSAGES = {
  QUOTA_EXCEEDED: 'Bạn đã hết lượt dịch miễn phí hôm nay. Thử lại sau 00:00 UTC hoặc kết nối OpenRouter/API Key.',
  DAILY_BUDGET_CAP: 'Kênh miễn phí đã dùng hết ngân sách hôm nay. Thử lại sau 00:00 UTC hoặc kết nối OpenRouter/API Key.',
  RPM_LIMIT_EXCEEDED: 'Bạn gửi quá nhanh. Vui lòng đợi rồi thử lại.',
  DUPLICATE_IN_FLIGHT: 'Đang có một yêu cầu khác của bạn được xử lý.'
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const utf8Len = (s) => TEXT_ENCODER.encode(s).length;

function intVar(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function gatewayConfig(env = {}) {
  const limits = limitsFromEnv(env);
  const maxImageBytes = Math.min(intVar(env.GUEST_MAX_IMAGE_BYTES, DEFAULT_MAX_IMAGE_BYTES), MAX_IMAGE_BYTES_CEILING);
  return {
    limits,
    maxImageBytes,
    maxBodyBytes: Math.min(MAX_BODY_BYTES, Math.ceil(maxImageBytes / 3) * 4 + 65_536),
    maxOutputTokens: intVar(env.MAX_OUTPUT_TOKENS, 2048),
    // Lease TTL must outlive the AI call by >= 30 s so a live call never expires mid-flight.
    aiTimeoutMs: Math.max(10_000, limits.ttlMs - 30_000)
  };
}

// Fast Base64 + JPEG SOI check: native atob avoids a 33 ms regex scan on Workers Free 10 ms CPU.
function isValidJpegBase64(img) {
  if (!img.startsWith('/9j/') || img.length % 4 !== 0) return false;
  if (img.includes(' ') || img.includes('\n') || img.includes('\r') || img.includes('\t') || img.includes('\f')) return false;
  try {
    atob(img);
    return true;
  } catch {
    return false;
  }
}

// ---------- pure helpers (unit-tested) ----------

export function corsHeaders(origin) {
  if (!origin || !origin.startsWith('chrome-extension://')) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-ComicLens-Client-Id, X-ComicLens-Request-Id, X-ComicLens-Ext-Version',
    'Access-Control-Expose-Headers':
      'X-ComicLens-Request-Id, Retry-After, X-RateLimit-Limit-RPM, X-RateLimit-Remaining-Daily',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin'
  };
}

export function validateTranslateBody(body, headerRequestId, maxImageBytes = DEFAULT_MAX_IMAGE_BYTES) {
  const bad = (code, message, status = 400) => ({ ok: false, status, code, message });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('INVALID_REQUEST', 'Body phải là JSON object.');

  if (headerRequestId && body.requestId != null && body.requestId !== headerRequestId) {
    return bad('INVALID_REQUEST', 'requestId trong body khác X-ComicLens-Request-Id.');
  }
  const requestId = headerRequestId || body.requestId;
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    return bad('INVALID_REQUEST', 'Thiếu hoặc sai requestId (8-64 ký tự [a-zA-Z0-9_-]).');
  }

  const schemaType = body.schemaType ?? 'full';
  const languageHint = body.languageHint ?? 'auto';
  const direction = body.direction ?? 'auto';
  const stylePreset = body.stylePreset ?? 'auto';
  if (schemaType !== 'full' && schemaType !== 'detect') return bad('INVALID_REQUEST', 'schemaType không hợp lệ.');
  if (!LANGS.has(languageHint)) return bad('INVALID_REQUEST', 'languageHint không hợp lệ.');
  if (!DIRECTIONS.has(direction)) return bad('INVALID_REQUEST', 'direction không hợp lệ.');
  if (!STYLES.has(stylePreset)) return bad('INVALID_REQUEST', 'stylePreset không hợp lệ.');
  if (body.model != null && (typeof body.model !== 'string' || !body.model)) return bad('INVALID_REQUEST', 'model không hợp lệ.');

  const { systemInstruction, userText } = body;
  if (typeof systemInstruction !== 'string' || !systemInstruction.trim()) return bad('INVALID_REQUEST', 'Thiếu systemInstruction.');
  if (typeof userText !== 'string' || !userText.trim()) return bad('INVALID_REQUEST', 'Thiếu userText.');
  const sysBytes = systemInstruction.length > MAX_SYSTEM_BYTES ? MAX_SYSTEM_BYTES + 1 : utf8Len(systemInstruction);
  if (sysBytes > MAX_SYSTEM_BYTES) {
    return bad('PAYLOAD_TOO_LARGE', 'systemInstruction vượt quá 8 KiB.', 413);
  }
  const userBytes = userText.length > MAX_USER_BYTES ? MAX_USER_BYTES + 1 : utf8Len(userText);
  if (userBytes > MAX_USER_BYTES) {
    return bad('PAYLOAD_TOO_LARGE', 'userText vượt quá 16 KiB.', 413);
  }

  if (body.mimeType != null && body.mimeType !== 'image/jpeg') return bad('INVALID_REQUEST', 'mimeType phải là image/jpeg.');
  let imageBase64 = null;
  if (body.imageBase64 != null) {
    const img = body.imageBase64;
    if (typeof img !== 'string' || !img) return bad('INVALID_IMAGE_ENCODING', 'imageBase64 không hợp lệ.');
    if (img.length > Math.ceil(maxImageBytes / 3) * 4) return bad('PAYLOAD_TOO_LARGE', 'Ảnh vượt quá giới hạn kênh miễn phí.', 413);
    if (!isValidJpegBase64(img)) {
      return bad('INVALID_IMAGE_ENCODING', 'imageBase64 phải là Base64 JPEG thô (không có tiền tố data:).');
    }
    const pad = img.endsWith('==') ? 2 : img.endsWith('=') ? 1 : 0;
    if ((img.length / 4) * 3 - pad > maxImageBytes) return bad('PAYLOAD_TOO_LARGE', 'Ảnh vượt quá giới hạn kênh miễn phí.', 413);
    imageBase64 = img;
  }

  return {
    ok: true,
    value: {
      requestId, model: body.model ?? null, schemaType, languageHint, direction, stylePreset,
      systemInstruction, userText, imageBase64,
      textBytes: sysBytes + userBytes
    }
  };
}

export function estimateReservation(modelId, { textBytes, hasImage, maxOutputTokens, floor }) {
  const rates = MODEL_RUNTIME[modelId]?.rates || MAX_RATES;
  const inputTokens = Math.ceil(textBytes / 2) + (hasImage ? IMAGE_TOKEN_ESTIMATE : 0);
  return Math.max(floor, Math.ceil((inputTokens * rates.in + maxOutputTokens * rates.out) / 1e6));
}

export function deriveNeurons(modelId, inputTokens, outputTokens) {
  const rates = MODEL_RUNTIME[modelId]?.rates || MAX_RATES;
  return Math.ceil((inputTokens * rates.in + outputTokens * rates.out) / 1e6);
}

// Contract §3.4: never undercount. usage.neurons (Workers AI's own figure) is used when it is higher.
export function computeBilling({ invoked, usageOk, modelId, inputTokens = 0, outputTokens = 0, reportedNeurons = 0, reservedNeurons }) {
  if (!invoked) return { billedUpstream: false, billedNeurons: 0, derivedNeurons: 0 };
  const derived = Math.max(inputTokens || outputTokens ? deriveNeurons(modelId, inputTokens, outputTokens) : 0, Math.ceil(reportedNeurons || 0));
  if (usageOk && derived > 0) return { billedUpstream: true, billedNeurons: Math.max(1, derived), derivedNeurons: derived };
  return { billedUpstream: true, billedNeurons: Math.max(reservedNeurons, derived), derivedNeurons: derived };
}

export function readAiResult(result) {
  const choice = result?.choices?.[0];
  let raw = choice?.message?.content ?? result?.response ?? '';
  if (raw && typeof raw === 'object') raw = JSON.stringify(raw);
  const usage = result?.usage || {};
  return {
    rawText: typeof raw === 'string' ? raw : String(raw),
    finishReason: choice?.finish_reason ?? result?.finish_reason ?? null,
    inputTokens: Number(usage.prompt_tokens) || 0,
    outputTokens: Number(usage.completion_tokens) || 0,
    reportedNeurons: Number(usage.neurons) || 0
  };
}

export function buildAiInput(v, modelId, maxOutputTokens) {
  const content = v.imageBase64
    ? [{ type: 'text', text: v.userText }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${v.imageBase64}` } }]
    : v.userText;
  const input = {
    messages: [{ role: 'system', content: v.systemInstruction }, { role: 'user', content }],
    max_tokens: maxOutputTokens,
    temperature: 0.2,
    ...MODEL_RUNTIME[modelId]?.extraInput
  };
  if (findCallableModel(modelId)?.supportsJsonSchema) {
    input.response_format = { type: 'json_schema', json_schema: v.schemaType === 'detect' ? DETECT_ONLY_JSON_SCHEMA : RESPONSE_JSON_SCHEMA };
  }
  return input;
}

// Returns { ok: true, parsed } when usable, else { ok: false, code } for 422.
export function checkModelOutput(out, v, maxOutputTokens) {
  if (out.finishReason === 'length') return { ok: false, code: 'TRUNCATED_OUTPUT' };
  const check = parseTranslationResponse(out.rawText, {
    direction: v.direction === 'ltr' ? 'ltr' : 'rtl',
    requireTranslation: v.schemaType === 'full'
  });
  if (check.ok) return { ok: true, parsed: { bubbles: check.bubbles, memory_update: check.memoryUpdate } };
  return { ok: false, code: out.outputTokens >= maxOutputTokens ? 'TRUNCATED_OUTPUT' : 'MODEL_OUTPUT_INVALID' };
}

// ---------- HTTP plumbing ----------

function respond(status, body, { requestId, origin, quota, retryAfterSec, cache } = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache || 'no-store',
    'X-ComicLens-Request-Id': requestId,
    ...corsHeaders(origin)
  };
  if (retryAfterSec != null && (status === 429 || status === 503)) headers['Retry-After'] = String(retryAfterSec);
  if (quota?.rpmLimit != null) {
    headers['X-RateLimit-Limit-RPM'] = String(quota.rpmLimit);
    headers['X-RateLimit-Remaining-Daily'] = String(quota.clientDailyRemaining);
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function fail(status, code, ctx, { message, retryAfterSec, quota, details } = {}) {
  if (retryAfterSec == null && (status === 429 || status === 503)) retryAfterSec = 5;
  const body = {
    ok: false,
    requestId: ctx.requestId,
    error: { code, message: message || MESSAGES[code] || code, retryable: RETRYABLE.has(code), retryAfterSec: retryAfterSec ?? null, details: details || {} }
  };
  if (quota) body.quota = quota;
  return respond(status, body, { ...ctx, quota, retryAfterSec });
}

function quotaStub(env) {
  return env.QUOTA_MANAGER.get(env.QUOTA_MANAGER.idFromName('global-v1'));
}

async function callQuota(env, path, payload) {
  const init = payload ? { method: 'POST', body: JSON.stringify({ ...payload, nowMs: Date.now() }) } : {};
  const res = await quotaStub(env).fetch(`https://quota-manager${path}`, init);
  if (!res.ok) throw new Error(`quota ${path} ${res.status}`);
  return res.json();
}

function tokenOk(request, env) {
  if (!env.GATEWAY_APP_TOKEN) return true;
  const got = TEXT_ENCODER.encode(request.headers.get('Authorization') || '');
  const want = TEXT_ENCODER.encode(`Bearer ${env.GATEWAY_APP_TOKEN}`);
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got[i] ^ want[i];
  return diff === 0;
}

function readClient(request, env, ctx) {
  const clientId = request.headers.get('X-ComicLens-Client-Id') || '';
  if (!tokenOk(request, env)) return { error: fail(401, 'INVALID_TOKEN', ctx, { message: 'Token không hợp lệ.' }) };
  if (!CLIENT_ID_RE.test(clientId)) return { error: fail(401, 'INVALID_TOKEN', ctx, { message: 'Thiếu hoặc sai X-ComicLens-Client-Id.' }) };
  const blocked = String(env.BLOCKED_CLIENT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (blocked.includes(clientId)) return { error: fail(403, 'CLIENT_BLOCKED', ctx, { message: 'Client đã bị chặn.' }) };
  return { clientId };
}

async function handleHealth(env, ctx) {
  const { quota } = await callQuota(env, '/internal/status');
  const ok = quota.globalBudgetAvailable;
  return respond(200, {
    ok: true,
    service: 'comiclens-guest-gateway',
    version: SERVICE_VERSION,
    status: ok ? 'healthy' : 'budget_exhausted',
    degraded: !ok,
    globalBudgetAvailable: ok,
    globalBudgetPercentUsed: quota.globalBudgetPercentUsed,
    quotaMode: quota.quotaMode,
    activeClientsToday: quota.activeClientsToday,
    prefetchRecommended: quota.prefetchRecommended,
    resetAt: quota.resetAt,
    serverTime: new Date().toISOString()
  }, ctx);
}

async function handleQuota(request, env, ctx) {
  const { clientId, error } = readClient(request, env, ctx);
  if (error) return error;
  const { quota } = await callQuota(env, `/internal/status?clientId=${clientId}`);
  return respond(200, { ok: true, clientId, quota }, { ...ctx, quota });
}

async function readBodyText(request, limit) {
  const declared = request.headers.get('Content-Length');
  if (declared != null) {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0) return { bad: true };
    if (n > limit) return { tooLarge: true };
    const text = await request.text();
    return text.length > limit ? { tooLarge: true } : { text };
  }
  const reader = request.body?.getReader();
  if (!reader) return { text: '' };
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  return { text: TEXT_DECODER.decode(buf) };
}

async function handleTranslate(request, env, waitUntil, ctx) {
  const cfg = gatewayConfig(env);
  const { clientId, error } = readClient(request, env, ctx);
  if (error) return error;

  const headerRequestId = request.headers.get('X-ComicLens-Request-Id');
  if (headerRequestId && !REQUEST_ID_RE.test(headerRequestId)) {
    return fail(400, 'INVALID_REQUEST', ctx, { message: 'X-ComicLens-Request-Id không hợp lệ.' });
  }
  if (headerRequestId) ctx.requestId = headerRequestId;
  if (!(request.headers.get('Content-Type') || '').toLowerCase().startsWith('application/json')) {
    return fail(400, 'INVALID_REQUEST', ctx, { message: 'Content-Type phải là application/json.' });
  }
  // Reject oversize bodies before JSON.parse (CPU + 128 MB memory on Free).
  const rawBody = await readBodyText(request, cfg.maxBodyBytes);
  if (rawBody.bad) return fail(400, 'INVALID_REQUEST', ctx, { message: 'Content-Length không hợp lệ.' });
  if (rawBody.tooLarge) return fail(413, 'PAYLOAD_TOO_LARGE', ctx, { message: 'Body vượt quá giới hạn kênh miễn phí.' });
  let body;
  try {
    body = JSON.parse(rawBody.text);
  } catch {
    return fail(400, 'INVALID_REQUEST', ctx, { message: 'JSON không hợp lệ.' });
  }

  const checked = validateTranslateBody(body, headerRequestId, cfg.maxImageBytes);
  if (!checked.ok) return fail(checked.status, checked.code, ctx, { message: checked.message });
  const v = checked.value;
  ctx.requestId = v.requestId;

  const modelId = v.model ?? DEFAULT_MODEL;
  if (!modelId || !findCallableModel(modelId)) {
    return fail(400, 'UNSUPPORTED_MODEL', ctx, { message: modelId ? `Model không được hỗ trợ: ${modelId}` : 'Chưa có model mặc định đã kiểm chứng.' });
  }
  const input = buildAiInput(v, modelId, cfg.maxOutputTokens);
  const estimatedNeurons = estimateReservation(modelId, {
    textBytes: v.textBytes, hasImage: Boolean(v.imageBase64), maxOutputTokens: cfg.maxOutputTokens, floor: cfg.limits.defaultEstimate
  });

  const lease = await callQuota(env, '/internal/acquire', { clientId, requestId: v.requestId, estimatedNeurons });
  if (!lease.allowed) return fail(lease.status, lease.code, ctx, { retryAfterSec: lease.retryAfterSec, quota: lease.quota });

  let invoked = false;
  let out = null;
  let aiError = null;
  let quota = lease.quota;
  const t0 = Date.now();
  try {
    invoked = true;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('AI timeout'), { timeout: true })), cfg.aiTimeoutMs);
    });
    try {
      out = readAiResult(await Promise.race([env.AI.run(modelId, input), timeout]));
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    aiError = err;
  } finally {
    const billing = computeBilling({
      invoked, usageOk: Boolean(out && (out.inputTokens || out.outputTokens)), modelId,
      inputTokens: out?.inputTokens, outputTokens: out?.outputTokens, reportedNeurons: out?.reportedNeurons,
      reservedNeurons: lease.reservedNeurons
    });
    // waitUntil keeps accounting alive if the client disconnects; awaiting it only refreshes the quota snapshot.
    const rec = callQuota(env, '/internal/reconcile', { clientId, requestId: v.requestId, ...billing });
    waitUntil(rec.catch((e) => console.error(JSON.stringify({ requestId: v.requestId, reconcileError: String(e?.message || e) }))));
    quota = (await rec.catch(() => null))?.quota || quota;
    if (out) out.derivedNeurons = billing.derivedNeurons;
  }
  const latencyMs = Date.now() - t0;
  console.log(JSON.stringify({
    requestId: v.requestId, model: modelId, latencyMs, imageB64Chars: v.imageBase64?.length || 0,
    inputTokens: out?.inputTokens, outputTokens: out?.outputTokens, derivedNeurons: out?.derivedNeurons,
    finishReason: out?.finishReason, aiError: aiError ? String(aiError.message || aiError).slice(0, 200) : undefined
  }));

  if (aiError) {
    const msg = String(aiError.message || aiError);
    if (aiError.timeout) return fail(504, 'UPSTREAM_TIMEOUT', ctx, { message: 'AI phản hồi quá lâu.', quota });
    // 4006 = Cloudflare's own daily free Neuron allocation is used up.
    if (/\b4006\b|daily free allocation/i.test(msg)) {
      return fail(429, 'DAILY_BUDGET_CAP', ctx, { retryAfterSec: Math.max(1, Math.ceil((Date.parse(quota.resetAt) - Date.now()) / 1000)), quota });
    }
    return fail(502, 'UPSTREAM_AI_ERROR', ctx, { message: 'Lỗi tạm thời từ Cloudflare Workers AI.', quota, details: { upstream: msg.slice(0, 200) } });
  }

  const outCheck = checkModelOutput(out, v, cfg.maxOutputTokens);
  if (!outCheck.ok) {
    return fail(422, outCheck.code, ctx, {
      message: outCheck.code === 'TRUNCATED_OUTPUT' ? 'AI trả về kết quả bị cắt cụt.' : 'AI trả về JSON không hợp lệ.',
      quota, details: { finishReason: out.finishReason }
    });
  }
  return respond(200, {
    ok: true,
    requestId: v.requestId,
    provider: 'guest_free',
    model: modelId,
    rawText: out.rawText,
    parsed: outCheck.parsed,
    usage: {
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      totalTokens: out.inputTokens + out.outputTokens,
      derivedNeurons: out.derivedNeurons
    },
    latencyMs,
    quota
  }, { ...ctx, quota });
}

export default {
  async fetch(request, env, executionCtx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const hdrReqId = request.headers.get('X-ComicLens-Request-Id');
    const ctx = {
      origin,
      requestId: hdrReqId && REQUEST_ID_RE.test(hdrReqId) ? hdrReqId : `srv_${crypto.randomUUID().replaceAll('-', '')}`
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    const route = `${request.method} ${url.pathname}`;
    try {
      switch (route) {
        case 'GET /v1/health':
          return await handleHealth(env, ctx);
        case 'GET /v1/models':
          if (!tokenOk(request, env)) return fail(401, 'INVALID_TOKEN', ctx, { message: 'Token không hợp lệ.' });
          return respond(200, catalogResponse(gatewayConfig(env).maxImageBytes), { ...ctx, cache: 'public, max-age=300' });
        case 'GET /v1/quota':
          return await handleQuota(request, env, ctx);
        case 'POST /v1/translate':
          return await handleTranslate(request, env, (p) => executionCtx.waitUntil(p), ctx);
        default:
          return ['/v1/health', '/v1/models', '/v1/quota', '/v1/translate'].includes(url.pathname)
            ? fail(405, 'METHOD_NOT_ALLOWED', ctx, { message: 'Method không được hỗ trợ.' })
            : fail(404, 'NOT_FOUND', ctx, { message: 'Không tìm thấy endpoint.' });
      }
    } catch (err) {
      console.error(JSON.stringify({ requestId: ctx.requestId, error: String(err?.message || err).slice(0, 200) }));
      return fail(503, 'SERVICE_UNAVAILABLE', ctx, { message: 'Dịch vụ tạm thời không khả dụng.' });
    }
  }
};
