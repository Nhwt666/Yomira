// Offscreen document bridge hosting the local OCR Web Worker (reason: WORKERS).
// Strictly validates sender, target, jobId, and imageVersion. Never touches API keys or external networks.

const OFFSCREEN_TARGET = 'comiclens-ocr-offscreen';
const DEFAULT_TIMEOUT_MS = 25_000;

let worker = null;
let reqSeq = 0;
const pending = new Map();
let serialChain = Promise.resolve();

function getOrCreateWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./ocr-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (event) => {
    const data = event.data || {};
    const entry = pending.get(data.requestId);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(data.requestId);
    entry.resolve(data);
  };
  worker.onerror = (err) => {
    const message = err?.message || 'OCR worker crashed';
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.resolve({ ok: false, requestId: id, code: 'WORKER_CRASHED', error: message });
    }
    try {
      worker.terminate();
    } catch {
      // ignore
    }
    worker = null;
  };
  return worker;
}

function sendToWorker(payload, transferables = [], timeoutMs = DEFAULT_TIMEOUT_MS) {
  const requestId = `ocr_${++reqSeq}_${Date.now()}`;
  const w = getOrCreateWorker();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      resolve({ ok: false, requestId, code: 'DETECTOR_TIMEOUT', error: 'Local OCR worker timed out' });
    }, timeoutMs);
    pending.set(requestId, { resolve, timer });
    w.postMessage({ ...payload, requestId }, transferables);
  });
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Strict sender & payload validator (zero trust on untrusted senders). */
function isValidSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  // Must come from the extension's own background service worker (no content script tab)
  if (sender.tab) return false;
  return true;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== OFFSCREEN_TARGET) return false;
  if (!isValidSender(sender)) {
    sendResponse({ ok: false, code: 'UNAUTHORIZED_SENDER' });
    return false;
  }

  // Strip any unexpected sensitive keys defensively
  if ('apiKey' in msg || 'token' in msg || 'authorization' in msg) {
    sendResponse({ ok: false, code: 'FORBIDDEN_CREDENTIALS_IN_OCR_MESSAGE' });
    return false;
  }

  if (msg.action === 'PING') {
    sendResponse({ ok: true, ready: true });
    return false;
  }

  if (msg.action === 'CANCEL') {
    if (worker && msg.jobId) {
      sendToWorker({ type: 'CANCEL', jobId: msg.jobId }, [], 3000)
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'DISPOSE') {
    const cleanup = async () => {
      if (worker) {
        await sendToWorker({ type: 'DISPOSE' }, [], 3000).catch(() => {});
        try {
          worker.terminate();
        } catch {
          // ignore
        }
        worker = null;
      }
      sendResponse({ ok: true });
    };
    cleanup();
    return true;
  }

  // Serialize INIT and DETECT so at most one local inference runs in GPU/RAM at a time
  const runSerialized = async () => {
    if (msg.action === 'INIT') {
      return sendToWorker(
        { type: 'INIT', preferWebGpu: msg.preferWebGpu !== false },
        [],
        msg.timeoutMs || DEFAULT_TIMEOUT_MS
      );
    }

    if (msg.action === 'DETECT') {
      if (!msg.jobId || !msg.imageVersion || !msg.sliceId) {
        return { ok: false, code: 'INVALID_DETECT_REQUEST' };
      }
      if (typeof msg.jpegBase64 !== 'string' || !msg.jpegBase64) {
        return { ok: false, code: 'MISSING_IMAGE_DATA' };
      }
      const jpegBytes = base64ToUint8Array(msg.jpegBase64);
      const buffer = jpegBytes.buffer;
      return sendToWorker(
        {
          type: 'DETECT',
          jobId: msg.jobId,
          imageVersion: msg.imageVersion,
          sliceId: msg.sliceId,
          jpegBytes: buffer,
          options: msg.options || {}
        },
        [buffer],
        msg.timeoutMs || DEFAULT_TIMEOUT_MS
      );
    }

    return { ok: false, code: 'UNKNOWN_ACTION' };
  };

  serialChain = serialChain.then(runSerialized, runSerialized);
  serialChain.then((res) => sendResponse(res));
  return true;
});
