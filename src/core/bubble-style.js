export const MIN_SMART_MASK_FONT_PX = 12;
export const MAX_SMART_MASK_FONT_PX = 40;
export const UNIFORM_BG_MAX_STDDEV = 22;
export const MAX_BORDER_EDGE_RATIO = 0.16;
export const GRADIENT_MAX_RMS_ERROR = 12;
export const GRADIENT_MAX_EDGE_RATIO = 0.1;
export const MAX_PROTECTED_EDGE_SCORE = 0.16;

const VIETNAMESE_DIACRITIC_RE = /[\u00C0-\u024F\u1E00-\u1EFF]/;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function relativeLuminance(r, g, b) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function chooseContrastTextColor(rgb) {
  const lum = relativeLuminance(rgb[0], rgb[1], rgb[2]);
  return lum > 0.42 ? [17, 24, 39] : [248, 250, 252];
}

export function rgbToCss(rgb, alpha = 1) {
  if (alpha >= 1) return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/**
 * Solves a 3x3 symmetric linear system for planar gradient fitting:
 *   c(nx, ny) = a + bx * nx + by * ny
 * Returns null if sample geometry is degenerate.
 */
function fitLinearPlane(samples, channelIndex) {
  const n = samples.length;
  if (n < 12) return null;

  let s01 = 0;
  let s02 = 0;
  let s11 = 0;
  let s12 = 0;
  let s22 = 0;
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;

  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const x = s.nx;
    const y = s.ny;
    const v = s.rgb[channelIndex];
    s01 += x;
    s02 += y;
    s11 += x * x;
    s12 += x * y;
    s22 += y * y;
    b0 += v;
    b1 += x * v;
    b2 += y * v;
  }

  // Determinant of symmetric 3x3 matrix [[n, s01, s02], [s01, s11, s12], [s02, s12, s22]]
  const m00 = s11 * s22 - s12 * s12;
  const m01 = -(s01 * s22 - s12 * s02);
  const m02 = s01 * s12 - s11 * s02;
  const det = n * m00 + s01 * m01 + s02 * m02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-6) return null;

  const m11 = n * s22 - s02 * s02;
  const m12 = -(n * s12 - s01 * s02);
  const m22 = n * s11 - s01 * s01;

  const a = (m00 * b0 + m01 * b1 + m02 * b2) / det;
  const bx = (m01 * b0 + m11 * b1 + m12 * b2) / det;
  const by = (m02 * b0 + m12 * b1 + m22 * b2) / det;
  if (!Number.isFinite(a) || !Number.isFinite(bx) || !Number.isFinite(by)) return null;
  return { a, bx, by };
}

/**
 * Attempts a guarded linear-gradient fit over sampled bubble ring pixels.
 * Only succeeds when the RMS fit error is strictly below threshold and
 * predicted colors remain physically valid without damaging borders.
 */
function fitGuardedLinearGradient(samples) {
  if (!samples || samples.length < 16) return null;
  const pR = fitLinearPlane(samples, 0);
  const pG = fitLinearPlane(samples, 1);
  const pB = fitLinearPlane(samples, 2);
  if (!pR || !pG || !pB) return null;

  let sqErr = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const er = s.rgb[0] - (pR.a + pR.bx * s.nx + pR.by * s.ny);
    const eg = s.rgb[1] - (pG.a + pG.bx * s.nx + pG.by * s.ny);
    const eb = s.rgb[2] - (pB.a + pB.bx * s.nx + pB.by * s.ny);
    sqErr += (er * er + eg * eg + eb * eb) / 3;
  }
  const rmsError = Math.round(Math.sqrt(sqErr / samples.length) * 10) / 10;
  if (rmsError > GRADIENT_MAX_RMS_ERROR) return null;

  // Reject wild extrapolation at mask corners
  for (const [cx, cy] of [
    [-0.5, -0.5],
    [0.5, -0.5],
    [-0.5, 0.5],
    [0.5, 0.5]
  ]) {
    for (const p of [pR, pG, pB]) {
      const val = p.a + p.bx * cx + p.by * cy;
      if (val < -24 || val > 279) return null;
    }
  }

  // Pick dominant slope axis across RGB channels
  const magR = pR.bx * pR.bx + pR.by * pR.by;
  const magG = pG.bx * pG.bx + pG.by * pG.by;
  const magB = pB.bx * pB.bx + pB.by * pB.by;
  const dom = magR >= magG && magR >= magB ? pR : magG >= magB ? pG : pB;
  const mag = Math.hypot(dom.bx, dom.by);
  if (mag < 12) return null; // too flat to be a meaningful gradient

  const ux = dom.bx / mag;
  const uy = dom.by / mag;
  // CSS linear-gradient angle: 0deg = bottom->top, 90deg = left->right, 180deg = top->bottom
  const angleDeg = (Math.round((Math.atan2(ux, -uy) * 180) / Math.PI) + 360) % 360;

  const evalRgb = (t) => [
    clamp(Math.round(pR.a + pR.bx * (ux * t) + pR.by * (uy * t)), 0, 255),
    clamp(Math.round(pG.a + pG.bx * (ux * t) + pG.by * (uy * t)), 0, 255),
    clamp(Math.round(pB.a + pB.bx * (ux * t) + pB.by * (uy * t)), 0, 255)
  ];

  const startRgb = evalRgb(-0.5);
  const centerRgb = evalRgb(0);
  const endRgb = evalRgb(0.5);

  return {
    kind: 'linear-gradient',
    angleDeg,
    startRgb,
    centerRgb,
    endRgb,
    rmsError,
    css: `linear-gradient(${angleDeg}deg, ${rgbToCss(startRgb)}, ${rgbToCss(endRgb)})`
  };
}

/**
 * Samples pixels in the ring around text_box inside bubble_box to estimate
 * background color, uniformity (stddev), guarded linear gradient fit, and
 * protected artwork/border intrusion (edgeRatio / protectedEdgeScore).
 * Emits structured RenderPlan fields while preserving full backward compatibility.
 */
export function analyzeBubbleBackground({
  rgba,
  imgWidth,
  imgHeight,
  bubbleBox, // normalized 0..1000
  textBox, // normalized 0..1000
  type = 'speech',
  forceCallout = false,
  enableEnhancedMask = true
}) {
  const isSfx = type === 'sfx';
  const defaultReason = isSfx ? 'SFX_OUTLINE' : forceCallout ? 'FORCED_CALLOUT' : 'NO_BUBBLE_BOX';
  const fallbackResult = {
    canSmartMask: false,
    renderMode: isSfx ? 'sfx' : 'callout',
    maskFill: null,
    bgRgb: [255, 255, 255],
    textRgb: [17, 24, 39],
    colorStdDev: 999,
    edgeRatio: 1,
    protectedEdgeScore: 1,
    safeTextBox: textBox,
    maskBox: textBox,
    reason: defaultReason,
    fallbackReason: defaultReason
  };

  if (forceCallout || isSfx || !bubbleBox || !textBox || !rgba || imgWidth <= 0 || imgHeight <= 0) {
    return fallbackResult;
  }

  const toPx = (box) => [
    clamp(Math.floor((box[0] / 1000) * imgHeight), 0, imgHeight - 1),
    clamp(Math.floor((box[1] / 1000) * imgWidth), 0, imgWidth - 1),
    clamp(Math.ceil((box[2] / 1000) * imgHeight), 1, imgHeight),
    clamp(Math.ceil((box[3] / 1000) * imgWidth), 1, imgWidth)
  ];

  const bPx = toPx(bubbleBox);
  const tPx = toPx(textBox);

  const bH = bPx[2] - bPx[0];
  const bW = bPx[3] - bPx[1];
  if (bH < 14 || bW < 14) {
    return { ...fallbackResult, reason: 'BUBBLE_TOO_SMALL', fallbackReason: 'BUBBLE_TOO_SMALL' };
  }

  // Inset bubble slightly to avoid sampling the comic's black ink bubble outline itself
  const insetY = Math.max(2, Math.round(bH * 0.06));
  const insetX = Math.max(2, Math.round(bW * 0.06));
  const ringY1 = Math.min(bPx[2] - 1, bPx[0] + insetY);
  const ringX1 = Math.min(bPx[3] - 1, bPx[1] + insetX);
  const ringY2 = Math.max(ringY1 + 1, bPx[2] - insetY);
  const ringX2 = Math.max(ringX1 + 1, bPx[3] - insetX);

  const rs = [];
  const gs = [];
  const bs = [];
  const ringSamples = [];
  let edgeSamples = 0;
  let strongTextureSamples = 0;
  let totalRingSamples = 0;

  let step = Math.max(1, Math.floor(Math.min(bW, bH) / 36));
  // Use an odd step + alternating row phase to avoid aliasing with 2px manga screentones
  if (step > 1 && step % 2 === 0) step += 1;

  const isElliptical = type !== 'narration';
  const ellCx = (bPx[1] + bPx[3]) / 2;
  const ellCy = (bPx[0] + bPx[2]) / 2;
  // Inscribed ellipse (0.86 radii) keeps sampling strictly inside oval speech/thought interiors
  // so the 4 exterior rectangle corners never sample the black bubble outline or outside panel art.
  const ellRx = Math.max(1, (bW / 2) * 0.86);
  const ellRy = Math.max(1, (bH / 2) * 0.86);

  for (let y = ringY1, rowIdx = 0; y < ringY2; y += step, rowIdx++) {
    const xOffset = step > 1 ? rowIdx % 2 : 0;
    const dyNorm = isElliptical ? (y - ellCy) / ellRy : 0;
    const dySq = dyNorm * dyNorm;
    if (isElliptical && dySq > 1) continue;
    for (let x = ringX1 + xOffset; x < ringX2; x += step) {
      if (isElliptical) {
        const dxNorm = (x - ellCx) / ellRx;
        if (dxNorm * dxNorm + dySq > 1) continue;
      }
      // Sample pixels inside bubble ring OUTSIDE text_box
      const insideText = y >= tPx[0] && y < tPx[2] && x >= tPx[1] && x < tPx[3];
      if (insideText) continue;

      const idx = (y * imgWidth + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      rs.push(r);
      gs.push(g);
      bs.push(b);
      ringSamples.push({
        nx: (x - ellCx) / bW,
        ny: (y - ellCy) / bH,
        rgb: [r, g, b]
      });
      totalRingSamples++;

      // Local gradient magnitude to detect artwork/border lines intruding into the ring
      if (x + 1 < imgWidth && y + 1 < imgHeight) {
        const idxR = (y * imgWidth + (x + 1)) * 4;
        const idxD = ((y + 1) * imgWidth + x) * 4;
        const gx = Math.abs(r - rgba[idxR]) + Math.abs(g - rgba[idxR + 1]) + Math.abs(b - rgba[idxR + 2]);
        const gy = Math.abs(r - rgba[idxD]) + Math.abs(g - rgba[idxD + 1]) + Math.abs(b - rgba[idxD + 2]);
        const mag = gx + gy;
        if (mag > 95) edgeSamples++;
        if (mag > 160) strongTextureSamples++;
      }
    }
  }

  // Fallback: if text_box completely filled bubble_box, sample thin perimeter inside text_box edges
  if (totalRingSamples < 12) {
    for (let x = ringX1; x < ringX2; x += step) {
      for (const y of [ringY1, Math.max(ringY1, ringY2 - 1)]) {
        const idx = (y * imgWidth + x) * 4;
        const r = rgba[idx];
        const g = rgba[idx + 1];
        const b = rgba[idx + 2];
        rs.push(r);
        gs.push(g);
        bs.push(b);
        ringSamples.push({
          nx: (x - ellCx) / bW,
          ny: (y - ellCy) / bH,
          rgb: [r, g, b]
        });
        totalRingSamples++;
      }
    }
  }

  if (totalRingSamples === 0) {
    return { ...fallbackResult, reason: 'NO_SAMPLES', fallbackReason: 'NO_SAMPLES' };
  }

  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.floor(s.length / 2)];
  };

  let bgRgb = [median(rs), median(gs), median(bs)];

  // Compute RMS color deviation from median background color
  let sqSum = 0;
  for (let i = 0; i < rs.length; i++) {
    const dr = rs[i] - bgRgb[0];
    const dg = gs[i] - bgRgb[1];
    const db = bs[i] - bgRgb[2];
    sqSum += (dr * dr + dg * dg + db * db) / 3;
  }
  const colorStdDev = Math.round(Math.sqrt(sqSum / rs.length) * 10) / 10;
  const edgeRatio = Math.round((edgeSamples / Math.max(1, totalRingSamples)) * 1000) / 1000;
  const strongRatio = strongTextureSamples / Math.max(1, totalRingSamples);
  const protectedEdgeScore = Math.round(clamp(Math.max(edgeRatio, strongRatio * 1.4), 0, 1) * 1000) / 1000;

  // Wider safeTextBox: safe bubble interior for Vietnamese font fitting & word-wrap
  const insetRatio = type === 'narration' ? 0.07 : 0.12;
  const safePadY = Math.round((bubbleBox[2] - bubbleBox[0]) * insetRatio);
  const safePadX = Math.round((bubbleBox[3] - bubbleBox[1]) * insetRatio);
  const safeTextBox = [
    clamp(bubbleBox[0] + safePadY, 0, 1000),
    clamp(bubbleBox[1] + safePadX, 0, 1000),
    clamp(bubbleBox[2] - safePadY, 0, 1000),
    clamp(bubbleBox[3] - safePadX, 0, 1000)
  ];

  // Tight maskBox: covers only original ink (textBox) + minimal safety pad,
  // strictly clamped away from bubble border & protected art edges.
  const innerPadY = Math.max(2, Math.round((bubbleBox[2] - bubbleBox[0]) * 0.04));
  const innerPadX = Math.max(2, Math.round((bubbleBox[3] - bubbleBox[1]) * 0.04));
  const padMaskY = Math.max(2, Math.round((textBox[2] - textBox[0]) * 0.05));
  const padMaskX = Math.max(2, Math.round((textBox[3] - textBox[1]) * 0.05));
  const maskBox = [
    clamp(Math.max(bubbleBox[0] + innerPadY, textBox[0] - padMaskY), 0, 1000),
    clamp(Math.max(bubbleBox[1] + innerPadX, textBox[1] - padMaskX), 0, 1000),
    clamp(Math.min(bubbleBox[2] - innerPadY, textBox[2] + padMaskY), 0, 1000),
    clamp(Math.min(bubbleBox[3] - innerPadX, textBox[3] + padMaskX), 0, 1000)
  ];

  const maskValid = maskBox[2] - maskBox[0] >= 4 && maskBox[3] - maskBox[1] >= 4;
  const isUniform = colorStdDev <= UNIFORM_BG_MAX_STDDEV;
  const isClearOfBorder = edgeRatio <= MAX_BORDER_EDGE_RATIO && protectedEdgeScore <= MAX_PROTECTED_EDGE_SCORE;

  let maskFill = null;
  let gradientFit = null;
  if (isUniform && isClearOfBorder && maskValid) {
    maskFill = {
      kind: 'flat',
      bgRgb,
      css: rgbToCss(bgRgb)
    };
  } else if (
    enableEnhancedMask &&
    !isUniform &&
    maskValid &&
    edgeRatio <= GRADIENT_MAX_EDGE_RATIO &&
    protectedEdgeScore <= MAX_PROTECTED_EDGE_SCORE
  ) {
    gradientFit = fitGuardedLinearGradient(ringSamples);
    if (gradientFit) {
      bgRgb = gradientFit.centerRgb;
      maskFill = {
        kind: 'linear-gradient',
        angleDeg: gradientFit.angleDeg,
        startRgb: gradientFit.startRgb,
        endRgb: gradientFit.endRgb,
        rmsError: gradientFit.rmsError,
        css: gradientFit.css
      };
    }
  }

  const canSmartMask = Boolean(maskFill);
  const renderMode = canSmartMask ? 'mask' : 'callout';

  let reason = 'OK';
  if (canSmartMask && gradientFit) reason = 'OK_GRADIENT';
  else if (!canSmartMask) {
    if (!isUniform) reason = 'COMPLEX_BG';
    else if (!isClearOfBorder) reason = 'NEAR_BORDER_ART';
    else if (!maskValid) reason = 'SMALL_SAFE_AREA';
    else reason = 'FALLBACK_CALLOUT';
  }

  // For gradients, pick text color with safe contrast against the midpoint
  const textRgb = chooseContrastTextColor(bgRgb);

  return {
    canSmartMask,
    renderMode,
    maskFill,
    bgRgb,
    textRgb,
    colorStdDev,
    edgeRatio,
    protectedEdgeScore,
    safeTextBox,
    maskBox,
    reason,
    fallbackReason: canSmartMask ? null : reason
  };
}

/**
 * Wraps text into lines within maxWidth using the supplied measurement callback.
 */
export function wrapTextToWidth(text, maxWidth, fontSize, measureWidth) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [''];

  const paragraphs = cleaned.split(/\r?\n/);
  const lines = [];

  for (const para of paragraphs) {
    const words = para.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }

    let current = words[0];
    // If a single word exceeds maxWidth, keep it so binary search shrinks font size (or falls back to Callout)
    for (let i = 1; i < words.length; i++) {
      const candidate = `${current} ${words[i]}`;
      if (measureWidth(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = words[i];
      }
    }
    lines.push(current);
  }

  return lines;
}

/**
 * Binary-search font fitter for Mode 2 Smart Mask.
 * Accounts for Vietnamese diacritics height (ascender/descender clearance) and word-wrap.
 * Returns `{ fits: false, fallbackToCallout: true, fallbackReason: 'TEXT_OVERFLOW' }`
 * if text cannot fit at >= 12 CSS px.
 */
export function fitTextBinarySearch({
  text,
  boxWidth,
  boxHeight,
  minFontPx = MIN_SMART_MASK_FONT_PX,
  maxFontPx = MAX_SMART_MASK_FONT_PX,
  lineHeight = 1.22,
  measureWidth = (str, px) => str.length * px * 0.56
}) {
  if (!text || !text.trim()) {
    return { fits: true, fontSize: minFontPx, lines: [''], lineHeight, fallbackToCallout: false, fallbackReason: null };
  }
  const hasDiacritics = VIETNAMESE_DIACRITIC_RE.test(text);
  const effectiveLineHeight = hasDiacritics ? Math.max(lineHeight, 1.28) : lineHeight;
  const diacriticPad = (px) => (hasDiacritics ? Math.ceil(px * 0.14) : 0);

  if (boxWidth < minFontPx * 2 || boxHeight < minFontPx * effectiveLineHeight + diacriticPad(minFontPx)) {
    return {
      fits: false,
      fontSize: minFontPx,
      lines: [text],
      lineHeight: effectiveLineHeight,
      fallbackToCallout: true,
      fallbackReason: 'TEXT_OVERFLOW'
    };
  }

  const checkFits = (px) => {
    const lines = wrapTextToWidth(text, boxWidth, px, measureWidth);
    const totalH = lines.length * px * effectiveLineHeight + diacriticPad(px);
    if (totalH > boxHeight) return { ok: false, lines };
    for (const line of lines) {
      if (measureWidth(line, px) > boxWidth + 0.5) {
        return { ok: false, lines };
      }
    }
    return { ok: true, lines };
  };

  // First check minimum readable size (12 CSS px) — if it doesn't fit, fall back to Callout
  const minCheck = checkFits(minFontPx);
  if (!minCheck.ok) {
    return {
      fits: false,
      fontSize: minFontPx,
      lines: minCheck.lines,
      lineHeight: effectiveLineHeight,
      fallbackToCallout: true,
      fallbackReason: 'TEXT_OVERFLOW'
    };
  }

  let lo = minFontPx;
  let hi = Math.max(minFontPx, Math.min(maxFontPx, Math.floor((boxHeight - diacriticPad(minFontPx)) / effectiveLineHeight)));
  let bestPx = minFontPx;
  let bestLines = minCheck.lines;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const res = checkFits(mid);
    if (res.ok) {
      bestPx = mid;
      bestLines = res.lines;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return {
    fits: true,
    fontSize: bestPx,
    lines: bestLines,
    lineHeight: effectiveLineHeight,
    fallbackToCallout: false,
    fallbackReason: null
  };
}

/**
 * Builds a complete per-bubble RenderPlan combining background analysis with
 * viewport-space Vietnamese font fitting. If text overflows (< 12 CSS px), drops
 * BOTH mask & text and falls back that single bubble to Callout.
 */
export function buildBubbleRenderPlan({
  bubbleId = '',
  style,
  text = '',
  safeWidthPx = 0,
  safeHeightPx = 0,
  type = 'speech',
  forceCallout = false,
  measureWidth
}) {
  const s = style || {};
  const basePlan = {
    bubbleId: String(bubbleId || ''),
    renderMode: type === 'sfx' ? 'sfx' : 'callout',
    maskFill: null,
    bgRgb: s.bgRgb || [255, 255, 255],
    textRgb: s.textRgb || [17, 24, 39],
    maskBox: s.maskBox || null,
    safeTextBox: s.safeTextBox || null,
    protectedEdgeScore: Number.isFinite(s.protectedEdgeScore) ? s.protectedEdgeScore : 1,
    fallbackReason: type === 'sfx' ? 'SFX_OUTLINE' : forceCallout ? 'FORCED_CALLOUT' : s.fallbackReason || s.reason || 'FALLBACK_CALLOUT',
    fit: null
  };

  if (type === 'sfx' || forceCallout || !s.canSmartMask) {
    return basePlan;
  }

  const fit = fitTextBinarySearch({
    text,
    boxWidth: safeWidthPx,
    boxHeight: safeHeightPx,
    ...(measureWidth ? { measureWidth } : {})
  });

  if (!fit.fits) {
    return {
      ...basePlan,
      renderMode: 'callout',
      maskFill: null,
      fallbackReason: 'TEXT_OVERFLOW',
      fit
    };
  }

  return {
    ...basePlan,
    renderMode: 'mask',
    maskFill: s.maskFill || { kind: 'flat', bgRgb: basePlan.bgRgb, css: rgbToCss(basePlan.bgRgb) },
    fallbackReason: null,
    fit
  };
}

function parseObjectPositionToken(token, freeSpace) {
  if (!token) return freeSpace * 0.5;
  const t = token.trim().toLowerCase();
  if (t === 'left' || t === 'top') return 0;
  if (t === 'center') return freeSpace * 0.5;
  if (t === 'right' || t === 'bottom') return freeSpace;
  if (t.endsWith('%')) {
    const pct = parseFloat(t);
    return Number.isFinite(pct) ? (pct / 100) * freeSpace : freeSpace * 0.5;
  }
  if (t.endsWith('px')) {
    const px = parseFloat(t);
    return Number.isFinite(px) ? px : freeSpace * 0.5;
  }
  return freeSpace * 0.5;
}

/**
 * Computes the painted image rectangle relative to an <img> element's content box,
 * accounting for object-fit and object-position.
 */
export function computeRenderedImageRect({
  elementWidth,
  elementHeight,
  naturalWidth,
  naturalHeight,
  objectFit = 'fill',
  objectPosition = '50% 50%'
}) {
  if (!elementWidth || !elementHeight || !naturalWidth || !naturalHeight) {
    return { left: 0, top: 0, width: elementWidth || 0, height: elementHeight || 0 };
  }

  let fit = objectFit || 'fill';
  if (fit === 'scale-down') {
    fit = naturalWidth > elementWidth || naturalHeight > elementHeight ? 'contain' : 'none';
  }

  let renderW = elementWidth;
  let renderH = elementHeight;

  if (fit === 'contain') {
    const scale = Math.min(elementWidth / naturalWidth, elementHeight / naturalHeight);
    renderW = naturalWidth * scale;
    renderH = naturalHeight * scale;
  } else if (fit === 'cover') {
    const scale = Math.max(elementWidth / naturalWidth, elementHeight / naturalHeight);
    renderW = naturalWidth * scale;
    renderH = naturalHeight * scale;
  } else if (fit === 'none') {
    renderW = naturalWidth;
    renderH = naturalHeight;
  }

  const posTokens = String(objectPosition || '50% 50%').trim().split(/\s+/);
  const posX = parseObjectPositionToken(posTokens[0] || '50%', elementWidth - renderW);
  const posY = parseObjectPositionToken(posTokens[1] || posTokens[0] || '50%', elementHeight - renderH);

  return {
    left: posX,
    top: posY,
    width: renderW,
    height: renderH
  };
}
