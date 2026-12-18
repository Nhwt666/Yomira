(() => {
  if (window.__COMICLENS_INJECTED__) return;
  window.__COMICLENS_INJECTED__ = true;

  const NS = window.__COMICLENS_NS__ || {};
  const { PageScanner, OverlayRenderer, FloatingToolbar, extractPagePayload, getPaintedImageDocRect } = NS;

  if (!PageScanner || !OverlayRenderer || !FloatingToolbar) {
    console.error('[ComicLens] Missing content modules.');
    return;
  }

  let settings = null;
  let scope = { seriesId: '', chapterId: '', chapterNumber: null };
  let seriesMemory = null;
  let autoScroll = false;
  let direction = 'auto';
  let stylePreset = 'auto';
  let userChangedMode = false;
  let userChangedSfx = false;
  const translatedKeys = new Set();
  const requestedKeys = new Set();
  const prefetchedKeys = new Set(); // tracks low-priority prefetches so dwelling on them can boost priority
  const cancelledJobIds = new Set();
  const pendingCaptureQueues = new Map(); // pageKey -> buffered JOB_UPDATEs while CAPTURE_VISIBLE_REGION awaits
  const requestSrcByPageKey = new Map(); // pageKey -> srcSignature at translation request time
  let sliceUploadChain = Promise.resolve(); // serializes presliced uploads per tab (plan: one slice at a time, never overlapping sessions)
  let captureInProgress = false;
  let lastGatewayQuota = null;
  const dwellTimers = new Map(); // pageKey -> timerId (per-page reading-pace dwell)
  const AUTO_SCROLL_DWELL_MS = 450; // skip pages scrolled past rapidly without wasting quota

  function getLiveSrcSignature(el) {
    if (!el) return '';
    if (el.tagName === 'IMG') {
      return el.currentSrc || el.getAttribute?.('src') || el.src || '';
    }
    if (el.tagName === 'CANVAS') {
      return `canvas:${el.width}x${el.height}:${el.dataset?.comiclensUid || ''}`;
    }
    return '';
  }

  function invalidateStalePage(pageKey) {
    const oldTimer = dwellTimers.get(pageKey);
    if (oldTimer) {
      clearTimeout(oldTimer);
      dwellTimers.delete(pageKey);
    }
    renderer.removePage(pageKey);
    translatedKeys.delete(pageKey);
    requestedKeys.delete(pageKey);
    prefetchedKeys.delete(pageKey);
    pendingCaptureQueues.delete(pageKey);
    requestSrcByPageKey.delete(pageKey);
  }

  function isPrefetchAllowed() {
    if (!lastGatewayQuota || typeof lastGatewayQuota !== 'object') return true;
    if (lastGatewayQuota.prefetchRecommended === false) return false;
    if (lastGatewayQuota.quotaMode === 'conserve' || lastGatewayQuota.quotaMode === 'exhausted') return false;
    if (typeof lastGatewayQuota.globalBudgetPercentUsed === 'number' && lastGatewayQuota.globalBudgetPercentUsed >= 65) {
      return false;
    }
    if (typeof lastGatewayQuota.clientDailyRemaining === 'number' && lastGatewayQuota.clientDailyRemaining <= 3) {
      return false;
    }
    return true;
  }

  function markJobCancelled(jobId) {
    if (!jobId) return;
    cancelledJobIds.add(jobId);
    if (cancelledJobIds.size > 100) {
      const oldest = cancelledJobIds.values().next().value;
      cancelledJobIds.delete(oldest);
    }
  }

  function formatMetricsText(m) {
    if (!m || typeof m !== 'object') return null;
    const totalTok = (m.inputTokens || 0) + (m.outputTokens || 0);
    return `${m.requests || 0} req · ${totalTok} tok`;
  }

  // Active lane + model shown on the toolbar and in the per-lane consent modal
  function formatProviderLabel(s) {
    if (!s) return '';
    const auto = s.routingMode === 'auto' ? ' (Auto)' : '';
    switch (s.activeLane) {
      case 'guest_free':
        return `Free Guest · Cloudflare Workers AI${auto}`;
      case 'openrouter_oauth':
        return `OpenRouter (OAuth) · ${s.models?.openrouter || ''}${auto}`;
      case 'local_ai':
        return `Local AI · ${s.models?.custom || ''}${auto}`;
      default:
        return `${s.activeProvider} · ${s.models?.[s.activeProvider] || ''}${auto}`;
    }
  }

  function sendMsg(payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(payload, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(resp || { ok: false, error: 'Không nhận được phản hồi từ worker.' });
        }
      });
    });
  }

  function isEditableTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function nextMode(cur) {
    const order = ['original', 'callout', 'mask'];
    return order[(order.indexOf(cur) + 1) % order.length];
  }

  const renderer = new OverlayRenderer({
    onRetranslatePage: (pageKey) => {
      const rec = scanner.getPageByKey(pageKey);
      if (rec) translatePageRecord(rec, { forceRetranslate: true, priority: 10 });
    },
    onCaptureVisiblePage: (pageKey) => {
      const rec = scanner.getPageByKey(pageKey);
      if (rec) captureVisiblePage(rec);
    }
  });

  const scanner = new PageScanner({
    onPagesChanged: (pages) => {
      const active = scanner.getActivePage();
      toolbar.updateState({
        pageCount: pages.length,
        activePageIndex: active ? active.pageIndex : 0,
        estimatedSlices: active ? active.estimatedSlices : 1
      });
    },
    onElementReplaced: (oldPageKey) => {
      invalidateStalePage(oldPageKey);
    },
    onActivePageChanged: (activeRec) => {
      toolbar.updateState({
        activePageIndex: activeRec ? activeRec.pageIndex : 0,
        estimatedSlices: activeRec ? activeRec.estimatedSlices : 1
      });
    },
    onVisibleEnter: (rec) => {
      if (!autoScroll || translatedKeys.has(rec.pageKey)) return;
      if (requestedKeys.has(rec.pageKey) && !prefetchedKeys.has(rec.pageKey)) return;
      if (dwellTimers.has(rec.pageKey)) return;
      const timerId = setTimeout(() => {
        dwellTimers.delete(rec.pageKey);
        if (!autoScroll || translatedKeys.has(rec.pageKey)) return;
        // Cancel if user already scrolled past this page during the dwell window
        if (scanner.visibleRatios && !scanner.visibleRatios.has(rec.pageKey)) return;
        prefetchedKeys.delete(rec.pageKey);
        // Boosting priority to 5 hits job-queue dedup if already prefetched at priority 1
        translatePageRecord(rec, { forceRetranslate: false, priority: 5 });
      }, AUTO_SCROLL_DWELL_MS);
      dwellTimers.set(rec.pageKey, timerId);
    }
  });

  const toolbar = new FloatingToolbar({
    onTranslateCurrent: (force) => {
      const rec = scanner.getActivePage();
      if (!rec) {
        toolbar.updateState({ statusText: 'Không tìm thấy ảnh truyện (>= 300px). Dùng nút "Chọn ảnh".', isError: true });
        return;
      }
      translatePageRecord(rec, { forceRetranslate: force, priority: 10 });
    },
    onPause: async () => {
      await sendMsg({ type: 'PAUSE_QUEUE' });
      toolbar.updateState({ paused: true, statusText: 'Đã tạm dừng hàng đợi dịch.', isError: false });
    },
    onResume: async () => {
      let res = await sendMsg({ type: 'RESUME_QUEUE' });
      if (!res.ok && res.code === 'CONFIRM_BILLING_RETRY_REQUIRED') {
        const confirmed = await toolbar.showConfirmModal({
          title: 'Xác nhận gọi lại tác vụ bị gián đoạn',
          message:
            res.error ||
            'Có tác vụ bị tạm dừng khi đang gọi AI (chưa rõ nhà cung cấp đã tính phí hay chưa). Bạn có muốn xác nhận gọi lại không?',
          confirmLabel: 'Xác nhận gọi lại',
          cancelLabel: 'Giữ tạm dừng'
        });
        if (!confirmed) {
          toolbar.updateState({
            paused: true,
            statusText: 'Đã giữ nguyên trạng thái tạm dừng (chưa gọi lại API).',
            isError: false
          });
          return;
        }
        res = await sendMsg({ type: 'RESUME_QUEUE', confirmBillingUncertain: true });
      }
      if (res.ok) {
        toolbar.updateState({ paused: false, statusText: 'Đã tiếp tục hàng đợi dịch.', isError: false });
      } else {
        toolbar.updateState({ statusText: res.error || 'Không thể tiếp tục hàng đợi.', isError: true });
      }
    },
    onStartPick: () => {
      scanner.startPickMode((rec) => {
        if (rec) {
          toolbar.updateState({
            statusText: `Đã chọn thủ công trang #${rec.pageIndex + 1}.`,
            isError: false
          });
        }
      });
    },
    onModeChange: (mode) => {
      userChangedMode = true;
      renderer.setMode(mode);
      toolbar.updateState({ mode });
      sendMsg({ type: 'UPDATE_UI_PREFS', defaultMode: mode });
    },
    onToggleSfx: (showSfx) => {
      userChangedSfx = true;
      renderer.setShowSfx(showSfx);
      toolbar.updateState({ showSfx });
      sendMsg({ type: 'UPDATE_UI_PREFS', showSfx });
    },
    onToggleAutoScroll: (enabled) => {
      autoScroll = enabled;
      toolbar.updateState({
        autoScroll,
        statusText: enabled ? 'Đã bật tự dịch khi cuộn (kèm dịch trước 1 trang).' : 'Đã tắt tự dịch khi cuộn.',
        isError: false
      });
      sendMsg({ type: 'UPDATE_UI_PREFS', autoScroll: enabled });
      if (enabled) {
        const active = scanner.getActivePage();
        if (active && !translatedKeys.has(active.pageKey) && !requestedKeys.has(active.pageKey)) {
          translatePageRecord(active, { forceRetranslate: false, priority: 5 });
        }
      }
    },
    onDirectionChange: (val) => {
      direction = val;
      toolbar.updateState({ direction: val });
    },
    onStyleChange: (val) => {
      stylePreset = val;
      toolbar.updateState({ stylePreset: val });
    },
    onCaptureVisible: () => {
      const rec = scanner.getActivePage();
      if (!rec) {
        toolbar.updateState({ statusText: 'Không có ảnh truyện nào đang hiển thị để chụp.', isError: true });
        return;
      }
      captureVisiblePage(rec);
    },
    onRequestGlossaryRefresh: async () => {
      const res = await sendMsg({ type: 'GET_SERIES_MEMORY', seriesId: scope.seriesId });
      if (res.ok && res.seriesMemory) {
        seriesMemory = res.seriesMemory;
        toolbar.updateState({ seriesMemory });
      }
    },
    onSaveGlossary: async (edits) => {
      if (edits.seriesId) scope.seriesId = edits.seriesId;
      if (edits.chapterId) scope.chapterId = edits.chapterId;
      const payload = {};
      for (const k of [
        'baseGlossaryVersion',
        'updatedCharacters',
        'removedCharacterIds',
        'updatedRelationships',
        'removedRelationshipKeys',
        'updatedTerms',
        'removedTermSources',
        'characters',
        'relationships',
        'terms'
      ]) {
        if (edits[k] !== undefined) payload[k] = edits[k];
      }
      if (direction && direction !== (seriesMemory?.direction || 'auto')) payload.direction = direction;
      if (stylePreset && stylePreset !== (seriesMemory?.stylePreset || 'auto')) payload.stylePreset = stylePreset;
      const res = await sendMsg({
        type: 'SAVE_SERIES_GLOSSARY',
        seriesId: scope.seriesId,
        edits: payload
      });
      if (res.ok) {
        seriesMemory = res.seriesMemory;
        toolbar.updateState({
          scope,
          seriesMemory,
          statusText: `Đã lưu Glossary (v${seriesMemory.glossaryVersion}).`,
          isError: false
        });
      } else {
        toolbar.updateState({ statusText: res.error || 'Lỗi lưu Glossary.', isError: true });
      }
    }
  });

  // Per-lane consent (contract §4.2): consent to one lane never covers another
  async function ensureConsent() {
    const lane = settings?.activeLane;
    if (lane && settings?.consentedLanes?.[lane]) return true;
    const accepted = await toolbar.showConsentModal(formatProviderLabel(settings));
    if (!accepted) {
      toolbar.updateState({ statusText: 'Đã hủy dịch do chưa xác nhận gửi dữ liệu.', isError: false });
      return false;
    }
    const res = await sendMsg({ type: 'ACCEPT_CONSENT', lane });
    if (res.ok) {
      settings = res.settings;
      return true;
    }
    toolbar.updateState({ statusText: res.error || 'Không lưu được xác nhận gửi dữ liệu.', isError: true });
    return false;
  }

  async function translatePageRecord(rec, { forceRetranslate = false, priority = 10 } = {}) {
    if (!(await ensureConsent())) return;

    if (!settings?.hasActiveCredential) {
      toolbar.updateState({
        statusText:
          settings?.activeLane === 'openrouter_oauth'
            ? 'Chưa kết nối OpenRouter. Mở Popup Yomira và bấm "Kết nối OpenRouter".'
            : 'Chưa cấu hình API Key. Mở Popup Yomira để nhập khóa & kiểm thử model.',
        isError: true
      });
      return;
    }

    const liveSrc = getLiveSrcSignature(rec.el) || rec.srcSignature || '';
    if (liveSrc) requestSrcByPageKey.set(rec.pageKey, liveSrc);
    requestedKeys.add(rec.pageKey);
    renderer.setPageStatus(rec.pageKey, rec.el, {
      status: 'queued',
      statusText: rec.estimatedSlices > 1 ? `Xếp hàng (~${rec.estimatedSlices} lát)...` : 'Đang xếp hàng...',
      srcSignature: liveSrc
    });
    toolbar.updateState({
      statusText:
        rec.estimatedSlices > 1
          ? `Đang chuẩn bị trang ${rec.pageIndex + 1} (dự kiến ~${rec.estimatedSlices} lát Webtoon)...`
          : `Đang chuẩn bị trang ${rec.pageIndex + 1}...`,
      isError: false
    });

    const payload = extractPagePayload(rec.el, {
      maxWidth: settings?.maxImageWidth || 1280,
      jpegQuality: settings?.jpegQuality || 0.82
    });

    if (!payload.ok) {
      requestedKeys.delete(rec.pageKey);
      renderer.setPageStatus(rec.pageKey, rec.el, {
        status: 'failed',
        statusText: payload.error,
        errorCode: payload.code || 'READ_FAILED'
      });
      toolbar.updateState({ statusText: payload.error, isError: true });
      return;
    }

    if (payload.transferType === 'presliced') {
      const fin = await uploadPreSlicedPayload(rec, payload, { priority, forceRetranslate });
      if (!fin.ok) {
        requestedKeys.delete(rec.pageKey);
        toolbar.updateState({ statusText: fin.error || 'Không thể đưa trang vào hàng đợi.', isError: true });
      }
      return;
    }

    const enq = await sendMsg({
      type: 'ENQUEUE_TRANSLATION',
      pageKey: rec.pageKey,
      seriesId: scope.seriesId,
      chapterId: scope.chapterId,
      chapterNumber: scope.chapterNumber,
      pageIndex: rec.pageIndex,
      direction,
      stylePreset,
      includeSfx: true,
      priority,
      forceRetranslate,
      imageSrc: rec.srcSignature || null,
      imageUrl: payload.transferType === 'url' ? payload.imageUrl : null,
      imageBase64: payload.transferType === 'base64' ? payload.imageBase64 : null
    });

    if (!enq.ok) {
      requestedKeys.delete(rec.pageKey);
      renderer.setPageStatus(rec.pageKey, rec.el, {
        status: 'failed',
        statusText: enq.error || 'Không thể xếp hàng.',
        errorCode: enq.code || 'ENQUEUE_FAILED'
      });
      toolbar.updateState({ statusText: enq.error || 'Lỗi xếp hàng.', isError: true });
    }
  }

  function uploadPreSlicedPayload(
    rec,
    payload,
    { priority = 10, forceRetranslate = false, confirmBillingUncertain = false } = {}
  ) {
    const doUpload = async () => {
      // Sequential transfer <= 4 MiB per message waiting for ack per slice
      const start = await sendMsg({
        type: 'SLICE_UPLOAD_START',
        meta: {
          pageKey: rec.pageKey,
          seriesId: scope.seriesId,
          chapterId: scope.chapterId,
          chapterNumber: scope.chapterNumber,
          pageIndex: rec.pageIndex,
          direction,
          stylePreset,
          includeSfx: true,
          priority,
          forceRetranslate,
          confirmBillingUncertain,
          imageSrc: rec.srcSignature || null,
          origWidth: payload.origWidth,
          origHeight: payload.origHeight
        }
      });
      if (!start.ok) {
        return { ok: false, error: start.error || 'Lỗi khởi tạo truyền lát.' };
      }
      for (const sm of payload.slicesMeta) {
        const { base64 } = payload.encodeSliceAt(sm);
        const ack = await sendMsg({
          type: 'SLICE_UPLOAD_PART',
          uploadId: start.uploadId,
          sliceMeta: sm,
          imageBase64: base64
        });
        if (!ack.ok) {
          return { ok: false, error: ack.error || 'Lỗi truyền lát ảnh.' };
        }
      }
      return sendMsg({ type: 'SLICE_UPLOAD_FINISH', uploadId: start.uploadId });
    };

    const run = sliceUploadChain.then(doUpload);
    sliceUploadChain = run.catch(() => {});
    return run;
  }

  /**
   * Manual visible-region capture using captureVisibleTab:
   * hides overlay + toolbar, checks scroll before/after, crops strictly visible comic region.
   * Never used for prefetch; result never mutates chapter story memory.
   */
  async function captureVisiblePage(rec) {
    if (captureInProgress) {
      toolbar.updateState({ statusText: 'Đang chụp vùng nhìn thấy, vui lòng chờ...', isError: false });
      return;
    }
    if (!(await ensureConsent())) return;

    captureInProgress = true;
    const scrollBeforeX = window.scrollX;
    const scrollBeforeY = window.scrollY;
    let scrollAtCropX = scrollBeforeX;
    let scrollAtCropY = scrollBeforeY;
    const bufferedEvents = [];

    renderer.setHiddenForCapture(true);
    toolbar.setHidden(true);

    let res;
    try {
      // Wait 2 animation frames so overlays & toolbar are completely painted out before capture
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      scrollAtCropX = window.scrollX;
      scrollAtCropY = window.scrollY;
      const rect = getPaintedImageDocRect(rec.el);
      const vpImgLeft = rect.left - scrollAtCropX;
      const vpImgTop = rect.top - scrollAtCropY;
      const vpClipLeft = Number.isFinite(rect.clipLeft) ? rect.clipLeft - scrollAtCropX : vpImgLeft;
      const vpClipTop = Number.isFinite(rect.clipTop) ? rect.clipTop - scrollAtCropY : vpImgTop;
      const vpClipRight = Number.isFinite(rect.clipWidth) ? vpClipLeft + rect.clipWidth : vpImgLeft + rect.width;
      const vpClipBottom = Number.isFinite(rect.clipHeight) ? vpClipTop + rect.clipHeight : vpImgTop + rect.height;

      const vpLeft = Math.max(0, vpImgLeft, vpClipLeft);
      const vpTop = Math.max(0, vpImgTop, vpClipTop);
      const vpRight = Math.min(window.innerWidth, vpImgLeft + rect.width, vpClipRight);
      const vpBottom = Math.min(window.innerHeight, vpImgTop + rect.height, vpClipBottom);
      const cropW = vpRight - vpLeft;
      const cropH = vpBottom - vpTop;

      if (
        Math.abs(scrollAtCropX - scrollBeforeX) > 2 ||
        Math.abs(scrollAtCropY - scrollBeforeY) > 2 ||
        cropW < 40 ||
        cropH < 40
      ) {
        toolbar.updateState({
          statusText: 'Đã hủy chụp do trang bị cuộn hoặc vùng truyện nằm ngoài khung nhìn.',
          isError: true
        });
        return;
      }

      const captureRegion = {
        offsetX: Math.max(0, vpLeft - vpImgLeft),
        offsetY: Math.max(0, vpTop - vpImgTop),
        width: cropW,
        height: cropH,
        fullWidth: rect.width,
        fullHeight: rect.height
      };

      pendingCaptureQueues.set(rec.pageKey, bufferedEvents);
      res = await sendMsg({
        type: 'CAPTURE_VISIBLE_REGION',
        isPrefetch: false,
        pageKey: rec.pageKey,
        seriesId: scope.seriesId,
        chapterId: scope.chapterId,
        chapterNumber: scope.chapterNumber,
        pageIndex: rec.pageIndex,
        direction,
        stylePreset,
        includeSfx: true,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        cropRect: { left: vpLeft, top: vpTop, width: cropW, height: cropH },
        captureRegion
      });
    } finally {
      pendingCaptureQueues.delete(rec.pageKey);
      renderer.setHiddenForCapture(false);
      toolbar.setHidden(false);
      captureInProgress = false;
    }

    const replayBuffered = (ignoreJobId = null) => {
      for (const ev of bufferedEvents) {
        if (ignoreJobId && ev.jobId === ignoreJobId) continue;
        handleJobUpdate(ev);
      }
    };

    if (!res?.ok) {
      replayBuffered(null);
      toolbar.updateState({ statusText: res?.error || 'Chụp vùng nhìn thấy thất bại.', isError: true });
      return;
    }

    const scrolledDuringCapture =
      Math.abs(window.scrollX - scrollBeforeX) > 2 ||
      Math.abs(window.scrollY - scrollBeforeY) > 2 ||
      Math.abs(window.scrollX - scrollAtCropX) > 2 ||
      Math.abs(window.scrollY - scrollAtCropY) > 2;

    if (scrolledDuringCapture) {
      if (res.jobId) {
        markJobCancelled(res.jobId);
        const cancelRes = await sendMsg({
          type: 'CANCEL_JOB',
          jobId: res.jobId,
          reason: 'Trang đã bị cuộn trong lúc chụp vùng nhìn thấy.'
        });
        const sawTerminal = bufferedEvents.some(
          (ev) => ev.jobId === res.jobId && (ev.status === 'done' || ev.status === 'failed' || ev.status === 'cancelled')
        );
        if (sawTerminal && cancelRes?.cancelled === false) {
          cancelledJobIds.delete(res.jobId);
        }
      }
      requestedKeys.delete(rec.pageKey);
      replayBuffered(res.jobId || null);
      toolbar.updateState({
        statusText: 'Đã hủy chụp do trang bị cuộn trong lúc chụp. Hãy giữ yên trang và thử lại.',
        isError: true
      });
      return;
    }

    const alreadyTerminal = bufferedEvents.some(
      (ev) =>
        ev.jobId === res.jobId &&
        (ev.status === 'done' || ev.status === 'failed' || ev.status === 'paused' || ev.status === 'cancelled')
    );
    if (!alreadyTerminal) {
      renderer.setPageStatus(rec.pageKey, rec.el, {
        status: 'running',
        statusText: 'Đang dịch vùng nhìn thấy (không ghi mạch truyện)...'
      });
      toolbar.updateState({ statusText: 'Đang dịch vùng nhìn thấy...', isError: false });
    }
    replayBuffered(null);
  }

  function handleJobUpdate(msg) {
    if (msg.jobId && cancelledJobIds.has(msg.jobId)) {
      if (msg.status === 'cancelled' || msg.status === 'done' || msg.status === 'failed') {
        cancelledJobIds.delete(msg.jobId);
      }
      return;
    }
    const rec = scanner.getPageByKey(msg.pageKey);
    if (msg.quota && typeof msg.quota === 'object') {
      lastGatewayQuota = msg.quota;
    }

    // Guard against lazy-load / DOM image reuse where currentSrc changed after request started
    if (rec && rec.el) {
      if (!document.contains(rec.el)) {
        invalidateStalePage(msg.pageKey);
        return;
      }
      const liveSrc = getLiveSrcSignature(rec.el);
      const expectedSrc = requestSrcByPageKey.get(msg.pageKey) || rec.srcSignature || '';
      if (expectedSrc && liveSrc && liveSrc !== expectedSrc) {
        invalidateStalePage(msg.pageKey);
        return;
      }
    }

    if (msg.status === 'done' && msg.result) {
      if (!rec) {
        requestedKeys.delete(msg.pageKey);
        prefetchedKeys.delete(msg.pageKey);
        requestSrcByPageKey.delete(msg.pageKey);
        return;
      }
      // BUG-03 & BUG-04: ONLY mark page translated & allow auto-prefetch when pageStatus is cleanly DONE!
      const pageStatus =
        msg.pageStatus ||
        msg.result.pageStatus ||
        (msg.result.hasLockedViolations
          ? 'NEEDS_REVIEW'
          : msg.result.unresolvedMissingText || (msg.result.failedSlices?.length || 0) > 0
            ? 'PARTIAL'
            : 'DONE');
      const isComplete =
        !msg.result.isPartialCapture &&
        pageStatus === 'DONE' &&
        !msg.result.unresolvedMissingText &&
        !msg.result.hasLockedViolations;

      if (isComplete) {
        translatedKeys.add(msg.pageKey);
      } else {
        translatedKeys.delete(msg.pageKey);
      }
      requestedKeys.delete(msg.pageKey);
      prefetchedKeys.delete(msg.pageKey);
      const sig = requestSrcByPageKey.get(msg.pageKey) || rec.srcSignature || getLiveSrcSignature(rec.el);
      requestSrcByPageKey.delete(msg.pageKey);
      renderer.setPageResult(msg.pageKey, rec.el, msg.result, {
        fromCache: Boolean(msg.fromCache),
        missingContext: Boolean(msg.missingContext),
        partialWarning: msg.partialWarning || '',
        pageStatus,
        unresolvedMissingText: Boolean(msg.unresolvedMissingText || msg.result.unresolvedMissingText),
        hasLockedViolations: Boolean(msg.hasLockedViolations || msg.result.hasLockedViolations),
        srcSignature: sig
      });
      const metricsText = formatMetricsText(msg.metrics);
      const prefetchOk = isPrefetchAllowed();
      const conserveNote = !prefetchOk && autoScroll ? ' · Tiết kiệm quota (tắt dịch trước)' : '';
      const statusText = msg.fromCache
        ? `Trang ${(rec?.pageIndex ?? 0) + 1}: Đã nạp từ Cache (0 request).`
        : !isComplete && msg.partialWarning
          ? `Trang ${(rec?.pageIndex ?? 0) + 1} (${pageStatus === 'NEEDS_REVIEW' ? 'Cần kiểm tra' : 'Dịch một phần'}): ${msg.partialWarning}`
          : `Hoàn tất trang ${(rec?.pageIndex ?? 0) + 1} (${msg.result.bubbles.length} thoại · ${msg.result.model})${conserveNote}.`;
      toolbar.updateState({
        statusText,
        isError: !isComplete && Boolean(msg.partialWarning),
        ...(metricsText ? { metricsText } : {})
      });

      // Smart prefetch: ONLY prefetch next page AFTER current page completes cleanly (pageStatus === 'DONE'), autoScroll is ON, AND quota is healthy
      if (autoScroll && prefetchOk && rec && isComplete) {
        const nextRec = scanner.getNextPage(rec.pageIndex);
        if (nextRec && !translatedKeys.has(nextRec.pageKey) && !requestedKeys.has(nextRec.pageKey)) {
          prefetchedKeys.add(nextRec.pageKey);
          translatePageRecord(nextRec, { forceRetranslate: false, priority: 1 });
        }
      }
    } else if (msg.status === 'running' || msg.status === 'queued' || msg.status === 'retry_wait') {
      const text = msg.progress || msg.message || 'Đang xử lý...';
      if (rec) {
        renderer.setPageStatus(msg.pageKey, rec.el, {
          status: msg.status,
          statusText: text,
          srcSignature: requestSrcByPageKey.get(msg.pageKey) || rec.srcSignature || getLiveSrcSignature(rec.el)
        });
      }
      toolbar.updateState({ statusText: text, isError: false });
    } else if (msg.status === 'failed' || msg.status === 'paused') {
      requestedKeys.delete(msg.pageKey);
      requestSrcByPageKey.delete(msg.pageKey);
      const errText = msg.error || 'Dịch thất bại.';
      if (rec) {
        renderer.setPageStatus(msg.pageKey, rec.el, {
          status: msg.status,
          statusText: errText,
          errorCode: msg.errorCode || '',
          srcSignature: rec.srcSignature || getLiveSrcSignature(rec.el)
        });
      }
      const permHint =
        msg.errorCode === 'ORIGIN_PERMISSION_REQUIRED'
          ? ` Mở Popup Yomira để cấp quyền cho ${msg.origin || 'nguồn ảnh'} hoặc bấm "Chụp vùng".`
          : '';
      const metricsText = formatMetricsText(msg.metrics);
      toolbar.updateState({
        paused: msg.status === 'paused' ? true : toolbar.state.paused,
        statusText: `${errText}${permHint}`,
        isError: true,
        ...(metricsText ? { metricsText } : {})
      });
    } else if (msg.status === 'cancelled') {
      requestedKeys.delete(msg.pageKey);
      requestSrcByPageKey.delete(msg.pageKey);
      if (rec) renderer.setPageStatus(msg.pageKey, rec.el, { status: 'idle', srcSignature: rec.srcSignature || '' });
    }
  }

  // --- Background Event Listener ---
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.channel !== 'COMICLENS_BG_EVENT') return;

    if (msg.type === 'SETTINGS_UPDATED' && msg.settings) {
      settings = msg.settings;
      autoScroll = Boolean(settings.autoScroll);
      toolbar.updateState({
        autoScroll,
        providerLabel: formatProviderLabel(settings)
      });
      return;
    }

    if (msg.type === 'ACTIVATE_TOOLBAR') {
      const metricsText = formatMetricsText(msg.metrics);
      if (msg.settings) {
        settings = msg.settings;
        toolbar.updateState({
          providerLabel: formatProviderLabel(settings),
          ...(metricsText ? { metricsText } : {})
        });
      } else if (metricsText) {
        toolbar.updateState({ metricsText });
      }
      if (msg.scope) scope = msg.scope;
      scanner.scanNow();
      toolbar.shell?.classList.remove('collapsed');
      return;
    }

    if (msg.type === 'CYCLE_MODE') {
      userChangedMode = true;
      const m = nextMode(renderer.mode);
      renderer.setMode(m);
      toolbar.updateState({ mode: m });
      sendMsg({ type: 'UPDATE_UI_PREFS', defaultMode: m });
      return;
    }

    if (msg.type === 'QUEUE_STATUS') {
      toolbar.updateState({
        paused: Boolean(msg.paused),
        statusText: msg.reason || (msg.paused ? 'Hàng đợi đang tạm dừng.' : 'Hàng đợi đang hoạt động.'),
        isError: Boolean(msg.paused && msg.reason)
      });
      return;
    }

    if (msg.type === 'JOB_UPDATE') {
      const pendingBuf = msg.pageKey ? pendingCaptureQueues.get(msg.pageKey) : null;
      if (pendingBuf) {
        pendingBuf.push(msg);
        return;
      }
      handleJobUpdate(msg);
    }
  });

  // --- Keyboard Shortcuts (Mode 0 peek with Alt hold + Alt+T cycle; ignored when typing) ---
  window.addEventListener('keydown', (e) => {
    if (isEditableTarget(e.target)) return;
    if (e.key === 'Alt' && !e.repeat) {
      renderer.setPeekingOriginal(true);
    } else if (e.altKey && (e.key === 't' || e.key === 'T')) {
      e.preventDefault();
      userChangedMode = true;
      renderer.setPeekingOriginal(false);
      const m = nextMode(renderer.mode);
      renderer.setMode(m);
      toolbar.updateState({ mode: m });
      sendMsg({ type: 'UPDATE_UI_PREFS', defaultMode: m });
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.key === 'Alt') {
      renderer.setPeekingOriginal(false);
    }
  });

  // Restore overlay if window loses focus while holding Alt
  window.addEventListener('blur', () => {
    renderer.setPeekingOriginal(false);
  });

  async function tryReattachRecoverableJobs(recoverableJobs) {
    if (!Array.isArray(recoverableJobs) || recoverableJobs.length === 0) return;
    const pages = scanner.pages || [];
    for (const rj of recoverableJobs) {
      const rec = pages.find((p) => p.pageIndex === rj.pageIndex);
      if (!rec) continue;
      if (!rj.needsImageReattach) {
        // Subscribe reopened/reloaded tab to recovered URL-backed jobs so results arrive here!
        await sendMsg({
          type: 'REATTACH_JOB_IMAGE',
          jobId: rj.jobId,
          pageKey: rec.pageKey,
          confirmBillingUncertain: false
        });
        continue;
      }
      const payload = extractPagePayload(rec.el, {
        maxWidth: settings?.maxImageWidth || 1280,
        jpegQuality: settings?.jpegQuality || 0.82
      });
      if (!payload.ok) continue;
      if (payload.transferType === 'presliced') {
        await uploadPreSlicedPayload(rec, payload, {
          priority: 10,
          forceRetranslate: false,
          confirmBillingUncertain: false
        });
        continue;
      }
      await sendMsg({
        type: 'REATTACH_JOB_IMAGE',
        jobId: rj.jobId,
        pageKey: rec.pageKey,
        imageUrl: payload.transferType === 'url' ? payload.imageUrl : null,
        imageBase64: payload.transferType === 'base64' ? payload.imageBase64 : null,
        confirmBillingUncertain: false
      });
    }
  }

  // --- Initialize State ---
  (async () => {
    const init = await sendMsg({ type: 'GET_INIT_STATE' });
    if (init.ok) {
      settings = init.settings;
      scope = init.scope || scope;
      seriesMemory = init.seriesMemory;
      autoScroll = Boolean(settings.autoScroll);
      direction = seriesMemory?.direction || 'auto';
      stylePreset = seriesMemory?.stylePreset || 'auto';

      const initialMode = userChangedMode ? renderer.mode : settings.defaultMode || 'callout';
      const initialShowSfx = userChangedSfx ? renderer.showSfx : settings.showSfx !== false;
      if (!userChangedMode) renderer.setMode(initialMode);
      if (!userChangedSfx) renderer.setShowSfx(initialShowSfx);

      const hasUncertain = Boolean(init.hasBillingUncertainJobs);
      toolbar.updateState({
        mode: initialMode,
        showSfx: initialShowSfx,
        autoScroll,
        direction,
        stylePreset,
        paused: Boolean(init.queuePaused || hasUncertain),
        statusText: hasUncertain
          ? 'Có tác vụ bị gián đoạn trước đó. Bấm "Tiếp tục" để xác nhận gọi lại.'
          : toolbar.state.statusText,
        scope,
        seriesMemory,
        providerLabel: formatProviderLabel(settings),
        metricsText: formatMetricsText(init.metrics) || '0 req · 0 tok'
      });
    }
    scanner.scanNow();
    if (init.ok && init.recoverableJobs?.length) {
      await tryReattachRecoverableJobs(init.recoverableJobs);
    }
  })();
})();
