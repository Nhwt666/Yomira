// Shared internal contract & exact two-way coordinate transforms for ComicLens AI
// Hybrid OCR, Timeline Context Memory, Auto Missing-Text Recovery, and Stable Rendering.
// Spec: docs/ocr-context-rendering-plan.md §3.

export const PIPELINE_CONTRACT_VERSION = '2.0.0';

/** Rollback / safety feature flags (can be toggled independently without breaking core pipeline). */
export const DEFAULT_PIPELINE_FLAGS = Object.freeze({
  enableLocalDetector: true,
  enableMissingTextRecovery: true,
  enableEnhancedMask: true,
  enableTimelineMemory: true
});

export function resolvePipelineFlags(settings = {}) {
  const f = settings?.pipelineFlags || {};
  return {
    enableLocalDetector: f.enableLocalDetector !== false,
    enableMissingTextRecovery: f.enableMissingTextRecovery !== false,
    enableEnhancedMask: f.enableEnhancedMask !== false,
    enableTimelineMemory: f.enableTimelineMemory !== false
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Builds an explicit SliceTransform describing the exact crop, offset, scale and padding
 * between detector/slice pixel space, original full-image pixel space, and 0..1000 normalized boxes.
 * Never infers coordinates from default slice heights.
 */
export function createSliceTransform({
  imageHash = '',
  sliceId = 's0',
  sliceIndex = 0,
  origWidth,
  origHeight,
  cropX = 0,
  cropY = 0,
  cropWidth = origWidth,
  cropHeight = origHeight,
  scaledWidth = cropWidth,
  scaledHeight = cropHeight,
  padLeft = 0,
  padTop = 0,
  padRight = 0,
  padBottom = 0,
  captureRegion = null
}) {
  const safeOrigW = Math.max(1, Number(origWidth) || 1);
  const safeOrigH = Math.max(1, Number(origHeight) || 1);
  const safeCropW = Math.max(1, Number(cropWidth) || safeOrigW);
  const safeCropH = Math.max(1, Number(cropHeight) || safeOrigH);
  const safeScaledW = Math.max(1, Number(scaledWidth) || safeCropW);
  const safeScaledH = Math.max(1, Number(scaledHeight) || safeCropH);

  return {
    imageHash: String(imageHash || ''),
    sliceId: String(sliceId || `s${sliceIndex}`),
    sliceIndex: Number(sliceIndex) || 0,
    origWidth: safeOrigW,
    origHeight: safeOrigH,
    cropX: Number(cropX) || 0,
    cropY: Number(cropY) || 0,
    cropWidth: safeCropW,
    cropHeight: safeCropH,
    scaledWidth: safeScaledW,
    scaledHeight: safeScaledH,
    scaleX: safeScaledW / safeCropW,
    scaleY: safeScaledH / safeCropH,
    padLeft: Number(padLeft) || 0,
    padTop: Number(padTop) || 0,
    padRight: Number(padRight) || 0,
    padBottom: Number(padBottom) || 0,
    paddedWidth: safeScaledW + (Number(padLeft) || 0) + (Number(padRight) || 0),
    paddedHeight: safeScaledH + (Number(padTop) || 0) + (Number(padBottom) || 0),
    captureRegion: captureRegion || null
  };
}

/**
 * Converts a point (x, y) in detector padded-tensor pixel space -> original full-image pixel space.
 * Inverts padding first, then scale, then adds slice crop offset (<= 1px round-trip error).
 */
export function detectorPointToOrigPx(x, y, transform) {
  const unpadX = clamp(x - transform.padLeft, 0, transform.scaledWidth);
  const unpadY = clamp(y - transform.padTop, 0, transform.scaledHeight);
  return [
    clamp(transform.cropX + unpadX / transform.scaleX, 0, transform.origWidth),
    clamp(transform.cropY + unpadY / transform.scaleY, 0, transform.origHeight)
  ];
}

/** Inverse of detectorPointToOrigPx: original full-image pixel space -> detector padded-tensor pixel space. */
export function origPxToDetectorPoint(x, y, transform) {
  const localX = clamp(x - transform.cropX, 0, transform.cropWidth);
  const localY = clamp(y - transform.cropY, 0, transform.cropHeight);
  return [
    transform.padLeft + localX * transform.scaleX,
    transform.padTop + localY * transform.scaleY
  ];
}

/** Converts a detector pixel box [y1, x1, y2, x2] -> original image pixel box [y1, x1, y2, x2]. */
export function detectorBoxToOrigPx(box, transform) {
  const [x1, y1] = detectorPointToOrigPx(box[1], box[0], transform);
  const [x2, y2] = detectorPointToOrigPx(box[3], box[2], transform);
  return [y1, x1, y2, x2];
}

/** Converts a Vision 0..1000 slice box [y1, x1, y2, x2] -> original image pixel box [y1, x1, y2, x2]. */
export function sliceNormBoxToOrigPx(normBox, transform) {
  const y1 = transform.cropY + (clamp(normBox[0], 0, 1000) / 1000) * transform.cropHeight;
  const x1 = transform.cropX + (clamp(normBox[1], 0, 1000) / 1000) * transform.cropWidth;
  const y2 = transform.cropY + (clamp(normBox[2], 0, 1000) / 1000) * transform.cropHeight;
  const x2 = transform.cropX + (clamp(normBox[3], 0, 1000) / 1000) * transform.cropWidth;
  return [
    clamp(y1, 0, transform.origHeight),
    clamp(x1, 0, transform.origWidth),
    clamp(y2, 0, transform.origHeight),
    clamp(x2, 0, transform.origWidth)
  ];
}

/** Converts an original full-image pixel box [y1, x1, y2, x2] -> 0..1000 normalized full-image box. */
export function origPxBoxToFullNorm(pxBox, origWidth, origHeight) {
  const y1 = clamp(Math.round((pxBox[0] / origHeight) * 1000), 0, 1000);
  const x1 = clamp(Math.round((pxBox[1] / origWidth) * 1000), 0, 1000);
  const y2 = clamp(Math.round((pxBox[2] / origHeight) * 1000), 0, 1000);
  const x2 = clamp(Math.round((pxBox[3] / origWidth) * 1000), 0, 1000);
  return [y1, x1, y2, x2];
}

/** Inverse: 0..1000 normalized full-image box -> original full-image pixel box [y1, x1, y2, x2]. */
export function fullNormBoxToOrigPx(normBox, origWidth, origHeight) {
  return [
    (clamp(normBox[0], 0, 1000) / 1000) * origHeight,
    (clamp(normBox[1], 0, 1000) / 1000) * origWidth,
    (clamp(normBox[2], 0, 1000) / 1000) * origHeight,
    (clamp(normBox[3], 0, 1000) / 1000) * origWidth
  ];
}

/** Canonical RepairState factory (stored in IndexedDB without raw image bytes). */
export function createRepairState({
  jobId,
  imageHash,
  slicePlanHash = '',
  ownerSlice = 0,
  regionIds = [],
  requested = null,
  resolved = [],
  unresolved = null,
  recoveredBubbles = [],
  requestId = '',
  status = 'reserved',
  attemptsSent = 0
}) {
  const reqIds = Array.isArray(requested)
    ? [...requested]
    : Array.isArray(regionIds)
      ? [...regionIds]
      : [];
  const resIds = Array.isArray(resolved) ? [...resolved] : [];
  const resSet = new Set(resIds);
  const unresIds = Array.isArray(unresolved)
    ? [...unresolved]
    : reqIds.filter((id) => !resSet.has(id));

  return {
    key: `${jobId}::${imageHash}::${ownerSlice}`,
    jobId,
    imageHash,
    slicePlanHash,
    ownerSlice,
    regionIds: [...reqIds],
    requested: reqIds,
    resolved: resIds,
    unresolved: unresIds,
    recoveredBubbles: Array.isArray(recoveredBubbles) ? [...recoveredBubbles] : [],
    requestId,
    status, // 'reserved' | 'sent' | 'merged' | 'partial' | 'unresolved'
    attemptsSent: Number(attemptsSent) || 0,
    updatedAt: Date.now()
  };
}
