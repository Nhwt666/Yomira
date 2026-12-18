const BG_MATCH_TOLERANCE = 34;
const INK_CONTRAST_THRESHOLD = 46;
const MAX_BUBBLE_AREA_FRACTION = 0.36;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function luma(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function colorDist(r1, g1, b1, r2, g2, b2) {
  return Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2));
}

function normToPx(box, w, h) {
  return [
    clamp(Math.floor((box[0] / 1000) * h), 0, h - 1),
    clamp(Math.floor((box[1] / 1000) * w), 0, w - 1),
    clamp(Math.ceil((box[2] / 1000) * h), 1, h),
    clamp(Math.ceil((box[3] / 1000) * w), 1, w)
  ];
}

function pxToNorm(pxBox, w, h) {
  const y1 = clamp(Math.round((pxBox[0] / h) * 1000), 0, 1000);
  const x1 = clamp(Math.round((pxBox[1] / w) * 1000), 0, 1000);
  const y2 = clamp(Math.round((pxBox[2] / h) * 1000), 0, 1000);
  const x2 = clamp(Math.round((pxBox[3] / w) * 1000), 0, 1000);
  if (y2 - y1 < 4 || x2 - x1 < 4) return null;
  return [y1, x1, y2, x2];
}

/**
 * Estimates dominant bubble background RGB inside the seed region (quantized 16-bin mode)
 * and returns a prioritized list of candidate background seeds (margin/corners + center)
 * so flood-fill never gets trapped inside an enclosed glyph hole (e.g. Hanzi `回`, `口`, Korean `ㅇ`, Latin `O`).
 */
function findSeedCandidatesAndBgColor(rgba, w, h, seedPx) {
  const [y1, x1, y2, x2] = seedPx;
  const bins = new Map();
  const step = Math.max(1, Math.floor(Math.min(x2 - x1, y2 - y1) / 28));

  for (let y = y1; y < y2; y += step) {
    for (let x = x1; x < x2; x += step) {
      const idx = (y * w + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      let entry = bins.get(key);
      if (!entry) {
        entry = { count: 0, rSum: 0, gSum: 0, bSum: 0 };
        bins.set(key, entry);
      }
      entry.count++;
      entry.rSum += r;
      entry.gSum += g;
      entry.bSum += b;
    }
  }

  let best = null;
  for (const entry of bins.values()) {
    if (!best || entry.count > best.count) best = entry;
  }
  if (!best || best.count < 4) return null;

  const bgRgb = [
    Math.round(best.rSum / best.count),
    Math.round(best.gSum / best.count),
    Math.round(best.bSum / best.count)
  ];

  // Probe 9 anchor positions strictly inside the central core of seedPx (radius <= 0.22 from center).
  // All anchors stay well inside oval/elliptical speech bubbles (never leaking into exterior rectangle corners),
  // while stepping far enough from (0.5, 0.5) to escape enclosed glyph holes (e.g. Hanzi `回`, `口`, Korean `ㅇ`, Latin `O`).
  const sw = x2 - x1;
  const sh = y2 - y1;
  const anchors = [
    [0.5, 0.5],
    [0.5, 0.34],
    [0.5, 0.66],
    [0.34, 0.5],
    [0.66, 0.5],
    [0.38, 0.38],
    [0.62, 0.38],
    [0.38, 0.62],
    [0.62, 0.62]
  ];

  const seeds = [];
  const seen = new Set();
  for (const [fx, fy] of anchors) {
    const tx = clamp(Math.round(x1 + sw * fx), x1, x2 - 1);
    const ty = clamp(Math.round(y1 + sh * fy), y1, y2 - 1);
    let bestPt = null;
    let bestDistSq = Infinity;
    const rad = Math.max(4, Math.round(Math.min(sw, sh) * 0.14));
    const sy1 = Math.max(y1, ty - rad);
    const sy2 = Math.min(y2, ty + rad + 1);
    const sx1 = Math.max(x1, tx - rad);
    const sx2 = Math.min(x2, tx + rad + 1);
    for (let y = sy1; y < sy2; y++) {
      for (let x = sx1; x < sx2; x++) {
        const idx = (y * w + x) * 4;
        if (colorDist(rgba[idx], rgba[idx + 1], rgba[idx + 2], bgRgb[0], bgRgb[1], bgRgb[2]) <= 22) {
          const dSq = (x - tx) * (x - tx) + (y - ty) * (y - ty);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestPt = [x, y];
          }
        }
      }
    }
    if (bestPt) {
      const k = `${bestPt[0]},${bestPt[1]}`;
      if (!seen.has(k)) {
        seen.add(k);
        seeds.push(bestPt);
      }
    }
  }

  return seeds.length ? { seeds, bgRgb } : null;
}

function normBoxIoU(a, b) {
  if (!a || !b) return 0;
  const iy1 = Math.max(a[0], b[0]);
  const ix1 = Math.max(a[1], b[1]);
  const iy2 = Math.min(a[2], b[2]);
  const ix2 = Math.min(a[3], b[3]);
  const ih = Math.max(0, iy2 - iy1);
  const iw = Math.max(0, ix2 - ix1);
  const inter = ih * iw;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function collidesWithOtherBubble(candidateBox, originalBox, otherBubbles) {
  if (!candidateBox || !Array.isArray(otherBubbles) || otherBubbles.length === 0) return false;
  for (const other of otherBubbles) {
    if (!other || other.type === 'sfx') continue;
    const otherText = other.text_box || other.bubble_box;
    if (!otherText) continue;
    const ocx = (otherText[1] + otherText[3]) / 2;
    const ocy = (otherText[0] + otherText[2]) / 2;
    const otherCenterInCand =
      ocx >= candidateBox[1] && ocx <= candidateBox[3] && ocy >= candidateBox[0] && ocy <= candidateBox[2];
    const otherCenterInOrig =
      originalBox &&
      ocx >= originalBox[1] &&
      ocx <= originalBox[3] &&
      ocy >= originalBox[0] &&
      ocy <= originalBox[2];
    if (otherCenterInCand && !otherCenterInOrig) return true;

    const candIoU = normBoxIoU(candidateBox, otherText);
    const origIoU = originalBox ? normBoxIoU(originalBox, otherText) : 0;
    if (candIoU > 0.22 && candIoU > origIoU + 0.1) return true;

    // Also catch a large refined bubble swallowing >= 25% of another bubble's text box
    const otherArea = Math.max(1, (otherText[2] - otherText[0]) * (otherText[3] - otherText[1]));
    const interArea = (box) => {
      if (!box) return 0;
      const ih = Math.max(0, Math.min(box[2], otherText[2]) - Math.max(box[0], otherText[0]));
      const iw = Math.max(0, Math.min(box[3], otherText[3]) - Math.max(box[1], otherText[1]));
      return ih * iw;
    };
    const candCover = interArea(candidateBox) / otherArea;
    const origCover = interArea(originalBox) / otherArea;
    if (candCover > 0.25 && candCover > origCover + 0.1) return true;
  }
  return false;
}

/**
 * Refines a single comic bubble's `bubble_box` and `text_box` using local pixel geometry:
 * 1. Bounded 4-connected flood-fill from multi-point bubble background seeds recovers exact enclosed interior.
 * 2. Topological ink extraction inside the enclosed interior finds pixel-tight text bounds
 *    (handling vertical JA/ZH, horizontal KO/EN, and shifted/under-sized Vision LLM boxes).
 * 3. Integrates matched local TextRegion bounds when provided and rejects refinements colliding into another bubble.
 * Returns original boxes safely whenever the region is open/unenclosed (SFX, complex art).
 */
export function refineSingleBubbleBox({
  rgba,
  imgWidth,
  imgHeight,
  bubble,
  detectedTextBoxNorm = null,
  otherBubbles = null
}) {
  if (!rgba || !imgWidth || !imgHeight || !bubble || bubble.type === 'sfx') {
    return { bubble, refined: false, reason: 'SKIPPED' };
  }

  const detNorm = detectedTextBoxNorm || bubble.detectedTextBoxNorm || null;
  const refBox = detNorm || bubble.text_box || bubble.bubble_box;
  if (!refBox) return { bubble, refined: false, reason: 'NO_BOX' };

  const refPx = normToPx(refBox, imgWidth, imgHeight);
  const refW = refPx[3] - refPx[1];
  const refH = refPx[2] - refPx[0];
  if (refW < 6 || refH < 6) return { bubble, refined: false, reason: 'TOO_SMALL' };

  // Expand seed lookup slightly if bubble_box exists
  const seedRegion = bubble.bubble_box
    ? normToPx(bubble.bubble_box, imgWidth, imgHeight)
    : [
        clamp(refPx[0] - Math.round(refH * 0.15), 0, imgHeight - 1),
        clamp(refPx[1] - Math.round(refW * 0.15), 0, imgWidth - 1),
        clamp(refPx[2] + Math.round(refH * 0.15), 1, imgHeight),
        clamp(refPx[3] + Math.round(refW * 0.15), 1, imgWidth)
      ];

  const seedInfo = findSeedCandidatesAndBgColor(rgba, imgWidth, imgHeight, seedRegion);
  if (!seedInfo) return { bubble, refined: false, reason: 'NO_SEED' };

  const { seeds, bgRgb } = seedInfo;
  const bgLuma = luma(bgRgb[0], bgRgb[1], bgRgb[2]);

  // Define bounded search window around AI prediction (generous enough to recover shifted/narrow boxes)
  const padX = Math.max(Math.round(imgWidth * 0.16), Math.round(refW * 0.85));
  const padY = Math.max(Math.round(imgHeight * 0.14), Math.round(refH * 0.85));
  const winX1 = clamp(Math.min(refPx[1], seedRegion[1]) - padX, 0, imgWidth - 1);
  const winY1 = clamp(Math.min(refPx[0], seedRegion[0]) - padY, 0, imgHeight - 1);
  const winX2 = clamp(Math.max(refPx[3], seedRegion[3]) + padX, 1, imgWidth);
  const winY2 = clamp(Math.max(refPx[2], seedRegion[2]) + padY, 1, imgHeight);
  const winW = winX2 - winX1;
  const winH = winY2 - winY1;

  // Multi-seed bounded 4-connected BFS: each component gets its own numeric label in `labels`
  // so we never re-explore a component and can pick the largest valid enclosed interior
  // (ignoring tiny trapped glyph holes like inside `回`, `口`, `ㅇ`, `O` and ignoring open panel leaks).
  const labels = new Uint16Array(winW * winH);
  const queueX = new Int32Array(winW * winH);
  const queueY = new Int32Array(winW * winH);
  const maxAllowedPixels = Math.floor(imgWidth * imgHeight * MAX_BUBBLE_AREA_FRACTION);
  const refArea = refW * refH;
  const refCx = (refPx[1] + refPx[3]) / 2;
  const refCy = (refPx[0] + refPx[2]) / 2;

  let bestComp = null;
  let lastRejectReason = 'OPEN_BACKGROUND';
  let compId = 0;

  for (const [sx, sy] of seeds) {
    const startLx = sx - winX1;
    const startLy = sy - winY1;
    if (startLx < 0 || startLx >= winW || startLy < 0 || startLy >= winH) continue;
    if (labels[startLy * winW + startLx] !== 0) continue; // already explored by an earlier seed

    compId++;
    let head = 0;
    let tail = 0;
    labels[startLy * winW + startLx] = compId;
    queueX[tail] = startLx;
    queueY[tail] = startLy;
    tail++;

    let minX = startLx;
    let maxX = startLx;
    let minY = startLy;
    let maxY = startLy;
    let touchTop = false;
    let touchBottom = false;
    let touchLeft = false;
    let touchRight = false;
    let leaked = false;

    while (head < tail) {
      const lx = queueX[head];
      const ly = queueY[head];
      head++;

      if (lx < minX) minX = lx;
      if (lx > maxX) maxX = lx;
      if (ly < minY) minY = ly;
      if (ly > maxY) maxY = ly;
      if (lx === 0) touchLeft = true;
      if (lx === winW - 1) touchRight = true;
      if (ly === 0) touchTop = true;
      if (ly === winH - 1) touchBottom = true;

      if (tail > maxAllowedPixels) {
        leaked = true;
        lastRejectReason = 'LEAKED_AREA';
        break;
      }

      if (lx > 0) {
        const vIdx = ly * winW + (lx - 1);
        if (labels[vIdx] === 0) {
          const pIdx = ((ly + winY1) * imgWidth + (lx - 1 + winX1)) * 4;
          if (colorDist(rgba[pIdx], rgba[pIdx + 1], rgba[pIdx + 2], bgRgb[0], bgRgb[1], bgRgb[2]) <= BG_MATCH_TOLERANCE) {
            labels[vIdx] = compId;
            queueX[tail] = lx - 1;
            queueY[tail] = ly;
            tail++;
          }
        }
      }
      if (lx + 1 < winW) {
        const vIdx = ly * winW + (lx + 1);
        if (labels[vIdx] === 0) {
          const pIdx = ((ly + winY1) * imgWidth + (lx + 1 + winX1)) * 4;
          if (colorDist(rgba[pIdx], rgba[pIdx + 1], rgba[pIdx + 2], bgRgb[0], bgRgb[1], bgRgb[2]) <= BG_MATCH_TOLERANCE) {
            labels[vIdx] = compId;
            queueX[tail] = lx + 1;
            queueY[tail] = ly;
            tail++;
          }
        }
      }
      if (ly > 0) {
        const vIdx = (ly - 1) * winW + lx;
        if (labels[vIdx] === 0) {
          const pIdx = ((ly - 1 + winY1) * imgWidth + (lx + winX1)) * 4;
          if (colorDist(rgba[pIdx], rgba[pIdx + 1], rgba[pIdx + 2], bgRgb[0], bgRgb[1], bgRgb[2]) <= BG_MATCH_TOLERANCE) {
            labels[vIdx] = compId;
            queueX[tail] = lx;
            queueY[tail] = ly - 1;
            tail++;
          }
        }
      }
      if (ly + 1 < winH) {
        const vIdx = (ly + 1) * winW + lx;
        if (labels[vIdx] === 0) {
          const pIdx = ((ly + 1 + winY1) * imgWidth + (lx + winX1)) * 4;
          if (colorDist(rgba[pIdx], rgba[pIdx + 1], rgba[pIdx + 2], bgRgb[0], bgRgb[1], bgRgb[2]) <= BG_MATCH_TOLERANCE) {
            labels[vIdx] = compId;
            queueX[tail] = lx;
            queueY[tail] = ly + 1;
            tail++;
          }
        }
      }
    }

    if (leaked) continue;

    // Reject open background flood-fills (leaking out on >= 3 window borders or filling > 88% of search window)
    const touchedSides = Number(touchTop) + Number(touchBottom) + Number(touchLeft) + Number(touchRight);
    const fillFraction = tail / Math.max(1, winW * winH);
    if (touchedSides >= 3 || fillFraction > 0.88) {
      lastRejectReason = 'OPEN_BACKGROUND';
      continue;
    }

    const bW = maxX - minX + 1;
    const bH = maxY - minY + 1;
    const bBoxArea = bW * bH;
    // Reject tiny trapped glyph holes (e.g. inside `回`, `口`, `O`) that are tiny relative to the AI box
    if (bW < 14 || bH < 14 || bBoxArea < refArea * 0.35) {
      lastRejectReason = 'TINY_INTERIOR';
      continue;
    }

    // Must enclose or substantially overlap the AI refBox (prevents jumping to an adjacent bubble)
    const absY1 = winY1 + minY;
    const absX1 = winX1 + minX;
    const absY2 = winY1 + maxY + 1;
    const absX2 = winX1 + maxX + 1;
    const interW = Math.max(0, Math.min(absX2, refPx[3]) - Math.max(absX1, refPx[1]));
    const interH = Math.max(0, Math.min(absY2, refPx[2]) - Math.max(absY1, refPx[0]));
    const interFrac = (interW * interH) / Math.max(1, refArea);
    const containsCenter = refCx >= absX1 && refCx <= absX2 && refCy >= absY1 && refCy <= absY2;
    if (!containsCenter && interFrac < 0.25) {
      lastRejectReason = 'DISJOINT_INTERIOR';
      continue;
    }

    // Score by IoU with the AI seedRegion (prefers the bubble itself over any larger surrounding panel background)
    const sInterW = Math.max(0, Math.min(absX2, seedRegion[3]) - Math.max(absX1, seedRegion[1]));
    const sInterH = Math.max(0, Math.min(absY2, seedRegion[2]) - Math.max(absY1, seedRegion[0]));
    const sInter = sInterW * sInterH;
    const sArea = (seedRegion[3] - seedRegion[1]) * (seedRegion[2] - seedRegion[0]);
    const seedIoU = sInter / Math.max(1, bBoxArea + sArea - sInter);

    if (!bestComp || seedIoU > bestComp.seedIoU) {
      bestComp = { compId, pixelCount: tail, seedIoU, minX, maxX, minY, maxY, bW, bH };
    }
  }

  if (!bestComp) {
    return { bubble, refined: false, reason: lastRejectReason };
  }

  const { compId: winCompId, minX, maxX, minY, maxY, bW, bH } = bestComp;

  // Exact enclosed bubble interior bounding box in image pixel space
  const bubblePx = [winY1 + minY, winX1 + minX, winY1 + maxY + 1, winX1 + maxX + 1];

  // Pass 2: Extract text ink pixels strictly enclosed inside the winning bubble interior.
  // For each row/col inside the flood-filled bubble, compute [rowLeft[y], rowRight[y]] and [colTop[x], colBot[x]]
  // of winning-component background pixels — any high-contrast non-visited pixel strictly inside those interior chords
  // is guaranteed to be enclosed text ink (NOT outside panel art or the outer bubble border!).
  const rowLeft = new Int32Array(bH).fill(-1);
  const rowRight = new Int32Array(bH).fill(-1);
  const colTop = new Int32Array(bW).fill(-1);
  const colBot = new Int32Array(bW).fill(-1);

  for (let dy = 0; dy < bH; dy++) {
    const ly = minY + dy;
    const rowOff = ly * winW;
    for (let dx = 0; dx < bW; dx++) {
      if (labels[rowOff + minX + dx] === winCompId) {
        if (rowLeft[dy] === -1) rowLeft[dy] = dx;
        rowRight[dy] = dx;
        if (colTop[dx] === -1) colTop[dx] = dy;
        colBot[dx] = dy;
      }
    }
  }

  // Erode 2px inward from the interior chord boundary to exclude antialiased bubble-outline border pixels
  const borderGuard = Math.max(2, Math.round(Math.min(bW, bH) * 0.025));
  const inkRowCounts = new Int32Array(bH);
  const inkColCounts = new Int32Array(bW);
  let totalInkPixels = 0;

  for (let dy = 0; dy < bH; dy++) {
    const l = rowLeft[dy];
    const r = rowRight[dy];
    if (l === -1 || r - l <= borderGuard * 2) continue;
    const imgY = winY1 + minY + dy;
    for (let dx = l + borderGuard; dx <= r - borderGuard; dx++) {
      const t = colTop[dx];
      const b = colBot[dx];
      if (t === -1 || dy < t + borderGuard || dy > b - borderGuard) continue;
      if (labels[(minY + dy) * winW + (minX + dx)] === winCompId) continue;

      const pIdx = (imgY * imgWidth + (winX1 + minX + dx)) * 4;
      const pLuma = luma(rgba[pIdx], rgba[pIdx + 1], rgba[pIdx + 2]);
      if (Math.abs(pLuma - bgLuma) >= INK_CONTRAST_THRESHOLD) {
        inkRowCounts[dy]++;
        inkColCounts[dx]++;
        totalInkPixels++;
      }
    }
  }

  // Determine tight text bounding box from ink projections (filtering isolated 1px speckles)
  let tMinY = -1;
  let tMaxY = -1;
  let tMinX = -1;
  let tMaxX = -1;
  const minRowInk = Math.max(2, Math.floor(bW * 0.01));
  const minColInk = Math.max(2, Math.floor(bH * 0.01));

  if (totalInkPixels >= 8) {
    for (let dy = 0; dy < bH; dy++) {
      if (inkRowCounts[dy] >= minRowInk) {
        if (tMinY === -1) tMinY = dy;
        tMaxY = dy;
      }
    }
    for (let dx = 0; dx < bW; dx++) {
      if (inkColCounts[dx] >= minColInk) {
        if (tMinX === -1) tMinX = dx;
        tMaxX = dx;
      }
    }
  }

  const refinedBubbleNorm = pxToNorm(bubblePx, imgWidth, imgHeight);
  let refinedTextNorm = bubble.text_box;

  if (tMinY !== -1 && tMinX !== -1 && tMaxY > tMinY + 2 && tMaxX > tMinX + 2) {
    const pad = Math.max(2, Math.round(Math.min(imgWidth, imgHeight) * 0.003));
    const textPx = [
      clamp(winY1 + minY + tMinY - pad, bubblePx[0], bubblePx[2] - 1),
      clamp(winX1 + minX + tMinX - pad, bubblePx[1], bubblePx[3] - 1),
      clamp(winY1 + minY + tMaxY + 1 + pad, bubblePx[0] + 1, bubblePx[2]),
      clamp(winX1 + minX + tMaxX + 1 + pad, bubblePx[1] + 1, bubblePx[3])
    ];
    const candidateTextNorm = pxToNorm(textPx, imgWidth, imgHeight);
    if (candidateTextNorm) {
      refinedTextNorm = candidateTextNorm;
    }
  } else if (detNorm) {
    // When ink extraction is sparse, clamp matched detector text box strictly inside enclosed bubble interior
    const detPx = normToPx(detNorm, imgWidth, imgHeight);
    const clippedPx = [
      clamp(detPx[0], bubblePx[0], bubblePx[2] - 1),
      clamp(detPx[1], bubblePx[1], bubblePx[3] - 1),
      clamp(detPx[2], bubblePx[0] + 1, bubblePx[2]),
      clamp(detPx[3], bubblePx[1] + 1, bubblePx[3])
    ];
    const candidateTextNorm = pxToNorm(clippedPx, imgWidth, imgHeight);
    if (candidateTextNorm) {
      refinedTextNorm = candidateTextNorm;
    }
  }

  if (!refinedBubbleNorm) {
    return { bubble, refined: false, reason: 'INVALID_NORM' };
  }

  // Reject refined bubble if it expands/collides into another bubble's territory
  const origBubbleRef = bubble.bubble_box || bubble.text_box;
  if (collidesWithOtherBubble(refinedBubbleNorm, origBubbleRef, otherBubbles)) {
    return { bubble, refined: false, reason: 'COLLIDES_OTHER_BUBBLE' };
  }

  return {
    bubble: {
      ...bubble,
      bubble_box: refinedBubbleNorm,
      text_box: refinedTextNorm,
      forceCallout: false, // recovered both exact bubble_box & text_box
      boxRefined: true
    },
    refined: true,
    reason: 'OK'
  };
}

/**
 * Refines all eligible speech/thought/narration bubbles against clean RGBA image pixels.
 * Automatically checks sibling bubble collisions and uses matched TextRegions when provided.
 */
export function refineBubblesWithPixels({ bubbles, rgba, imgWidth, imgHeight, regions = null }) {
  if (!Array.isArray(bubbles) || bubbles.length === 0 || !rgba || !imgWidth || !imgHeight) {
    return bubbles || [];
  }
  const regionById = new Map();
  if (Array.isArray(regions)) {
    for (const r of regions) {
      if (r?.regionId && r?.box) regionById.set(r.regionId, r);
    }
  }
  return bubbles.map((b, idx) => {
    let detNorm = b.detectedTextBoxNorm || null;
    if (!detNorm && Array.isArray(b.regionIds) && b.regionIds.length > 0) {
      const matched = regionById.get(b.regionIds[0]);
      if (matched?.box) {
        detNorm = pxToNorm(matched.box, imgWidth, imgHeight);
      }
    }
    const others = bubbles.length > 1 ? bubbles.filter((_, j) => j !== idx) : null;
    return refineSingleBubbleBox({
      rgba,
      imgWidth,
      imgHeight,
      bubble: b,
      detectedTextBoxNorm: detNorm,
      otherBubbles: others
    }).bubble;
  });
}
