import {
  DEFAULT_MAX_WIDTH,
  DEFAULT_JPEG_QUALITY,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_JPEG_BYTES,
  validateImageLimits,
  computeRowEnergies,
  planSlices
} from '../core/slicer.js';
import { analyzeBubbleBackground } from '../core/bubble-style.js';
import { refineBubblesWithPixels, refineSingleBubbleBox } from '../core/box-refiner.js';
import { sha256Hex, stableStringify } from '../core/context-memory.js';
import { createSliceTransform } from '../core/pipeline-contract.js';
import { computeDetectorDimensions, PPOCR_DET_CONFIG } from '../ocr/ppocr-postprocess.js';

export function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

async function blobToBase64AndBytes(blob) {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  return { bytes, base64: uint8ArrayToBase64(bytes) };
}

/**
 * Fetches an HTTP(S) image strictly within granted origin permissions:
 * - Default credentials: 'omit' (never sends cookies).
 * - Never forges Referer, never retries 403.
 * - Rejects out-of-scope cross-origin redirects.
 * - Verifies image/* MIME and enforces 20 MiB download cap.
 */
export async function fetchAuthorizedImageBytes(imageUrl, { signal = null } = {}) {
  if (signal?.aborted) {
    return { ok: false, code: 'JOB_ABORTED', aborted: true, cause: signal.reason, message: 'Đã hủy tải ảnh.' };
  }
  let parsed;
  try {
    parsed = new URL(imageUrl);
  } catch {
    return { ok: false, code: 'INVALID_IMAGE_URL', message: 'URL ảnh không hợp lệ.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, code: 'UNSUPPORTED_IMAGE_PROTOCOL', message: 'Chỉ hỗ trợ URL ảnh HTTP(S).' };
  }

  const originPattern = `${parsed.origin}/*`;
  const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
  if (!hasPerm) {
    return {
      ok: false,
      code: 'ORIGIN_PERMISSION_REQUIRED',
      origin: parsed.origin,
      originPattern,
      message: `Chưa cấp quyền đọc ảnh từ nguồn ${parsed.origin}. Hãy cấp quyền nguồn ảnh này hoặc dùng chế độ chụp vùng nhìn thấy.`
    };
  }

  let res;
  try {
    res = await fetch(imageUrl, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      signal: signal || undefined
    });
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, code: 'JOB_ABORTED', aborted: true, cause: signal.reason || err, message: 'Đã hủy tải ảnh.' };
    }
    return {
      ok: false,
      code: 'IMAGE_FETCH_FAILED',
      origin: parsed.origin,
      message: `Không tải được ảnh từ ${parsed.origin}: ${err.message}`
    };
  }

  // Handle redirect strictly: reject any redirect to an unauthorized origin
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (!loc) {
      return { ok: false, code: 'REDIRECT_BLOCKED', message: 'Từ chối chuyển hướng không rõ đích.' };
    }
    let nextUrl;
    try {
      nextUrl = new URL(loc, imageUrl);
    } catch {
      return { ok: false, code: 'REDIRECT_BLOCKED', message: 'Từ chối URL chuyển hướng không hợp lệ.' };
    }
    if (nextUrl.origin !== parsed.origin) {
      return {
        ok: false,
        code: 'CROSS_ORIGIN_REDIRECT_BLOCKED',
        origin: nextUrl.origin,
        message: `Từ chối chuyển hướng sang nguồn ngoài phạm vi (${nextUrl.origin}).`
      };
    }
    try {
      res = await fetch(nextUrl.href, {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        signal: signal || undefined
      });
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, code: 'JOB_ABORTED', aborted: true, cause: signal.reason || err, message: 'Đã hủy tải ảnh.' };
      }
      return {
        ok: false,
        code: 'IMAGE_FETCH_FAILED',
        origin: nextUrl.origin,
        message: `Không tải được ảnh sau chuyển hướng: ${err.message}`
      };
    }
  }

  if (res.status === 403 || res.status === 401) {
    return {
      ok: false,
      code: 'HTTP_403',
      status: res.status,
      origin: parsed.origin,
      message: `Nguồn ảnh ${parsed.origin} từ chối truy cập (${res.status}). Hãy dùng chế độ chụp vùng nhìn thấy thủ công (extension không tự giả mạo Referer hay gửi cookie).`
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      code: 'HTTP_ERROR',
      status: res.status,
      message: `Không tải được ảnh (HTTP ${res.status}).`
    };
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/')) {
    return {
      ok: false,
      code: 'INVALID_MIME',
      message: `Phản hồi không phải định dạng ảnh (${contentType || 'unknown'}).`
    };
  }

  const contentLength = Number(res.headers.get('content-length') || 0);
  if (contentLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE_BYTES',
      message: `Ảnh quá lớn (> 20 MiB).`
    };
  }

  // Stream response to enforce hard 20 MiB cap even without Content-Length header
  const reader = res.body?.getReader();
  if (!reader) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_BYTES) {
      return { ok: false, code: 'IMAGE_TOO_LARGE_BYTES', message: 'Ảnh vượt quá 20 MiB.' };
    }
    return { ok: true, bytes: new Uint8Array(buf), mimeType: contentType.split(';')[0] };
  }

  const chunks = [];
  let total = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: 'JOB_ABORTED', aborted: true, cause: signal.reason, message: 'Đã hủy tải ảnh.' };
      }
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel();
        return { ok: false, code: 'IMAGE_TOO_LARGE_BYTES', message: 'Ảnh vượt quá giới hạn 20 MiB.' };
      }
      chunks.push(value);
    }
  } catch (err) {
    if (signal?.aborted) {
      return { ok: false, code: 'JOB_ABORTED', aborted: true, cause: signal.reason || err, message: 'Đã hủy tải ảnh.' };
    }
    return { ok: false, code: 'IMAGE_FETCH_FAILED', origin: parsed.origin, message: `Lỗi đọc luồng ảnh: ${err.message}` };
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, bytes: combined, mimeType: contentType.split(';')[0] };
}

/**
 * Decodes image bytes into an ImageBitmap with strict pixel limit enforcement (32M pixels),
 * computes whitespace row energies for long strips, and generates ordered slice metadata + encoder.
 */
export async function prepareImageForTranslation({
  imageBytes,
  mimeType = 'image/jpeg',
  maxWidth = DEFAULT_MAX_WIDTH,
  jpegQuality = DEFAULT_JPEG_QUALITY
}) {
  const blob = new Blob([imageBytes], { type: mimeType });
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch (err) {
    return {
      ok: false,
      code: 'DECODE_FAILED',
      message: `Không giải mã được ảnh: ${err.message}`
    };
  }

  const origWidth = bitmap.width;
  const origHeight = bitmap.height;
  const limitCheck = validateImageLimits({
    width: origWidth,
    height: origHeight,
    byteLength: imageBytes.byteLength
  });
  if (!limitCheck.ok) {
    bitmap.close();
    return limitCheck;
  }

  const imageHash = await sha256Hex(imageBytes);

  // Compute low-cost row energies when potentially long strip so cuts snap to whitespace gaps
  let rowEnergies = null;
  const prelimScale = origWidth > maxWidth ? maxWidth / origWidth : 1;
  const prelimScaledW = Math.max(1, Math.round(origWidth * prelimScale));
  const prelimScaledH = Math.max(1, Math.round(origHeight * prelimScale));

  if (prelimScaledH > 2200 || prelimScaledH / prelimScaledW > 2.2) {
    const probeW = Math.min(240, prelimScaledW);
    const probeCanvas = new OffscreenCanvas(probeW, prelimScaledH);
    const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
    probeCtx.drawImage(bitmap, 0, 0, origWidth, origHeight, 0, 0, probeW, prelimScaledH);
    const imgData = probeCtx.getImageData(0, 0, probeW, prelimScaledH);
    rowEnergies = computeRowEnergies(imgData.data, probeW, prelimScaledH);
  }

  const plan = planSlices({
    origWidth,
    origHeight,
    maxWidth,
    rowEnergies
  });

  // Helper that encodes a single slice on demand (never holds all slices' Base64 simultaneously)
  const encodeSlice = async (slice) => {
    const canvas = new OffscreenCanvas(slice.scaledWidth, slice.sliceHeight);
    const ctx = canvas.getContext('2d');
    const srcY = slice.offsetY / slice.scale;
    const srcH = slice.sliceHeight / slice.scale;
    ctx.drawImage(
      bitmap,
      0,
      srcY,
      origWidth,
      srcH,
      0,
      0,
      slice.scaledWidth,
      slice.sliceHeight
    );
    const sliceBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
    const { base64, bytes } = await blobToBase64AndBytes(sliceBlob);
    return { base64, byteLength: bytes.byteLength };
  };

  // Helper that encodes a cropped retry region (orig pixel coordinates) for Balanced mode
  const encodeCropRegion = async (origBoxPx) => {
    const [y1, x1, y2, x2] = origBoxPx;
    const cropW = Math.max(16, Math.round(x2 - x1));
    const cropH = Math.max(16, Math.round(y2 - y1));
    const scale = cropW > maxWidth ? maxWidth / cropW : 1;
    const outW = Math.max(16, Math.round(cropW * scale));
    const outH = Math.max(16, Math.round(cropH * scale));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, x1, y1, cropW, cropH, 0, 0, outW, outH);
    const cropBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
    const { base64 } = await blobToBase64AndBytes(cropBlob);
    return { base64, cropW, cropH, origBoxPx: [y1, x1, y2, x2] };
  };

  // Clean background color & uniformity sampler using decoded pixels (never persisted)
  const sampleBubblesBackground = (bubbles, { enableEnhancedMask = true } = {}) => {
    if (!bubbles || bubbles.length === 0) return [];
    const sampleScale = Math.min(1, 1024 / Math.max(origWidth, 1));
    const sampleW = Math.max(1, Math.round(origWidth * sampleScale));
    const sampleH = Math.max(1, Math.round(origHeight * sampleScale));

    // For ultra-tall webtoons, sample per-bubble band instead of allocating a massive single RGBA buffer
    const maxSingleCanvasPixels = 4_000_000;
    if (sampleW * sampleH <= maxSingleCanvasPixels) {
      const canvas = new OffscreenCanvas(sampleW, sampleH);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, 0, origWidth, origHeight, 0, 0, sampleW, sampleH);
      const rgba = ctx.getImageData(0, 0, sampleW, sampleH).data;
      const refinedBubbles = refineBubblesWithPixels({
        bubbles,
        rgba,
        imgWidth: sampleW,
        imgHeight: sampleH
      });
      return refinedBubbles.map((b) => ({
        ...b,
        style: analyzeBubbleBackground({
          rgba,
          imgWidth: sampleW,
          imgHeight: sampleH,
          bubbleBox: b.bubble_box,
          textBox: b.text_box,
          type: b.type,
          forceCallout: b.forceCallout,
          enableEnhancedMask
        })
      }));
    }

    // Band-by-band sampling for very tall Webtoons to keep memory tiny
    return bubbles.map((b) => {
      const refBox = b.bubble_box || b.text_box;
      if (!refBox || b.type === 'sfx' || b.forceCallout) {
        return {
          ...b,
          style: analyzeBubbleBackground({
            rgba: null,
            imgWidth: 0,
            imgHeight: 0,
            bubbleBox: b.bubble_box,
            textBox: b.text_box,
            type: b.type,
            forceCallout: b.forceCallout,
            enableEnhancedMask
          })
        };
      }
      const y1 = Math.max(0, Math.floor((refBox[0] / 1000) * origHeight) - Math.round(origWidth * 0.2));
      const y2 = Math.min(origHeight, Math.ceil((refBox[2] / 1000) * origHeight) + Math.round(origWidth * 0.2));
      const bandH = Math.max(16, y2 - y1);
      const scale = Math.min(1, 900 / origWidth);
      const outW = Math.max(16, Math.round(origWidth * scale));
      const outH = Math.max(16, Math.round(bandH * scale));
      const canvas = new OffscreenCanvas(outW, outH);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bitmap, 0, y1, origWidth, bandH, 0, 0, outW, outH);
      const rgba = ctx.getImageData(0, 0, outW, outH).data;

      const remapY = (yNorm) => {
        const yPx = (yNorm / 1000) * origHeight;
        return Math.max(0, Math.min(1000, ((yPx - y1) / bandH) * 1000));
      };
      const localBubble = b.bubble_box
        ? [remapY(b.bubble_box[0]), b.bubble_box[1], remapY(b.bubble_box[2]), b.bubble_box[3]]
        : null;
      const localText = [remapY(b.text_box[0]), b.text_box[1], remapY(b.text_box[2]), b.text_box[3]];

      const refinedLocal = refineSingleBubbleBox({
        rgba,
        imgWidth: outW,
        imgHeight: outH,
        bubble: { ...b, bubble_box: localBubble, text_box: localText }
      }).bubble;

      const localStyle = analyzeBubbleBackground({
        rgba,
        imgWidth: outW,
        imgHeight: outH,
        bubbleBox: refinedLocal.bubble_box,
        textBox: refinedLocal.text_box,
        type: refinedLocal.type,
        forceCallout: refinedLocal.forceCallout,
        enableEnhancedMask
      });

      const unmapY = (localNormY) => {
        const yPx = y1 + (localNormY / 1000) * bandH;
        return Math.max(0, Math.min(1000, Math.round((yPx / origHeight) * 10000) / 10));
      };

      const unmapBox = (box) =>
        box ? [unmapY(box[0]), box[1], unmapY(box[2]), box[3]] : null;

      return {
        ...b,
        bubble_box: refinedLocal.bubble_box ? unmapBox(refinedLocal.bubble_box) : b.bubble_box,
        text_box: refinedLocal.text_box ? unmapBox(refinedLocal.text_box) : b.text_box,
        boxRefined: Boolean(refinedLocal.boxRefined),
        style: {
          ...localStyle,
          safeTextBox: localStyle.safeTextBox ? unmapBox(localStyle.safeTextBox) : b.text_box,
          maskBox: localStyle.maskBox ? unmapBox(localStyle.maskBox) : b.text_box
        }
      };
    });
  };

  // Helper that encodes a single slice for the local ONNX detector and returns its exact SliceTransform
  const prepareDetectorSlice = async (
    slice,
    {
      resizeLong = PPOCR_DET_CONFIG.resizeLong,
      stride = PPOCR_DET_CONFIG.stride,
      captureRegion = null
    } = {}
  ) => {
    const transform = createDetectorSliceTransform({
      imageHash,
      slice,
      resizeLong,
      stride,
      captureRegion
    });
    const canvas = new OffscreenCanvas(transform.scaledWidth, transform.scaledHeight);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(
      bitmap,
      transform.cropX,
      transform.cropY,
      transform.cropWidth,
      transform.cropHeight,
      0,
      0,
      transform.scaledWidth,
      transform.scaledHeight
    );
    const sliceBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
    const { base64, bytes } = await blobToBase64AndBytes(sliceBlob);
    return { base64, byteLength: bytes.byteLength, transform };
  };

  // Lightweight local crop RGBA sampler for pre-repair texture/screentone filtering (BUG-09)
  const sampleRegionRgba = (origBoxPx, padPx = 16) => {
    if (!Array.isArray(origBoxPx) || origBoxPx.length !== 4) return null;
    const pad = Math.max(0, Math.round(padPx));
    const sx1 = Math.max(0, Math.floor(origBoxPx[1] - pad));
    const sy1 = Math.max(0, Math.floor(origBoxPx[0] - pad));
    const sx2 = Math.min(origWidth, Math.ceil(origBoxPx[3] + pad));
    const sy2 = Math.min(origHeight, Math.ceil(origBoxPx[2] + pad));
    const sw = sx2 - sx1;
    const sh = sy2 - sy1;
    if (sw < 8 || sh < 8) return null;
    const maxDim = 320;
    const scale = Math.max(sw, sh) > maxDim ? maxDim / Math.max(sw, sh) : 1;
    const outW = Math.max(8, Math.round(sw * scale));
    const outH = Math.max(8, Math.round(sh * scale));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, sx1, sy1, sw, sh, 0, 0, outW, outH);
    const rgba = ctx.getImageData(0, 0, outW, outH).data;
    const localBoxPx = [
      (origBoxPx[0] - sy1) * scale,
      (origBoxPx[1] - sx1) * scale,
      (origBoxPx[2] - sy1) * scale,
      (origBoxPx[3] - sx1) * scale
    ];
    return { rgba, width: outW, height: outH, localBoxPx };
  };

  return {
    ok: true,
    imageHash,
    origWidth,
    origHeight,
    plan,
    encodeSlice,
    encodeCropRegion,
    prepareDetectorSlice,
    sampleBubblesBackground,
    sampleRegionRgba,
    dispose: () => {
      try {
        bitmap.close();
      } catch {
        // already closed
      }
    }
  };
}

/**
 * Computes an explicit SliceTransform for PP-OCRv5 detector preprocessing on a planned slice.
 * Never infers coordinates from default slice heights; records exact crop, scale, and stride-32 padding.
 */
export function createDetectorSliceTransform({
  imageHash = '',
  slice,
  resizeLong = PPOCR_DET_CONFIG.resizeLong,
  stride = PPOCR_DET_CONFIG.stride,
  captureRegion = null,
  actualDims = null
}) {
  const safeScale = slice.scale || 1;
  const origWidth = slice.origWidth;
  const origHeight = slice.origHeight;
  const cropX = 0;
  const cropY = slice.offsetY / safeScale;
  const cropWidth = origWidth;
  const cropHeight = Math.min(origHeight - cropY, slice.sliceHeight / safeScale);
  const dims =
    actualDims && actualDims.scaledWidth > 0 && actualDims.scaledHeight > 0
      ? actualDims
      : computeDetectorDimensions(cropWidth, cropHeight, { resizeLong, stride });

  return createSliceTransform({
    imageHash,
    sliceId: slice.sliceId || `s${slice.index ?? 0}`,
    sliceIndex: slice.index ?? 0,
    origWidth,
    origHeight,
    cropX,
    cropY,
    cropWidth,
    cropHeight,
    scaledWidth: dims.scaledWidth,
    scaledHeight: dims.scaledHeight,
    padLeft: dims.padLeft,
    padTop: dims.padTop,
    padRight: dims.padRight,
    padBottom: dims.padBottom,
    captureRegion
  });
}

function findOwningSliceIndexForBubble(bubble, slices, origHeight) {
  if (!Array.isArray(slices) || slices.length === 0) return -1;
  const refBox = bubble.text_box || bubble.bubble_box;
  if (!refBox) return -1;
  const by1 = (refBox[0] / 1000) * origHeight;
  const by2 = (refBox[2] / 1000) * origHeight;

  let bestIdx = -1;
  let bestScore = -Infinity;

  for (let i = 0; i < slices.length; i++) {
    const s = slices[i];
    if (!s || (!s.base64 && !s.rgba)) continue;
    const scale = s.scale || 1;
    const sTop = s.offsetY / scale;
    const sBot = (s.offsetY + s.sliceHeight) / scale;
    const inter = Math.max(0, Math.min(by2, sBot) - Math.max(by1, sTop));
    const bh = Math.max(1, by2 - by1);
    const coverage = inter / bh;
    if (coverage < 0.85) continue;

    // Prefer slice where bubble is furthest from top/bottom seam edges
    const topClear = i === 0 ? Infinity : Math.max(0, by1 - sTop);
    const botClear = i === slices.length - 1 ? Infinity : Math.max(0, sBot - by2);
    const clearance = Math.min(topClear, botClear);
    const preferredBonus = bubble.sliceIndex === (s.index ?? i) ? 10 : 0;
    const score = coverage * 1000 + Math.min(clearance, 500) + preferredBonus;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

async function defaultDecodeSliceToRgba(descriptor) {
  if (descriptor.rgba && descriptor.rgbaWidth > 0 && descriptor.rgbaHeight > 0) {
    return {
      rgba: descriptor.rgba,
      width: descriptor.rgbaWidth,
      height: descriptor.rgbaHeight,
      dispose: () => {}
    };
  }
  const bytes = base64ToUint8Array(descriptor.base64);
  const blob = new Blob([bytes], { type: 'image/jpeg' });
  const bitmap = await createImageBitmap(blob);
  try {
    const sampleScale = Math.min(1, 1024 / Math.max(bitmap.width, 1));
    const outW = Math.max(1, Math.round(bitmap.width * sampleScale));
    const outH = Math.max(1, Math.round(bitmap.height * sampleScale));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, outW, outH);
    const rgba = ctx.getImageData(0, 0, outW, outH).data;
    return { rgba, width: outW, height: outH, dispose: () => {} };
  } finally {
    try {
      bitmap.close();
    } catch {
      // already closed
    }
  }
}

/**
 * Samples local pixels around `origBoxPx` from a pre-sliced Webtoon strip by decoding ONLY intersecting slice(s)
 * one at a time and releasing bitmaps immediately, enabling BUG-09 texture filtering on preSliced strips (BUG-13).
 */
export async function samplePreSlicedRegionRgba({
  origBoxPx,
  padPx = 16,
  preSlicedDescriptors,
  origWidth,
  origHeight,
  decodeSliceRgba = defaultDecodeSliceToRgba
}) {
  if (!Array.isArray(origBoxPx) || origBoxPx.length !== 4) return null;
  if (!Array.isArray(preSlicedDescriptors) || preSlicedDescriptors.length === 0) return null;

  const safeOrigW = Math.max(1, Number(origWidth) || preSlicedDescriptors[0].origWidth || 1);
  const safeOrigH = Math.max(1, Number(origHeight) || preSlicedDescriptors[0].origHeight || 1);
  const pad = Math.max(0, Math.round(padPx));

  const sx1 = Math.max(0, Math.floor(origBoxPx[1] - pad));
  const sy1 = Math.max(0, Math.floor(origBoxPx[0] - pad));
  const sx2 = Math.min(safeOrigW, Math.ceil(origBoxPx[3] + pad));
  const sy2 = Math.min(safeOrigH, Math.ceil(origBoxPx[2] + pad));
  const sw = sx2 - sx1;
  const sh = sy2 - sy1;
  if (sw < 8 || sh < 8) return null;

  const maxDim = 320;
  const outScale = Math.max(sw, sh) > maxDim ? maxDim / Math.max(sw, sh) : 1;
  const outW = Math.max(8, Math.round(sw * outScale));
  const outH = Math.max(8, Math.round(sh * outScale));
  const outRgba = new Uint8ClampedArray(outW * outH * 4);
  const filled = new Uint8Array(outW * outH);

  // Rank intersecting slices by overlap coverage (single covering slice comes first!)
  const intersecting = [];
  for (const desc of preSlicedDescriptors) {
    if (!desc || (!desc.base64 && !desc.rgba)) continue;
    const sc = desc.scale || 1;
    const top = desc.offsetY / sc;
    const bot = (desc.offsetY + desc.sliceHeight) / sc;
    const ov = Math.min(sy2, bot) - Math.max(sy1, top);
    if (ov > 0) intersecting.push({ desc, top, bot, ov });
  }
  intersecting.sort((a, b) => b.ov - a.ov);
  if (intersecting.length === 0) return null;

  let filledCount = 0;
  const totalPixels = outW * outH;

  for (const item of intersecting) {
    if (filledCount >= totalPixels) break;
    const { desc, top, bot } = item;
    let decoded = null;
    try {
      decoded = await decodeSliceRgba(desc);
      if (!decoded || !decoded.rgba || !decoded.width || !decoded.height) continue;
      const sliceSpanOrigY = Math.max(1, bot - top);

      for (let oy = 0; oy < outH; oy++) {
        const origY = sy1 + (oy + 0.5) / outScale;
        if (origY < top || origY >= bot) continue;
        const srcY = Math.max(
          0,
          Math.min(decoded.height - 1, Math.floor(((origY - top) / sliceSpanOrigY) * decoded.height))
        );

        for (let ox = 0; ox < outW; ox++) {
          const idx = oy * outW + ox;
          if (filled[idx]) continue;
          const origX = sx1 + (ox + 0.5) / outScale;
          const srcX = Math.max(
            0,
            Math.min(decoded.width - 1, Math.floor((origX / safeOrigW) * decoded.width))
          );
          const sOff = (srcY * decoded.width + srcX) * 4;
          const dOff = idx * 4;
          outRgba[dOff] = decoded.rgba[sOff];
          outRgba[dOff + 1] = decoded.rgba[sOff + 1];
          outRgba[dOff + 2] = decoded.rgba[sOff + 2];
          outRgba[dOff + 3] = decoded.rgba[sOff + 3];
          filled[idx] = 1;
          filledCount++;
        }
      }
    } finally {
      try {
        decoded?.dispose?.();
      } catch {
        // ignore
      }
    }
  }

  if (filledCount === 0) return null;
  const localBoxPx = [
    (origBoxPx[0] - sy1) * outScale,
    (origBoxPx[1] - sx1) * outScale,
    (origBoxPx[2] - sy1) * outScale,
    (origBoxPx[3] - sx1) * outScale
  ];
  return { rgba: outRgba, width: outW, height: outH, localBoxPx };
}

/**
 * Samples background & refines boxes for pre-sliced Webtoon strips by decoding ONE source slice at a time
 * and releasing its ImageBitmap immediately — eliminating blind PRESLICED_CALLOUT fallback without
 * reconstructing a giant full-strip canvas in RAM.
 */
export async function samplePreSlicedBubblesBackground({
  bubbles,
  preSlicedDescriptors,
  origWidth,
  origHeight,
  decodeSliceRgba = defaultDecodeSliceToRgba,
  enableEnhancedMask = true
}) {
  if (!Array.isArray(bubbles) || bubbles.length === 0) return [];
  if (!Array.isArray(preSlicedDescriptors) || preSlicedDescriptors.length === 0) {
    return bubbles.map((b) => ({
      ...b,
      style: analyzeBubbleBackground({
        rgba: null,
        imgWidth: 0,
        imgHeight: 0,
        bubbleBox: b.bubble_box,
        textBox: b.text_box,
        type: b.type,
        forceCallout: true,
        enableEnhancedMask
      })
    }));
  }

  const safeOrigH = Math.max(1, Number(origHeight) || preSlicedDescriptors[0].origHeight || 1);
  const results = new Array(bubbles.length);
  const bySlice = new Map(); // sliceArrayIdx -> array of bubble indices

  for (let i = 0; i < bubbles.length; i++) {
    const b = bubbles[i];
    if (b.type === 'sfx' || b.forceCallout) {
      results[i] = {
        ...b,
        style: analyzeBubbleBackground({
          rgba: null,
          imgWidth: 0,
          imgHeight: 0,
          bubbleBox: b.bubble_box,
          textBox: b.text_box,
          type: b.type,
          forceCallout: b.forceCallout,
          enableEnhancedMask
        })
      };
      continue;
    }

    const sliceIdx = findOwningSliceIndexForBubble(b, preSlicedDescriptors, safeOrigH);
    if (sliceIdx === -1) {
      // Bubble spans a seam with no single covering slice -> Callout for this bubble only
      results[i] = {
        ...b,
        style: analyzeBubbleBackground({
          rgba: null,
          imgWidth: 0,
          imgHeight: 0,
          bubbleBox: b.bubble_box,
          textBox: b.text_box,
          type: b.type,
          forceCallout: true,
          enableEnhancedMask
        })
      };
      continue;
    }

    if (!bySlice.has(sliceIdx)) bySlice.set(sliceIdx, []);
    bySlice.get(sliceIdx).push(i);
  }

  // Decode one source slice at a time, process its owned bubbles, and immediately release memory
  for (const [sliceIdx, bubbleIndices] of bySlice.entries()) {
    const desc = preSlicedDescriptors[sliceIdx];
    const scale = desc.scale || 1;
    const sliceTopOrig = desc.offsetY / scale;
    const sliceHeightOrig = Math.max(1, desc.sliceHeight / scale);

    let decoded = null;
    try {
      decoded = await decodeSliceRgba(desc);
    } catch {
      decoded = null;
    }

    try {
      if (!decoded || !decoded.rgba || !decoded.width || !decoded.height) {
        for (const bi of bubbleIndices) {
          const b = bubbles[bi];
          results[bi] = {
            ...b,
            style: analyzeBubbleBackground({
              rgba: null,
              imgWidth: 0,
              imgHeight: 0,
              bubbleBox: b.bubble_box,
              textBox: b.text_box,
              type: b.type,
              forceCallout: true,
              enableEnhancedMask
            })
          };
        }
        continue;
      }

      const remapY = (yNorm) => {
        const yPx = (yNorm / 1000) * safeOrigH;
        return Math.max(0, Math.min(1000, ((yPx - sliceTopOrig) / sliceHeightOrig) * 1000));
      };
      const unmapY = (localNormY) => {
        const yPx = sliceTopOrig + (localNormY / 1000) * sliceHeightOrig;
        return Math.max(0, Math.min(1000, Math.round((yPx / safeOrigH) * 10000) / 10));
      };
      const remapBox = (box) => (box ? [remapY(box[0]), box[1], remapY(box[2]), box[3]] : null);
      const unmapBox = (box) => (box ? [unmapY(box[0]), box[1], unmapY(box[2]), box[3]] : null);

      const localBubbles = bubbleIndices.map((bi) => {
        const b = bubbles[bi];
        return {
          ...b,
          bubble_box: remapBox(b.bubble_box),
          text_box: remapBox(b.text_box),
          detectedTextBoxNorm: remapBox(b.detectedTextBoxNorm)
        };
      });

      const refinedLocals = refineBubblesWithPixels({
        bubbles: localBubbles,
        rgba: decoded.rgba,
        imgWidth: decoded.width,
        imgHeight: decoded.height
      });

      for (let k = 0; k < bubbleIndices.length; k++) {
        const bi = bubbleIndices[k];
        const origB = bubbles[bi];
        const refLocal = refinedLocals[k];

        const localStyle = analyzeBubbleBackground({
          rgba: decoded.rgba,
          imgWidth: decoded.width,
          imgHeight: decoded.height,
          bubbleBox: refLocal.bubble_box,
          textBox: refLocal.text_box,
          type: refLocal.type,
          forceCallout: refLocal.forceCallout,
          enableEnhancedMask
        });

        results[bi] = {
          ...origB,
          bubble_box: refLocal.bubble_box ? unmapBox(refLocal.bubble_box) : origB.bubble_box,
          text_box: refLocal.text_box ? unmapBox(refLocal.text_box) : origB.text_box,
          boxRefined: Boolean(refLocal.boxRefined),
          forceCallout: refLocal.forceCallout,
          style: {
            ...localStyle,
            safeTextBox: localStyle.safeTextBox ? unmapBox(localStyle.safeTextBox) : origB.text_box,
            maskBox: localStyle.maskBox ? unmapBox(localStyle.maskBox) : origB.text_box
          }
        };
      }
    } finally {
      try {
        decoded?.dispose?.();
      } catch {
        // ignore
      }
    }
  }

  return results;
}

/**
 * Validates pre-sliced Base64 JPEG transfers sent sequentially from content script
 * (for blob/canvas images > 4 MiB) and computes deterministic combined hash.
 */
export async function computePreSlicedImageHash(sliceDescriptors) {
  return sha256Hex(
    stableStringify(
      sliceDescriptors.map((s) => ({
        index: s.index,
        offsetY: s.offsetY,
        sliceHeight: s.sliceHeight,
        scaledWidth: s.scaledWidth,
        scale: s.scale,
        origWidth: s.origWidth,
        origHeight: s.origHeight,
        sliceHash: s.sliceHash
      }))
    )
  );
}

export function validateIncomingBase64Size(base64Str) {
  if (typeof base64Str !== 'string' || !base64Str) {
    return { ok: false, message: 'Dữ liệu ảnh Base64 rỗng.' };
  }
  const approxBytes = Math.floor((base64Str.length * 3) / 4);
  if (approxBytes > MAX_MESSAGE_JPEG_BYTES) {
    return {
      ok: false,
      message: 'Mỗi message ảnh vượt quá giới hạn 4 MiB trước mã hóa Base64.'
    };
  }
  return { ok: true, approxBytes };
}

/**
 * Crops a captureVisibleTab dataUrl locally to the requested comic viewport rect.
 * Uses actual bitmap/viewport pixel ratio so HiDPI/zoom scaling is exact.
 */
export async function cropCapturedViewport({
  dataUrl,
  viewportWidth,
  viewportHeight,
  cropRect // { left, top, width, height } in CSS viewport px
}) {
  if (
    !cropRect ||
    !Number.isFinite(cropRect.left) ||
    !Number.isFinite(cropRect.top) ||
    !Number.isFinite(cropRect.width) ||
    !Number.isFinite(cropRect.height) ||
    cropRect.width <= 0 ||
    cropRect.height <= 0
  ) {
    return { ok: false, code: 'INVALID_CROP_RECT', message: 'Vùng chụp không hợp lệ.' };
  }

  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);

  try {
    const ratioX = bitmap.width / Math.max(1, viewportWidth);
    const ratioY = bitmap.height / Math.max(1, viewportHeight);

    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(cropRect.left * ratioX)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(cropRect.top * ratioY)));
    const sw = Math.min(bitmap.width - sx, Math.round(cropRect.width * ratioX));
    const sh = Math.min(bitmap.height - sy, Math.round(cropRect.height * ratioY));

    if (sw < 16 || sh < 16) {
      return { ok: false, code: 'INVALID_CROP_RECT', message: 'Vùng chụp quá nhỏ hoặc nằm ngoài khung nhìn.' };
    }

    const outScale = sw > DEFAULT_MAX_WIDTH ? DEFAULT_MAX_WIDTH / sw : 1;
    const outW = Math.max(16, Math.round(sw * outScale));
    const outH = Math.max(16, Math.round(sh * outScale));

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);

    const croppedBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: DEFAULT_JPEG_QUALITY });
    const { bytes, base64 } = await blobToBase64AndBytes(croppedBlob);
    return {
      ok: true,
      bytes,
      base64,
      width: outW,
      height: outH
    };
  } finally {
    bitmap.close();
  }
}
