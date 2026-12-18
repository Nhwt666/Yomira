(() => {
  const NS = (window.__COMICLENS_NS__ = window.__COMICLENS_NS__ || {});
  if (NS.PageScanner) return;

  const MIN_PAGE_CSS_PX = 300;
  const MAX_WIDTH_TRANSFER = 1280;
  const JPEG_QUALITY = 0.82;
  const MAX_MESSAGE_JPEG_BYTES = 4 * 1024 * 1024;
  const SLICE_HEIGHT = 1600;
  const SLICE_OVERLAP = 200;

  let uidCounter = 1;

  function isOwnElement(el) {
    return Boolean(el.closest?.('#comiclens-toolbar-host, .comiclens-overlay-root, .comiclens-picker-banner'));
  }

  function getElementSrcSignature(el) {
    if (el.tagName === 'IMG') {
      return el.currentSrc || el.getAttribute('src') || '';
    }
    if (el.tagName === 'CANVAS') {
      return `canvas:${el.width}x${el.height}:${el.dataset.comiclensUid || ''}`;
    }
    return '';
  }

  function isComicCandidate(el, manualSet) {
    if (!el || isOwnElement(el)) return false;
    if (manualSet.has(el)) return true;

    const rect = el.getBoundingClientRect();
    if (rect.width < MIN_PAGE_CSS_PX || rect.height < MIN_PAGE_CSS_PX) return false;

    // Filter ultra-wide thin ad banners (aspect ratio > 4:1 wide)
    if (rect.width / Math.max(1, rect.height) > 3.8) return false;

    if (el.tagName === 'IMG') {
      if (!el.complete || el.naturalWidth < 200 || el.naturalHeight < 200) return false;
      const src = el.currentSrc || el.src || '';
      if (!src || src.startsWith('data:image/svg')) return false;
    } else if (el.tagName === 'CANVAS') {
      if (el.width < 250 || el.height < 250) return false;
    }
    return true;
  }

  function estimateSliceCount(el, maxWidth = MAX_WIDTH_TRANSFER) {
    const natW = el.tagName === 'IMG' ? el.naturalWidth : el.width;
    const natH = el.tagName === 'IMG' ? el.naturalHeight : el.height;
    if (!natW || !natH) return 1;
    const scale = natW > maxWidth ? maxWidth / natW : 1;
    const scaledW = Math.round(natW * scale);
    const scaledH = Math.round(natH * scale);
    if (scaledH <= 2200 && scaledH / Math.max(1, scaledW) <= 2.2) return 1;
    const step = SLICE_HEIGHT - SLICE_OVERLAP;
    return Math.max(2, Math.ceil((scaledH - SLICE_OVERLAP) / step));
  }

  function canvasToJpegBase64(canvas, quality = JPEG_QUALITY) {
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) throw new Error('CANVAS_ENCODE_FAILED');
    const base64 = dataUrl.slice(commaIdx + 1);
    const approxBytes = Math.floor((base64.length * 3) / 4);
    return { base64, approxBytes };
  }

  /**
   * Extracts image payload cleanly:
   * - Clean <img> / <canvas> / blob: -> compress via canvas -> Base64 (<= 4 MiB) or sequential slices.
   * - Cross-origin tainted <img> -> returns HTTP(S) URL for authorized worker fetch.
   */
  function extractPagePayload(el, { maxWidth = MAX_WIDTH_TRANSFER, jpegQuality = JPEG_QUALITY } = {}) {
    const natW = el.tagName === 'IMG' ? el.naturalWidth : el.width;
    const natH = el.tagName === 'IMG' ? el.naturalHeight : el.height;
    if (!natW || !natH) {
      return { ok: false, error: 'Ảnh chưa tải xong hoặc kích thước bằng 0.' };
    }

    const src = el.tagName === 'IMG' ? el.currentSrc || el.src || '' : '';
    const isBlobOrCanvas = el.tagName === 'CANVAS' || src.startsWith('blob:') || src.startsWith('data:');

    // For normal HTTP(S) images, attempt clean canvas read first to avoid re-downloading;
    // if tainted by CORS, fall back cleanly to worker URL fetch.
    const scale = natW > maxWidth ? maxWidth / natW : 1;
    const scaledW = Math.max(1, Math.round(natW * scale));
    const scaledH = Math.max(1, Math.round(natH * scale));

    // Check 32M pixel decode guardrail before creating large canvas
    if (natW * natH > 32_000_000) {
      return {
        ok: false,
        code: 'IMAGE_TOO_MANY_PIXELS',
        error: `Ảnh (${natW}×${natH}) vượt giới hạn 32 triệu pixel. Hãy dùng chế độ chụp vùng nhìn thấy.`
      };
    }

    // If huge height (> 8000px scaled) on blob/canvas, encode sequentially as slices so each message stays <= 4 MiB
    const mustPreSlice = isBlobOrCanvas && scaledH > 6400;

    if (!mustPreSlice) {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = scaledW;
        canvas.height = scaledH;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(el, 0, 0, natW, natH, 0, 0, scaledW, scaledH);
        const { base64, approxBytes } = canvasToJpegBase64(canvas, jpegQuality);
        canvas.width = 0;
        canvas.height = 0;
        if (approxBytes <= MAX_MESSAGE_JPEG_BYTES) {
          return {
            ok: true,
            transferType: 'base64',
            imageBase64: base64,
            origWidth: natW,
            origHeight: natH,
            estimatedSlices: estimateSliceCount(el, maxWidth)
          };
        }
        // Exceeded 4 MiB -> fall through to sequential slicing below!
      } catch (err) {
        if (!isBlobOrCanvas && /^https?:/i.test(src)) {
          return {
            ok: true,
            transferType: 'url',
            imageUrl: src,
            origWidth: natW,
            origHeight: natH,
            estimatedSlices: estimateSliceCount(el, maxWidth)
          };
        }
        return {
          ok: false,
          code: 'CANVAS_TAINTED',
          error: `Không đọc được pixel từ ảnh/canvas này (${err.message}). Hãy dùng chế độ chụp vùng nhìn thấy.`
        };
      }
    }

    // Sequential slice iterator for > 4 MiB blob/canvas pages (never holds all slices at once)
    const slicesMeta = [];
    let top = 0;
    let idx = 0;
    while (top < scaledH) {
      const rem = scaledH - top;
      const h = rem <= SLICE_HEIGHT + 180 ? rem : SLICE_HEIGHT;
      const isLast = top + h >= scaledH;
      slicesMeta.push({
        index: idx,
        offsetY: top,
        sliceHeight: h,
        scaledWidth: scaledW,
        scale,
        origWidth: natW,
        origHeight: natH,
        overlapTop: idx === 0 ? 0 : SLICE_OVERLAP,
        overlapBottom: isLast ? 0 : SLICE_OVERLAP
      });
      if (isLast) break;
      top += h - SLICE_OVERLAP;
      idx++;
    }

    return {
      ok: true,
      transferType: 'presliced',
      origWidth: natW,
      origHeight: natH,
      estimatedSlices: slicesMeta.length,
      slicesMeta,
      encodeSliceAt: (sliceMeta) => {
        const canvas = document.createElement('canvas');
        canvas.width = sliceMeta.scaledWidth;
        canvas.height = sliceMeta.sliceHeight;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const srcY = sliceMeta.offsetY / sliceMeta.scale;
        const srcH = sliceMeta.sliceHeight / sliceMeta.scale;
        ctx.drawImage(
          el,
          0,
          srcY,
          natW,
          srcH,
          0,
          0,
          sliceMeta.scaledWidth,
          sliceMeta.sliceHeight
        );
        const encoded = canvasToJpegBase64(canvas, jpegQuality);
        canvas.width = 0;
        canvas.height = 0;
        return encoded;
      }
    };
  }

  class PageScanner {
    constructor({ onPagesChanged, onElementReplaced, onActivePageChanged, onVisibleEnter }) {
      this.onPagesChanged = onPagesChanged;
      this.onElementReplaced = onElementReplaced;
      this.onActivePageChanged = onActivePageChanged;
      this.onVisibleEnter = onVisibleEnter;

      this.manualElements = new Set();
      this.pages = []; // ordered [{ pageKey, pageIndex, el, srcSignature, estimatedSlices }]
      this.elToRecord = new WeakMap();
      this.visibleRatios = new Map();
      this.activePageKey = null;
      this.rescanTimer = null;
      this.pickCleanup = null;

      this._initObservers();
    }

    _initObservers() {
      this.io = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const rec = this.elToRecord.get(entry.target);
            if (!rec) continue;
            if (entry.isIntersecting) {
              this.visibleRatios.set(rec.pageKey, entry.intersectionRatio);
              this.onVisibleEnter?.(rec);
            } else {
              this.visibleRatios.delete(rec.pageKey);
            }
          }
          this._recomputeActivePage();
        },
        { threshold: [0.05, 0.25, 0.5, 0.75] }
      );

      this.mo = new MutationObserver((mutations) => {
        let shouldRescan = false;
        for (const m of mutations) {
          if (m.type === 'attributes' && m.target && (m.target.tagName === 'IMG' || m.target.tagName === 'CANVAS')) {
            const rec = this.elToRecord.get(m.target);
            if (rec) {
              const newSig = getElementSrcSignature(m.target);
              if (newSig && newSig !== rec.srcSignature) {
                const oldKey = rec.pageKey;
                rec.srcSignature = newSig;
                rec.pageKey = `p_${uidCounter++}`;
                this.onElementReplaced?.(oldKey, rec);
              }
            }
            shouldRescan = true;
          } else if (m.type === 'childList' && (m.addedNodes.length || m.removedNodes.length)) {
            shouldRescan = true;
          }
        }
        if (shouldRescan) this.scheduleScan();
      });

      this.mo.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['src', 'srcset', 'data-src', 'width', 'height']
      });

      window.addEventListener('load', () => this.scheduleScan(), { passive: true });
      document.addEventListener(
        'load',
        (e) => {
          if (e.target?.tagName === 'IMG') this.scheduleScan();
        },
        true
      );
    }

    scheduleScan() {
      if (this.rescanTimer) clearTimeout(this.rescanTimer);
      this.rescanTimer = setTimeout(() => this.scanNow(), 180);
    }

    scanNow() {
      const nodes = Array.from(document.querySelectorAll('img, canvas'));
      const validEls = nodes.filter((el) => isComicCandidate(el, this.manualElements));

      // Sort strictly by layout position in document (independent of load timing)
      const measured = validEls.map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          el,
          docTop: rect.top + window.scrollY,
          docLeft: rect.left + window.scrollX
        };
      });
      measured.sort((a, b) => a.docTop - b.docTop || a.docLeft - b.docLeft);

      const newSet = new Set(validEls);
      for (const old of this.pages) {
        if (!newSet.has(old.el)) {
          this.io.unobserve(old.el);
          this.visibleRatios.delete(old.pageKey);
          this.onElementReplaced?.(old.pageKey, null);
        }
      }

      const nextPages = [];
      for (let i = 0; i < measured.length; i++) {
        const { el } = measured[i];
        if (!el.dataset.comiclensUid) {
          el.dataset.comiclensUid = String(uidCounter++);
        }
        const sig = getElementSrcSignature(el);
        let rec = this.elToRecord.get(el);
        if (rec && rec.srcSignature !== sig) {
          const oldKey = rec.pageKey;
          rec.srcSignature = sig;
          rec.pageKey = `p_${uidCounter++}`;
          this.onElementReplaced?.(oldKey, rec);
        }
        if (!rec) {
          rec = {
            pageKey: `p_${uidCounter++}`,
            pageIndex: i,
            el,
            srcSignature: sig,
            estimatedSlices: estimateSliceCount(el)
          };
          this.elToRecord.set(el, rec);
          this.io.observe(el);
        } else {
          rec.pageIndex = i;
          rec.estimatedSlices = estimateSliceCount(el);
        }
        nextPages.push(rec);
      }

      this.pages = nextPages;
      this.onPagesChanged?.(this.pages);
      this._recomputeActivePage();
      return this.pages;
    }

    _recomputeActivePage() {
      let bestKey = null;
      let bestScore = -1;
      const vpCenter = window.innerHeight / 2;

      for (const p of this.pages) {
        const rect = p.el.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
        const visibleH = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
        const centerDist = Math.abs((rect.top + rect.bottom) / 2 - vpCenter);
        const score = visibleH - centerDist * 0.2;
        if (score > bestScore) {
          bestScore = score;
          bestKey = p.pageKey;
        }
      }

      if (!bestKey && this.pages.length > 0) {
        bestKey = this.pages[0].pageKey;
      }

      if (bestKey !== this.activePageKey) {
        this.activePageKey = bestKey;
        const activeRec = this.pages.find((p) => p.pageKey === bestKey) || null;
        this.onActivePageChanged?.(activeRec);
      }
    }

    getActivePage() {
      this._recomputeActivePage();
      return this.pages.find((p) => p.pageKey === this.activePageKey) || this.pages[0] || null;
    }

    getPageByKey(pageKey) {
      return this.pages.find((p) => p.pageKey === pageKey) || null;
    }

    getNextPage(pageIndex) {
      return this.pages.find((p) => p.pageIndex === pageIndex + 1) || null;
    }

    startPickMode(onPicked) {
      this.stopPickMode();
      const banner = document.createElement('div');
      banner.className = 'comiclens-picker-banner';
      banner.textContent = 'Yomira: Nhấp vào ảnh hoặc canvas truyện bị bỏ sót (nhấn Esc để hủy)';
      Object.assign(banner.style, {
        position: 'fixed',
        top: '12px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: '2147483647',
        background: '#09070d',
        color: '#fb7185',
        border: '1px solid #e11d48',
        borderRadius: '8px',
        padding: '8px 14px',
        font: '600 13px/1.4 system-ui, sans-serif',
        boxShadow: '0 8px 24px rgba(0,0,0,0.4)'
      });
      document.documentElement.appendChild(banner);

      let hovered = null;
      let prevOutline = '';

      const onMove = (e) => {
        const target = e.target?.closest?.('img, canvas');
        if (hovered && hovered !== target) {
          hovered.style.outline = prevOutline;
          hovered = null;
        }
        if (target && !isOwnElement(target)) {
          hovered = target;
          prevOutline = target.style.outline;
          target.style.outline = '3px solid #e11d48';
        }
      };

      const onClick = (e) => {
        const target = e.target?.closest?.('img, canvas');
        if (!target || isOwnElement(target)) return;
        e.preventDefault();
        e.stopPropagation();
        this.manualElements.add(target);
        this.stopPickMode();
        this.scanNow();
        const rec = this.elToRecord.get(target);
        onPicked?.(rec);
      };

      const onKey = (e) => {
        if (e.key === 'Escape') this.stopPickMode();
      };

      document.addEventListener('mousemove', onMove, true);
      document.addEventListener('click', onClick, true);
      document.addEventListener('keydown', onKey, true);

      this.pickCleanup = () => {
        if (hovered) hovered.style.outline = prevOutline;
        banner.remove();
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        this.pickCleanup = null;
      };
    }

    stopPickMode() {
      if (this.pickCleanup) this.pickCleanup();
    }

    destroy() {
      this.stopPickMode();
      this.io.disconnect();
      this.mo.disconnect();
    }
  }

  NS.PageScanner = PageScanner;
  NS.extractPagePayload = extractPagePayload;
  NS.estimateSliceCount = estimateSliceCount;
})();
