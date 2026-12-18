(() => {
  const NS = (window.__COMICLENS_NS__ = window.__COMICLENS_NS__ || {});
  if (NS.FloatingToolbar) return;

  const STYLE_OPTIONS = [
    ['auto', 'Tự động'],
    ['slice_of_life', 'Đời thường / Học đường'],
    ['romance', 'Tình cảm / Lãng mạn'],
    ['wuxia', 'Kiếm hiệp / Tu tiên'],
    ['historical', 'Cổ đại'],
    ['comedy', 'Hài hước'],
    ['mystery', 'Trinh thám / Kinh dị']
  ];

  const TOOLBAR_CSS = `
    :host { all: initial; font-family: Inter, system-ui, -apple-system, 'Segoe UI', sans-serif; }
    * { box-sizing: border-box; }
    .cl-shell {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483647;
      color: #f4f4f5;
      font-size: 12px;
      line-height: 1.4;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 8px;
      max-height: calc(100vh - 24px);
    }
    .cl-bar {
      background: rgba(9, 7, 13, 0.92);
      border: 1px solid rgba(244, 63, 94, 0.26);
      border-radius: 16px;
      padding: 10px 11px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.72), 0 0 24px rgba(225, 29, 72, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.06);
      width: 274px;
      max-width: calc(100vw - 24px);
      max-height: calc(100vh - 24px);
      overflow-y: auto;
      flex-shrink: 0;
      display: flex;
      flex-direction: column;
      gap: 8px;
      backdrop-filter: blur(16px);
    }
    .cl-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: grab;
      user-select: none;
      padding-bottom: 2px;
    }
    .cl-title {
      font-weight: 700;
      font-size: 13px;
      letter-spacing: -0.01em;
      color: #f4f4f5;
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .cl-brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: radial-gradient(circle at 35% 35%, #ff4d6d, #be123c 70%, #4c0519);
      box-shadow: 0 0 10px rgba(244, 63, 94, 0.9);
      display: inline-block;
    }
    .cl-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    button, select, input {
      font: inherit;
      color: #e4e4e7;
      background: rgba(24, 18, 30, 0.85);
      border: 1px solid rgba(244, 63, 94, 0.22);
      border-radius: 9px;
      padding: 6px 9px;
      outline: none;
    }
    button {
      cursor: pointer;
      font-weight: 600;
      font-size: 11.5px;
      transition: background 0.14s, border-color 0.14s, transform 0.1s;
    }
    button:hover { background: rgba(48, 20, 34, 0.92); border-color: rgba(251, 113, 133, 0.65); }
    button.primary {
      background: linear-gradient(135deg, #e11d48, #881337);
      border-color: rgba(253, 164, 175, 0.48);
      color: #ffffff;
      padding: 7px 12px;
      font-size: 12px;
      box-shadow: 0 4px 16px rgba(225, 29, 72, 0.36);
    }
    button.primary:hover { filter: brightness(1.08); }
    button.active {
      background: rgba(225, 29, 72, 0.24);
      border-color: rgba(251, 113, 133, 0.68);
      color: #ffe4e6;
    }
    button.warn { background: rgba(127, 29, 29, 0.88); border-color: #f87171; color: #fecaca; }
    button.icon-btn {
      padding: 4px 7px;
      font-size: 11px;
      background: rgba(24, 18, 30, 0.65);
      color: #d4d4d8;
      border-radius: 8px;
    }
    select { flex: 1; min-width: 96px; padding: 5px 8px; font-size: 11.5px; }
    .cl-seg {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      width: 100%;
      gap: 3px;
      padding: 3px;
      background: rgba(14, 10, 18, 0.86);
      border: 1px solid rgba(244, 63, 94, 0.18);
      border-radius: 11px;
    }
    .cl-seg button {
      background: transparent;
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 5px 6px;
      font-size: 11.5px;
      color: #a1a1aa;
    }
    .cl-seg button:hover { color: #f4f4f5; background: rgba(48, 20, 34, 0.55); border-color: transparent; }
    .cl-seg button.active {
      background: rgba(225, 29, 72, 0.26);
      border-color: rgba(251, 113, 133, 0.55);
      color: #ffe4e6;
    }
    .cl-options {
      display: none;
      flex-direction: column;
      gap: 6px;
      padding-top: 6px;
      border-top: 1px solid rgba(244, 63, 94, 0.16);
    }
    .cl-options.open { display: flex; }
    .cl-options .cl-row button { flex: 1; text-align: center; padding: 5px 6px; }
    .cl-status {
      font-size: 11px;
      color: #a1a1aa;
      background: rgba(14, 10, 18, 0.7);
      border: 1px solid rgba(244, 63, 94, 0.16);
      border-radius: 9px;
      padding: 5px 8px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .cl-status-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
    .cl-status-msg { color: #e4e4e7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
    .cl-status.error { color: #fef3c7; border-color: rgba(251, 191, 36, 0.65); background: rgba(120, 53, 15, 0.34); }
    .cl-status.error .cl-status-msg { color: #fef3c7; }
    .cl-meta { font-size: 10px; color: #71717a; display: flex; justify-content: space-between; }
    .cl-drawer {
      background: rgba(11, 8, 16, 0.96);
      border: 1px solid rgba(244, 63, 94, 0.42);
      border-radius: 14px;
      padding: 10px;
      width: 274px;
      max-width: calc(100vw - 24px);
      flex: 0 1 auto;
      min-height: 0;
      max-height: min(52vh, calc(100vh - 210px));
      overflow-y: auto;
      display: none;
      flex-direction: column;
      gap: 8px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
      backdrop-filter: blur(14px);
    }
    .cl-drawer.open { display: flex; }
    .cl-sec-title { font-weight: 700; color: #fb7185; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; }
    .cl-item {
      display: grid;
      gap: 4px;
      background: rgba(24, 18, 30, 0.72);
      padding: 6px;
      border-radius: 8px;
      border: 1px solid rgba(244, 63, 94, 0.2);
    }
    .cl-item-row { display: flex; gap: 4px; align-items: center; }
    .cl-item input { width: 100%; padding: 4px 6px; font-size: 11px; }
    .cl-lock-label { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; white-space: nowrap; cursor: pointer; }
    .cl-collapsed-pill {
      display: none;
      background: rgba(9, 7, 13, 0.94);
      border: 1px solid rgba(244, 63, 94, 0.65);
      color: #ffe4e6;
      border-radius: 999px;
      padding: 7px 14px;
      font-weight: 700;
      font-size: 12px;
      cursor: pointer;
      backdrop-filter: blur(12px);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65), 0 0 16px rgba(225, 29, 72, 0.22);
    }
    .cl-shell.collapsed .cl-bar, .cl-shell.collapsed .cl-drawer { display: none; }
    .cl-shell.collapsed .cl-collapsed-pill { display: inline-flex; align-items: center; gap: 6px; }
    .cl-modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(4, 3, 7, 0.76);
      z-index: 2147483647;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .cl-modal-backdrop.open { display: flex; }
    .cl-modal {
      background: #0b0810;
      border: 1px solid rgba(244, 63, 94, 0.45);
      border-radius: 14px;
      padding: 16px;
      max-width: 420px;
      width: 100%;
      color: #f4f4f5;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 18px 42px rgba(0, 0, 0, 0.72);
    }
    .cl-modal h3 { margin: 0; font-size: 15px; color: #fb7185; }
    .cl-modal p, .cl-modal li { margin: 0; font-size: 12px; color: #e4e4e7; }
    .cl-modal ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
  `;

  class FloatingToolbar {
    constructor(callbacks) {
      this.cb = callbacks || {};
      this.state = {
        mode: 'callout',
        showSfx: true,
        autoScroll: false,
        direction: 'auto',
        stylePreset: 'auto',
        paused: false,
        pageCount: 0,
        activePageIndex: 0,
        estimatedSlices: 1,
        statusText: 'Sẵn sàng. Nhấn "Dịch trang" để bắt đầu.',
        isError: false,
        metricsText: '0 req · 0 tok',
        providerLabel: 'gemini',
        scope: { seriesId: '', chapterId: '' },
        seriesMemory: { characters: [], relationships: [], terms: [] }
      };

      this._mount();
    }

    _mount() {
      this.host = document.createElement('div');
      this.host.id = 'comiclens-toolbar-host';
      Object.assign(this.host.style, {
        position: 'fixed',
        right: '0',
        bottom: '0',
        width: '0',
        height: '0',
        zIndex: '2147483647',
        pointerEvents: 'auto'
      });
      this.shadow = this.host.attachShadow({ mode: 'open' });

      const styleEl = document.createElement('style');
      styleEl.textContent = TOOLBAR_CSS;
      this.shadow.appendChild(styleEl);

      this.shell = document.createElement('div');
      this.shell.className = 'cl-shell';

      // Collapsed pill
      this.pillBtn = document.createElement('button');
      this.pillBtn.type = 'button';
      this.pillBtn.className = 'cl-collapsed-pill';
      const pillDot = document.createElement('span');
      pillDot.className = 'cl-brand-dot';
      this.pillBtn.append(pillDot, document.createTextNode('Yomira'));
      this.pillBtn.addEventListener('click', () => this.shell.classList.remove('collapsed'));
      this.shell.appendChild(this.pillBtn);

      // Main bar (minimal & clean: header + primary translate + 3-way mode switcher + status + collapsible options)
      const bar = document.createElement('div');
      bar.className = 'cl-bar';

      const header = document.createElement('div');
      header.className = 'cl-header';
      const title = document.createElement('span');
      title.className = 'cl-title';
      const titleDot = document.createElement('span');
      titleDot.className = 'cl-brand-dot';
      title.append(titleDot, document.createTextNode('Yomira'));

      const headerBtns = document.createElement('div');
      headerBtns.className = 'cl-row';
      this.btnOptions = this._btn('⚙', 'icon-btn', () => this._toggleOptions());
      this.btnOptions.title = 'Tùy chọn & Glossary';
      const btnMin = this._btn('—', 'icon-btn', () => this.shell.classList.add('collapsed'));
      btnMin.title = 'Thu gọn thanh điều khiển';
      headerBtns.append(this.btnOptions, btnMin);
      header.append(title, headerBtns);
      this._enableDrag(header);

      // Row 1: Primary CTA + compact retranslate icon
      const rowActions = document.createElement('div');
      rowActions.className = 'cl-row';
      this.btnTranslate = this._btn('Dịch trang', 'primary', () => this.cb.onTranslateCurrent?.(false));
      this.btnTranslate.style.flex = '1';
      this.btnRetranslate = this._btn('↻ Dịch lại', '', () => this.cb.onTranslateCurrent?.(true));
      this.btnRetranslate.title = 'Dịch lại trang hiện tại';
      this.btnRetranslate.style.padding = '7px 10px';
      rowActions.append(this.btnTranslate, this.btnRetranslate);

      // Row 2: Clean 3-way mode switcher pill
      const rowMode = document.createElement('div');
      rowMode.className = 'cl-seg';
      this.modeBtns = {
        original: this._btn('Bản gốc', '', () => this.cb.onModeChange?.('original')),
        callout: this._btn('Callout', '', () => this.cb.onModeChange?.('callout')),
        mask: this._btn('Đè chữ', '', () => this.cb.onModeChange?.('mask'))
      };
      rowMode.append(this.modeBtns.original, this.modeBtns.callout, this.modeBtns.mask);

      // Status strip
      this.statusBox = document.createElement('div');
      this.statusBox.className = 'cl-status';
      const statusTop = document.createElement('div');
      statusTop.className = 'cl-status-top';
      this.statusLine = document.createElement('span');
      this.statusLine.className = 'cl-status-msg';
      this.metaLeft = document.createElement('span');
      this.metaLeft.style.flexShrink = '0';
      this.metaLeft.style.fontSize = '10.5px';
      this.metaLeft.style.color = '#fda4af';
      statusTop.append(this.statusLine, this.metaLeft);
      this.statusBox.append(statusTop);

      // Collapsible Options Panel (hidden by default so main UI stays uncluttered)
      this.optionsPanel = document.createElement('div');
      this.optionsPanel.className = 'cl-options';

      const rowTools = document.createElement('div');
      rowTools.className = 'cl-row';
      this.btnPause = this._btn('Tạm dừng', '', () => {
        if (this.state.paused) this.cb.onResume?.();
        else this.cb.onPause?.();
      });
      this.btnPick = this._btn('Chọn ảnh', '', () => this.cb.onStartPick?.());
      this.btnCapture = this._btn('Chụp vùng', '', () => this.cb.onCaptureVisible?.());
      this.btnCapture.title = 'Chụp vùng đang nhìn thấy';
      this.btnGlossary = this._btn('Glossary', '', () => this._toggleDrawer());
      rowTools.append(this.btnPause, this.btnPick, this.btnCapture, this.btnGlossary);

      const rowSelectors = document.createElement('div');
      rowSelectors.className = 'cl-row';
      this.selDirection = document.createElement('select');
      for (const [val, label] of [
        ['auto', 'Hướng: Tự động'],
        ['rtl', 'RTL (Manga Nhật)'],
        ['ltr', 'LTR (Webtoon/Comic)']
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        this.selDirection.appendChild(opt);
      }
      this.selDirection.addEventListener('change', () => this.cb.onDirectionChange?.(this.selDirection.value));

      this.selStyle = document.createElement('select');
      for (const [val, label] of STYLE_OPTIONS) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        this.selStyle.appendChild(opt);
      }
      this.selStyle.addEventListener('change', () => this.cb.onStyleChange?.(this.selStyle.value));
      rowSelectors.append(this.selDirection, this.selStyle);

      const rowToggles = document.createElement('div');
      rowToggles.className = 'cl-row';
      this.btnSfx = this._btn('SFX: Bật', 'active', () => this.cb.onToggleSfx?.(!this.state.showSfx));
      this.btnAutoScroll = this._btn('Cuộn dịch: Tắt', '', () =>
        this.cb.onToggleAutoScroll?.(!this.state.autoScroll)
      );
      rowToggles.append(this.btnSfx, this.btnAutoScroll);

      this.metaLine = document.createElement('div');
      this.metaLine.className = 'cl-meta';
      this.metaRight = document.createElement('span');
      this.metaLine.append(this.metaRight);

      this.optionsPanel.append(rowTools, rowSelectors, rowToggles, this.metaLine);

      // Glossary & Scope Drawer (opens ABOVE the bottom-anchored bar)
      this.drawer = document.createElement('div');
      this.drawer.className = 'cl-drawer';
      this.shell.appendChild(this.drawer);

      bar.append(header, rowActions, rowMode, this.statusBox, this.optionsPanel);
      this.shell.appendChild(bar);

      // Consent Modal (First translation)
      this.consentBackdrop = document.createElement('div');
      this.consentBackdrop.className = 'cl-modal-backdrop';
      this._buildConsentModal();

      // Generic Confirmation Modal (e.g. billing-uncertain retry confirmation)
      this.confirmBackdrop = document.createElement('div');
      this.confirmBackdrop.className = 'cl-modal-backdrop';
      this._buildConfirmModal();

      this.shadow.append(this.shell, this.consentBackdrop, this.confirmBackdrop);
      document.documentElement.appendChild(this.host);
      this.render();
    }

    _btn(label, cls, onClick) {
      const b = document.createElement('button');
      b.type = 'button';
      if (cls) b.className = cls;
      b.textContent = label;
      b.addEventListener('click', onClick);
      return b;
    }

    _enableDrag(handle) {
      handle.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        const rect = this.shell.getBoundingClientRect();
        const offX = e.clientX - rect.left;
        const offY = e.clientY - rect.top;
        handle.setPointerCapture(e.pointerId);
        const onMove = (ev) => {
          const vpW = document.documentElement.clientWidth || window.innerWidth;
          const left = Math.max(8, Math.min(vpW - rect.width - 8, ev.clientX - offX));
          const top = Math.max(8, Math.min(window.innerHeight - 60, ev.clientY - offY));
          this.shell.style.left = `${left}px`;
          this.shell.style.top = `${top}px`;
          this.shell.style.right = 'auto';
          this.shell.style.bottom = 'auto';
        };
        const onUp = (ev) => {
          handle.releasePointerCapture(ev.pointerId);
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onUp);
        };
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onUp);
      });
    }

    _buildConsentModal() {
      const modal = document.createElement('div');
      modal.className = 'cl-modal';
      const h3 = document.createElement('h3');
      h3.textContent = 'Xác nhận gửi dữ liệu trước lần dịch đầu tiên';
      this.consentProviderText = document.createElement('p');
      const ul = document.createElement('ul');
      for (const line of [
        'Dữ liệu gửi đi: ảnh trang truyện bạn chọn, tóm tắt ngữ cảnh chương và Glossary liên quan.',
        'KHÔNG gửi: URL trang web, cookie đăng nhập hay lịch sử duyệt web.',
        'Dịch tự động khi cuộn và tự chuyển provider mặc định đang TẮT.'
      ]) {
        const li = document.createElement('li');
        li.textContent = line;
        ul.appendChild(li);
      }
      const actions = document.createElement('div');
      actions.className = 'cl-row';
      actions.style.justifyContent = 'flex-end';
      const cancelBtn = this._btn('Hủy', '', () => this.hideConsentModal(false));
      const acceptBtn = this._btn('Đồng ý & dịch', 'primary', () => this.hideConsentModal(true));
      actions.append(cancelBtn, acceptBtn);
      modal.append(h3, this.consentProviderText, ul, actions);
      this.consentBackdrop.appendChild(modal);
    }

    showConsentModal(providerLabel) {
      this.consentProviderText.textContent = `Nhà cung cấp AI đang chọn: ${providerLabel}`;
      this.consentBackdrop.classList.add('open');
      return new Promise((resolve) => {
        this._consentResolve = resolve;
      });
    }

    hideConsentModal(accepted) {
      this.consentBackdrop.classList.remove('open');
      if (this._consentResolve) {
        const fn = this._consentResolve;
        this._consentResolve = null;
        fn(accepted);
      }
    }

    _buildConfirmModal() {
      const modal = document.createElement('div');
      modal.className = 'cl-modal';
      this.confirmTitle = document.createElement('h3');
      this.confirmMessage = document.createElement('p');
      const actions = document.createElement('div');
      actions.className = 'cl-row';
      actions.style.justifyContent = 'flex-end';
      this.confirmCancelBtn = this._btn('Hủy', '', () => this.hideConfirmModal(false));
      this.confirmOkBtn = this._btn('Xác nhận', 'primary', () => this.hideConfirmModal(true));
      actions.append(this.confirmCancelBtn, this.confirmOkBtn);
      modal.append(this.confirmTitle, this.confirmMessage, actions);
      this.confirmBackdrop.appendChild(modal);
    }

    showConfirmModal({
      title = 'Xác nhận thao tác',
      message = '',
      confirmLabel = 'Xác nhận',
      cancelLabel = 'Hủy'
    } = {}) {
      this.confirmTitle.textContent = title;
      this.confirmMessage.textContent = message;
      this.confirmOkBtn.textContent = confirmLabel;
      this.confirmCancelBtn.textContent = cancelLabel;
      this.confirmBackdrop.classList.add('open');
      return new Promise((resolve) => {
        this._confirmResolve = resolve;
      });
    }

    hideConfirmModal(accepted) {
      this.confirmBackdrop.classList.remove('open');
      if (this._confirmResolve) {
        const fn = this._confirmResolve;
        this._confirmResolve = null;
        fn(accepted);
      }
    }

    setHidden(hidden) {
      this.host.style.visibility = hidden ? 'hidden' : 'visible';
    }

    updateState(patch) {
      Object.assign(this.state, patch);
      const shouldRefreshDrawer = Boolean(patch && ('seriesMemory' in patch || 'scope' in patch));
      this.render({ refreshDrawer: shouldRefreshDrawer });
    }

    render({ refreshDrawer = false } = {}) {
      for (const [m, btn] of Object.entries(this.modeBtns)) {
        btn.classList.toggle('active', this.state.mode === m);
      }
      this.selDirection.value = this.state.direction;
      this.selStyle.value = this.state.stylePreset;

      this.btnSfx.textContent = this.state.showSfx ? 'SFX: Bật' : 'SFX: Tắt';
      this.btnSfx.classList.toggle('active', this.state.showSfx);

      this.btnAutoScroll.textContent = this.state.autoScroll ? 'Cuộn dịch: Bật' : 'Cuộn dịch: Tắt';
      this.btnAutoScroll.classList.toggle('active', this.state.autoScroll);

      this.btnPause.textContent = this.state.paused ? '▶ Tiếp tục' : '⏸ Tạm dừng';
      this.btnPause.classList.toggle('warn', this.state.paused);

      this.statusLine.textContent = this.state.statusText;
      this.statusLine.title = this.state.statusText;
      this.statusBox.classList.toggle('error', Boolean(this.state.isError));

      const sliceInfo = this.state.estimatedSlices > 1 ? ` · ~${this.state.estimatedSlices} lát` : '';
      this.metaLeft.textContent = `Trang ${this.state.pageCount ? this.state.activePageIndex + 1 : 0}/${this.state.pageCount}${sliceInfo}`;
      this.metaRight.textContent = `${this.state.providerLabel} · ${this.state.metricsText}`;

      if (refreshDrawer && this.drawer.classList.contains('open')) {
        this._renderGlossaryDrawer();
      }
    }

    _toggleOptions() {
      const opening = !this.optionsPanel.classList.contains('open');
      this.optionsPanel.classList.toggle('open', opening);
      this.btnOptions.classList.toggle('active', opening);
      this.drawer.classList.remove('open');
      this.btnGlossary.classList.remove('active');
    }

    _toggleDrawer() {
      const opening = !this.drawer.classList.contains('open');
      this.drawer.classList.toggle('open', opening);
      this.btnGlossary.classList.toggle('active', opening);
      if (opening) {
        this.optionsPanel.classList.remove('open');
        this.btnOptions.classList.remove('active');
        this.cb.onRequestGlossaryRefresh?.();
        this._renderGlossaryDrawer();
      }
    }

    _renderGlossaryDrawer() {
      this.drawer.replaceChildren();
      const mem = structuredClone(this.state.seriesMemory || { characters: [], relationships: [], terms: [] });
      const baseGlossaryVersion = mem.glossaryVersion || 1;
      const scope = { ...this.state.scope };

      // Snapshot baseline records so Save sends ONLY changed/removed patches (BUG-19 multi-tab safe)
      const initialCharsById = new Map();
      const charRowMeta = new Map();
      for (const c of mem.characters || []) {
        if (!c?.id) continue;
        const origId = String(c.id).trim();
        initialCharsById.set(origId, {
          id: origId,
          name: String(c.name || '').trim(),
          locked: Boolean(c.locked)
        });
        charRowMeta.set(c, { origId });
      }
      const removedCharacterIds = new Set();

      const initialRelsByPair = new Map();
      const relRowMeta = new Map();
      for (const r of mem.relationships || []) {
        if (!r?.speakerId || !r?.listenerId) continue;
        const origPairKey = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
        initialRelsByPair.set(origPairKey, {
          speakerId: String(r.speakerId).trim(),
          listenerId: String(r.listenerId).trim(),
          self: String(r.self || '').trim(),
          other: String(r.other || '').trim(),
          relationship: String(r.relationship || '').trim(),
          locked: Boolean(r.locked)
        });
        relRowMeta.set(r, { origPairKey });
      }
      const removedRelationshipKeys = new Set();

      // Scope override (seriesId & chapterId)
      const secScope = document.createElement('div');
      secScope.className = 'cl-sec-title';
      secScope.textContent = 'Phạm vi bộ truyện / chương';
      const scopeRow = document.createElement('div');
      scopeRow.className = 'cl-item';
      const inpSeries = document.createElement('input');
      inpSeries.value = scope.seriesId || '';
      inpSeries.placeholder = 'seriesId (mã bộ truyện)';
      const inpChapter = document.createElement('input');
      inpChapter.value = scope.chapterId || '';
      inpChapter.placeholder = 'chapterId (mã chương)';
      scopeRow.append(inpSeries, inpChapter);
      this.drawer.append(secScope, scopeRow);

      // Characters section
      const secChar = document.createElement('div');
      secChar.className = 'cl-sec-title';
      secChar.textContent = 'Nhân vật (tích Khóa để AI không ghi đè)';
      const charList = document.createElement('div');
      charList.style.display = 'flex';
      charList.style.flexDirection = 'column';
      charList.style.gap = '4px';

      const renderCharRow = (ch, idx) => {
        const box = document.createElement('div');
        box.className = 'cl-item';
        const r1 = document.createElement('div');
        r1.className = 'cl-item-row';
        const idIn = document.createElement('input');
        idIn.value = ch.id;
        idIn.style.width = '54px';
        idIn.placeholder = 'c01';
        const nameIn = document.createElement('input');
        nameIn.value = ch.name;
        nameIn.placeholder = 'Tên nhân vật';
        const lockLbl = document.createElement('label');
        lockLbl.className = 'cl-lock-label';
        const lockCb = document.createElement('input');
        lockCb.type = 'checkbox';
        lockCb.checked = Boolean(ch.locked);
        lockLbl.append(lockCb, document.createTextNode('Khóa'));
        const delBtn = this._btn('✕', 'icon-btn', () => {
          const meta = charRowMeta.get(ch);
          if (meta?.origId) removedCharacterIds.add(meta.origId);
          const i = mem.characters.indexOf(ch);
          if (i !== -1) mem.characters.splice(i, 1);
          box.remove();
        });
        idIn.addEventListener('input', () => (ch.id = idIn.value));
        nameIn.addEventListener('input', () => (ch.name = nameIn.value));
        lockCb.addEventListener('change', () => (ch.locked = lockCb.checked));
        r1.append(idIn, nameIn, lockLbl, delBtn);
        box.append(r1);
        return box;
      };

      mem.characters.forEach((c, idx) => charList.appendChild(renderCharRow(c, idx)));
      const addCharBtn = this._btn('+ Thêm nhân vật', 'icon-btn', () => {
        const nextId = `c${String(mem.characters.length + 1).padStart(2, '0')}`;
        const item = { id: nextId, name: '', aliases: [], locked: true };
        mem.characters.push(item);
        charList.appendChild(renderCharRow(item, mem.characters.length - 1));
      });
      this.drawer.append(secChar, charList, addCharBtn);

      // Directed Relationships section (A -> B independent of B -> A)
      const secRel = document.createElement('div');
      secRel.className = 'cl-sec-title';
      secRel.textContent = 'Xưng hô có hướng (A → B độc lập B → A)';
      const relList = document.createElement('div');
      relList.style.display = 'flex';
      relList.style.flexDirection = 'column';
      relList.style.gap = '4px';

      const renderRelRow = (r, idx) => {
        const box = document.createElement('div');
        box.className = 'cl-item';
        const r1 = document.createElement('div');
        r1.className = 'cl-item-row';
        const spIn = document.createElement('input');
        spIn.value = r.speakerId;
        spIn.placeholder = 'Nói (c01)';
        const arrow = document.createElement('span');
        arrow.textContent = '→';
        const lsIn = document.createElement('input');
        lsIn.value = r.listenerId;
        lsIn.placeholder = 'Nghe (c02)';
        const delBtn = this._btn('✕', 'icon-btn', () => {
          const meta = relRowMeta.get(r);
          if (meta?.origPairKey) removedRelationshipKeys.add(meta.origPairKey);
          const i = mem.relationships.indexOf(r);
          if (i !== -1) mem.relationships.splice(i, 1);
          box.remove();
        });
        r1.append(spIn, arrow, lsIn, delBtn);

        const r2 = document.createElement('div');
        r2.className = 'cl-item-row';
        const selfIn = document.createElement('input');
        selfIn.value = r.self;
        selfIn.placeholder = 'Tự xưng (tớ/ta)';
        const otherIn = document.createElement('input');
        otherIn.value = r.other;
        otherIn.placeholder = 'Gọi (cậu/ngươi)';
        const lockLbl = document.createElement('label');
        lockLbl.className = 'cl-lock-label';
        const lockCb = document.createElement('input');
        lockCb.type = 'checkbox';
        lockCb.checked = Boolean(r.locked);
        lockLbl.append(lockCb, document.createTextNode('Khóa'));
        r2.append(selfIn, otherIn, lockLbl);

        spIn.addEventListener('input', () => (r.speakerId = spIn.value));
        lsIn.addEventListener('input', () => (r.listenerId = lsIn.value));
        selfIn.addEventListener('input', () => (r.self = selfIn.value));
        otherIn.addEventListener('input', () => (r.other = otherIn.value));
        lockCb.addEventListener('change', () => (r.locked = lockCb.checked));

        box.append(r1, r2);
        return box;
      };

      mem.relationships.forEach((r, idx) => relList.appendChild(renderRelRow(r, idx)));
      const addRelBtn = this._btn('+ Thêm cặp xưng hô A→B', 'icon-btn', () => {
        const item = { speakerId: 'c01', listenerId: 'c02', self: '', other: '', relationship: '', locked: true };
        mem.relationships.push(item);
        relList.appendChild(renderRelRow(item, mem.relationships.length - 1));
      });
      this.drawer.append(secRel, relList, addRelBtn);

      // Save button (minimal patch payload preserves concurrent additions from other tabs/AI)
      const saveBtn = this._btn('Lưu Glossary & Phạm vi', 'primary', () => {
        const updatedCharacters = [];
        const activeCharIds = new Set();
        const extraRemovedCharIds = new Set(removedCharacterIds);
        for (const ch of mem.characters || []) {
          if (!ch) continue;
          const id = String(ch.id || '').trim();
          const name = String(ch.name || '').trim();
          const locked = Boolean(ch.locked);
          if (!id || !name) continue;
          activeCharIds.add(id);
          const meta = charRowMeta.get(ch);
          if (meta?.origId && meta.origId !== id) {
            extraRemovedCharIds.add(meta.origId);
          }
          const orig = initialCharsById.get(id);
          if (!orig || orig.name !== name || orig.locked !== locked) {
            updatedCharacters.push({ id, name, locked });
          }
        }
        const finalRemovedCharIds = [...extraRemovedCharIds].filter((id) => !activeCharIds.has(id));

        const updatedRelationships = [];
        const activeRelKeys = new Set();
        const extraRemovedRelKeys = new Set(removedRelationshipKeys);
        for (const r of mem.relationships || []) {
          if (!r) continue;
          const speakerId = String(r.speakerId || '').trim();
          const listenerId = String(r.listenerId || '').trim();
          if (!speakerId || !listenerId || speakerId === 'unknown' || listenerId === 'unknown') continue;
          const pk = `${speakerId}->${listenerId}`;
          const self = String(r.self || '').trim();
          const other = String(r.other || '').trim();
          const relationship = String(r.relationship || '').trim();
          const locked = Boolean(r.locked);
          activeRelKeys.add(pk);
          const meta = relRowMeta.get(r);
          if (meta?.origPairKey && meta.origPairKey !== pk) {
            extraRemovedRelKeys.add(meta.origPairKey);
          }
          const orig = initialRelsByPair.get(pk);
          if (
            !orig ||
            orig.self !== self ||
            orig.other !== other ||
            orig.relationship !== relationship ||
            orig.locked !== locked
          ) {
            updatedRelationships.push({ speakerId, listenerId, self, other, relationship, locked });
          }
        }
        const finalRemovedRelKeys = [...extraRemovedRelKeys].filter((pk) => !activeRelKeys.has(pk));

        this.cb.onSaveGlossary?.({
          seriesId: inpSeries.value.trim() || scope.seriesId,
          chapterId: inpChapter.value.trim() || scope.chapterId,
          baseGlossaryVersion,
          updatedCharacters,
          removedCharacterIds: finalRemovedCharIds,
          updatedRelationships,
          removedRelationshipKeys: finalRemovedRelKeys
        });
      });
      this.drawer.appendChild(saveBtn);
    }

    destroy() {
      this.host?.remove();
    }
  }

  NS.FloatingToolbar = FloatingToolbar;
})();
