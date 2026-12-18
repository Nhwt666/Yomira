(() => {
  const NS = (window.__COMICLENS_NS__ = window.__COMICLENS_NS__ || {});
  if (NS.OverlayRenderer) return;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MIN_MASK_FONT_PX = 12;
  const MAX_MASK_FONT_PX = 38;
  const LINE_HEIGHT = 1.22;
  const VN_DIACRITIC_LINE_HEIGHT = 1.28;
  const NARROW_VIEWPORT_MAX_PX = 520;
  const VIETNAMESE_DIACRITIC_RE = /[\u00C0-\u024F\u1E00-\u1EFF]/;
  const FONT_FAMILY = "'ComicLensVN', 'Patrick Hand', 'Comic Sans MS', 'Segoe UI', sans-serif";

  let fontInjected = false;
  let measureCtx = null;

  function getElementSrcSignature(el) {
    if (!el) return '';
    if (el.tagName === 'IMG') {
      return el.currentSrc || el.getAttribute?.('src') || el.src || '';
    }
    if (el.tagName === 'CANVAS') {
      return `canvas:${el.width}x${el.height}:${el.dataset?.comiclensUid || ''}`;
    }
    return '';
  }

  function ensureComicFontLoaded(customFontBase = null) {
    if (fontInjected) return document.fonts?.ready || Promise.resolve();
    fontInjected = true;
    const resolveFont = (file) => {
      if (customFontBase) return `${customFontBase}/${file}`;
      if (typeof chrome !== 'undefined' && chrome.runtime?.getURL) {
        return chrome.runtime.getURL(`assets/fonts/${file}`);
      }
      return null;
    };

    const viUrl = resolveFont('PatrickHand-vietnamese.woff2');
    const latinUrl = resolveFont('PatrickHand-latin.woff2');

    if (viUrl && latinUrl) {
      const style = document.createElement('style');
      style.id = 'comiclens-font-face';
      style.textContent = `
        @font-face {
          font-family: 'ComicLensVN';
          src: url('${viUrl}') format('woff2');
          font-weight: 400 700;
          font-style: normal;
          font-display: swap;
          unicode-range: U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+1EA0-1EF9, U+20AB;
        }
        @font-face {
          font-family: 'ComicLensVN';
          src: url('${latinUrl}') format('woff2');
          font-weight: 400 700;
          font-style: normal;
          font-display: swap;
          unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+2074, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD;
        }
      `;
      document.head?.appendChild(style);
    }
    return document.fonts?.ready || Promise.resolve();
  }

  function getMeasureCtx() {
    if (!measureCtx) {
      const c = document.createElement('canvas');
      measureCtx = c.getContext('2d');
    }
    return measureCtx;
  }

  function parseObjectPos(token, freeSpace) {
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

  function getDocumentCssZoom() {
    const raw = window.getComputedStyle?.(document.documentElement)?.zoom;
    const z = parseFloat(raw);
    return Number.isFinite(z) && z > 0.1 && z < 10 ? z : 1;
  }

  /**
   * Computes exact painted image box in document coordinates,
   * accounting for border, padding, natural dimensions, object-fit, object-position, and CSS zoom.
   */
  function getPaintedImageDocRect(el) {
    const zoom = getDocumentCssZoom();
    const rawRect = el.getBoundingClientRect();
    const rect = {
      left: rawRect.left / zoom,
      top: rawRect.top / zoom,
      width: rawRect.width / zoom,
      height: rawRect.height / zoom
    };
    const cs = window.getComputedStyle(el);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    const bdrL = parseFloat(cs.borderLeftWidth) || 0;
    const bdrR = parseFloat(cs.borderRightWidth) || 0;
    const bdrT = parseFloat(cs.borderTopWidth) || 0;
    const bdrB = parseFloat(cs.borderBottomWidth) || 0;

    const contentW = Math.max(0, rect.width - padL - padR - bdrL - bdrR);
    const contentH = Math.max(0, rect.height - padT - padB - bdrT - bdrB);
    const contentLeft = rect.left + bdrL + padL;
    const contentTop = rect.top + bdrT + padT;

    const natW = el.tagName === 'IMG' ? el.naturalWidth : el.width;
    const natH = el.tagName === 'IMG' ? el.naturalHeight : el.height;

    let renderW = contentW;
    let renderH = contentH;
    let fit = el.tagName === 'IMG' ? cs.objectFit || 'fill' : 'fill';
    if (fit === 'scale-down') {
      fit = natW > contentW || natH > contentH ? 'contain' : 'none';
    }
    if (natW && natH) {
      if (fit === 'contain') {
        const s = Math.min(contentW / natW, contentH / natH);
        renderW = natW * s;
        renderH = natH * s;
      } else if (fit === 'cover') {
        const s = Math.max(contentW / natW, contentH / natH);
        renderW = natW * s;
        renderH = natH * s;
      } else if (fit === 'none') {
        renderW = natW;
        renderH = natH;
      }
    }

    const posTokens = (cs.objectPosition || '50% 50%').trim().split(/\s+/);
    const offX = parseObjectPos(posTokens[0] || '50%', contentW - renderW);
    const offY = parseObjectPos(posTokens[1] || posTokens[0] || '50%', contentH - renderH);
    const scrollX = (window.scrollX || 0) / zoom;
    const scrollY = (window.scrollY || 0) / zoom;

    return {
      left: contentLeft + offX + scrollX,
      top: contentTop + offY + scrollY,
      viewportLeft: contentLeft + offX,
      viewportRight: contentLeft + offX + renderW,
      width: renderW,
      height: renderH,
      clipLeft: contentLeft + scrollX,
      clipTop: contentTop + scrollY,
      clipWidth: contentW,
      clipHeight: contentH
    };
  }

  function wrapLines(text, maxWidth, fontPx, fontWeight = '600', fontStyle = 'normal') {
    const ctx = getMeasureCtx();
    ctx.font = `${fontStyle} ${fontWeight} ${fontPx}px ${FONT_FAMILY}`;
    const measure = (s) => ctx.measureText(s).width;

    const paragraphs = String(text || '').trim().split(/\r?\n/);
    const lines = [];
    for (const para of paragraphs) {
      const words = para.trim().split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      let current = words[0];
      for (let i = 1; i < words.length; i++) {
        const candidate = `${current} ${words[i]}`;
        if (measure(candidate) <= maxWidth) {
          current = candidate;
        } else {
          lines.push(current);
          current = words[i];
        }
      }
      lines.push(current);
    }
    return { lines, measure };
  }

  /**
   * Binary-search font fitter using actual measured comic font widths and Vietnamese diacritic height.
   * Falls back to Callout if text cannot fit cleanly at >= 12 CSS px.
   */
  function fitBubbleFont({ text, boxWidth, boxHeight, fontWeight = '600', fontStyle = 'normal' }) {
    if (!text?.trim()) {
      return { fits: true, fontSize: MIN_MASK_FONT_PX, lines: [], lineHeight: LINE_HEIGHT, fallbackToCallout: false };
    }
    const hasDiacritics = VIETNAMESE_DIACRITIC_RE.test(text);
    const effectiveLineHeight = hasDiacritics ? VN_DIACRITIC_LINE_HEIGHT : LINE_HEIGHT;
    const diacriticPad = (px) => (hasDiacritics ? Math.ceil(px * 0.14) : 0);

    if (boxWidth < 26 || boxHeight < MIN_MASK_FONT_PX * effectiveLineHeight + diacriticPad(MIN_MASK_FONT_PX)) {
      return { fits: false, lineHeight: effectiveLineHeight, fallbackToCallout: true };
    }

    const measureLineBoxHeight = (px) => {
      const ctx = getMeasureCtx();
      ctx.font = `${fontStyle} ${fontWeight} ${px}px ${FONT_FAMILY}`;
      const metrics = ctx.measureText(hasDiacritics ? 'ẾệỔữĐg' : 'Ag');
      const measuredGlyphH =
        Number.isFinite(metrics?.actualBoundingBoxAscent) && Number.isFinite(metrics?.actualBoundingBoxDescent)
          ? metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent
          : 0;
      return Math.max(px * effectiveLineHeight, measuredGlyphH * 1.12);
    };

    const testSize = (px) => {
      const { lines, measure } = wrapLines(text, boxWidth, px, fontWeight, fontStyle);
      const lineBoxH = measureLineBoxHeight(px);
      if (lines.length * lineBoxH + diacriticPad(px) > boxHeight) return { ok: false, lines };
      for (const line of lines) {
        if (measure(line) > boxWidth + 1) return { ok: false, lines };
      }
      return { ok: true, lines };
    };

    const minRes = testSize(MIN_MASK_FONT_PX);
    if (!minRes.ok) {
      return { fits: false, lineHeight: effectiveLineHeight, fallbackToCallout: true };
    }

    let lo = MIN_MASK_FONT_PX;
    let hi = Math.max(
      MIN_MASK_FONT_PX,
      Math.min(MAX_MASK_FONT_PX, Math.floor((boxHeight - diacriticPad(MIN_MASK_FONT_PX)) / effectiveLineHeight))
    );
    let bestPx = MIN_MASK_FONT_PX;
    let bestLines = minRes.lines;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const res = testSize(mid);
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
      fallbackToCallout: false
    };
  }

  function rgbCss(rgb, fallback) {
    if (!Array.isArray(rgb) || rgb.length < 3) return fallback;
    return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
  }

  /**
   * Resolves the active coordinate mapping sub-rectangle within the full painted image.
   * For partial viewport captures (`captureRegion`), maps coordinates strictly within that
   * captured slice (and rescales proportionally if the page zooms/resizes).
   */
  function resolveRenderRegion(imgRect, captureRegion) {
    if (
      !captureRegion ||
      !Number.isFinite(captureRegion.width) ||
      !Number.isFinite(captureRegion.height) ||
      captureRegion.width <= 0 ||
      captureRegion.height <= 0
    ) {
      return { offsetX: 0, offsetY: 0, width: imgRect.width, height: imgRect.height };
    }
    const scaleX =
      Number.isFinite(captureRegion.fullWidth) && captureRegion.fullWidth > 0
        ? imgRect.width / captureRegion.fullWidth
        : 1;
    const scaleY =
      Number.isFinite(captureRegion.fullHeight) && captureRegion.fullHeight > 0
        ? imgRect.height / captureRegion.fullHeight
        : 1;
    return {
      offsetX: Math.max(0, (Number(captureRegion.offsetX) || 0) * scaleX),
      offsetY: Math.max(0, (Number(captureRegion.offsetY) || 0) * scaleY),
      width: captureRegion.width * scaleX,
      height: captureRegion.height * scaleY
    };
  }

  function mapBoxToRenderRect(box, mapRect) {
    const top = mapRect.offsetY + (box[0] / 1000) * mapRect.height;
    const left = mapRect.offsetX + (box[1] / 1000) * mapRect.width;
    const bottom = mapRect.offsetY + (box[2] / 1000) * mapRect.height;
    const right = mapRect.offsetX + (box[3] / 1000) * mapRect.width;
    return {
      top,
      left,
      bottom,
      right,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top)
    };
  }

  class OverlayRenderer {
    constructor({ onRetranslatePage, onCaptureVisiblePage, fontUrl = null } = {}) {
      this.onRetranslatePage = onRetranslatePage;
      this.onCaptureVisiblePage = onCaptureVisiblePage;
      this.mode = 'callout'; // 'original' | 'callout' | 'mask'
      this.showSfx = true;
      this.peekingOriginal = false;
      this.hiddenForCapture = false;
      this.entries = new Map(); // pageKey -> { el, result, status, statusText, errorCode, root, ro, manualOffsets }
      this.rafId = null;

      ensureComicFontLoaded(fontUrl);
      this._bindGlobalLayoutListeners();
    }

    _bindGlobalLayoutListeners() {
      const scheduleResize = () => {
        if (this.rafId) return;
        this.rafId = requestAnimationFrame(() => {
          this.rafId = null;
          this.renderAll();
        });
      };
      const scheduleScroll = () => {
        if (this.rafId) return;
        this.rafId = requestAnimationFrame(() => {
          this.rafId = null;
          for (const [key, entry] of [...this.entries.entries()]) {
            if (!this._isEntryValid(key, entry)) {
              this.removePage(key);
              continue;
            }
            const r = getPaintedImageDocRect(entry.el);
            if (
              Math.abs(r.left - (entry.lastRect?.left ?? -9999)) > 1 ||
              Math.abs(r.top - (entry.lastRect?.top ?? -9999)) > 1 ||
              Math.abs(r.width - (entry.lastRect?.width ?? -9999)) > 1 ||
              Math.abs(r.height - (entry.lastRect?.height ?? -9999)) > 1
            ) {
              this.renderPage(key);
            }
          }
        });
      };
      window.addEventListener('resize', scheduleResize, { passive: true });
      window.addEventListener('scroll', scheduleScroll, { passive: true });
      const vv = window.visualViewport;
      if (vv?.addEventListener) {
        vv.addEventListener('resize', scheduleResize, { passive: true });
        vv.addEventListener('scroll', scheduleScroll, { passive: true });
      }
      this._cleanupGlobal = () => {
        if (this.rafId && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.rafId);
        }
        this.rafId = null;
        window.removeEventListener('resize', scheduleResize);
        window.removeEventListener('scroll', scheduleScroll);
        if (vv?.removeEventListener) {
          vv.removeEventListener('resize', scheduleResize);
          vv.removeEventListener('scroll', scheduleScroll);
        }
      };
    }

    _isEntryValid(pageKey, entry, expectedGeneration = null) {
      if (!entry || this.entries.get(pageKey) !== entry) return false;
      if (expectedGeneration !== null && entry.renderGeneration !== expectedGeneration) return false;
      if (!entry.el || !document.contains(entry.el)) return false;
      const doc = entry.el.ownerDocument || document;
      if (entry.ownerDoc && doc !== entry.ownerDoc) return false;
      if (entry.srcSignature) {
        const liveSig = getElementSrcSignature(entry.el);
        if (liveSig && liveSig !== entry.srcSignature) return false;
      }
      return true;
    }

    _scheduleRenderPage(pageKey) {
      const entry = this.entries.get(pageKey);
      if (!entry || entry.pendingRafId) return;
      const gen = entry.renderGeneration;
      entry.pendingRafId = requestAnimationFrame(() => {
        if (entry) entry.pendingRafId = null;
        if (!this._isEntryValid(pageKey, entry, gen)) return;
        this.renderPage(pageKey, { expectedGeneration: gen });
      });
    }

    setMode(mode) {
      if (!['original', 'callout', 'mask'].includes(mode)) return;
      this.mode = mode;
      const snapshots = [];
      for (const [key, entry] of this.entries.entries()) {
        entry.renderGeneration++;
        snapshots.push({ key, entry, gen: entry.renderGeneration });
      }
      this.renderAll();
      if (mode === 'mask') {
        ensureComicFontLoaded().then(() => {
          if (this.mode !== 'mask') return;
          for (const { key, entry, gen } of snapshots) {
            if (!this._isEntryValid(key, entry, gen)) continue;
            this.renderPage(key, { expectedGeneration: gen });
          }
        });
      }
    }

    setShowSfx(showSfx) {
      this.showSfx = Boolean(showSfx);
      for (const entry of this.entries.values()) {
        entry.renderGeneration++;
      }
      this.renderAll();
    }

    setPeekingOriginal(peeking) {
      const next = Boolean(peeking);
      if (this.peekingOriginal === next) return;
      this.peekingOriginal = next;
      this._applyVisibility();
    }

    setHiddenForCapture(hidden) {
      this.hiddenForCapture = Boolean(hidden);
      this._applyVisibility();
    }

    _applyVisibility() {
      const hideAll = this.hiddenForCapture;
      const hideTranslations = this.peekingOriginal || this.mode === 'original';
      const hideBadge = this.peekingOriginal;
      for (const entry of this.entries.values()) {
        if (!entry.root) continue;
        entry.root.style.visibility = hideAll ? 'hidden' : 'visible';
        if (entry.translationLayer) {
          entry.translationLayer.style.display = hideTranslations ? 'none' : 'block';
          entry.translationLayer.style.pointerEvents = 'none';
        }
        if (entry.badgeBar) {
          entry.badgeBar.style.display = hideBadge ? 'none' : 'flex';
        }
      }
    }

    _ensureEntry(pageKey, el, srcSignature = '') {
      const resolvedSig = srcSignature || getElementSrcSignature(el);
      let entry = this.entries.get(pageKey);
      if (entry && entry.el === el && (!entry.srcSignature || !resolvedSig || entry.srcSignature === resolvedSig)) {
        if (!entry.srcSignature && resolvedSig) entry.srcSignature = resolvedSig;
        return entry;
      }
      if (entry) this.removePage(pageKey);

      const root = document.createElement('div');
      root.className = 'comiclens-overlay-root';
      root.setAttribute('data-comiclens-page', String(pageKey));
      Object.assign(root.style, {
        position: 'absolute',
        left: '0px',
        top: '0px',
        width: '0px',
        height: '0px',
        pointerEvents: 'none',
        zIndex: '2147483000',
        overflow: 'visible',
        fontFamily: 'system-ui, -apple-system, sans-serif'
      });

      const translationLayer = document.createElement('div');
      translationLayer.setAttribute('data-comiclens-role', 'translation-layer');
      Object.assign(translationLayer.style, {
        position: 'absolute',
        inset: '0',
        pointerEvents: 'none',
        overflow: 'visible'
      });

      const badgeBar = document.createElement('div');
      badgeBar.setAttribute('data-comiclens-role', 'badge-bar');
      Object.assign(badgeBar.style, {
        position: 'absolute',
        top: '8px',
        right: '8px',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        pointerEvents: 'auto',
        zIndex: '5'
      });

      root.appendChild(translationLayer);
      root.appendChild(badgeBar);
      document.body.appendChild(root);

      const ro = new ResizeObserver(() => this._scheduleRenderPage(pageKey));
      ro.observe(el);

      entry = {
        pageKey,
        el,
        ownerDoc: el.ownerDocument || document,
        srcSignature: resolvedSig,
        renderGeneration: 1,
        pendingRafId: null,
        root,
        translationLayer,
        badgeBar,
        ro,
        result: null,
        status: 'idle',
        statusText: '',
        errorCode: '',
        fromCache: false,
        missingContext: false,
        manualOffsets: new Map()
      };
      this.entries.set(pageKey, entry);
      return entry;
    }

    setPageStatus(pageKey, el, { status, statusText = '', errorCode = '', fromCache = false, missingContext = false, srcSignature = '' }) {
      const entry = this._ensureEntry(pageKey, el, srcSignature);
      entry.renderGeneration++;
      entry.status = status;
      entry.statusText = statusText;
      entry.errorCode = errorCode;
      entry.fromCache = fromCache;
      entry.missingContext = missingContext;
      this.renderPage(pageKey, { expectedGeneration: entry.renderGeneration });
    }

    setPageResult(
      pageKey,
      el,
      result,
      {
        fromCache = false,
        missingContext = false,
        partialWarning = '',
        pageStatus = null,
        unresolvedMissingText = false,
        hasLockedViolations = false,
        srcSignature = ''
      } = {}
    ) {
      const entry = this._ensureEntry(pageKey, el, srcSignature);
      entry.renderGeneration++;
      const gen = entry.renderGeneration;
      // Treat result as immutable; never mutate caller's object
      entry.result = result;
      const resolvedViolations =
        Boolean(hasLockedViolations) ||
        Boolean(result?.hasLockedViolations) ||
        Boolean(Array.isArray(result?.bubbles) && result.bubbles.some((b) => b && (b.lockedViolation || b.needsReview)));
      const resolvedPartial =
        Boolean(unresolvedMissingText) ||
        Boolean(result?.unresolvedMissingText) ||
        (Array.isArray(result?.failedSlices) && result.failedSlices.length > 0);
      entry.pageStatus =
        pageStatus ||
        result?.pageStatus ||
        (resolvedViolations ? 'NEEDS_REVIEW' : resolvedPartial ? 'PARTIAL' : 'DONE');
      entry.status = 'done';
      entry.fromCache = fromCache;
      entry.missingContext = missingContext;
      entry.statusText =
        partialWarning ||
        (entry.pageStatus === 'NEEDS_REVIEW'
          ? '⚠ Cần kiểm tra xưng hô'
          : entry.pageStatus === 'PARTIAL'
            ? '⚠ Dịch một phần (còn vùng thiếu)'
            : fromCache
              ? 'Cache'
              : 'Đã dịch');
      entry.errorCode = '';
      entry.manualOffsets.clear();
      ensureComicFontLoaded().then(() => {
        if (!this._isEntryValid(pageKey, entry, gen)) return;
        this.renderPage(pageKey, { expectedGeneration: gen });
      });
    }

    removePage(pageKey) {
      const entry = this.entries.get(pageKey);
      if (!entry) return;
      entry.renderGeneration++;
      if (entry.pendingRafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(entry.pendingRafId);
      }
      entry.pendingRafId = null;
      entry.ro?.disconnect();
      entry.translationLayer?.replaceChildren();
      entry.badgeBar?.replaceChildren();
      entry.root?.remove();
      this.entries.delete(pageKey);
    }

    clearAll() {
      for (const key of [...this.entries.keys()]) {
        this.removePage(key);
      }
    }

    renderAll() {
      for (const key of [...this.entries.keys()]) {
        this.renderPage(key);
      }
    }

    renderPage(pageKey, { expectedGeneration = null } = {}) {
      const entry = this.entries.get(pageKey);
      if (!entry) return;
      if (!this._isEntryValid(pageKey, entry, expectedGeneration)) {
        // If invalidated due to DOM removal or currentSrc change (not just older async gen), clean up stale overlay
        if (expectedGeneration === null || entry.renderGeneration === expectedGeneration) {
          this.removePage(pageKey);
        }
        return;
      }

      const imgRect = getPaintedImageDocRect(entry.el);
      if (imgRect.width < 20 || imgRect.height < 20) return;
      entry.lastRect = {
        left: imgRect.left,
        top: imgRect.top,
        width: imgRect.width,
        height: imgRect.height
      };

      Object.assign(entry.root.style, {
        left: `${imgRect.left}px`,
        top: `${imgRect.top}px`,
        width: `${imgRect.width}px`,
        height: `${imgRect.height}px`
      });

      const mapRect = resolveRenderRegion(imgRect, entry.result?.captureRegion);
      entry.badgeBar.style.top = `${Math.round(mapRect.offsetY) + 8}px`;
      this._renderBadgeBar(entry);

      const layer = entry.translationLayer;
      layer.replaceChildren();

      if (!entry.result || !Array.isArray(entry.result.bubbles) || this.mode === 'original') {
        this._applyVisibility();
        return;
      }

      const bubbles = entry.result.bubbles;
      if (bubbles.length === 0) {
        this._applyVisibility();
        return;
      }
      const calloutBubbles = [];
      const maskBubbles = [];
      const sfxBubbles = [];

      if (this.mode === 'callout') {
        for (const b of bubbles) {
          if (b.type === 'sfx' && !this.showSfx) continue;
          calloutBubbles.push(b);
        }
      } else if (this.mode === 'mask') {
        for (const b of bubbles) {
          if (b.type === 'sfx') {
            if (this.showSfx) sfxBubbles.push(b);
            continue;
          }
          const style = b.style || {};
          const blockedByStyle = !style.canSmartMask || style.renderMode === 'callout' || b.forceCallout;
          if (blockedByStyle) {
            calloutBubbles.push(b);
            continue;
          }
          const safe = style.safeTextBox || b.text_box;
          const safeMapped = mapBoxToRenderRect(safe, mapRect);
          const safeW = safeMapped.width;
          const safeH = safeMapped.height;
          const padX = b.type === 'narration' ? 8 : 16;
          const padY = b.type === 'narration' ? 6 : 12;
          const isBold = b.emotion === 'angry' || b.emotion === 'shocked' || b.type === 'narration';
          const isItalic = b.type === 'thought' || b.emotion === 'whisper';
          const fit = fitBubbleFont({
            text: b.translation,
            boxWidth: Math.max(0, safeW - padX),
            boxHeight: Math.max(0, safeH - padY),
            fontWeight: isBold ? '700' : '600',
            fontStyle: isItalic ? 'italic' : 'normal'
          });
          if (fit.fits) {
            maskBubbles.push({ bubble: b, fit, isBold, isItalic });
          } else {
            // If text doesn't fit at >= 12 CSS px, drop BOTH mask & text and fall back this single bubble to Callout
            calloutBubbles.push(b);
          }
        }
      }

      // Render Mode 2 Smart Masks
      for (const item of maskBubbles) {
        this._renderSmartMaskBubble(layer, mapRect, item);
      }

      // Render SFX outlined floating text in Mode 2
      for (const sfx of sfxBubbles) {
        this._renderSfxOutlined(layer, mapRect, sfx);
      }

      // Render Mode 1 Callouts (or per-bubble fallback callouts from Mode 2)
      if (calloutBubbles.length > 0) {
        this._renderCalloutGroup(layer, entry, imgRect, mapRect, calloutBubbles);
      }

      this._applyVisibility();
    }

    _renderBadgeBar(entry) {
      const bar = entry.badgeBar;
      bar.replaceChildren();
      if (entry.status === 'idle') return;

      const pill = document.createElement('span');
      const isErr = entry.status === 'failed' || entry.status === 'paused';
      const isRunning = entry.status === 'running' || entry.status === 'queued' || entry.status === 'retry_wait';
      const isWarn = entry.status === 'done' && (entry.pageStatus === 'PARTIAL' || entry.pageStatus === 'NEEDS_REVIEW');
      pill.setAttribute('data-comiclens-page-status', entry.pageStatus || entry.status);
      Object.assign(pill.style, {
        background: isErr
          ? 'rgba(185, 28, 28, 0.92)'
          : isWarn
            ? 'rgba(180, 83, 9, 0.94)'
            : isRunning
              ? 'rgba(159, 18, 57, 0.94)'
              : 'rgba(11, 8, 16, 0.90)',
        color: '#f4f4f5',
        border: `1px solid ${isErr ? '#fca5a5' : isWarn ? '#fbbf24' : '#f43f5e'}`,
        borderRadius: '999px',
        padding: '3px 9px',
        fontSize: '11px',
        fontWeight: '600',
        maxWidth: '320px',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        boxShadow: '0 2px 8px rgba(0,0,0,0.35)'
      });

      const flags = [];
      if (entry.missingContext) flags.push('Thiếu ngữ cảnh');
      if (entry.result?.isPartialCapture) flags.push('Vùng cắt');
      const suffix = flags.length ? ` · ${flags.join(', ')}` : '';
      pill.textContent = `${entry.statusText || entry.status}${suffix}`;
      pill.title = pill.textContent;
      bar.appendChild(pill);

      if (entry.status === 'done' || entry.status === 'failed') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.textContent = '↻ Dịch lại';
        Object.assign(retryBtn.style, {
          background: 'rgba(11, 8, 16, 0.92)',
          color: '#fb7185',
          border: '1px solid #f43f5e',
          borderRadius: '999px',
          padding: '3px 8px',
          fontSize: '11px',
          fontWeight: '600',
          cursor: 'pointer'
        });
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.onRetranslatePage?.(entry.pageKey);
        });
        bar.appendChild(retryBtn);
      }

      if (
        entry.errorCode === 'ORIGIN_PERMISSION_REQUIRED' ||
        entry.errorCode === 'HTTP_403' ||
        entry.errorCode === 'CANVAS_TAINTED' ||
        entry.errorCode === 'IMAGE_TOO_MANY_PIXELS'
      ) {
        const capBtn = document.createElement('button');
        capBtn.type = 'button';
        capBtn.textContent = '📷 Chụp vùng nhìn thấy';
        Object.assign(capBtn.style, {
          background: '#e11d48',
          color: '#fff',
          border: 'none',
          borderRadius: '999px',
          padding: '3px 9px',
          fontSize: '11px',
          fontWeight: '600',
          cursor: 'pointer'
        });
        capBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.onCaptureVisiblePage?.(entry.pageKey);
        });
        bar.appendChild(capBtn);
      }
    }

    _renderSmartMaskBubble(layer, mapRect, { bubble, fit, isBold, isItalic }) {
      const style = bubble.style || {};
      const maskBox = style.maskBox || bubble.text_box;
      const safeBox = style.safeTextBox || maskBox;

      const maskFill = style.maskFill || null;
      const isGradient = maskFill?.kind === 'linear-gradient' && typeof maskFill.css === 'string';
      const bgColor = rgbCss(style.bgRgb, 'rgb(255, 255, 255)');
      const textColor = rgbCss(style.textRgb, 'rgb(17, 24, 39)');

      // Mask patch covering only text region safely inside bubble interior
      const maskEl = document.createElement('div');
      maskEl.setAttribute('data-comiclens-role', 'mask');
      maskEl.setAttribute('data-comiclens-fill-kind', isGradient ? 'linear-gradient' : 'flat');
      if (bubble.order != null) maskEl.setAttribute('data-comiclens-bubble-order', String(bubble.order));
      const mMapped = mapBoxToRenderRect(maskBox, mapRect);

      Object.assign(maskEl.style, {
        position: 'absolute',
        left: `${mMapped.left}px`,
        top: `${mMapped.top}px`,
        width: `${mMapped.width}px`,
        height: `${mMapped.height}px`,
        background: isGradient ? maskFill.css : bgColor,
        borderRadius: bubble.type === 'narration' ? '3px' : '42% / 36%',
        boxShadow: isGradient ? 'none' : `0 0 6px 3px ${bgColor}`,
        pointerEvents: 'none'
      });
      layer.appendChild(maskEl);

      // Typeset Vietnamese comic text safely centered inside safeTextBox
      const needsReview = Boolean(bubble.lockedViolation || bubble.needsReview);
      const textEl = document.createElement('div');
      textEl.setAttribute('data-comiclens-role', 'mask-text');
      if (bubble.order != null) textEl.setAttribute('data-comiclens-bubble-order', String(bubble.order));
      if (needsReview) textEl.setAttribute('data-comiclens-needs-review', 'true');
      const tMapped = mapBoxToRenderRect(safeBox, mapRect);

      Object.assign(textEl.style, {
        position: 'absolute',
        left: `${tMapped.left}px`,
        top: `${tMapped.top}px`,
        width: `${tMapped.width}px`,
        height: `${tMapped.height}px`,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        color: textColor,
        fontFamily: FONT_FAMILY,
        fontSize: `${fit.fontSize}px`,
        fontWeight: isBold ? '700' : '600',
        fontStyle: isItalic ? 'italic' : 'normal',
        lineHeight: String(fit.lineHeight || LINE_HEIGHT),
        padding: '2px',
        boxSizing: 'border-box',
        ...(needsReview ? { outline: '2px dashed #f59e0b', borderRadius: '6px' } : {}),
        pointerEvents: 'auto',
        userSelect: 'text',
        overflow: 'hidden'
      });
      const reviewNote = needsReview
        ? bubble.lockedViolation?.code === 'LOCKED_PRONOUN_VIOLATION'
          ? `⚠ Cần kiểm tra xưng hô (đã khóa: ${bubble.lockedViolation.expected?.self}/${bubble.lockedViolation.expected?.other})`
          : '⚠ Cần kiểm tra khóa Glossary'
        : '';
      textEl.title = [reviewNote, bubble.original ? `Gốc: ${bubble.original}` : ''].filter(Boolean).join(' · ');

      for (const line of fit.lines) {
        const span = document.createElement('div');
        span.textContent = line;
        textEl.appendChild(span);
      }

      layer.appendChild(textEl);
      if (needsReview) {
        const warnBadge = document.createElement('span');
        warnBadge.setAttribute('data-comiclens-role', 'review-badge');
        if (bubble.order != null) warnBadge.setAttribute('data-comiclens-bubble-order', String(bubble.order));
        warnBadge.textContent = '⚠';
        warnBadge.title = reviewNote;
        Object.assign(warnBadge.style, {
          position: 'absolute',
          left: `${Math.max(0, tMapped.left + tMapped.width - 14)}px`,
          top: `${Math.max(0, tMapped.top - 8)}px`,
          background: '#d97706',
          color: '#fff',
          borderRadius: '999px',
          padding: '0 4px',
          fontSize: '10px',
          fontWeight: '700',
          lineHeight: '15px',
          pointerEvents: 'auto',
          zIndex: '5'
        });
        layer.appendChild(warnBadge);
      }
    }

    _renderSfxOutlined(layer, mapRect, bubble) {
      const box = bubble.text_box || bubble.bubble_box;
      if (!box) return;
      const mapped = mapBoxToRenderRect(box, mapRect);
      const fontSize = Math.max(13, Math.min(28, Math.round(Math.min(mapped.width, mapped.height) * 0.34)));

      const sfxEl = document.createElement('div');
      sfxEl.setAttribute('data-comiclens-role', 'sfx');
      if (bubble.order != null) sfxEl.setAttribute('data-comiclens-bubble-order', String(bubble.order));
      Object.assign(sfxEl.style, {
        position: 'absolute',
        left: `${mapped.left}px`,
        top: `${mapped.top}px`,
        minWidth: `${Math.max(40, mapped.width)}px`,
        minHeight: `${Math.max(22, mapped.height)}px`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        color: '#ffffff',
        fontFamily: FONT_FAMILY,
        fontSize: `${fontSize}px`,
        fontWeight: '800',
        letterSpacing: '0.03em',
        textTransform: 'uppercase',
        textShadow:
          '-2px -2px 0 #0f172a, 2px -2px 0 #0f172a, -2px 2px 0 #0f172a, 2px 2px 0 #0f172a, 0 2px 8px rgba(0,0,0,0.65)',
        pointerEvents: 'none',
        whiteSpace: 'nowrap'
      });
      sfxEl.textContent = bubble.translation;
      layer.appendChild(sfxEl);
    }

    _renderCalloutGroup(layer, entry, imgRect, mapRect, bubbles) {
      const orderedBubbles = bubbles
        .map((b, idx) => ({ b, idx }))
        .sort((a, b) => (a.b.order ?? a.idx + 1) - (b.b.order ?? b.idx + 1) || a.idx - b.idx)
        .map((x) => x.b);

      const zoom = getDocumentCssZoom();
      const vpWidth = (document.documentElement.clientWidth || window.innerWidth) / zoom;
      const leftMarginSpace = Math.max(0, imgRect.viewportLeft - 12);
      const rightMarginSpace = Math.max(0, vpWidth - imgRect.viewportRight - 12);
      const minMarginWidth = 175;
      const hasSideMargins =
        vpWidth > NARROW_VIEWPORT_MAX_PX &&
        (leftMarginSpace >= minMarginWidth || rightMarginSpace >= minMarginWidth);

      // Narrow screen fallback (<= 520px or insufficient side margins): numbered boxes + stacked bottom list
      if (!hasSideMargins) {
        this._renderNarrowListCallouts(layer, imgRect, mapRect, orderedBubbles, vpWidth);
        return;
      }

      const cardWidth = Math.min(240, Math.max(165, Math.max(leftMarginSpace, rightMarginSpace) - 18));
      const safeLeftSpan = Math.max(0, Math.min(leftMarginSpace, imgRect.viewportLeft));
      const safeRightSpan = Math.max(0, Math.min(rightMarginSpace, Math.max(0, vpWidth - imgRect.viewportRight)));

      const svg = document.createElementNS(SVG_NS, 'svg');
      svg.setAttribute('data-comiclens-role', 'callout-svg');
      Object.assign(svg.style, {
        position: 'absolute',
        left: `${-safeLeftSpan}px`,
        top: '0px',
        width: `${Math.min(vpWidth, imgRect.width + safeLeftSpan + safeRightSpan)}px`,
        height: `${imgRect.height + 40}px`,
        pointerEvents: 'none',
        overflow: 'visible'
      });
      const svgOffX = safeLeftSpan;
      layer.appendChild(svg);

      const leftItems = [];
      const rightItems = [];

      orderedBubbles.forEach((b, idx) => {
        const ref = b.bubble_box || b.text_box;
        const mapped = mapBoxToRenderRect(ref, mapRect);
        const bLeft = mapped.left;
        const bRight = mapped.right;
        const bTop = mapped.top;
        const bBottom = mapped.bottom;
        const cx = (bLeft + bRight) / 2;

        let side;
        if (leftMarginSpace >= minMarginWidth && rightMarginSpace >= minMarginWidth) {
          side = cx < imgRect.width / 2 ? 'left' : 'right';
        } else {
          side = leftMarginSpace >= minMarginWidth ? 'left' : 'right';
        }

        const item = {
          id: `${b.order || idx + 1}`,
          bubble: b,
          bLeft,
          bTop,
          bW: bRight - bLeft,
          bH: bBottom - bTop,
          side,
          idealTop: bTop,
          estHeight: Math.max(46, Math.ceil((String(b.translation || '').length / 26) * 19) + 22)
        };
        if (side === 'left') leftItems.push(item);
        else rightItems.push(item);
      });

      const resolveVerticalCollisions = (items) => {
        items.sort((a, b) => a.idealTop - b.idealTop);
        let cursorY = 4;
        for (const item of items) {
          const y = Math.max(cursorY, item.idealTop);
          item.cardTop = y;
          cursorY = y + item.estHeight + 10;
        }
      };

      resolveVerticalCollisions(leftItems);
      resolveVerticalCollisions(rightItems);

      const minCardLeft = 4 - imgRect.viewportLeft;
      const maxCardLeft = vpWidth - 4 - imgRect.viewportLeft - cardWidth;

      const allItems = [...leftItems, ...rightItems];
      for (const item of allItems) {
        const needsReview = Boolean(item.bubble.lockedViolation || item.bubble.needsReview);
        const defaultBorder = needsReview ? 'rgba(245, 158, 11, 0.92)' : 'rgba(244, 63, 94, 0.85)';
        const defaultCardBorder = needsReview ? 'rgba(245, 158, 11, 0.88)' : 'rgba(244, 63, 94, 0.72)';
        const boxEl = document.createElement('div');
        boxEl.setAttribute('data-comiclens-role', 'callout-box');
        boxEl.setAttribute('data-comiclens-bubble-order', item.id);
        if (needsReview) boxEl.setAttribute('data-comiclens-needs-review', 'true');
        const isSfx = item.bubble.type === 'sfx';
        Object.assign(boxEl.style, {
          position: 'absolute',
          left: `${item.bLeft}px`,
          top: `${item.bTop}px`,
          width: `${item.bW}px`,
          height: `${item.bH}px`,
          border: `1.5px ${isSfx ? 'dashed' : 'solid'} ${defaultBorder}`,
          borderRadius: '4px',
          background: needsReview ? 'rgba(245, 158, 11, 0.1)' : 'rgba(244, 63, 94, 0.07)',
          boxSizing: 'border-box',
          pointerEvents: 'auto',
          transition: 'background 0.15s, border-color 0.15s'
        });

        const rawBaseCardLeft =
          item.side === 'left'
            ? -cardWidth - 14
            : imgRect.width + 14;
        const baseCardLeft = Math.max(minCardLeft, Math.min(maxCardLeft, rawBaseCardLeft));
        const manual = entry.manualOffsets.get(item.id) || { dx: 0, dy: 0 };
        let cardLeft = Math.max(minCardLeft, Math.min(maxCardLeft, baseCardLeft + manual.dx));
        let cardTop = item.cardTop + manual.dy;

        const cardEl = document.createElement('div');
        cardEl.setAttribute('data-comiclens-role', 'callout-card');
        cardEl.setAttribute('data-comiclens-bubble-order', item.id);
        if (needsReview) cardEl.setAttribute('data-comiclens-needs-review', 'true');
        Object.assign(cardEl.style, {
          position: 'absolute',
          left: `${cardLeft}px`,
          top: `${cardTop}px`,
          width: `${cardWidth}px`,
          background: 'rgba(10, 8, 15, 0.94)',
          color: '#f4f4f5',
          border: `1px solid ${defaultCardBorder}`,
          borderRadius: '8px',
          padding: '7px 10px',
          fontSize: '13px',
          lineHeight: '1.4',
          boxShadow: '0 4px 14px rgba(0, 0, 0, 0.45)',
          boxSizing: 'border-box',
          pointerEvents: 'auto',
          cursor: 'grab',
          userSelect: 'text',
          zIndex: '2',
          transition: 'border-color 0.15s, box-shadow 0.15s'
        });

        const header = document.createElement('div');
        Object.assign(header.style, {
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontSize: '10px',
          color: needsReview ? '#fbbf24' : '#fda4af',
          marginBottom: '2px',
          userSelect: 'none'
        });
        const orderLabel = document.createElement('span');
        orderLabel.textContent = isSfx ? `#${item.id} SFX` : `#${item.id}`;
        header.appendChild(orderLabel);
        if (needsReview) {
          const warnTag = document.createElement('span');
          warnTag.setAttribute('data-comiclens-role', 'review-badge');
          warnTag.textContent = '⚠ Kiểm tra xưng hô';
          warnTag.style.fontWeight = '700';
          header.appendChild(warnTag);
        } else if (item.bubble.emotion && item.bubble.emotion !== 'neutral') {
          const emo = document.createElement('span');
          emo.textContent = item.bubble.emotion;
          emo.style.opacity = '0.8';
          header.appendChild(emo);
        }

        const body = document.createElement('div');
        body.textContent = item.bubble.translation;

        cardEl.appendChild(header);
        cardEl.appendChild(body);
        const reviewTip = needsReview
          ? item.bubble.lockedViolation?.code === 'LOCKED_PRONOUN_VIOLATION'
            ? `⚠ Vi phạm xưng hô đã khóa (${item.bubble.lockedViolation.expected?.self}/${item.bubble.lockedViolation.expected?.other})`
            : '⚠ Cần kiểm tra khóa Glossary'
          : '';
        if (reviewTip || item.bubble.original) {
          cardEl.title = [reviewTip, item.bubble.original ? `Gốc: ${item.bubble.original}` : ''].filter(Boolean).join(' · ');
        }

        // Leader line connecting bounding box to callout card
        const line = document.createElementNS(SVG_NS, 'line');
        line.setAttribute('stroke', 'rgba(244, 63, 94, 0.78)');
        line.setAttribute('stroke-width', '1.5');
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('r', '3');
        dot.setAttribute('fill', '#f43f5e');

        const updateLine = () => {
          const boxAnchorX = item.side === 'left' ? item.bLeft : item.bLeft + item.bW;
          const boxAnchorY = item.bTop + item.bH / 2;
          const cardAnchorX =
            cardLeft + cardWidth / 2 < boxAnchorX ? cardLeft + cardWidth : cardLeft;
          const cardAnchorY = cardTop + Math.min(26, (cardEl.offsetHeight || 40) / 2);

          line.setAttribute('x1', String(boxAnchorX + svgOffX));
          line.setAttribute('y1', String(boxAnchorY));
          line.setAttribute('x2', String(cardAnchorX + svgOffX));
          line.setAttribute('y2', String(cardAnchorY));
          dot.setAttribute('cx', String(boxAnchorX + svgOffX));
          dot.setAttribute('cy', String(boxAnchorY));
        };

        // Hover highlight pair
        const setHighlight = (on) => {
          boxEl.style.background = on
            ? 'rgba(244, 63, 94, 0.22)'
            : needsReview
              ? 'rgba(245, 158, 11, 0.1)'
              : 'rgba(244, 63, 94, 0.07)';
          boxEl.style.borderColor = on ? '#fde047' : defaultBorder;
          cardEl.style.borderColor = on ? '#fde047' : defaultCardBorder;
          cardEl.style.zIndex = on ? '4' : '2';
          line.setAttribute('stroke', on ? '#fde047' : 'rgba(244, 63, 94, 0.78)');
          line.setAttribute('stroke-width', on ? '2.5' : '1.5');
          dot.setAttribute('fill', on ? '#fde047' : '#f43f5e');
        };
        boxEl.addEventListener('mouseenter', () => setHighlight(true));
        boxEl.addEventListener('mouseleave', () => setHighlight(false));
        cardEl.addEventListener('mouseenter', () => setHighlight(true));
        cardEl.addEventListener('mouseleave', () => setHighlight(false));

        // Pointer drag for callout card
        cardEl.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          const startX = e.clientX;
          const startY = e.clientY;
          const initLeft = cardLeft;
          const initTop = cardTop;
          cardEl.style.cursor = 'grabbing';
          cardEl.setPointerCapture(e.pointerId);

          const onMove = (ev) => {
            const dx = ev.clientX - startX;
            const dy = ev.clientY - startY;
            cardLeft = initLeft + dx;
            cardTop = initTop + dy;
            cardEl.style.left = `${cardLeft}px`;
            cardEl.style.top = `${cardTop}px`;
            entry.manualOffsets.set(item.id, {
              dx: cardLeft - baseCardLeft,
              dy: cardTop - item.cardTop
            });
            updateLine();
          };
          const onUp = (ev) => {
            cardEl.style.cursor = 'grab';
            cardEl.releasePointerCapture(ev.pointerId);
            cardEl.removeEventListener('pointermove', onMove);
            cardEl.removeEventListener('pointerup', onUp);
          };
          cardEl.addEventListener('pointermove', onMove);
          cardEl.addEventListener('pointerup', onUp);
        });

        svg.appendChild(line);
        svg.appendChild(dot);
        layer.appendChild(boxEl);
        layer.appendChild(cardEl);
        updateLine();
      }
    }

    _renderNarrowListCallouts(layer, imgRect, mapRect, bubbles, vpWidth = document.documentElement.clientWidth || window.innerWidth) {
      const maxPanelW = Math.max(120, vpWidth - 8);
      const panelWidth = Math.min(imgRect.width, maxPanelW);
      const minPanelLeft = 4 - imgRect.viewportLeft;
      const maxPanelLeft = vpWidth - 4 - imgRect.viewportLeft - panelWidth;
      const panelLeft = Math.max(minPanelLeft, Math.min(maxPanelLeft, 0));

      const listPanel = document.createElement('div');
      listPanel.setAttribute('data-comiclens-role', 'callout-list');
      Object.assign(listPanel.style, {
        position: 'absolute',
        left: `${panelLeft}px`,
        top: `${mapRect.offsetY + mapRect.height + 6}px`,
        width: `${panelWidth}px`,
        maxWidth: `${maxPanelW}px`,
        background: 'rgba(10, 8, 15, 0.95)',
        color: '#f4f4f5',
        border: '1px solid rgba(244, 63, 94, 0.68)',
        borderRadius: '8px',
        padding: '8px 10px',
        boxSizing: 'border-box',
        pointerEvents: 'auto',
        fontSize: '13px',
        lineHeight: '1.45',
        display: 'flex',
        flexDirection: 'column',
        gap: '5px',
        zIndex: '4'
      });

      bubbles.forEach((b, idx) => {
        const num = b.order || idx + 1;
        const ref = b.bubble_box || b.text_box;
        const mapped = mapBoxToRenderRect(ref, mapRect);
        const bLeft = mapped.left;
        const bTop = mapped.top;
        const bW = mapped.width;
        const bH = mapped.height;

        const boxEl = document.createElement('div');
        boxEl.setAttribute('data-comiclens-role', 'callout-box');
        boxEl.setAttribute('data-comiclens-bubble-order', String(num));
        Object.assign(boxEl.style, {
          position: 'absolute',
          left: `${bLeft}px`,
          top: `${bTop}px`,
          width: `${bW}px`,
          height: `${bH}px`,
          border: '1.5px solid rgba(244, 63, 94, 0.85)',
          borderRadius: '4px',
          pointerEvents: 'none'
        });

        const badge = document.createElement('span');
        badge.textContent = String(num);
        Object.assign(badge.style, {
          position: 'absolute',
          top: '-10px',
          left: '-8px',
          background: '#e11d48',
          color: '#fff',
          borderRadius: '999px',
          padding: '1px 6px',
          fontSize: '10px',
          fontWeight: '700'
        });
        boxEl.appendChild(badge);
        layer.appendChild(boxEl);

        const row = document.createElement('div');
        row.setAttribute('data-comiclens-role', 'callout-list-item');
        row.setAttribute('data-comiclens-bubble-order', String(num));
        const needsReview = Boolean(b.lockedViolation || b.needsReview);
        if (needsReview) row.setAttribute('data-comiclens-needs-review', 'true');
        const tag = document.createElement('strong');
        tag.textContent = needsReview ? `[${num} ⚠] ` : `[${num}] `;
        tag.style.color = needsReview ? '#fbbf24' : '#fb7185';
        const txt = document.createElement('span');
        txt.textContent = b.translation;
        row.appendChild(tag);
        row.appendChild(txt);
        listPanel.appendChild(row);
      });

      layer.appendChild(listPanel);
    }

    destroy() {
      this.clearAll();
      this._cleanupGlobal?.();
    }
  }

  NS.OverlayRenderer = OverlayRenderer;
  NS.getPaintedImageDocRect = getPaintedImageDocRect;
  NS.resolveRenderRegion = resolveRenderRegion;
  NS.mapBoxToRenderRect = mapBoxToRenderRect;
})();
