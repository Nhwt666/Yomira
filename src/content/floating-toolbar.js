(() => {
  const NS = (window.__COMICLENS_NS__ = window.__COMICLENS_NS__ || {});
  if (NS.FloatingToolbar) return;

  const STYLE_OPTIONS = [
    ['auto', 'Tự động'],
    ['slice_of_life', 'Đời thường / Học đường'],
    ['wuxia', 'Kiếm hiệp / Tu tiên'],
    ['comedy', 'Hài hước'],
    ['mystery', 'Trinh thám / Kinh dị']
  ];

  const TOOLBAR_CSS = `
    :host { all: initial; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }
    * { box-sizing: border-box; }
    .cl-shell {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483647;
      color: #f8fafc;
      font-size: 12px;
      line-height: 1.4;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
    }
    .cl-bar {
      background: rgba(15, 23, 42, 0.95);
      border: 1px solid rgba(56, 189, 248, 0.55);
      border-radius: 12px;
      padding: 8px 10px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
      width: 340px;
      max-width: calc(100vw - 24px);
      display: flex;
      flex-direction: column;
      gap: 7px;
      backdrop-filter: blur(8px);
    }
    .cl-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: grab;
      user-select: none;
      border-bottom: 1px solid rgba(148, 163, 184, 0.2);
      padding-bottom: 5px;
    }
    .cl-title { font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 6px; }
    .cl-row { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
    button, select, input {
      font: inherit;
      color: #f8fafc;
      background: #1e293b;
      border: 1px solid rgba(148, 163, 184, 0.35);
      border-radius: 6px;
      padding: 4px 8px;
      outline: none;
    }
    button { cursor: pointer; font-weight: 600; transition: background 0.12s, border-color 0.12s; }
    button:hover { background: #334155; border-color: #38bdf8; }
    button.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
    button.primary:hover { background: #0369a1; }
    button.active { background: #0369a1; border-color: #38bdf8; color: #e0f2fe; }
    button.warn { background: #991b1b; border-color: #f87171; }
    button.icon-btn { padding: 2px 6px; font-size: 11px; }
    select { flex: 1; min-width: 100px; }
    .cl-seg { display: flex; width: 100%; gap: 4px; }
    .cl-seg button { flex: 1; text-align: center; }
    .cl-status {
      font-size: 11px;
      color: #cbd5e1;
      background: rgba(30, 41, 59, 0.8);
      border-radius: 6px;
      padding: 5px 8px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .cl-status.error { color: #fecaca; border: 1px solid rgba(248, 113, 113, 0.5); }
    .cl-meta { font-size: 10px; color: #94a3b8; display: flex; justify-content: space-between; }
    .cl-drawer {
      background: rgba(15, 23, 42, 0.97);
      border: 1px solid rgba(56, 189, 248, 0.5);
      border-radius: 12px;
      padding: 10px;
      width: 340px;
      max-width: calc(100vw - 24px);
      max-height: 52vh;
      overflow-y: auto;
      display: none;
      flex-direction: column;
      gap: 8px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    }
    .cl-drawer.open { display: flex; }
    .cl-sec-title { font-weight: 700; color: #7dd3fc; font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
    .cl-item {
      display: grid;
      gap: 4px;
      background: rgba(30, 41, 59, 0.7);
      padding: 6px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.2);
    }
    .cl-item-row { display: flex; gap: 4px; align-items: center; }
    .cl-item input { width: 100%; padding: 3px 6px; font-size: 11px; }
    .cl-lock-label { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; white-space: nowrap; cursor: pointer; }
    .cl-collapsed-pill {
      display: none;
      background: #0f172a;
      border: 1px solid #38bdf8;
      color: #38bdf8;
      border-radius: 999px;
      padding: 7px 12px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 6px 20px rgba(0,0,0,0.45);
    }
    .cl-shell.collapsed .cl-bar, .cl-shell.collapsed .cl-drawer { display: none; }
    .cl-shell.collapsed .cl-collapsed-pill { display: inline-flex; align-items: center; gap: 6px; }
    .cl-modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(2, 6, 23, 0.72);
      z-index: 2147483647;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
    }
    .cl-modal-backdrop.open { display: flex; }
    .cl-modal {
      background: #0f172a;
      border: 1px solid #38bdf8;
      border-radius: 12px;
      padding: 16px;
      max-width: 420px;
      width: 100%;
      color: #f8fafc;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .cl-modal h3 { margin: 0; font-size: 15px; color: #38bdf8; }
    .cl-modal p, .cl-modal li { margin: 0; font-size: 12px; color: #cbd5e1; }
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
      this.pillBtn.textContent = 'ComicLens AI';
      this.pillBtn.addEventListener('click', () => this.shell.classList.remove('collapsed'));
      this.shell.appendChild(this.pillBtn);

      // Main bar
      const bar = document.createElement('div');
      bar.className = 'cl-bar';

      const header = document.createElement('div');
      header.className = 'cl-header';
      const title = document.createElement('span');
      title.className = 'cl-title';
      title.textContent = 'ComicLens AI';

      const headerBtns = document.createElement('div');
      headerBtns.className = 'cl-row';
      this.btnGlossary = this._btn('Glossary', 'icon-btn', () => this._toggleDrawer());
      const btnMin = this._btn('—', 'icon-btn', () => this.shell.classList.add('collapsed'));
      btnMin.title = 'Thu gọn thanh điều khiển';
      headerBtns.append(this.btnGlossary, btnMin);
      header.append(title, headerBtns);
      this._enableDrag(header);

      // Row 1: Primary actions
      const rowActions = document.createElement('div');
      rowActions.className = 'cl-row';
      this.btnTranslate = this._btn('Dịch trang', 'primary', () => this.cb.onTranslateCurrent?.(false));
      this.btnRetranslate = this._btn('↻ Dịch lại', '', () => this.cb.onTranslateCurrent?.(true));
      this.btnPause = this._btn('Tạm dừng', '', () => {
        if (this.state.paused) this.cb.onResume?.();
        else this.cb.onPause?.();
      });
      this.btnPick = this._btn('Chọn ảnh', '', () => this.cb.onStartPick?.());
      rowActions.append(this.btnTranslate, this.btnRetranslate, this.btnPause, this.btnPick);

      // Row 2: Mode switcher
      const rowMode = document.createElement('div');
      rowMode.className = 'cl-seg';
      this.modeBtns = {
        original: this._btn('Bản gốc', '', () => this.cb.onModeChange?.('original')),
        callout: this._btn('Callout (1)', '', () => this.cb.onModeChange?.('callout')),
        mask: this._btn('Đè chữ (2)', '', () => this.cb.onModeChange?.('mask'))
      };
      rowMode.append(this.modeBtns.original, this.modeBtns.callout, this.modeBtns.mask);

      // Row 3: Direction & Style selectors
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

      // Row 4: Feature toggles & manual capture
      const rowToggles = document.createElement('div');
      rowToggles.className = 'cl-row';
      this.btnSfx = this._btn('SFX: Bật', 'active', () => this.cb.onToggleSfx?.(!this.state.showSfx));
      this.btnAutoScroll = this._btn('Cuộn dịch: Tắt', '', () =>
        this.cb.onToggleAutoScroll?.(!this.state.autoScroll)
      );
      this.btnCapture = this._btn('📷 Chụp vùng', '', () => this.cb.onCaptureVisible?.());
      rowToggles.append(this.btnSfx, this.btnAutoScroll, this.btnCapture);

      // Status area
      this.statusBox = document.createElement('div');
      this.statusBox.className = 'cl-status';
      this.statusLine = document.createElement('div');
      this.metaLine = document.createElement('div');
      this.metaLine.className = 'cl-meta';
      this.metaLeft = document.createElement('span');
      this.metaRight = document.createElement('span');
      this.metaLine.append(this.metaLeft, this.metaRight);
      this.statusBox.append(this.statusLine, this.metaLine);

      // Glossary & Scope Drawer (opens ABOVE the bottom-anchored bar)
      this.drawer = document.createElement('div');
      this.drawer.className = 'cl-drawer';
      this.shell.appendChild(this.drawer);

      bar.append(header, rowActions, rowMode, rowSelectors, rowToggles, this.statusBox);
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
      this.statusBox.classList.toggle('error', Boolean(this.state.isError));

      const sliceInfo = this.state.estimatedSlices > 1 ? ` · ~${this.state.estimatedSlices} lát` : '';
      this.metaLeft.textContent = `Trang ${this.state.pageCount ? this.state.activePageIndex + 1 : 0}/${this.state.pageCount}${sliceInfo}`;
      this.metaRight.textContent = `${this.state.providerLabel} · ${this.state.metricsText}`;

      if (refreshDrawer && this.drawer.classList.contains('open')) {
        this._renderGlossaryDrawer();
      }
    }

    _toggleDrawer() {
      const opening = !this.drawer.classList.contains('open');
      this.drawer.classList.toggle('open', opening);
      this.btnGlossary.classList.toggle('active', opening);
      if (opening) {
        this.cb.onRequestGlossaryRefresh?.();
        this._renderGlossaryDrawer();
      }
    }

    _renderGlossaryDrawer() {
      this.drawer.replaceChildren();
      const mem = structuredClone(this.state.seriesMemory || { characters: [], relationships: [], terms: [] });
      const scope = { ...this.state.scope };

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

      // Save button
      const saveBtn = this._btn('Lưu Glossary & Phạm vi', 'primary', () => {
        this.cb.onSaveGlossary?.({
          seriesId: inpSeries.value.trim() || scope.seriesId,
          chapterId: inpChapter.value.trim() || scope.chapterId,
          characters: mem.characters,
          relationships: mem.relationships,
          terms: mem.terms || []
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
