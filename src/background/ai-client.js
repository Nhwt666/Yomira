import {
  RESPONSE_JSON_SCHEMA,
  DETECT_ONLY_JSON_SCHEMA,
  buildSampleTestPrompt
} from '../core/prompt-builder.js';
import { parseTranslationResponse } from '../core/response-parser.js';
import {
  validateEndpointUrl,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_LOCAL_TIMEOUT_MS,
  isLoopbackHost
} from '../core/rate-limiter.js';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const OPENROUTER_DEFAULT_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const KEEP_ALIVE_INTERVAL_MS = 20_000;

// MV3 Service Worker >30s keep-alive: pings chrome.runtime.getPlatformInfo ONLY while at least one
// AI HTTP request is in-flight so Chrome does not terminate the SW mid-inference (p95 ~41-52s).
let activeFetchCount = 0;
let keepAliveTimer = null;

function startSwKeepAlive(intervalMs = KEEP_ALIVE_INTERVAL_MS) {
  activeFetchCount++;
  if (keepAliveTimer !== null) return;
  keepAliveTimer = setInterval(() => {
    try {
      globalThis.chrome?.runtime?.getPlatformInfo?.(() => {});
    } catch {
      // ignore outside MV3 extension context
    }
  }, intervalMs);
  if (typeof keepAliveTimer.unref === 'function') keepAliveTimer.unref();
}

function stopSwKeepAlive() {
  activeFetchCount = Math.max(0, activeFetchCount - 1);
  if (activeFetchCount === 0 && keepAliveTimer !== null) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

export function getKeepAliveState() {
  return { activeFetchCount, timerActive: keepAliveTimer !== null };
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('REQUEST_TIMEOUT')), timeoutMs);
  const externalSignal = options.signal;

  const onExternalAbort = () => controller.abort(externalSignal.reason || new Error('JOB_ABORTED'));
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      throw new Error('JOB_ABORTED');
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  startSwKeepAlive();
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      redirect: 'error' // reject unexpected cross-origin redirects on API endpoints
    });
    return res;
  } catch (err) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      const isUserAbort = externalSignal?.aborted;
      const wrapped = new Error(isUserAbort ? 'JOB_ABORTED' : 'REQUEST_TIMEOUT');
      wrapped.isTimeout = !isUserAbort;
      wrapped.isUserAbort = Boolean(isUserAbort);
      wrapped.cause = reason || err;
      throw wrapped;
    }
    err.isNetworkError = true;
    throw err;
  } finally {
    stopSwKeepAlive();
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

function getTimeoutForEndpoint(endpoint, customTimeoutMs) {
  if (Number.isFinite(customTimeoutMs) && customTimeoutMs >= 5000) {
    return customTimeoutMs;
  }
  try {
    const parsed = new URL(endpoint);
    if (isLoopbackHost(parsed.hostname)) return DEFAULT_LOCAL_TIMEOUT_MS;
  } catch {
    // fallback to default
  }
  return DEFAULT_TIMEOUT_MS;
}

/**
 * Fetches live model list from Gemini API and filters to generateContent-capable models.
 * API key is sent strictly via `x-goog-api-key` header (never in URL).
 */
export async function listGeminiModels({ apiKey, localOnly = false }) {
  const check = validateEndpointUrl(`${GEMINI_BASE_URL}/models`, { localOnly });
  if (!check.ok) throw Object.assign(new Error(check.message), { code: check.code });
  if (!apiKey?.trim()) throw Object.assign(new Error('Chưa nhập Gemini API key.'), { status: 401 });

  const res = await fetchWithTimeout(
    `${GEMINI_BASE_URL}/models?pageSize=100`,
    {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey.trim()
      }
    },
    DEFAULT_TIMEOUT_MS
  );

  const text = await res.text();
  if (!res.ok) {
    throw Object.assign(new Error(`Không tải được danh sách model Gemini (${res.status}).`), {
      status: res.status,
      bodyText: text
    });
  }

  const data = JSON.parse(text);
  const models = (data.models || [])
    .filter(
      (m) =>
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent') &&
        !/embedding|aqa|imagen|veo|tts/i.test(m.name || '')
    )
    .map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      displayName: m.displayName || m.name,
      inputTokenLimit: m.inputTokenLimit || 0,
      outputTokenLimit: m.outputTokenLimit || 0
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return models;
}

/**
 * Fetches models from an OpenAI-compatible `/models` endpoint if available.
 */
export async function listOpenAICompatibleModels({ endpoint, apiKey = '', localOnly = false }) {
  const check = validateEndpointUrl(endpoint, { localOnly });
  if (!check.ok) throw Object.assign(new Error(check.message), { code: check.code });

  const modelsUrl = endpoint.replace(/\/chat\/completions\/?$/i, '/models');
  const headers = {};
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const res = await fetchWithTimeout(
    modelsUrl,
    { method: 'GET', headers },
    getTimeoutForEndpoint(modelsUrl)
  );
  const text = await res.text();
  if (!res.ok) {
    throw Object.assign(new Error(`Không tải được danh sách model (${res.status}).`), {
      status: res.status,
      bodyText: text
    });
  }
  const data = JSON.parse(text);
  const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
  return list
    .map((m) => ({
      id: m.id || m.name || '',
      displayName: m.name || m.id || ''
    }))
    .filter((m) => m.id);
}

/**
 * Calls Gemini `generateContent` with structured JSON schema and optional JPEG image.
 */
async function callGemini({
  apiKey,
  model,
  systemInstruction,
  userText,
  imageBase64 = null,
  schemaType = 'full', // 'full' | 'detect'
  localOnly = false,
  timeoutMs = null,
  signal = null
}) {
  const endpoint = `${GEMINI_BASE_URL}/models/${encodeURIComponent(model)}:generateContent`;
  const check = validateEndpointUrl(endpoint, { localOnly });
  if (!check.ok) throw Object.assign(new Error(check.message), { code: check.code, status: 400 });
  if (!apiKey?.trim()) {
    throw Object.assign(new Error('Thiếu Gemini API key.'), { status: 401 });
  }

  const parts = [{ text: userText }];
  if (imageBase64) {
    parts.push({
      inline_data: {
        mime_type: 'image/jpeg',
        data: imageBase64
      }
    });
  }

  const body = {
    system_instruction: {
      parts: [{ text: systemInstruction }]
    },
    contents: [
      {
        role: 'user',
        parts
      }
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: schemaType === 'detect' ? DETECT_ONLY_JSON_SCHEMA : RESPONSE_JSON_SCHEMA
    }
  };

  const startedAt = Date.now();
  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey.trim()
      },
      body: JSON.stringify(body),
      signal
    },
    getTimeoutForEndpoint(endpoint, timeoutMs)
  );
  const latencyMs = Date.now() - startedAt;
  const rawBody = await res.text();

  if (!res.ok) {
    throw Object.assign(new Error(`Gemini API lỗi ${res.status}`), {
      status: res.status,
      retryAfterHeader: res.headers.get('retry-after'),
      bodyText: rawBody,
      latencyMs
    });
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw Object.assign(new Error('Phản hồi HTTP từ Gemini không phải JSON hợp lệ.'), {
      status: 502,
      bodyText: rawBody,
      latencyMs
    });
  }

  const candidate = data.candidates?.[0];
  const finishReason = candidate?.finishReason || '';
  if (!candidate) {
    const blockReason = data.promptFeedback?.blockReason || 'NO_CANDIDATE';
    throw Object.assign(new Error(`Gemini không trả kết quả (${blockReason}).`), {
      code: 'GEMINI_BLOCKED',
      status: 422,
      latencyMs
    });
  }
  if (finishReason === 'MAX_TOKENS' || finishReason === 'SAFETY' || finishReason === 'RECITATION') {
    throw Object.assign(new Error(`Phản hồi Gemini bị dừng giữa chừng (${finishReason}).`), {
      code: `GEMINI_${finishReason}`,
      status: 422,
      latencyMs
    });
  }

  const text = (candidate.content?.parts || [])
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim();

  const usage = data.usageMetadata || {};
  return {
    rawText: text,
    usage: {
      inputTokens: Number(usage.promptTokenCount) || 0,
      outputTokens: Number(usage.candidatesTokenCount) || 0,
      totalTokens: Number(usage.totalTokenCount) || 0
    },
    latencyMs,
    provider: 'gemini',
    model
  };
}

/**
 * Calls an OpenAI-compatible `/v1/chat/completions` Vision endpoint (OpenRouter, Ollama, LM Studio, custom HTTPS).
 */
async function callOpenAICompatible({
  providerName = 'openai_compatible',
  endpoint,
  apiKey = '',
  model,
  systemInstruction,
  userText,
  imageBase64 = null,
  localOnly = false,
  timeoutMs = null,
  signal = null
}) {
  const check = validateEndpointUrl(endpoint, { localOnly });
  if (!check.ok) throw Object.assign(new Error(check.message), { code: check.code, status: 400 });
  if (!model?.trim()) throw Object.assign(new Error('Chưa cấu hình model ID.'), { status: 400 });

  const userContent = [{ type: 'text', text: userText }];
  if (imageBase64) {
    userContent.push({
      type: 'image_url',
      image_url: {
        url: `data:image/jpeg;base64,${imageBase64}`
      }
    });
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  if (endpoint.includes('openrouter.ai')) {
    headers['X-Title'] = 'ComicLens AI';
  }

  const sendRequest = async (useJsonFormat) => {
    const payload = {
      model: model.trim(),
      temperature: 0.2,
      messages: [
        { role: 'system', content: systemInstruction },
        { role: 'user', content: userContent }
      ]
    };
    if (useJsonFormat) {
      payload.response_format = { type: 'json_object' };
    }

    const startedAt = Date.now();
    const res = await fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal
      },
      getTimeoutForEndpoint(endpoint, timeoutMs)
    );
    const latencyMs = Date.now() - startedAt;
    const rawBody = await res.text();
    return { res, rawBody, latencyMs };
  };

  let { res, rawBody, latencyMs } = await sendRequest(true);

  // Some OpenAI-compatible Vision backends reject response_format: json_object -> retry once without it
  if (res.status === 400 && /response_format|json_object/i.test(rawBody)) {
    ({ res, rawBody, latencyMs } = await sendRequest(false));
  }

  if (!res.ok) {
    throw Object.assign(new Error(`Vision API lỗi ${res.status}`), {
      status: res.status,
      retryAfterHeader: res.headers.get('retry-after'),
      bodyText: rawBody,
      latencyMs
    });
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    throw Object.assign(new Error('Phản hồi từ endpoint không phải JSON hợp lệ.'), {
      status: 502,
      bodyText: rawBody,
      latencyMs
    });
  }

  const choice = data.choices?.[0];
  if (choice?.finish_reason === 'length') {
    throw Object.assign(new Error('Phản hồi bị cắt do vượt giới hạn token (finish_reason=length).'), {
      code: 'TRUNCATED_OUTPUT',
      status: 422,
      latencyMs
    });
  }

  let rawText = '';
  const msgContent = choice?.message?.content;
  if (typeof msgContent === 'string') {
    rawText = msgContent.trim();
  } else if (Array.isArray(msgContent)) {
    rawText = msgContent
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('')
      .trim();
  }

  const usage = data.usage || {};
  return {
    rawText,
    usage: {
      inputTokens: Number(usage.prompt_tokens) || 0,
      outputTokens: Number(usage.completion_tokens) || 0,
      totalTokens: Number(usage.total_tokens) || 0
    },
    latencyMs,
    provider: providerName,
    model: data.model || model.trim()
  };
}

/**
 * Guest Gateway (`guest_free` lane) — `POST /v1/translate` per api-contract.md §1.
 * Gateway error codes are mapped onto status/body pairs that the existing `classifyApiError`
 * already handles correctly (e.g. daily quota -> pause, RPM/duplicate -> retry honoring Retry-After).
 */
export const GUEST_MAX_IMAGE_BYTES = 524_288; // 512 KiB raw JPEG (calibrated live for Workers Free 10 ms CPU cap)
export const GUEST_MAX_IMAGE_BASE64_CHARS = Math.ceil(GUEST_MAX_IMAGE_BYTES / 3) * 4;
const GUEST_REQUEST_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const GUEST_CLIENT_ID_RE = /^[a-f0-9-]{36}$/;
const GUEST_LANGS = ['ja', 'ko', 'zh', 'en', 'auto'];
const GUEST_DIRECTIONS = ['rtl', 'ltr', 'auto'];
const GUEST_STYLES = ['auto', 'slice_of_life', 'wuxia', 'comedy', 'mystery'];
const GUEST_ERROR_MAP = {
  RPM_LIMIT_EXCEEDED: { status: 429 },
  DUPLICATE_IN_FLIGHT: { status: 429, defaultRetryAfterSec: 3 },
  QUOTA_EXCEEDED: { status: 429, daily: true },
  DAILY_BUDGET_CAP: { status: 429, daily: true },
  MODEL_OUTPUT_INVALID: { status: 502 },
  TRUNCATED_OUTPUT: { status: 502 }
};

export function mapGuestGatewayError(httpStatus, envelope, retryAfterHeader = null) {
  const code = typeof envelope?.error?.code === 'string' ? envelope.error.code : `HTTP_${httpStatus}`;
  const mapped = GUEST_ERROR_MAP[code] || { status: httpStatus };
  const retryAfterSec = Number(envelope?.error?.retryAfterSec);
  const retryAfter =
    retryAfterHeader ||
    (Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? String(Math.ceil(retryAfterSec))
      : mapped.defaultRetryAfterSec
        ? String(mapped.defaultRetryAfterSec)
        : null);
  return {
    code,
    status: mapped.status,
    // Body text is what classifyApiError inspects; only daily-quota codes may contain "daily".
    bodyText: mapped.daily ? `${code}: guest daily quota exhausted` : code,
    retryAfterHeader: retryAfter,
    gatewayMessage: typeof envelope?.error?.message === 'string' ? envelope.error.message : ''
  };
}

function randomRequestId() {
  return `req_${crypto.randomUUID().replace(/-/g, '')}`;
}

async function callGuestGateway({
  endpoint,
  clientId,
  model = '',
  systemInstruction,
  userText,
  imageBase64 = null,
  schemaType = 'full',
  localOnly = false,
  timeoutMs = null,
  signal = null,
  requestMeta = null
}) {
  if (localOnly) {
    throw Object.assign(new Error('Chế độ chỉ dùng Local đang bật — từ chối gửi tới Guest Gateway.'), {
      code: 'LOCAL_ONLY_BLOCKED',
      status: 400
    });
  }
  let url;
  try {
    url = new URL('/v1/translate', endpoint);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== 'https:') {
    throw Object.assign(new Error('Guest Gateway phải dùng HTTPS.'), { code: 'INSECURE_HTTP', status: 400 });
  }
  if (!GUEST_CLIENT_ID_RE.test(clientId || '')) {
    throw Object.assign(new Error('Thiếu mã cài đặt (clientId) cho chế độ Miễn phí.'), {
      code: 'INVALID_CLIENT_ID',
      status: 401
    });
  }
  const rawLimit = Number(requestMeta?.maxImageBytes);
  const effectiveMaxBytes =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), GUEST_MAX_IMAGE_BYTES)
      : GUEST_MAX_IMAGE_BYTES;
  const maxBase64Chars = Math.ceil(effectiveMaxBytes / 3) * 4;
  if (imageBase64) {
    const pad = imageBase64.endsWith('==') ? 2 : imageBase64.endsWith('=') ? 1 : 0;
    const approxBytes = Math.floor((imageBase64.length * 3) / 4) - pad;
    if (approxBytes > effectiveMaxBytes || imageBase64.length > maxBase64Chars) {
      throw Object.assign(
        new Error(`Ảnh vượt giới hạn ${Math.round(effectiveMaxBytes / 1024)} KiB của chế độ Miễn phí.`),
        {
          code: 'PAYLOAD_TOO_LARGE',
          status: 413
        }
      );
    }
  }

  const requestId = GUEST_REQUEST_ID_RE.test(requestMeta?.requestId || '') ? requestMeta.requestId : randomRequestId();
  const body = {
    requestId,
    schemaType: schemaType === 'detect' ? 'detect' : 'full',
    languageHint: GUEST_LANGS.includes(requestMeta?.languageHint) ? requestMeta.languageHint : 'auto',
    direction: GUEST_DIRECTIONS.includes(requestMeta?.direction) ? requestMeta.direction : 'auto',
    stylePreset: GUEST_STYLES.includes(requestMeta?.stylePreset) ? requestMeta.stylePreset : 'auto',
    systemInstruction,
    userText,
    imageBase64: imageBase64 || null,
    mimeType: 'image/jpeg'
  };
  if (model?.trim()) body.model = model.trim();

  const headers = {
    'Content-Type': 'application/json',
    'X-ComicLens-Client-Id': clientId,
    'X-ComicLens-Request-Id': requestId
  };
  const extVersion = globalThis.chrome?.runtime?.getManifest?.()?.version;
  if (extVersion) headers['X-ComicLens-Ext-Version'] = extVersion;

  const startedAt = Date.now();
  const res = await fetchWithTimeout(
    url.href,
    { method: 'POST', headers, body: JSON.stringify(body), signal },
    getTimeoutForEndpoint(url.href, timeoutMs)
  );
  const latencyMs = Date.now() - startedAt;
  const rawBody = await res.text();
  let data = null;
  try {
    data = JSON.parse(rawBody);
  } catch {
    data = null;
  }

  if (!res.ok) {
    const mapped = mapGuestGatewayError(res.status, data, res.headers.get('retry-after'));
    throw Object.assign(new Error(mapped.gatewayMessage || `Guest Gateway lỗi ${res.status}`), {
      ...mapped,
      httpStatus: res.status,
      quota: data?.quota || null,
      latencyMs
    });
  }
  if (!data || data.ok !== true || typeof data.rawText !== 'string') {
    throw Object.assign(new Error('Phản hồi Guest Gateway không hợp lệ.'), { status: 502, bodyText: 'INVALID_GATEWAY_RESPONSE', latencyMs });
  }

  const usage = data.usage || {};
  return {
    rawText: data.rawText.trim(),
    usage: {
      inputTokens: Number(usage.inputTokens) || 0,
      outputTokens: Number(usage.outputTokens) || 0,
      totalTokens: Number(usage.totalTokens) || 0
    },
    latencyMs,
    provider: 'guest_free',
    model: data.model || body.model || '',
    requestId,
    quota: data.quota || null
  };
}

/**
 * Dispatches a Vision/Text LLM request using the active validated provider config.
 */
export async function invokeProvider({
  providerConfig,
  systemInstruction,
  userText,
  imageBase64 = null,
  schemaType = 'full',
  localOnly = false,
  signal = null,
  requestMeta = null
}) {
  if (!providerConfig) {
    throw Object.assign(new Error('Chưa cấu hình nhà cung cấp AI.'), { status: 400 });
  }

  if (providerConfig.provider === 'guest_free') {
    return callGuestGateway({
      endpoint: providerConfig.endpoint,
      clientId: providerConfig.clientId,
      model: providerConfig.model,
      systemInstruction,
      userText,
      imageBase64,
      schemaType,
      localOnly,
      timeoutMs: providerConfig.timeoutMs,
      signal,
      requestMeta
    });
  }

  if (providerConfig.provider === 'gemini') {
    return callGemini({
      apiKey: providerConfig.apiKey,
      model: providerConfig.model || DEFAULT_GEMINI_MODEL,
      systemInstruction,
      userText,
      imageBase64,
      schemaType,
      localOnly,
      timeoutMs: providerConfig.timeoutMs,
      signal
    });
  }

  return callOpenAICompatible({
    providerName: providerConfig.provider,
    endpoint: providerConfig.endpoint,
    apiKey: providerConfig.apiKey,
    model: providerConfig.model,
    systemInstruction,
    userText,
    imageBase64,
    localOnly,
    timeoutMs: providerConfig.timeoutMs,
    signal
  });
}

/**
 * Renders a deterministic comic sample image via OffscreenCanvas and verifies
 * Vision reading, box coordinates, Vietnamese translation, and JSON schema compliance.
 */
export async function verifyModelWithSample({ providerConfig, localOnly = false }) {
  const canvas = new OffscreenCanvas(480, 360);
  const ctx = canvas.getContext('2d');

  // Panel background
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(0, 0, 480, 360);
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 4;
  ctx.strokeRect(14, 14, 452, 332);

  // White manga speech bubble on right side
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.ellipse(320, 140, 115, 85, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.stroke();

  // Clear bilingual/Japanese sample dialogue text inside bubble
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 24px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('久しぶりだね!', 320, 120);
  ctx.font = 'bold 20px sans-serif';
  ctx.fillText('元気だったか?', 320, 158);

  // Small caption box on bottom-left
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(36, 250, 190, 68);
  ctx.strokeRect(36, 250, 190, 68);
  ctx.fillStyle = '#111827';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText('CHAPTER 1: START', 131, 285);

  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  const base64 = btoa(binary);

  const prompt = buildSampleTestPrompt();
  const response = await invokeProvider({
    providerConfig,
    systemInstruction: prompt.systemInstruction,
    userText: prompt.userText,
    imageBase64: base64,
    localOnly
  });

  const parsed = parseTranslationResponse(response.rawText, { direction: 'rtl' });
  if (!parsed.ok) {
    return {
      ok: false,
      latencyMs: response.latencyMs,
      usage: response.usage,
      error: parsed.errorMessage
    };
  }

  const hasBubbles = parsed.bubbles.length >= 1;
  const hasVietnamese = parsed.bubbles.some((b) =>
    /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i.test(b.translation)
  );
  const hasValidCoords = parsed.bubbles.every(
    (b) => Array.isArray(b.text_box) && b.text_box.length === 4
  );

  return {
    ok: hasBubbles && hasValidCoords,
    hasBubbles,
    hasVietnamese,
    hasValidCoords,
    bubbleCount: parsed.bubbles.length,
    sampleTranslations: parsed.bubbles.map((b) => b.translation),
    latencyMs: response.latencyMs,
    usage: response.usage,
    provider: response.provider,
    model: response.model,
    warning: !hasVietnamese ? 'Model đã trả JSON có tọa độ nhưng bản dịch chưa có dấu tiếng Việt rõ.' : ''
  };
}
