// Service-worker client managing the MV3 offscreen local text detector (reason: WORKERS).
// Serializes offscreen creation, enforces sender/document/jobId/imageVersion checks,
// tries WebGPU -> single fallback to single-threaded WASM CPU -> graceful null fallback,
// never passes API keys/provider permissions, and cleans up idle timers & documents.

import { MAX_MESSAGE_JPEG_BYTES } from '../core/slicer.js';

export const OFFSCREEN_DOCUMENT_PATH = 'src/ocr/offscreen.html';
export const OFFSCREEN_TARGET = 'comiclens-ocr-offscreen';
const DEFAULT_IDLE_DISPOSE_MS = 90_000;
const DEFAULT_DETECT_TIMEOUT_MS = 25_000;

/**
 * Validates an incoming message/response for the OCR offscreen boundary.
 * Rejects untrusted senders, mismatched extension IDs, content-script tabs, or credential fields.
 */
export function validateDetectorMessage({ sender, extensionId, message, expectedJobId, expectedImageVersion, expectedDocumentId }) {
  if (sender) {
    if (extensionId && sender.id !== extensionId) {
      return { ok: false, code: 'UNAUTHORIZED_SENDER' };
    }
    if (sender.tab) {
      return { ok: false, code: 'UNTRUSTED_TAB_SENDER' };
    }
  }
  if (!message || typeof message !== 'object') {
    return { ok: false, code: 'INVALID_MESSAGE' };
  }
  if ('apiKey' in message || 'token' in message || 'authorization' in message) {
    return { ok: false, code: 'FORBIDDEN_CREDENTIALS' };
  }
  if (expectedJobId && message.jobId && message.jobId !== expectedJobId) {
    return { ok: false, code: 'STALE_JOB_ID' };
  }
  if (expectedImageVersion && message.imageVersion && message.imageVersion !== expectedImageVersion) {
    return { ok: false, code: 'STALE_IMAGE_VERSION' };
  }
  if (expectedDocumentId && message.documentId && message.documentId !== expectedDocumentId) {
    return { ok: false, code: 'STALE_DOCUMENT_ID' };
  }
  return { ok: true };
}

/**
 * Factory creating a local detector client (injectable chromeApi for deterministic unit tests).
 */
export function createDetectorClient({
  chromeApi = typeof chrome !== 'undefined' ? chrome : null,
  idleDisposeMs = DEFAULT_IDLE_DISPOSE_MS,
  detectTimeoutMs = DEFAULT_DETECT_TIMEOUT_MS
} = {}) {
  let creatingPromise = null;
  let idleTimer = null;
  let backendState = 'uninitialized'; // 'uninitialized' | 'webgpu' | 'wasm' | 'unavailable'
  let webgpuFailedOnce = false;
  let activeJobVersion = new Map(); // jobId -> imageVersion
  const cancelledJobs = new Set();

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleDispose() {
    clearIdleTimer();
    if (idleDisposeMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      dispose().catch(() => {});
    }, idleDisposeMs);
  }

  function getOffscreenUrl() {
    return chromeApi?.runtime?.getURL
      ? chromeApi.runtime.getURL(OFFSCREEN_DOCUMENT_PATH)
      : OFFSCREEN_DOCUMENT_PATH;
  }

  async function hasOffscreenDocument() {
    if (!chromeApi?.offscreen) return false;
    const targetUrl = getOffscreenUrl();
    if (typeof chromeApi.runtime?.getContexts === 'function') {
      try {
        const contexts = await chromeApi.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: [targetUrl]
        });
        return Array.isArray(contexts) && contexts.length > 0;
      } catch {
        // fall through to hasDocument
      }
    }
    if (typeof chromeApi.offscreen.hasDocument === 'function') {
      try {
        return Boolean(await chromeApi.offscreen.hasDocument());
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Serializes concurrent offscreen creation so only one WORKERS document is ever created. */
  async function ensureOffscreenDocument() {
    if (!chromeApi?.offscreen?.createDocument) {
      return { ok: false, code: 'OFFSCREEN_UNSUPPORTED' };
    }
    if (await hasOffscreenDocument()) {
      return { ok: true };
    }
    if (!creatingPromise) {
      creatingPromise = (async () => {
        try {
          if (await hasOffscreenDocument()) return { ok: true };
          await chromeApi.offscreen.createDocument({
            url: OFFSCREEN_DOCUMENT_PATH,
            reasons: ['WORKERS'],
            justification: 'Run vendored local PP-OCRv5 text-line detector in a Web Worker'
          });
          return { ok: true };
        } catch (err) {
          // Handle benign race if document was created right before createDocument resolved
          if (await hasOffscreenDocument()) return { ok: true };
          return { ok: false, code: 'OFFSCREEN_CREATE_FAILED', error: err?.message || String(err) };
        } finally {
          creatingPromise = null;
        }
      })();
    }
    return creatingPromise;
  }

  async function sendOffscreenMessage(payload) {
    if (!chromeApi?.runtime?.sendMessage) {
      return { ok: false, code: 'RUNTIME_MESSAGING_UNAVAILABLE' };
    }
    // Never forward sensitive fields
    const safePayload = { ...payload, target: OFFSCREEN_TARGET };
    delete safePayload.apiKey;
    delete safePayload.token;
    delete safePayload.authorization;
    delete safePayload.providerConfig;

    try {
      const response = await chromeApi.runtime.sendMessage(safePayload);
      return response || { ok: false, code: 'EMPTY_OFFSCREEN_RESPONSE' };
    } catch (err) {
      return { ok: false, code: 'OFFSCREEN_MESSAGE_FAILED', error: err?.message || String(err) };
    }
  }

  /**
   * Initializes detector backend: tries WebGPU first, falls back ONCE to single-threaded WASM CPU,
   * and returns `{ ok: false, backend: 'unavailable' }` if both fail (never throws).
   */
  async function init({ preferWebGpu = true } = {}) {
    if (backendState === 'unavailable') {
      return { ok: false, backend: 'unavailable', code: 'DETECTOR_UNAVAILABLE' };
    }
    if (backendState === 'webgpu' || backendState === 'wasm') {
      return { ok: true, backend: backendState };
    }

    const ensured = await ensureOffscreenDocument();
    if (!ensured.ok) {
      backendState = 'unavailable';
      return { ok: false, backend: 'unavailable', code: ensured.code, error: ensured.error };
    }

    const tryWebGpu = preferWebGpu && !webgpuFailedOnce;
    const res = await sendOffscreenMessage({
      action: 'INIT',
      preferWebGpu: tryWebGpu,
      timeoutMs: detectTimeoutMs
    });

    if (res.ok && (res.backend === 'webgpu' || res.backend === 'wasm')) {
      backendState = res.backend;
      if (tryWebGpu && res.backend === 'wasm') {
        webgpuFailedOnce = true;
      }
      scheduleIdleDispose();
      return { ok: true, backend: backendState };
    }

    // Explicit single fallback to WASM CPU if WebGPU init failed at transport/worker level
    if (tryWebGpu) {
      webgpuFailedOnce = true;
      const wasmRes = await sendOffscreenMessage({
        action: 'INIT',
        preferWebGpu: false,
        timeoutMs: detectTimeoutMs
      });
      if (wasmRes.ok && wasmRes.backend === 'wasm') {
        backendState = 'wasm';
        scheduleIdleDispose();
        return { ok: true, backend: 'wasm' };
      }
    }

    backendState = 'unavailable';
    return {
      ok: false,
      backend: 'unavailable',
      code: res.code || 'DETECTOR_UNAVAILABLE',
      error: res.error
    };
  }

  /**
   * Runs local text-line detection on a single compressed JPEG slice.
   * Returns `{ ok: true, backend, detections, dims, latencyMs }` or `null` on graceful fallback
   * so callers can continue immediately with Vision + pixel box-refiner.
   */
  async function detectSlice({
    jobId,
    documentId = '',
    imageVersion,
    sliceId = 's0',
    jpegBase64,
    options = {},
    signal = null
  }) {
    if (!jobId || !imageVersion || typeof jpegBase64 !== 'string' || !jpegBase64) {
      return null;
    }
    if (signal?.aborted || cancelledJobs.has(jobId)) {
      return null;
    }

    // Enforce existing 4 MiB messaging cap before Base64
    const approxBytes = Math.floor((jpegBase64.length * 3) / 4);
    if (approxBytes > MAX_MESSAGE_JPEG_BYTES) {
      return null;
    }

    activeJobVersion.set(jobId, imageVersion);

    const initRes = await init();
    if (!initRes.ok) {
      return null;
    }
    if (signal?.aborted || cancelledJobs.has(jobId) || activeJobVersion.get(jobId) !== imageVersion) {
      return null;
    }

    const onAbort = () => {
      cancelJob(jobId).catch(() => {});
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    try {
      clearIdleTimer();
      let res = await sendOffscreenMessage({
        action: 'DETECT',
        jobId,
        documentId,
        imageVersion,
        sliceId,
        jpegBase64,
        options,
        timeoutMs: detectTimeoutMs
      });

      // Single fallback from WebGPU to WASM CPU if inference failed on WebGPU
      if (!res.ok && backendState === 'webgpu' && res.code !== 'JOB_CANCELLED') {
        webgpuFailedOnce = true;
        backendState = 'uninitialized';
        const fallbackInit = await init({ preferWebGpu: false });
        if (fallbackInit.ok) {
          res = await sendOffscreenMessage({
            action: 'DETECT',
            jobId,
            documentId,
            imageVersion,
            sliceId,
            jpegBase64,
            options,
            timeoutMs: detectTimeoutMs
          });
        }
      }

      if (signal?.aborted || cancelledJobs.has(jobId) || activeJobVersion.get(jobId) !== imageVersion) {
        return null;
      }

      const valid = validateDetectorMessage({
        message: res,
        expectedJobId: jobId,
        expectedImageVersion: imageVersion,
        expectedDocumentId: documentId
      });
      if (!valid.ok || !res.ok || !Array.isArray(res.detections)) {
        return null;
      }

      if (res.backend === 'wasm' && backendState === 'webgpu') {
        backendState = 'wasm';
        webgpuFailedOnce = true;
      }

      scheduleIdleDispose();
      return {
        ok: true,
        backend: res.backend || backendState,
        jobId,
        imageVersion,
        sliceId,
        dims: res.dims || null,
        detections: res.detections,
        latencyMs: res.latencyMs || 0
      };
    } catch {
      return null;
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  async function cancelJob(jobId) {
    if (!jobId) return;
    cancelledJobs.add(jobId);
    activeJobVersion.delete(jobId);
    if (await hasOffscreenDocument()) {
      await sendOffscreenMessage({ action: 'CANCEL', jobId }).catch(() => {});
    }
  }

  async function dispose() {
    clearIdleTimer();
    activeJobVersion.clear();
    cancelledJobs.clear();
    if (await hasOffscreenDocument()) {
      await sendOffscreenMessage({ action: 'DISPOSE' }).catch(() => {});
      try {
        await chromeApi.offscreen.closeDocument();
      } catch {
        // already closed
      }
    }
    if (backendState !== 'unavailable') {
      backendState = 'uninitialized';
    }
  }

  function getState() {
    return {
      backend: backendState,
      webgpuFailedOnce,
      hasIdleTimer: idleTimer !== null
    };
  }

  return {
    ensureOffscreenDocument,
    init,
    detectSlice,
    cancelJob,
    dispose,
    getState
  };
}

export const defaultDetectorClient = createDetectorClient();
