import { sortReadingOrder } from './response-parser.js';

export const DEFAULT_MAX_WIDTH = 1280;
export const DEFAULT_JPEG_QUALITY = 0.82;
export const LONG_STRIP_HEIGHT_THRESHOLD = 2200;
export const LONG_STRIP_ASPECT_THRESHOLD = 2.2;
export const TARGET_SLICE_HEIGHT = 1600;
export const DEFAULT_OVERLAP = 200;
export const MAX_OVERLAP = 360;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const MAX_DECODE_PIXELS = 32_000_000; // 32M pixels
export const MAX_MESSAGE_JPEG_BYTES = 4 * 1024 * 1024; // 4 MiB before Base64

export function validateImageLimits({ width, height, byteLength = 0 }) {
  if (byteLength > MAX_IMAGE_BYTES) {
    return {
      ok: false,
      code: 'IMAGE_TOO_LARGE_BYTES',
      message: `Ảnh vượt quá giới hạn tải ${(MAX_IMAGE_BYTES / (1024 * 1024)).toFixed(0)} MiB.`
    };
  }
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      ok: false,
      code: 'INVALID_DIMENSIONS',
      message: 'Kích thước ảnh không hợp lệ.'
    };
  }
  if (width * height > MAX_DECODE_PIXELS) {
    return {
      ok: false,
      code: 'IMAGE_TOO_MANY_PIXELS',
      message: `Ảnh (${width}×${height}) vượt quá giới hạn 32 triệu pixel giải mã. Hãy dùng chế độ chụp vùng nhìn thấy.`
    };
  }
  return { ok: true };
}

export function computeScale(origWidth, origHeight, maxWidth = DEFAULT_MAX_WIDTH) {
  const scale = origWidth > maxWidth ? maxWidth / origWidth : 1;
  const scaledWidth = Math.max(1, Math.round(origWidth * scale));
  const scaledHeight = Math.max(1, Math.round(origHeight * scale));
  return { scale, scaledWidth, scaledHeight };
}

/**
 * Computes per-row horizontal visual energy (mean absolute neighbor delta)
 * from RGBA pixels to locate whitespace gaps for Webtoon slicing.
 */
export function computeRowEnergies(rgba, width, height) {
  const energies = new Float32Array(height);
  if (!rgba || width <= 1 || height <= 0) return energies;
  const stepX = Math.max(1, Math.floor(width / 160));
  for (let y = 0; y < height; y++) {
    let diffSum = 0;
    let count = 0;
    const rowStart = y * width * 4;
    let prevLum =
      rgba[rowStart] * 0.299 + rgba[rowStart + 1] * 0.587 + rgba[rowStart + 2] * 0.114;
    for (let x = stepX; x < width; x += stepX) {
      const idx = rowStart + x * 4;
      const lum = rgba[idx] * 0.299 + rgba[idx + 1] * 0.587 + rgba[idx + 2] * 0.114;
      diffSum += Math.abs(lum - prevLum);
      prevLum = lum;
      count++;
    }
    energies[y] = count > 0 ? diffSum / count : 0;
  }
  return energies;
}

/**
 * Plans single or multi-slice vertical split for long Webtoon strips.
 * Prefers low-energy whitespace bands near targetSliceHeight and expands overlap
 * when busy content touches the cut boundary.
 */
export function planSlices({
  origWidth,
  origHeight,
  maxWidth = DEFAULT_MAX_WIDTH,
  rowEnergies = null,
  targetSliceHeight = TARGET_SLICE_HEIGHT,
  baseOverlap = DEFAULT_OVERLAP,
  maxOverlap = MAX_OVERLAP
}) {
  const { scale, scaledWidth, scaledHeight } = computeScale(origWidth, origHeight, maxWidth);

  const isLongStrip =
    scaledHeight > LONG_STRIP_HEIGHT_THRESHOLD ||
    scaledHeight / Math.max(1, scaledWidth) > LONG_STRIP_ASPECT_THRESHOLD;

  if (!isLongStrip) {
    return {
      scale,
      scaledWidth,
      scaledHeight,
      origWidth,
      origHeight,
      isLongStrip: false,
      slices: [
        {
          index: 0,
          offsetY: 0,
          sliceHeight: scaledHeight,
          scaledWidth,
          scale,
          origWidth,
          origHeight,
          overlapTop: 0,
          overlapBottom: 0
        }
      ]
    };
  }

  const slices = [];
  let currentTop = 0;
  let index = 0;
  const searchRadius = 180;
  const minAdvance = Math.max(400, targetSliceHeight - searchRadius - maxOverlap);

  while (currentTop < scaledHeight) {
    const remaining = scaledHeight - currentTop;
    if (remaining <= targetSliceHeight + searchRadius) {
      slices.push({
        index,
        offsetY: currentTop,
        sliceHeight: remaining,
        scaledWidth,
        scale,
        origWidth,
        origHeight,
        overlapTop: index === 0 ? 0 : slices[index - 1].overlapBottom,
        overlapBottom: 0
      });
      break;
    }

    const idealBottom = currentTop + targetSliceHeight;
    let cutY = idealBottom;
    let seamEnergy = 0;

    if (rowEnergies && rowEnergies.length >= scaledHeight) {
      const searchStart = Math.max(currentTop + minAdvance, idealBottom - searchRadius);
      const searchEnd = Math.min(scaledHeight - 200, idealBottom + searchRadius);
      let bestScore = Infinity;
      for (let y = searchStart; y <= searchEnd; y++) {
        // Average over small 5px band to find true whitespace gap
        let bandSum = 0;
        let bandCount = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy >= 0 && yy < rowEnergies.length) {
            bandSum += rowEnergies[yy];
            bandCount++;
          }
        }
        const bandEnergy = bandSum / Math.max(1, bandCount);
        const distPenalty = Math.abs(y - idealBottom) * 0.005;
        const score = bandEnergy + distPenalty;
        if (score < bestScore) {
          bestScore = score;
          cutY = y;
          seamEnergy = bandEnergy;
        }
      }
    }

    // Expand overlap when text/art is close to the seam (high row energy)
    const overlap = seamEnergy > 6 ? Math.min(maxOverlap, Math.round(baseOverlap * 1.5)) : baseOverlap;
    const sliceHeight = cutY - currentTop;

    slices.push({
      index,
      offsetY: currentTop,
      sliceHeight,
      scaledWidth,
      scale,
      origWidth,
      origHeight,
      overlapTop: index === 0 ? 0 : slices[index - 1].overlapBottom,
      overlapBottom: overlap
    });

    const nextTop = Math.max(currentTop + 200, cutY - overlap);
    currentTop = nextTop;
    index++;
    if (index > 200) break; // safety guard against degenerate inputs
  }

  return {
    scale,
    scaledWidth,
    scaledHeight,
    origWidth,
    origHeight,
    isLongStrip: true,
    slices
  };
}

/**
 * Exact coordinate mapping per plan:
 * yGoc = (offsetY + (y / 1000) * sliceHeight) / scale
 * xGoc = ((x / 1000) * scaledWidth) / scale
 */
export function mapBoxToOriginalPixels(box, slice) {
  if (!box) return null;
  const [ymin, xmin, ymax, xmax] = box;
  const y1 = (slice.offsetY + (ymin / 1000) * slice.sliceHeight) / slice.scale;
  const y2 = (slice.offsetY + (ymax / 1000) * slice.sliceHeight) / slice.scale;
  const x1 = ((xmin / 1000) * slice.scaledWidth) / slice.scale;
  const x2 = ((xmax / 1000) * slice.scaledWidth) / slice.scale;
  return [
    Math.max(0, Math.min(slice.origHeight, y1)),
    Math.max(0, Math.min(slice.origWidth, x1)),
    Math.max(0, Math.min(slice.origHeight, y2)),
    Math.max(0, Math.min(slice.origWidth, x2))
  ];
}

export function mapBoxToPageNormalized(box, slice) {
  const px = mapBoxToOriginalPixels(box, slice);
  if (!px) return null;
  return [
    Math.round((px[0] / slice.origHeight) * 10000) / 10,
    Math.round((px[1] / slice.origWidth) * 10000) / 10,
    Math.round((px[2] / slice.origHeight) * 10000) / 10,
    Math.round((px[3] / slice.origWidth) * 10000) / 10
  ];
}

export function computeIoU(a, b) {
  if (!a || !b) return 0;
  const interY1 = Math.max(a[0], b[0]);
  const interX1 = Math.max(a[1], b[1]);
  const interY2 = Math.min(a[2], b[2]);
  const interX2 = Math.min(a[3], b[3]);
  const interH = Math.max(0, interY2 - interY1);
  const interW = Math.max(0, interX2 - interX1);
  const interArea = interH * interW;
  if (interArea <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - interArea;
  return union > 0 ? interArea / union : 0;
}

export function normalizeTextForMatch(text) {
  if (typeof text !== 'string') return '';
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function textSimilarity(a, b) {
  const na = normalizeTextForMatch(a);
  const nb = normalizeTextForMatch(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    return Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
  }
  // Character bigram Dice similarity
  const bigrams = (s) => {
    const map = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const bg = s.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    return map;
  };
  if (na.length < 2 || nb.length < 2) return 0;
  const ba = bigrams(na);
  const bb = bigrams(nb);
  let overlap = 0;
  for (const [k, v] of ba) {
    if (bb.has(k)) overlap += Math.min(v, bb.get(k));
  }
  return (2 * overlap) / (na.length - 1 + (nb.length - 1));
}

function edgeClearanceInSlice(boxInSlice, slice) {
  const topDist = (boxInSlice[0] / 1000) * slice.sliceHeight;
  const bottomDist = ((1000 - boxInSlice[2]) / 1000) * slice.sliceHeight;
  // Only care about seam edges (not page top for slice 0 or page bottom for last slice)
  const topScore = slice.overlapTop > 0 ? topDist : Infinity;
  const bottomScore = slice.overlapBottom > 0 ? bottomDist : Infinity;
  return Math.min(topScore, bottomScore);
}

/**
 * Merges bubbles across slices:
 * - Only compares candidates inside the overlap band between adjacent slices.
 * - Uses IoU > 0.45 combined with spatial proximity & normalized original text.
 * - Prefers fuller box further from slice edge; never merges identical lines at distinct locations.
 * - Detects truncated seam halves (e.g. bubble taller than overlap) and emits seamRetryRegions.
 */
export function mergeSliceBubbles(sliceResults, slices, { direction = 'ltr' } = {}) {
  if (!Array.isArray(slices) || slices.length === 0) {
    return { bubbles: [], seamRetryRegions: [] };
  }

  if (slices.length === 1) {
    const raw = sliceResults[0]?.bubbles || [];
    const mapped = raw.map((b) => ({
      ...b,
      sliceIndex: 0,
      text_box: mapBoxToPageNormalized(b.text_box, slices[0]),
      bubble_box: b.bubble_box ? mapBoxToPageNormalized(b.bubble_box, slices[0]) : null,
      text_box_px: mapBoxToOriginalPixels(b.text_box, slices[0]),
      bubble_box_px: b.bubble_box ? mapBoxToOriginalPixels(b.bubble_box, slices[0]) : null
    }));
    return { bubbles: mapped, seamRetryRegions: [] };
  }

  const perSlice = slices.map((slice, idx) => {
    const rawList = sliceResults[idx]?.bubbles || [];
    return rawList.map((b) => {
      const refInSlice = b.text_box || b.bubble_box;
      const pxText = mapBoxToOriginalPixels(b.text_box, slice);
      const pxBubble = b.bubble_box ? mapBoxToOriginalPixels(b.bubble_box, slice) : null;
      const pxRef = pxText || pxBubble;
      const area = pxRef ? (pxRef[2] - pxRef[0]) * (pxRef[3] - pxRef[1]) : 0;
      return {
        bubble: {
          ...b,
          sliceIndex: idx,
          text_box: mapBoxToPageNormalized(b.text_box, slice),
          bubble_box: b.bubble_box ? mapBoxToPageNormalized(b.bubble_box, slice) : null,
          text_box_px: pxText,
          bubble_box_px: pxBubble
        },
        sliceIndex: idx,
        pxRef,
        area,
        edgeClearance: edgeClearanceInSlice(refInSlice, slice),
        nearTopSeam: slice.overlapTop > 0 && (refInSlice[0] / 1000) * slice.sliceHeight < 18,
        nearBottomSeam:
          slice.overlapBottom > 0 && ((1000 - refInSlice[2]) / 1000) * slice.sliceHeight < 18,
        dropped: false,
        matched: false
      };
    });
  });

  const seamRetryRegions = [];

  // Compare ONLY adjacent slices inside their overlap band
  for (let s = 0; s < slices.length - 1; s++) {
    const currSlice = slices[s];
    const nextSlice = slices[s + 1];
    const overlapStartOrig = nextSlice.offsetY / nextSlice.scale;
    const overlapEndOrig = (currSlice.offsetY + currSlice.sliceHeight) / currSlice.scale;

    const currOverlap = perSlice[s].filter(
      (c) => !c.dropped && c.pxRef[2] >= overlapStartOrig && c.pxRef[0] <= overlapEndOrig
    );
    const nextOverlap = perSlice[s + 1].filter(
      (c) => !c.dropped && c.pxRef[2] >= overlapStartOrig && c.pxRef[0] <= overlapEndOrig
    );

    for (const a of currOverlap) {
      let bestMatch = null;
      let bestScore = 0;

      for (const b of nextOverlap) {
        if (b.dropped) continue;
        const iou = computeIoU(a.pxRef, b.pxRef);
        // Check horizontal alignment and vertical proximity inside overlap band
        const axCenter = (a.pxRef[1] + a.pxRef[3]) / 2;
        const bxCenter = (b.pxRef[1] + b.pxRef[3]) / 2;
        const xClose = Math.abs(axCenter - bxCenter) <= Math.max(40, (a.pxRef[3] - a.pxRef[1]) * 0.6);
        const sim = textSimilarity(a.bubble.original, b.bubble.original);

        const isDuplicate =
          (iou > 0.45 && (sim >= 0.35 || (!a.bubble.original && !b.bubble.original))) ||
          (iou > 0.25 && xClose && sim >= 0.72);

        if (isDuplicate) {
          const score = iou * 0.6 + sim * 0.4;
          if (score > bestScore) {
            bestScore = score;
            bestMatch = b;
          }
        }
      }

      if (bestMatch) {
        a.matched = true;
        bestMatch.matched = true;
        // Prefer fuller box further from slice seam edge
        const scoreA = a.edgeClearance * 2 + Math.sqrt(a.area) * 0.25;
        const scoreB = bestMatch.edgeClearance * 2 + Math.sqrt(bestMatch.area) * 0.25;
        if (scoreB > scoreA) {
          a.dropped = true;
        } else {
          bestMatch.dropped = true;
        }
      }
    }

    // Detect unmatched boxes cut right against the seam (e.g. bubble taller than overlap)
    const clippedA = currOverlap.filter((c) => !c.dropped && !c.matched && c.nearBottomSeam);
    const clippedB = nextOverlap.filter((c) => !c.dropped && !c.matched && c.nearTopSeam);
    if (clippedA.length > 0 || clippedB.length > 0) {
      const allClipped = [...clippedA, ...clippedB];
      const minY = Math.max(0, Math.min(...allClipped.map((c) => c.pxRef[0])) - 80);
      const maxY = Math.min(currSlice.origHeight, Math.max(...allClipped.map((c) => c.pxRef[2])) + 80);
      seamRetryRegions.push({
        betweenSlices: [s, s + 1],
        origY1: Math.round(minY),
        origY2: Math.round(maxY),
        reason: 'SEAM_CLIPPED_BUBBLE'
      });
    }
  }

  const kept = [];
  for (const list of perSlice) {
    for (const c of list) {
      if (!c.dropped) kept.push(c.bubble);
    }
  }

  const ordered = sortReadingOrder(kept, direction);
  return { bubbles: ordered, seamRetryRegions };
}
