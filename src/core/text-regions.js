// Text-line to TextRegion grouping, furigana suppression, adjacent-bubble separation,
// panel-aware reading order, overlap ownerSlice deduplication, and Vision <-> Detector reconciliation.
// Spec: docs/ocr-context-rendering-plan.md §3, §4, §5.

import {
  detectorPointToOrigPx,
  detectorBoxToOrigPx,
  fullNormBoxToOrigPx,
  origPxBoxToFullNorm
} from './pipeline-contract.js';
import { computeIoU } from './slicer.js';
import { postprocessDbNetProbMap, computeConvexHull } from '../ocr/ppocr-postprocess.js';

export { postprocessDbNetProbMap };

function boxWidth(b) {
  return Math.max(0, b[3] - b[1]);
}

function boxHeight(b) {
  return Math.max(0, b[2] - b[0]);
}

function boxArea(b) {
  return boxWidth(b) * boxHeight(b);
}

function boxCenter(b) {
  return [(b[1] + b[3]) / 2, (b[0] + b[2]) / 2];
}

function unionBoxes(boxes) {
  let y1 = Infinity;
  let x1 = Infinity;
  let y2 = -Infinity;
  let x2 = -Infinity;
  for (const b of boxes) {
    if (b[0] < y1) y1 = b[0];
    if (b[1] < x1) x1 = b[1];
    if (b[2] > y2) y2 = b[2];
    if (b[3] > x2) x2 = b[3];
  }
  return [y1, x1, y2, x2];
}

function overlap1D(a1, a2, b1, b2) {
  return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

function gap1D(a1, a2, b1, b2) {
  if (a2 < b1) return b1 - a2;
  if (b2 < a1) return a1 - b2;
  return 0;
}

function lumaAt(rgba, w, h, x, y) {
  const cx = Math.max(0, Math.min(w - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(h - 1, Math.round(y)));
  const i = (cy * w + cx) * 4;
  return 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
}

function rgbAt(rgba, w, h, x, y) {
  const cx = Math.max(0, Math.min(w - 1, Math.round(x)));
  const cy = Math.max(0, Math.min(h - 1, Math.round(y)));
  const i = (cy * w + cx) * 4;
  return [rgba[i], rgba[i + 1], rgba[i + 2]];
}

/**
 * Deterministic stable regionId within a geometry version (sliceId + rounded pixel box).
 */
export function makeStableRegionId(sliceId, boxPx) {
  const y1 = Math.round(boxPx[0]);
  const x1 = Math.round(boxPx[1]);
  const y2 = Math.round(boxPx[2]);
  const x2 = Math.round(boxPx[3]);
  return `reg_${sliceId}_${y1}_${x1}_${y2}_${x2}`;
}

/**
 * Maps raw detector detections (in detector padded-tensor pixel space) to original full-image pixel space
 * via the exact SliceTransform.
 */
export function mapDetectionsToOrigPx(detections, transform) {
  if (!Array.isArray(detections) || !transform) return [];
  return detections.map((det) => {
    const origBox = detectorBoxToOrigPx(det.box, transform);
    const origPoly = Array.isArray(det.polygon)
      ? det.polygon.map(([px, py]) => detectorPointToOrigPx(px, py, transform))
      : [
          [origBox[1], origBox[0]],
          [origBox[3], origBox[0]],
          [origBox[3], origBox[2]],
          [origBox[1], origBox[2]]
        ];
    const w = Math.max(1, boxWidth(origBox));
    const h = Math.max(1, boxHeight(origBox));
    const orientation = det.orientation || (h > w * 1.35 ? 'vertical' : 'horizontal');
    return {
      box: origBox,
      polygon: origPoly,
      score: det.score ?? 0.8,
      orientation,
      sliceId: transform.sliceId,
      sliceIndex: transform.sliceIndex
    };
  });
}

/**
 * Suppresses small furigana / ruby-text lines adjacent to a taller/wider main text line.
 * Returns `{ mainLines, furiganaLines }` so furigana is never promoted to a standalone dialogue region.
 */
export function suppressFuriganaLines(lines) {
  if (!Array.isArray(lines) || lines.length <= 1) {
    return { mainLines: lines || [], furiganaLines: [] };
  }

  const isFurigana = new Uint8Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const cand = lines[i];
    const cw = boxWidth(cand.box);
    const ch = boxHeight(cand.box);
    if (cw <= 0 || ch <= 0) continue;

    for (let j = 0; j < lines.length; j++) {
      if (i === j || isFurigana[j]) continue;
      const main = lines[j];
      const mw = boxWidth(main.box);
      const mh = boxHeight(main.box);
      if (mw <= 0 || mh <= 0) continue;

      // Vertical manga furigana: narrow strip right next to (typically right of) a wider vertical column
      if (main.orientation === 'vertical' || mh > mw * 1.2) {
        const vOverlap = overlap1D(cand.box[0], cand.box[2], main.box[0], main.box[2]);
        const hGap = gap1D(cand.box[1], cand.box[3], main.box[1], main.box[3]);
        const isNarrower = cw <= mw * 0.56;
        const isNotMuchTaller = ch <= mh * 1.15;
        const closeHoriz = hGap <= Math.max(mw * 0.9, 14);
        const alignedVert = vOverlap >= Math.min(ch, mh) * 0.45;
        if (isNarrower && isNotMuchTaller && closeHoriz && alignedVert) {
          isFurigana[i] = 1;
          break;
        }
      }

      // Horizontal ruby text: thin strip directly above a taller horizontal line
      if (main.orientation === 'horizontal' || mw >= mh) {
        const hOverlap = overlap1D(cand.box[1], cand.box[3], main.box[1], main.box[3]);
        const vGap = gap1D(cand.box[0], cand.box[2], main.box[0], main.box[2]);
        const isShorter = ch <= mh * 0.55;
        const isNotMuchWider = cw <= mw * 1.15;
        const isAbove = cand.box[2] <= main.box[0] + mh * 0.25;
        const closeVert = vGap <= Math.max(mh * 0.85, 12);
        const alignedHoriz = hOverlap >= Math.min(cw, mw) * 0.45;
        if (isShorter && isNotMuchWider && isAbove && closeVert && alignedHoriz) {
          isFurigana[i] = 1;
          break;
        }
      }
    }
  }

  const mainLines = [];
  const furiganaLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (isFurigana[i]) {
      furiganaLines.push({ ...lines[i], isFurigana: true });
    } else {
      mainLines.push({ ...lines[i], isFurigana: false });
    }
  }
  return { mainLines, furiganaLines };
}

/**
 * Checks if two nearby lines are separated by a bubble border or background color discontinuity
 * in the image pixels. Returns true if a separating barrier is detected (do NOT merge).
 */
export function hasBubbleBarrierBetween(boxA, boxB, { rgba, imgWidth, imgHeight, origWidth, origHeight } = {}) {
  if (!rgba || !imgWidth || !imgHeight) return false;
  const scaleX = imgWidth / Math.max(1, origWidth || imgWidth);
  const scaleY = imgHeight / Math.max(1, origHeight || imgHeight);

  const [ax, ay] = boxCenter(boxA);
  const [bx, by] = boxCenter(boxB);

  // Sample background luminance near the outer margins of each line (just outside ink)
  const sampleEdgeBg = (box) => {
    const x1 = box[1] * scaleX;
    const y1 = box[0] * scaleY;
    const x2 = box[3] * scaleX;
    const y2 = box[2] * scaleY;
    const pts = [
      [x1 - 2, (y1 + y2) / 2],
      [x2 + 2, (y1 + y2) / 2],
      [(x1 + x2) / 2, y1 - 2],
      [(x1 + x2) / 2, y2 + 2]
    ];
    let bestLuma = -1;
    let bestRgb = [255, 255, 255];
    for (const [px, py] of pts) {
      const rgb = rgbAt(rgba, imgWidth, imgHeight, px, py);
      const l = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      // Prefer the brightest background sample (typical comic speech bubble interior)
      if (l > bestLuma) {
        bestLuma = l;
        bestRgb = rgb;
      }
    }
    return { luma: bestLuma, rgb: bestRgb };
  };

  const bgA = sampleEdgeBg(boxA);
  const bgB = sampleEdgeBg(boxB);

  // Different bubble fill colors (e.g., white bubble next to dark/colored narration box)
  const bgDiff = Math.max(
    Math.abs(bgA.rgb[0] - bgB.rgb[0]),
    Math.abs(bgA.rgb[1] - bgB.rgb[1]),
    Math.abs(bgA.rgb[2] - bgB.rgb[2])
  );
  if (bgDiff >= 55) return true;

  // Determine the gap segment strictly between the two boxes
  const horizGap = gap1D(boxA[1], boxA[3], boxB[1], boxB[3]);
  const vertGap = gap1D(boxA[0], boxA[2], boxB[0], boxB[2]);
  const refLuma = (bgA.luma + bgB.luma) * 0.5;
  const barrierContrast = 65;

  if (horizGap >= vertGap && horizGap > 1) {
    // Horizontal gap between vertical columns or side-by-side bubbles: scan multiple horizontal chords
    const xStart = Math.min(boxA[3], boxB[3]) * scaleX;
    const xEnd = Math.max(boxA[1], boxB[1]) * scaleX;
    const yTop = Math.max(boxA[0], boxB[0]) * scaleY;
    const yBot = Math.min(boxA[2], boxB[2]) * scaleY;
    const yMid = yBot > yTop ? (yTop + yBot) / 2 : ((ay + by) / 2) * scaleY;
    const span = Math.max(4, yBot - yTop);
    const chords = [yMid - span * 0.25, yMid, yMid + span * 0.25];
    let chordsWithBarrier = 0;
    const steps = Math.max(6, Math.ceil(Math.abs(xEnd - xStart)));
    for (const cy of chords) {
      let maxContrast = 0;
      for (let s = 1; s < steps; s++) {
        const cx = xStart + ((xEnd - xStart) * s) / steps;
        const l = lumaAt(rgba, imgWidth, imgHeight, cx, cy);
        const diff = Math.abs(l - refLuma);
        if (diff > maxContrast) maxContrast = diff;
      }
      if (maxContrast >= barrierContrast) chordsWithBarrier++;
    }
    return chordsWithBarrier >= 2;
  }

  if (vertGap > 1) {
    // Vertical gap between horizontal lines or stacked bubbles: scan multiple vertical chords
    const yStart = Math.min(boxA[2], boxB[2]) * scaleY;
    const yEnd = Math.max(boxA[0], boxB[0]) * scaleY;
    const xLeft = Math.max(boxA[1], boxB[1]) * scaleX;
    const xRight = Math.min(boxA[3], boxB[3]) * scaleX;
    const xMid = xRight > xLeft ? (xLeft + xRight) / 2 : ((ax + bx) / 2) * scaleX;
    const span = Math.max(4, xRight - xLeft);
    const chords = [xMid - span * 0.25, xMid, xMid + span * 0.25];
    let chordsWithBarrier = 0;
    const steps = Math.max(6, Math.ceil(Math.abs(yEnd - yStart)));
    for (const cx of chords) {
      let maxContrast = 0;
      for (let s = 1; s < steps; s++) {
        const cy = yStart + ((yEnd - yStart) * s) / steps;
        const l = lumaAt(rgba, imgWidth, imgHeight, cx, cy);
        const diff = Math.abs(l - refLuma);
        if (diff > maxContrast) maxContrast = diff;
      }
      if (maxContrast >= barrierContrast) chordsWithBarrier++;
    }
    return chordsWithBarrier >= 2;
  }

  return false;
}

function shouldGroupTwoLines(a, b, pixelCtx) {
  const aw = boxWidth(a.box);
  const ah = boxHeight(a.box);
  const bw = boxWidth(b.box);
  const bh = boxHeight(b.box);
  if (aw <= 0 || ah <= 0 || bw <= 0 || bh <= 0) return false;

  const bothVertical = a.orientation === 'vertical' && b.orientation === 'vertical';
  const bothHorizontal = a.orientation === 'horizontal' && b.orientation === 'horizontal';

  // Allow short single-glyph square lines to group with an adjacent vertical or horizontal line
  const aSquare = Math.max(aw, ah) / Math.max(1, Math.min(aw, ah)) <= 1.45;
  const bSquare = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh)) <= 1.45;
  const treatVertical = bothVertical || (a.orientation === 'vertical' && bSquare) || (b.orientation === 'vertical' && aSquare);
  const treatHorizontal = bothHorizontal || (a.orientation === 'horizontal' && bSquare) || (b.orientation === 'horizontal' && aSquare);

  if (!treatVertical && !treatHorizontal) return false;

  if (treatVertical) {
    const refFontSize = Math.min(Math.max(aw, bw), (aw + bw) * 0.65);
    const hGap = gap1D(a.box[1], a.box[3], b.box[1], b.box[3]);
    const vOverlap = overlap1D(a.box[0], a.box[2], b.box[0], b.box[2]);
    const minH = Math.min(ah, bh);
    // Reject wildly mismatched font sizes (e.g. giant SFX next to normal dialogue)
    const sizeRatio = Math.max(aw, bw) / Math.max(1, Math.min(aw, bw));
    if (sizeRatio > 2.3) return false;
    if (hGap > Math.max(refFontSize * 1.15, 14)) return false;
    if (vOverlap < minH * 0.25 && gap1D(a.box[0], a.box[2], b.box[0], b.box[2]) > refFontSize * 0.5) {
      return false;
    }
    if (hasBubbleBarrierBetween(a.box, b.box, pixelCtx)) return false;
    return true;
  }

  // Horizontal grouping (KO / ZH / EN)
  const refFontSize = Math.min(Math.max(ah, bh), (ah + bh) * 0.65);
  const vGap = gap1D(a.box[0], a.box[2], b.box[0], b.box[2]);
  const hOverlap = overlap1D(a.box[1], a.box[3], b.box[1], b.box[3]);
  const minW = Math.min(aw, bw);
  const sizeRatio = Math.max(ah, bh) / Math.max(1, Math.min(ah, bh));
  if (sizeRatio > 2.3) return false;
  if (vGap > Math.max(refFontSize * 1.15, 14)) return false;
  if (hOverlap < minW * 0.2 && gap1D(a.box[1], a.box[3], b.box[1], b.box[3]) > refFontSize * 0.8) {
    return false;
  }
  if (hasBubbleBarrierBetween(a.box, b.box, pixelCtx)) return false;
  return true;
}

/**
 * Heuristic check for SFX-like regions (isolated giant strokes or extreme aspect ratio noise)
 * so they are excluded from automatic missing-dialogue recovery.
 */
function classifySfxLike(regionBox, lineBoxes, { origWidth = 1000, origHeight = 1000 } = {}) {
  const w = boxWidth(regionBox);
  const h = boxHeight(regionBox);
  const area = w * h;
  const pageArea = Math.max(1, origWidth * origHeight);
  // Single huge isolated stroke (>14% of page) is almost certainly oversized SFX/title
  if (lineBoxes.length === 1 && area / pageArea > 0.14) return true;
  // Extreme hairline aspect ratio (> 14:1) is usually a panel border or speedline
  const aspect = Math.max(w, h) / Math.max(1, Math.min(w, h));
  if (lineBoxes.length === 1 && aspect > 14) return true;
  return false;
}

/**
 * Groups detected text lines into canonical TextRegions:
 * 1. Suppresses furigana near main text.
 * 2. Connected-component grouping by orientation, relative font spacing, and pixel bubble-barrier check.
 * 3. Emits canonical TextRegion records per docs/ocr-context-rendering-plan.md §3.
 */
export function groupLinesIntoTextRegions(
  lines,
  {
    sliceId = 's0',
    sliceIndex = 0,
    rgba = null,
    imgWidth = 0,
    imgHeight = 0,
    origWidth = 0,
    origHeight = 0
  } = {}
) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { regions: [], furiganaLines: [] };
  }

  const { mainLines, furiganaLines } = suppressFuriganaLines(lines);
  const n = mainLines.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const unite = (i, j) => {
    const ri = find(i);
    const rj = find(j);
    if (ri !== rj) parent[ri] = rj;
  };

  const pixelCtx = { rgba, imgWidth, imgHeight, origWidth, origHeight };

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (find(i) === find(j)) continue;
      if (shouldGroupTwoLines(mainLines[i], mainLines[j], pixelCtx)) {
        unite(i, j);
      }
    }
  }

  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(mainLines[i]);
  }

  const regions = [];
  for (const members of groups.values()) {
    const lineBoxes = members.map((m) => m.box);
    const box = unionBoxes(lineBoxes);
    const allPts = [];
    for (const m of members) {
      if (Array.isArray(m.polygon) && m.polygon.length >= 3) {
        allPts.push(...m.polygon);
      } else {
        allPts.push([m.box[1], m.box[0]], [m.box[3], m.box[0]], [m.box[3], m.box[2]], [m.box[1], m.box[2]]);
      }
    }
    const polygon = computeConvexHull(allPts);
    const vertCount = members.filter((m) => m.orientation === 'vertical').length;
    const orientation = vertCount >= members.length / 2 ? 'vertical' : 'horizontal';
    const avgScore = members.reduce((s, m) => s + (m.score ?? 0.8), 0) / members.length;
    const sId = members[0].sliceId || sliceId;
    const sIdx = members[0].sliceIndex ?? sliceIndex;

    regions.push({
      regionId: makeStableRegionId(sId, box),
      sliceId: sId,
      ownerSlice: sIdx,
      polygon,
      box,
      lineBoxes,
      orientation,
      detectorScore: Math.round(avgScore * 10000) / 10000,
      matchStatus: 'unmatched',
      isSfxLike: classifySfxLike(box, lineBoxes, { origWidth, origHeight }),
      isFurigana: false
    });
  }

  return { regions, furiganaLines };
}

/**
 * Deduplicates TextRegions across adjacent slice overlap bands.
 * Prefers the slice that sees the full region further from the seam edge and assigns `ownerSlice`.
 * Never merges two regions at distinct locations.
 */
export function deduplicateOverlapRegions(perSliceRegions, slices) {
  if (!Array.isArray(slices) || slices.length === 0) return [];
  if (slices.length === 1) {
    return (perSliceRegions[0] || []).map((r) => ({ ...r, ownerSlice: 0 }));
  }

  const edgeClearance = (boxPx, slice) => {
    const sliceTopOrig = slice.offsetY / slice.scale;
    const sliceBotOrig = (slice.offsetY + slice.sliceHeight) / slice.scale;
    const topDist = slice.overlapTop > 0 ? Math.max(0, boxPx[0] - sliceTopOrig) : Infinity;
    const botDist = slice.overlapBottom > 0 ? Math.max(0, sliceBotOrig - boxPx[2]) : Infinity;
    return Math.min(topDist, botDist);
  };

  const wrapped = slices.map((slice, idx) =>
    (perSliceRegions[idx] || []).map((r) => ({
      region: { ...r, ownerSlice: idx },
      sliceIndex: idx,
      area: boxArea(r.box),
      clearance: edgeClearance(r.box, slice),
      dropped: false
    }))
  );

  for (let s = 0; s < slices.length - 1; s++) {
    const currSlice = slices[s];
    const nextSlice = slices[s + 1];
    const overlapStartOrig = nextSlice.offsetY / nextSlice.scale;
    const overlapEndOrig = (currSlice.offsetY + currSlice.sliceHeight) / currSlice.scale;

    const currCand = wrapped[s].filter(
      (c) => !c.dropped && c.region.box[2] >= overlapStartOrig && c.region.box[0] <= overlapEndOrig
    );
    const nextCand = wrapped[s + 1].filter(
      (c) => !c.dropped && c.region.box[2] >= overlapStartOrig && c.region.box[0] <= overlapEndOrig
    );

    for (const a of currCand) {
      let best = null;
      let bestIoU = 0;
      for (const b of nextCand) {
        if (b.dropped) continue;
        const iou = computeIoU(a.region.box, b.region.box);
        const [acx, acy] = boxCenter(a.region.box);
        const [bcx, bcy] = boxCenter(b.region.box);
        const aInB = acx >= b.region.box[1] && acx <= b.region.box[3] && acy >= b.region.box[0] && acy <= b.region.box[2];
        const bInA = bcx >= a.region.box[1] && bcx <= a.region.box[3] && bcy >= a.region.box[0] && bcy <= a.region.box[2];
        if ((iou >= 0.45 || (iou >= 0.25 && (aInB || bInA))) && iou > bestIoU) {
          bestIoU = iou;
          best = b;
        }
      }
      if (best) {
        const scoreA = a.clearance * 2 + Math.sqrt(a.area) * 0.25;
        const scoreB = best.clearance * 2 + Math.sqrt(best.area) * 0.25;
        if (scoreB > scoreA) {
          a.dropped = true;
        } else {
          best.dropped = true;
        }
      }
    }
  }

  const kept = [];
  for (const list of wrapped) {
    for (const item of list) {
      if (!item.dropped) kept.push(item.region);
    }
  }
  return kept;
}

/**
 * Panel-aware reading order for bubbles or TextRegions.
 * - Webtoon (`isLongStrip: true`): strictly top-to-bottom with horizontal tie-break.
 * - Manga (`direction: 'rtl'`): panel rows top-to-bottom, then right-to-left within a row.
 * - LTR comics (`direction: 'ltr'`): panel rows top-to-bottom, then left-to-right within a row.
 * - Preserves Vision `order` when two items are geometrically ambiguous (heavily overlapping in both axes).
 */
export function sortRegionsPanelAware(items, { direction = 'rtl', isLongStrip = false } = {}) {
  if (!Array.isArray(items) || items.length <= 1) return items ? [...items] : [];

  const getBox = (it) => it.box || it.text_box_px || it.text_box || it.bubble_box || [0, 0, 1, 1];

  return [...items].sort((a, b) => {
    const ba = getBox(a);
    const bb = getBox(b);
    const [acx, acy] = boxCenter(ba);
    const [bcx, bcy] = boxCenter(bb);
    const ah = Math.max(1, boxHeight(ba));
    const bh = Math.max(1, boxHeight(bb));
    const aw = Math.max(1, boxWidth(ba));
    const bw = Math.max(1, boxWidth(bb));

    // Webtoon strips always flow top-to-bottom first
    if (isLongStrip) {
      const yThreshold = Math.min(ah, bh) * 0.45;
      if (Math.abs(acy - bcy) > yThreshold) return acy - bcy;
      return direction === 'rtl' ? bcx - acx : acx - bcx;
    }

    // Clear vertical band separation (distinct panel rows)
    const vOverlap = overlap1D(ba[0], ba[2], bb[0], bb[2]);
    const hOverlap = overlap1D(ba[1], ba[3], bb[1], bb[3]);
    const minH = Math.min(ah, bh);
    const minW = Math.min(aw, bw);

    // Ambiguous diagonal / overlapping pair: preserve Vision's explicit reading order if both have it
    if (
      vOverlap > minH * 0.35 &&
      hOverlap > minW * 0.35 &&
      Number.isFinite(a.order) &&
      Number.isFinite(b.order)
    ) {
      return a.order - b.order;
    }

    // Distinct panel rows (no meaningful vertical overlap)
    if (vOverlap < minH * 0.2) {
      return acy - bcy;
    }

    // Same horizontal panel band: order by reading direction (RTL = right-to-left, LTR = left-to-right)
    if (Math.abs(acx - bcx) > Math.min(aw, bw) * 0.25) {
      return direction === 'rtl' ? bcx - acx : acx - bcx;
    }

    // Stacked inside same column: top-to-bottom
    if (Math.abs(acy - bcy) > 1) return acy - bcy;
    if (Number.isFinite(a.order) && Number.isFinite(b.order)) return a.order - b.order;
    return 0;
  });
}

/**
 * Reconciles Vision bubbles with local detector TextRegions (1-to-1 best match).
 * - Preserves EVERY Vision bubble even if the detector missed it.
 * - Attaches matched `regionIds` and `detectedTextBox` onto matched Vision bubbles.
 * - Identifies high-confidence missing-region candidates (excluding SFX, furigana, noise, and duplicates).
 */
export function reconcileVisionWithRegions({
  visionBubbles = [],
  regions = [],
  origWidth,
  origHeight,
  minMissingScore = 0.72,
  minMissingAreaPx = 180
}) {
  const safeW = Math.max(1, Number(origWidth) || 1000);
  const safeH = Math.max(1, Number(origHeight) || 1000);

  const visionPxBoxes = visionBubbles.map((b) => {
    const textPx = b.text_box_px || (b.text_box ? fullNormBoxToOrigPx(b.text_box, safeW, safeH) : null);
    const bubblePx = b.bubble_box_px || (b.bubble_box ? fullNormBoxToOrigPx(b.bubble_box, safeW, safeH) : null);
    return { textPx: textPx || bubblePx, bubblePx: bubblePx || textPx };
  });

  // Build candidate (visionIdx, regionIdx, score) pairs for 1-to-1 matching
  const pairs = [];
  for (let vi = 0; vi < visionBubbles.length; vi++) {
    const { textPx, bubblePx } = visionPxBoxes[vi];
    if (!textPx) continue;
    const [vcx, vcy] = boxCenter(textPx);

    for (let ri = 0; ri < regions.length; ri++) {
      const reg = regions[ri];
      if (!reg?.box || reg.isFurigana) continue;

      const iouText = computeIoU(textPx, reg.box);
      const iouBubble = bubblePx ? computeIoU(bubblePx, reg.box) : 0;
      const [rcx, rcy] = boxCenter(reg.box);

      const regCenterInVision =
        rcx >= (bubblePx || textPx)[1] &&
        rcx <= (bubblePx || textPx)[3] &&
        rcy >= (bubblePx || textPx)[0] &&
        rcy <= (bubblePx || textPx)[2];
      const visionCenterInReg =
        vcx >= reg.box[1] && vcx <= reg.box[3] && vcy >= reg.box[0] && vcy <= reg.box[2];

      const interArea =
        overlap1D(textPx[0], textPx[2], reg.box[0], reg.box[2]) *
        overlap1D(textPx[1], textPx[3], reg.box[1], reg.box[3]);
      const containment = interArea / Math.max(1, Math.min(boxArea(textPx), boxArea(reg.box)));

      const bestIou = Math.max(iouText, iouBubble);
      if (bestIou >= 0.15 || containment >= 0.45 || regCenterInVision || visionCenterInReg) {
        const matchScore = bestIou * 0.6 + containment * 0.3 + (regCenterInVision ? 0.1 : 0);
        pairs.push({ vi, ri, score: matchScore, iou: bestIou });
      }
    }
  }

  pairs.sort((a, b) => b.score - a.score);

  const matchedVision = new Map(); // vi -> ri
  const matchedRegion = new Map(); // ri -> vi

  for (const p of pairs) {
    if (matchedVision.has(p.vi) || matchedRegion.has(p.ri)) continue;
    matchedVision.set(p.vi, p.ri);
    matchedRegion.set(p.ri, p.vi);
  }

  const reconciledBubbles = visionBubbles.map((b, vi) => {
    const ri = matchedVision.get(vi);
    if (ri === undefined) {
      return {
        ...b,
        regionIds: Array.isArray(b.regionIds) ? b.regionIds : [],
        matchStatus: 'vision_only'
      };
    }
    const reg = regions[ri];
    return {
      ...b,
      regionIds: [reg.regionId],
      matchStatus: 'matched',
      detectedTextBoxPx: reg.box,
      detectedTextBoxNorm: origPxBoxToFullNorm(reg.box, safeW, safeH),
      detectorScore: reg.detectorScore
    };
  });

  const reconciledRegions = [];
  const missingCandidates = [];

  for (let ri = 0; ri < regions.length; ri++) {
    const reg = regions[ri];
    if (matchedRegion.has(ri)) {
      reconciledRegions.push({ ...reg, matchStatus: 'matched' });
      continue;
    }

    // Check if this unmatched region still overlaps any existing Vision bubble (including SFX)
    let overlapsExistingVision = false;
    const [rcx, rcy] = boxCenter(reg.box);
    for (let vi = 0; vi < visionBubbles.length; vi++) {
      const { textPx, bubblePx } = visionPxBoxes[vi];
      const ref = bubblePx || textPx;
      if (!ref) continue;
      if (
        computeIoU(ref, reg.box) >= 0.12 ||
        (rcx >= ref[1] && rcx <= ref[3] && rcy >= ref[0] && rcy <= ref[2])
      ) {
        overlapsExistingVision = true;
        break;
      }
    }

    const area = boxArea(reg.box);
    const isExcluded =
      reg.isFurigana ||
      reg.isSfxLike ||
      overlapsExistingVision ||
      area < minMissingAreaPx ||
      (reg.detectorScore ?? 0) < minMissingScore;

    const status = isExcluded ? 'ignored' : 'missing_candidate';
    const updated = { ...reg, matchStatus: status };
    reconciledRegions.push(updated);
    if (status === 'missing_candidate') {
      missingCandidates.push(updated);
    }
  }

  return {
    bubbles: reconciledBubbles,
    regions: reconciledRegions,
    missingCandidates
  };
}

/**
 * Pixel-level pre-repair background texture / screentone / hatching filter (BUG-09).
 * Distinguishes repetitive comic background patterns (stripes, wavy hair, speedlines, cross-hatching,
 * halftone screentone) from real comic dialogue text BEFORE triggering missing-text recovery.
 * Never rejects uniform mock buffers (insideEdgeDensity < 0.015) or Vision-recognized bubbles.
 */
export function isLikelyBackgroundTexture({
  rgba,
  imgWidth,
  imgHeight,
  boxPx,
  origWidth = imgWidth,
  origHeight = imgHeight
} = {}) {
  const safeFail = {
    isTexture: false,
    reason: 'NO_PIXELS',
    periodicityScore: 0,
    insideEdgeDensity: 0,
    outerEdgeDensity: 0
  };
  if (!rgba || !imgWidth || !imgHeight || !Array.isArray(boxPx) || boxPx.length !== 4) {
    return safeFail;
  }

  const scaleX = imgWidth / Math.max(1, origWidth || imgWidth);
  const scaleY = imgHeight / Math.max(1, origHeight || imgHeight);

  const x1 = Math.max(0, Math.min(imgWidth - 1, Math.floor(boxPx[1] * scaleX)));
  const y1 = Math.max(0, Math.min(imgHeight - 1, Math.floor(boxPx[0] * scaleY)));
  const x2 = Math.max(x1 + 1, Math.min(imgWidth, Math.ceil(boxPx[3] * scaleX)));
  const y2 = Math.max(y1 + 1, Math.min(imgHeight, Math.ceil(boxPx[2] * scaleY)));
  const bw = x2 - x1;
  const bh = y2 - y1;
  if (bw < 10 || bh < 10) return safeFail;

  // Build compact grayscale buffer for inside box
  const gray = new Float32Array(bw * bh);
  const hist = new Uint32Array(256);
  let insideSum = 0;
  let insideExtreme = 0;
  for (let y = 0; y < bh; y++) {
    const sy = y1 + y;
    for (let x = 0; x < bw; x++) {
      const i = (sy * imgWidth + (x1 + x)) * 4;
      const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      gray[y * bw + x] = l;
      hist[Math.max(0, Math.min(255, Math.round(l)))]++;
      insideSum += l;
      if (l <= 30 || l >= 240) insideExtreme++;
    }
  }
  const nPixels = bw * bh;
  const insideMeanLuma = insideSum / nPixels;
  const insideExtremeRatio = insideExtreme / nPixels;

  // p05..p95 luma contrast range
  const p05Target = Math.floor(nPixels * 0.05);
  const p95Target = Math.floor(nPixels * 0.95);
  let acc = 0;
  let p05 = 0;
  let p95 = 255;
  let found05 = false;
  for (let b = 0; b < 256; b++) {
    acc += hist[b];
    if (!found05 && acc >= p05Target) {
      p05 = b;
      found05 = true;
    }
    if (acc >= p95Target) {
      p95 = b;
      break;
    }
  }
  const lumaRange = p95 - p05;

  // Compute inside edge density + active row/col coverage
  let insideEdges = 0;
  const rowEdgeCounts = new Uint32Array(bh);
  const colEdgeCounts = new Uint32Array(bw);
  const edgeThresh = 32;
  for (let y = 0; y < bh - 1; y++) {
    const rowOff = y * bw;
    for (let x = 0; x < bw - 1; x++) {
      const c = gray[rowOff + x];
      const grad = Math.abs(gray[rowOff + x + 1] - c) + Math.abs(gray[rowOff + bw + x] - c);
      if (grad >= edgeThresh) {
        insideEdges++;
        rowEdgeCounts[y]++;
        colEdgeCounts[x]++;
      }
    }
  }
  const interiorPairs = Math.max(1, (bw - 1) * (bh - 1));
  const insideEdgeDensity = insideEdges / interiorPairs;

  // Skip uniform/blank mock buffers (never reject 0-edge buffers)
  if (lumaRange === 0 || insideEdgeDensity < 0.015) {
    return {
      isTexture: false,
      reason: 'NO_TEXTURE_SIGNAL',
      periodicityScore: 0,
      insideEdgeDensity,
      outerEdgeDensity: 0
    };
  }

  let activeRows = 0;
  for (let y = 0; y < bh - 1; y++) {
    if (rowEdgeCounts[y] >= Math.max(2, bw * 0.08)) activeRows++;
  }
  let activeCols = 0;
  for (let x = 0; x < bw - 1; x++) {
    if (colEdgeCounts[x] >= Math.max(2, bh * 0.08)) activeCols++;
  }
  const activeRowFraction = activeRows / Math.max(1, bh - 1);
  const activeColFraction = activeCols / Math.max(1, bw - 1);

  // Sample outer halo ring (6..16px outside box) per side so a texture box touching a panel border
  // on 1-2 sides still reveals continuing background texture on its remaining interior sides!
  const pad = Math.max(6, Math.min(16, Math.round(Math.min(bw, bh) * 0.25)));
  const ox1 = Math.max(0, x1 - pad);
  const oy1 = Math.max(0, y1 - pad);
  const ox2 = Math.min(imgWidth - 1, x2 + pad);
  const oy2 = Math.min(imgHeight - 1, y2 + pad);
  let outerCount = 0;
  let outerEdges = 0;
  let outerLumaSum = 0;
  let outerExtreme = 0;
  const sideCounts = [0, 0, 0, 0]; // top, bottom, left, right
  const sideEdges = [0, 0, 0, 0];
  const outerStep = Math.max(1, Math.floor(Math.max(ox2 - ox1, oy2 - oy1) / 140));
  for (let y = oy1; y < oy2; y += outerStep) {
    for (let x = ox1; x < ox2; x += outerStep) {
      if (x >= x1 && x < x2 && y >= y1 && y < y2) continue;
      const i = (y * imgWidth + x) * 4;
      const l = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
      const rx = Math.min(imgWidth - 1, x + 1);
      const dy = Math.min(imgHeight - 1, y + 1);
      const ir = (y * imgWidth + rx) * 4;
      const id = (dy * imgWidth + x) * 4;
      const lr = 0.299 * rgba[ir] + 0.587 * rgba[ir + 1] + 0.114 * rgba[ir + 2];
      const ld = 0.299 * rgba[id] + 0.587 * rgba[id + 1] + 0.114 * rgba[id + 2];
      const isEdge = Math.abs(lr - l) + Math.abs(ld - l) >= edgeThresh ? 1 : 0;
      outerEdges += isEdge;
      outerLumaSum += l;
      if (l <= 30 || l >= 240) outerExtreme++;
      outerCount++;
      const sIdx = y < y1 ? 0 : y >= y2 ? 1 : x < x1 ? 2 : 3;
      sideCounts[sIdx]++;
      sideEdges[sIdx] += isEdge;
    }
  }
  const outerEdgeDensity = outerCount > 0 ? outerEdges / outerCount : 0;
  const validSideDensities = sideCounts
    .map((cnt, idx) => (cnt >= 6 ? sideEdges[idx] / cnt : -1))
    .filter((d) => d >= 0)
    .sort((a, b) => b - a);
  const continuationOuterDensity =
    validSideDensities.length >= 2
      ? validSideDensities[1] // 2nd highest side: still high even if 1-2 sides hit a panel border!
      : outerEdgeDensity;
  const outerMeanLuma = outerCount > 0 ? outerLumaSum / outerCount : insideMeanLuma;
  const outerExtremeRatio = outerCount > 0 ? outerExtreme / outerCount : insideExtremeRatio;
  const extremeInkGain = insideExtremeRatio - outerExtremeRatio;

  // Post-trough rebound autocorrelation along rows (horizontal periodicity: stripes, wavy hair, screentone)
  // and along columns (vertical periodicity: horizontal hatching, screentone).
  // Requiring a trough (< 0.18) before the rebound peak rejects single thick glyph strokes cleanly!
  const computeReboundPeriodicity = (isRow) => {
    const lineCount = isRow ? bh : bw;
    const lineLen = isRow ? bw : bh;
    const maxLag = Math.min(32, Math.floor(lineLen / 2.2));
    if (maxLag < 3) return 0;

    const acSum = new Float64Array(maxLag + 1);
    let validLines = 0;
    const stride = Math.max(1, Math.floor(lineCount / 24));

    for (let li = 0; li < lineCount; li += stride) {
      let mean = 0;
      for (let k = 0; k < lineLen; k++) {
        mean += isRow ? gray[li * bw + k] : gray[k * bw + li];
      }
      mean /= lineLen;

      let variance = 0;
      for (let k = 0; k < lineLen; k++) {
        const d = (isRow ? gray[li * bw + k] : gray[k * bw + li]) - mean;
        variance += d * d;
      }
      if (variance / lineLen < 60) continue; // skip flat whitespace rows/cols
      validLines++;

      for (let lag = 1; lag <= maxLag; lag++) {
        let num = 0;
        let denA = 0;
        let denB = 0;
        const limit = lineLen - lag;
        for (let k = 0; k < limit; k++) {
          const a = (isRow ? gray[li * bw + k] : gray[k * bw + li]) - mean;
          const b = (isRow ? gray[li * bw + k + lag] : gray[(k + lag) * bw + li]) - mean;
          num += a * b;
          denA += a * a;
          denB += b * b;
        }
        const denom = Math.sqrt(denA * denB);
        if (denom > 1e-6) acSum[lag] += num / denom;
      }
    }

    if (validLines < 3) return 0;
    let sawTrough = false;
    let bestRebound = 0;
    for (let lag = 1; lag <= maxLag; lag++) {
      const val = acSum[lag] / validLines;
      if (val < 0.18) {
        sawTrough = true;
      } else if (sawTrough && lag >= 2 && val > bestRebound) {
        bestRebound = val;
      }
    }
    return bestRebound;
  };

  const rowPeriodicity = computeReboundPeriodicity(true);
  const colPeriodicity = computeReboundPeriodicity(false);
  const periodicityScore = Math.max(rowPeriodicity, colPeriodicity);

  const metrics = {
    periodicityScore: Math.round(periodicityScore * 1000) / 1000,
    insideEdgeDensity: Math.round(insideEdgeDensity * 1000) / 1000,
    outerEdgeDensity: Math.round(outerEdgeDensity * 1000) / 1000,
    continuationOuterDensity: Math.round(continuationOuterDensity * 1000) / 1000,
    activeRowFraction: Math.round(activeRowFraction * 1000) / 1000,
    activeColFraction: Math.round(activeColFraction * 1000) / 1000,
    lumaRange
  };

  const effectiveOuter = Math.max(outerEdgeDensity, continuationOuterDensity);

  // Rule A: Periodic stripes / wavy hair / speedlines / screentone continuing into outer ring (even if 1-2 sides hit a panel border).
  // Threshold 0.54 preserves outlined dialogue text drawn directly over busy hair (~0.48) while rejecting pure stripes/hatching (~0.75-0.99).
  if (
    periodicityScore >= 0.54 &&
    outerCount >= 16 &&
    effectiveOuter >= 0.12 &&
    effectiveOuter >= insideEdgeDensity * 0.45
  ) {
    return { isTexture: true, reason: 'PERIODIC_BACKGROUND_TEXTURE', ...metrics };
  }

  // Rule B: Dense high-frequency periodic hatching / screentone filling virtually every row and column
  if (
    (periodicityScore >= 0.56 && activeRowFraction >= 0.8 && activeColFraction >= 0.8) ||
    (insideEdgeDensity >= 0.46 && periodicityScore >= 0.52)
  ) {
    return { isTexture: true, reason: 'STRONG_PERIODIC_PATTERN', ...metrics };
  }

  // Rule C: Dense non-text artwork texture continuing identically outside with no distinct foreground ink layer
  if (
    insideEdgeDensity >= 0.4 &&
    outerCount >= 16 &&
    effectiveOuter >= insideEdgeDensity * 0.78 &&
    Math.abs(insideMeanLuma - outerMeanLuma) < 16 &&
    extremeInkGain < 0.07
  ) {
    return { isTexture: true, reason: 'CONTINUOUS_ARTWORK_TEXTURE', ...metrics };
  }

  // Rule D: Faint low-contrast non-zero background smudge/gradient
  if (lumaRange > 0 && lumaRange < 22 && outerCount >= 16 && effectiveOuter >= insideEdgeDensity * 0.5) {
    return { isTexture: true, reason: 'LOW_CONTRAST_NOISE', ...metrics };
  }

  return { isTexture: false, reason: 'TEXT_LIKE', ...metrics };
}
