// Local MV3 Web Worker running vendored ONNX Runtime Web + PP-OCRv5_mobile_det.
// Strict MV3 rules: zero CDN imports, WebGPU primary with single fallback to single-threaded WASM CPU.

import * as ort from '../../assets/ocr/ort.webgpu.bundle.min.mjs';
import {
  PPOCR_DET_CONFIG,
  computeDetectorDimensions,
  rgbaToDetectorTensor,
  postprocessDbNetProbMap
} from './ppocr-postprocess.js';

const WASM_URL = new URL('../../assets/ocr/ort-wasm-simd-threaded.asyncify.wasm', import.meta.url).href;
const MODEL_URL = new URL('../../assets/ocr/ppocrv5_mobile_det.onnx', import.meta.url).href;

// Pin WASM binary via object form { wasm } so ort.webgpu.bundle.min.mjs uses its inlined JS glue
// without attempting to dynamically import an unvendored .mjs file. Single-threaded (no COOP/SAB needed).
ort.env.wasm.wasmPaths = { wasm: WASM_URL };
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;

let session = null;
let activeBackend = null; // 'webgpu' | 'wasm'
let modelBuffer = null;
let webgpuDisabled = false;
const cancelledJobs = new Set();

async function loadModelBuffer() {
  if (modelBuffer) return modelBuffer;
  const res = await fetch(MODEL_URL);
  if (!res.ok) {
    throw new Error(`Failed to load local ONNX model (${res.status})`);
  }
  modelBuffer = new Uint8Array(await res.arrayBuffer());
  return modelBuffer;
}

async function hasUsableWebGpu() {
  if (webgpuDisabled || typeof navigator === 'undefined' || !navigator.gpu) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function releaseSession() {
  if (session) {
    try {
      await session.release();
    } catch {
      // ignore already-released session
    }
    session = null;
  }
  activeBackend = null;
}

async function ensureSession({ preferWebGpu = true } = {}) {
  if (session && activeBackend) {
    return { session, backend: activeBackend };
  }

  const bytes = await loadModelBuffer();

  if (preferWebGpu && (await hasUsableWebGpu())) {
    try {
      session = await ort.InferenceSession.create(bytes, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all'
      });
      activeBackend = 'webgpu';
      return { session, backend: activeBackend };
    } catch {
      webgpuDisabled = true;
      await releaseSession();
    }
  }

  // Single fallback to WASM CPU single-thread
  session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all'
  });
  activeBackend = 'wasm';
  return { session, backend: activeBackend };
}

async function decodeToDetectorInput({ jpegBytes, rgba, width, height }) {
  if (rgba && width > 0 && height > 0) {
    const dims = computeDetectorDimensions(width, height);
    if (dims.scaledWidth === width && dims.scaledHeight === height) {
      return { rgba: new Uint8ClampedArray(rgba), dims };
    }
    const srcCanvas = new OffscreenCanvas(width, height);
    const srcCtx = srcCanvas.getContext('2d');
    srcCtx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const dstCanvas = new OffscreenCanvas(dims.scaledWidth, dims.scaledHeight);
    const dstCtx = dstCanvas.getContext('2d', { willReadFrequently: true });
    dstCtx.drawImage(srcCanvas, 0, 0, width, height, 0, 0, dims.scaledWidth, dims.scaledHeight);
    const imgData = dstCtx.getImageData(0, 0, dims.scaledWidth, dims.scaledHeight);
    return { rgba: imgData.data, dims };
  }

  const blob = new Blob([jpegBytes], { type: 'image/jpeg' });
  const bitmap = await createImageBitmap(blob);
  try {
    const dims = computeDetectorDimensions(bitmap.width, bitmap.height);
    const canvas = new OffscreenCanvas(dims.scaledWidth, dims.scaledHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, dims.scaledWidth, dims.scaledHeight);
    const imgData = ctx.getImageData(0, 0, dims.scaledWidth, dims.scaledHeight);
    return { rgba: imgData.data, dims };
  } finally {
    try {
      bitmap.close();
    } catch {
      // already closed
    }
  }
}

async function runInferenceOnce(tensorData, paddedWidth, paddedHeight, preferWebGpu) {
  const { session: activeSession, backend } = await ensureSession({ preferWebGpu });
  const inputName = activeSession.inputNames[0] || 'x';
  const outputName = activeSession.outputNames[0] || 'fetch_name_0';
  const inputTensor = new ort.Tensor('float32', tensorData, [1, 3, paddedHeight, paddedWidth]);
  let outputs = null;
  try {
    outputs = await activeSession.run({ [inputName]: inputTensor });
    const outTensor = outputs[outputName] || Object.values(outputs)[0];
    if (!outTensor) {
      throw new Error('Empty ONNX output tensor');
    }
    const probMap = new Float32Array(outTensor.data);
    const outDims = outTensor.dims || [1, 1, paddedHeight, paddedWidth];
    const outH = outDims[outDims.length - 2] || paddedHeight;
    const outW = outDims[outDims.length - 1] || paddedWidth;
    return { probMap, outW, outH, backend };
  } finally {
    try {
      inputTensor.dispose?.();
    } catch {
      // ignore
    }
    if (outputs) {
      for (const t of Object.values(outputs)) {
        try {
          t?.dispose?.();
        } catch {
          // ignore
        }
      }
    }
  }
}

async function handleDetect(msg) {
  const { requestId, jobId, imageVersion, sliceId, jpegBytes, rgba, width, height, options = {} } = msg;
  if (cancelledJobs.has(jobId)) {
    return { ok: false, requestId, jobId, imageVersion, sliceId, code: 'JOB_CANCELLED' };
  }

  const startedAt = performance.now();
  const { rgba: scaledRgba, dims } = await decodeToDetectorInput({ jpegBytes, rgba, width, height });
  if (cancelledJobs.has(jobId)) {
    return { ok: false, requestId, jobId, imageVersion, sliceId, code: 'JOB_CANCELLED' };
  }

  const tensorData = rgbaToDetectorTensor(
    scaledRgba,
    dims.scaledWidth,
    dims.scaledHeight,
    dims.paddedWidth,
    dims.paddedHeight
  );

  let runResult;
  try {
    runResult = await runInferenceOnce(tensorData, dims.paddedWidth, dims.paddedHeight, !webgpuDisabled);
  } catch (err) {
    // Single fallback from WebGPU to single-threaded WASM CPU on runtime/device-lost/OOM error
    if (activeBackend === 'webgpu') {
      webgpuDisabled = true;
      await releaseSession();
      runResult = await runInferenceOnce(tensorData, dims.paddedWidth, dims.paddedHeight, false);
    } else {
      throw err;
    }
  }

  if (cancelledJobs.has(jobId)) {
    return { ok: false, requestId, jobId, imageVersion, sliceId, code: 'JOB_CANCELLED' };
  }

  const detections = postprocessDbNetProbMap(runResult.probMap, runResult.outW, runResult.outH, {
    thresh: options.thresh ?? PPOCR_DET_CONFIG.thresh,
    boxThresh: options.boxThresh ?? PPOCR_DET_CONFIG.boxThresh,
    unclipRatio: options.unclipRatio ?? PPOCR_DET_CONFIG.unclipRatio,
    maxCandidates: options.maxCandidates ?? PPOCR_DET_CONFIG.maxCandidates
  });

  return {
    ok: true,
    requestId,
    jobId,
    imageVersion,
    sliceId,
    backend: runResult.backend,
    dims,
    detections,
    latencyMs: Math.round(performance.now() - startedAt)
  };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const { type, requestId, jobId } = msg;

  try {
    if (type === 'INIT') {
      const { backend } = await ensureSession({ preferWebGpu: msg.preferWebGpu !== false });
      self.postMessage({ ok: true, type: 'INIT_RESULT', requestId, backend });
      return;
    }

    if (type === 'CANCEL') {
      if (jobId) cancelledJobs.add(jobId);
      self.postMessage({ ok: true, type: 'CANCEL_RESULT', requestId, jobId });
      return;
    }

    if (type === 'DISPOSE') {
      cancelledJobs.clear();
      await releaseSession();
      modelBuffer = null;
      self.postMessage({ ok: true, type: 'DISPOSE_RESULT', requestId });
      return;
    }

    if (type === 'DETECT') {
      const result = await handleDetect(msg);
      self.postMessage({ ...result, type: 'DETECT_RESULT' });
      return;
    }

    self.postMessage({ ok: false, requestId, code: 'UNKNOWN_COMMAND' });
  } catch (err) {
    self.postMessage({
      ok: false,
      type: `${type || 'ERROR'}_RESULT`,
      requestId,
      jobId,
      code: 'WORKER_INFERENCE_ERROR',
      error: err?.message || String(err)
    });
  }
};
