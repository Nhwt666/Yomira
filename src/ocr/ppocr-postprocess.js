// PP-OCRv5 mobile detection pre/post-processing (DBNet probability map -> unclipped polygons).
// Pure ESM module: runs identically in Web Worker (MV3 offscreen) and Node unit tests.
// Parameters pinned to assets/ocr/ppocrv5_mobile_det.yml.

export const PPOCR_DET_CONFIG = Object.freeze({
  modelName: 'PP-OCRv5_mobile_det',
  colorOrder: 'BGR',
  resizeLong: 960,
  stride: 32,
  scale: 1 / 255,
  mean: Object.freeze([0.485, 0.456, 0.406]),
  std: Object.freeze([0.229, 0.224, 0.225]),
  thresh: 0.3,
  boxThresh: 0.6,
  maxCandidates: 1000,
  unclipRatio: 1.5,
  minArea: 9,
  minSide: 3
});

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Computes exact resize + right/bottom stride-32 padding dimensions for PP-OCRv5_mobile_det.
 * Never crops; preserves aspect ratio; guarantees paddedWidth & paddedHeight are multiples of stride.
 */
export function computeDetectorDimensions(
  srcWidth,
  srcHeight,
  { resizeLong = PPOCR_DET_CONFIG.resizeLong, stride = PPOCR_DET_CONFIG.stride } = {}
) {
  const safeW = Math.max(1, Math.round(Number(srcWidth) || 1));
  const safeH = Math.max(1, Math.round(Number(srcHeight) || 1));
  const maxSide = Math.max(safeW, safeH);
  const ratio = maxSide > resizeLong ? resizeLong / maxSide : 1;

  const scaledWidth = Math.max(1, Math.round(safeW * ratio));
  const scaledHeight = Math.max(1, Math.round(safeH * ratio));
  const paddedWidth = Math.max(stride, Math.ceil(scaledWidth / stride) * stride);
  const paddedHeight = Math.max(stride, Math.ceil(scaledHeight / stride) * stride);

  return {
    srcWidth: safeW,
    srcHeight: safeH,
    scaledWidth,
    scaledHeight,
    padLeft: 0,
    padTop: 0,
    padRight: paddedWidth - scaledWidth,
    padBottom: paddedHeight - scaledHeight,
    paddedWidth,
    paddedHeight,
    scaleX: scaledWidth / safeW,
    scaleY: scaledHeight / safeH
  };
}

/**
 * Converts RGBA pixels (scaledWidth x scaledHeight) into an NCHW Float32Array [1, 3, paddedHeight, paddedWidth]
 * normalized with PP-OCRv5 BGR mean/std and zero-padded on right/bottom edges.
 */
export function rgbaToDetectorTensor(rgba, scaledWidth, scaledHeight, paddedWidth, paddedHeight) {
  const planeSize = paddedWidth * paddedHeight;
  const tensor = new Float32Array(3 * planeSize);
  const { mean, std, scale } = PPOCR_DET_CONFIG;
  const invStd0 = 1 / std[0];
  const invStd1 = 1 / std[1];
  const invStd2 = 1 / std[2];

  for (let y = 0; y < scaledHeight; y++) {
    const srcRow = y * scaledWidth * 4;
    const dstRow = y * paddedWidth;
    for (let x = 0; x < scaledWidth; x++) {
      const s = srcRow + x * 4;
      const d = dstRow + x;
      // BGR channel order per PP-OCRv5 inference.yml
      const b = rgba[s + 2] * scale;
      const g = rgba[s + 1] * scale;
      const r = rgba[s] * scale;
      tensor[d] = (b - mean[0]) * invStd0;
      tensor[planeSize + d] = (g - mean[1]) * invStd1;
      tensor[2 * planeSize + d] = (r - mean[2]) * invStd2;
    }
  }
  return tensor;
}

/** 2D convex hull via Andrew's monotone chain; returns vertices in CCW order. */
export function computeConvexHull(points) {
  if (!points || points.length <= 3) return points ? points.map((p) => [p[0], p[1]]) : [];
  const sorted = points
    .map((p) => [p[0], p[1]])
    .sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

export function polygonAreaAndPerimeter(poly) {
  const n = poly.length;
  if (n < 3) return { area: 0, perimeter: 0 };
  let area2 = 0;
  let perimeter = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = poly[i];
    const [x2, y2] = poly[(i + 1) % n];
    area2 += x1 * y2 - x2 * y1;
    perimeter += Math.hypot(x2 - x1, y2 - y1);
  }
  return { area: Math.abs(area2) * 0.5, perimeter };
}

/**
 * Expands a convex polygon outward by DBNet Vatti offset distance = (area * unclipRatio) / perimeter.
 * Uses outward edge normals averaged at each vertex, clamped to [0, width] x [0, height].
 */
export function unclipPolygon(poly, unclipRatio, width, height) {
  const n = poly.length;
  if (n < 3) return poly;
  const { area, perimeter } = polygonAreaAndPerimeter(poly);
  if (perimeter <= 1e-6 || area <= 1e-6) return poly;
  const dist = (area * unclipRatio) / perimeter;

  // Compute centroid to guarantee outward normal orientation
  let cx = 0;
  let cy = 0;
  for (const [x, y] of poly) {
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;

  const expanded = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i - 1 + n) % n];
    const curr = poly[i];
    const next = poly[(i + 1) % n];

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    let n1x = e1y / l1;
    let n1y = -e1x / l1;
    if ((curr[0] - cx) * n1x + (curr[1] - cy) * n1y < 0) {
      n1x = -n1x;
      n1y = -n1y;
    }

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    let n2x = e2y / l2;
    let n2y = -e2x / l2;
    if ((curr[0] - cx) * n2x + (curr[1] - cy) * n2y < 0) {
      n2x = -n2x;
      n2y = -n2y;
    }

    let nx = n1x + n2x;
    let ny = n1y + n2y;
    const nl = Math.hypot(nx, ny);
    if (nl < 1e-6) {
      const dx = curr[0] - cx;
      const dy = curr[1] - cy;
      const dl = Math.hypot(dx, dy) || 1;
      nx = dx / dl;
      ny = dy / dl;
    } else {
      nx /= nl;
      ny /= nl;
    }

    expanded.push([
      clamp(curr[0] + nx * dist, 0, width),
      clamp(curr[1] + ny * dist, 0, height)
    ]);
  }
  return expanded;
}

/**
 * Extracts text line polygons & bounding boxes from a DBNet probability map (Float32Array, length = width * height).
 * Returns boxes in detector pixel space: { polygon: [[x,y],...], box: [y1, x1, y2, x2], score, area, orientation }.
 */
export function postprocessDbNetProbMap(
  probMap,
  width,
  height,
  {
    thresh = PPOCR_DET_CONFIG.thresh,
    boxThresh = PPOCR_DET_CONFIG.boxThresh,
    unclipRatio = PPOCR_DET_CONFIG.unclipRatio,
    maxCandidates = PPOCR_DET_CONFIG.maxCandidates,
    minArea = PPOCR_DET_CONFIG.minArea,
    minSide = PPOCR_DET_CONFIG.minSide
  } = {}
) {
  if (!probMap || width <= 0 || height <= 0 || probMap.length < width * height) {
    return [];
  }

  const total = width * height;
  const visited = new Uint8Array(total);
  const queueX = new Int32Array(total);
  const queueY = new Int32Array(total);
  const results = [];

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const startIdx = rowOff + x;
      if (visited[startIdx] || probMap[startIdx] < thresh) continue;

      let head = 0;
      let tail = 0;
      visited[startIdx] = 1;
      queueX[tail] = x;
      queueY[tail] = y;
      tail++;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let probSum = 0;
      const boundary = [];

      while (head < tail) {
        const cx = queueX[head];
        const cy = queueY[head];
        head++;
        const cIdx = cy * width + cx;
        probSum += probMap[cIdx];

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        let isBoundary = cx === 0 || cx === width - 1 || cy === 0 || cy === height - 1;

        // 4-connected neighbors
        if (cx > 0) {
          const nIdx = cIdx - 1;
          if (probMap[nIdx] >= thresh) {
            if (!visited[nIdx]) {
              visited[nIdx] = 1;
              queueX[tail] = cx - 1;
              queueY[tail] = cy;
              tail++;
            }
          } else {
            isBoundary = true;
          }
        }
        if (cx + 1 < width) {
          const nIdx = cIdx + 1;
          if (probMap[nIdx] >= thresh) {
            if (!visited[nIdx]) {
              visited[nIdx] = 1;
              queueX[tail] = cx + 1;
              queueY[tail] = cy;
              tail++;
            }
          } else {
            isBoundary = true;
          }
        }
        if (cy > 0) {
          const nIdx = cIdx - width;
          if (probMap[nIdx] >= thresh) {
            if (!visited[nIdx]) {
              visited[nIdx] = 1;
              queueX[tail] = cx;
              queueY[tail] = cy - 1;
              tail++;
            }
          } else {
            isBoundary = true;
          }
        }
        if (cy + 1 < height) {
          const nIdx = cIdx + width;
          if (probMap[nIdx] >= thresh) {
            if (!visited[nIdx]) {
              visited[nIdx] = 1;
              queueX[tail] = cx;
              queueY[tail] = cy + 1;
              tail++;
            }
          } else {
            isBoundary = true;
          }
        }

        if (isBoundary) {
          boundary.push([cx, cy]);
        }
      }

      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (tail < minArea || Math.min(bw, bh) < minSide) continue;

      // Mean probability over component pixels
      const score = probSum / tail;
      if (score < boxThresh) continue;

      const hull =
        boundary.length >= 3
          ? computeConvexHull(boundary)
          : [
              [minX, minY],
              [maxX + 1, minY],
              [maxX + 1, maxY + 1],
              [minX, maxY + 1]
            ];

      const unclipped =
        hull.length >= 3
          ? unclipPolygon(hull, unclipRatio, width, height)
          : [
              [minX, minY],
              [maxX + 1, minY],
              [maxX + 1, maxY + 1],
              [minX, maxY + 1]
            ];

      let uMinX = width;
      let uMinY = height;
      let uMaxX = 0;
      let uMaxY = 0;
      for (const [px, py] of unclipped) {
        if (px < uMinX) uMinX = px;
        if (px > uMaxX) uMaxX = px;
        if (py < uMinY) uMinY = py;
        if (py > uMaxY) uMaxY = py;
      }

      const boxW = Math.max(1, uMaxX - uMinX);
      const boxH = Math.max(1, uMaxY - uMinY);
      const orientation = boxH > boxW * 1.35 ? 'vertical' : 'horizontal';

      results.push({
        polygon: unclipped,
        box: [uMinY, uMinX, uMaxY, uMaxX],
        score: Math.round(score * 10000) / 10000,
        area: Math.round(boxW * boxH),
        orientation
      });
    }
  }

  results.sort((a, b) => b.score - a.score);
  return results.length > maxCandidates ? results.slice(0, maxCandidates) : results;
}
