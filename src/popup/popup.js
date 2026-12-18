import { validateEndpointUrl } from '../core/rate-limiter.js';
import { OPENROUTER_ORIGIN_PATTERN } from '../background/oauth.js';
import { getProviderPreset } from '../core/provider-registry.js';
import { checkForUpdate } from '../core/updater.js';

const $ = (id) => document.getElementById(id);

let currentState = null;

// Lane controls (Phase 4) are absent from the older popup DOM fixture in tests/integration.test.js
const hasLaneUI = () => Boolean($('sel-lane'));
const isLocalOnlyNow = () => Boolean($('chk-local-only').checked || currentState?.settings?.localOnly);

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: 'Không nhận được phản hồi.' });
      }
    });
  });
}

function showStatus(text, isError = false) {
  const el = $('global-status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
}

function syncProviderInputs() {
  const settings = currentState?.settings;
  if (!settings) return;
  const provider = $('sel-provider').value;
  $('wrap-endpoint').classList.toggle('hidden', provider !== 'custom');
  $('wrap-presets')?.classList.toggle('hidden', provider !== 'custom');
  $('inp-apikey').value = settings.apiKeys?.[provider] || '';
  $('inp-model').value = settings.models?.[provider] || '';
  if (provider === 'custom') {
    $('inp-endpoint').value = settings.customEndpoint || 'http://127.0.0.1:11434/v1/chat/completions';
  }
  $('sel-model-list').classList.add('hidden');
}

function updateSimpleSummary() {
  const badge = $('simple-mode-badge');
  const desc = $('simple-mode-desc');
  if (!badge || !desc || !hasLaneUI()) return;
  const lane = $('sel-lane').value;
  const s = currentState?.settings;
  const routing = $('sel-routing').value === 'auto' ? 'Auto' : 'Thủ công';
  if (lane === 'guest_free') {
    const ready = Boolean(s?.consentedLanes?.guest_free);
    badge.textContent = ready ? `⭐ ${routing} · Free Guest (Đã bật)` : `⭐ ${routing} · Free Guest`;
    desc.textContent = ready
      ? 'Sẵn sàng dịch miễn phí (Cloudflare Gemma 4 26B + Qwen 3.8 27B fallback). Mở truyện và bấm "Bật trên tab này".'
      : 'Bấm "Đồng ý & bật Free Guest" bên dưới để dịch truyện miễn phí ngay không cần API key.';
    const btnOpt = $('btn-guest-optin');
    if (btnOpt) btnOpt.textContent = ready ? '✓ Free Guest đang bật' : 'Đồng ý & bật Free Guest';
  } else if (lane === 'openrouter_oauth') {
    badge.textContent = `🔵 ${routing} · OpenRouter OAuth`;
    desc.textContent = s?.openrouterOAuth?.connected
      ? 'Đã kết nối OpenRouter (hỗ trợ các model Vision :free chính chủ).'
      : 'Mở Tùy chọn nâng cao để đăng nhập 1 chạm với OpenRouter.';
  } else if (lane === 'local_ai') {
    badge.textContent = `💻 ${routing} · Local AI`;
    desc.textContent = 'Đang dùng model cục bộ (Ollama / LM Studio) trên 127.0.0.1.';
  } else {
    badge.textContent = `🟣 ${routing} · API cá nhân (${$('sel-provider').value})`;
    desc.textContent = 'Đang dùng API Key cá nhân lưu an toàn trong TRUSTED_CONTEXTS.';
  }
}

function syncLaneUI() {
  if (!hasLaneUI()) return;
  const lane = $('sel-lane').value;
  const isGuest = lane === 'guest_free';
  $('wrap-guest').classList.toggle('hidden', !isGuest);
  $('wrap-oauth').classList.toggle('hidden', lane !== 'openrouter_oauth');
  $('wrap-byok').classList.toggle('hidden', lane !== 'byok' && lane !== 'local_ai');
  $('btn-fetch-models').disabled = isGuest;
  $('btn-test-sample').disabled = isGuest;
  $('sel-provider').disabled = lane === 'local_ai';
  $('inp-model').disabled = isGuest;
  if (isGuest) {
    $('inp-model').value = '';
    $('inp-model').placeholder = 'Tự động (Cloudflare Guest Catalog)';
  } else {
    $('inp-model').placeholder = 'gemini-3.5-flash-lite';
    if (lane === 'local_ai' && $('sel-provider').value !== 'custom') {
      $('sel-provider').value = 'custom';
    } else if (lane === 'openrouter_oauth' && $('sel-provider').value !== 'openrouter') {
      $('sel-provider').value = 'openrouter';
    }
    syncProviderInputs();
  }
  updateSimpleSummary();
}

function renderOAuthStatus(oauth) {
  if (!hasLaneUI()) return;
  $('or-status').textContent = oauth?.connected
    ? `Đã kết nối OpenRouter${oauth.userId ? ` (${oauth.userId})` : ''}. Khóa chỉ lưu trong TRUSTED_CONTEXTS.`
    : 'Chưa kết nối OpenRouter.';
  $('btn-or-disconnect').classList.toggle('hidden', !oauth?.connected);
}

function renderMetrics(summary) {
  const grid = $('metrics-summary');
  grid.replaceChildren();
  const m = summary?.metrics || {};
  const avgLatency = m.requests > 0 ? Math.round((m.totalLatencyMs || 0) / m.requests) : 0;
  const tiles = [
    [String(m.requests || 0), 'API Request'],
    [String((m.inputTokens || 0) + (m.outputTokens || 0)), 'Tổng Token'],
    [`${avgLatency}ms`, 'Độ trễ TB'],
    [String(m.cacheHits || 0), 'Cache Hit'],
    [String(summary?.cacheCount || 0), 'Trang Cache'],
    [String(summary?.seriesCount || 0), 'Bộ truyện']
  ];
  for (const [val, lbl] of tiles) {
    const tile = document.createElement('div');
    tile.className = 'metric-tile';
    const v = document.createElement('span');
    v.className = 'metric-val';
    v.textContent = val;
    const l = document.createElement('span');
    l.className = 'metric-lbl';
    l.textContent = lbl;
    tile.append(v, l);
    grid.appendChild(tile);
  }
}

function renderPendingPermissions(origins) {
  const sec = $('sec-pending-perms');
  const list = $('pending-origins-list');
  list.replaceChildren();
  if (!origins || origins.length === 0) {
    sec.classList.add('hidden');
    return;
  }
  sec.classList.remove('hidden');
  for (const pattern of origins) {
    const row = document.createElement('div');
    row.className = 'perm-item';
    const label = document.createElement('span');
    label.textContent = pattern;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn primary';
    btn.textContent = 'Cấp quyền';
    btn.addEventListener('click', async () => {
      try {
        const granted = await chrome.permissions.request({ origins: [pattern] });
        if (granted) {
          await sendBg({ type: 'POPUP_CLEAR_BLOCKED_ORIGINS', originPattern: pattern });
          showStatus(`Đã cấp quyền đọc ảnh cho ${pattern}. Hãy bấm Dịch lại trên trang truyện.`);
          await loadState();
        } else {
          showStatus(`Bạn đã từ chối cấp quyền cho ${pattern}. Có thể dùng nút "Chụp vùng".`, true);
        }
      } catch (err) {
        showStatus(`Lỗi xin quyền: ${err.message}`, true);
      }
    });
    row.append(label, btn);
    list.appendChild(row);
  }
}

function renderSeriesSelect(seriesList) {
  const sel = $('sel-series-delete');
  sel.replaceChildren();
  if (!seriesList || seriesList.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(Chưa có bộ truyện nào)';
    sel.appendChild(opt);
    return;
  }
  for (const s of seriesList) {
    const opt = document.createElement('option');
    opt.value = s.seriesId;
    opt.textContent = `${s.seriesId} (${s.characterCount} NV · ${s.relationshipCount} QH)`;
    sel.appendChild(opt);
  }
}

function getOptionalOriginPattern(provider, customEndpoint) {
  if (!provider || provider === 'gemini') return null; // already in host_permissions
  const targetUrl =
    provider === 'openrouter' ? 'https://openrouter.ai/api/v1/chat/completions' : customEndpoint;
  try {
    return `${new URL(targetUrl).origin}/*`;
  } catch {
    return false;
  }
}

function validateActionTarget(provider, endpoint, localOnly) {
  if (localOnly && provider !== 'custom') {
    return {
      ok: false,
      message: 'Chế độ chỉ dùng Local đang bật — từ chối gửi request ra cloud.'
    };
  }
  if (provider === 'custom') {
    return validateEndpointUrl(endpoint, { localOnly });
  }
  return { ok: true };
}

async function ensureOptionalEndpointPermissions(targets) {
  const candidateOrigins = [];
  for (const { provider, customEndpoint } of targets) {
    const originPattern = getOptionalOriginPattern(provider, customEndpoint);
    if (originPattern === false) return false;
    if (originPattern && !candidateOrigins.includes(originPattern)) {
      candidateOrigins.push(originPattern);
    }
  }
  if (candidateOrigins.length === 0) return true;
  let missingOrigins;
  try {
    const checks = await Promise.all(
      candidateOrigins.map(async (origin) => ({
        origin,
        has: await chrome.permissions.contains({ origins: [origin] })
      }))
    );
    missingOrigins = checks.filter((c) => !c.has).map((c) => c.origin);
  } catch {
    return false;
  }
  if (missingOrigins.length === 0) return true;
  try {
    return await chrome.permissions.request({ origins: missingOrigins });
  } catch {
    return false;
  }
}

async function ensureOptionalEndpointPermission(provider, customEndpoint) {
  return ensureOptionalEndpointPermissions([{ provider, customEndpoint }]);
}

async function loadState() {
  try {
    if (chrome.storage?.local?.setAccessLevel) {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch {
    // ignore
  }

  const res = await sendBg({ type: 'POPUP_GET_STATE' });
  if (!res.ok) {
    showStatus(res.error || 'Không tải được trạng thái extension.', true);
    return;
  }
  currentState = res;
  const s = res.settings;

  $('sel-provider').value = s.activeProvider || 'gemini';
  $('chk-local-only').checked = Boolean(s.localOnly);
  $('sel-quality').value = s.quality || 'balanced';
  $('inp-chapter-budget').value = s.chapterRequestBudget ?? 60;
  $('inp-rpm').value = s.rpmLimit ?? 0;
  $('inp-rpd').value = s.rpdLimit ?? 0;
  $('sel-max-width').value = String(s.maxImageWidth || 1280);
  $('inp-timeout').value = s.timeoutMs ?? 25000;
  $('chk-fallback').checked = Boolean(s.allowProviderFallback);
  $('sel-fallback').value = s.fallbackProvider || '';
  $('wrap-fallback').classList.toggle('hidden', !s.allowProviderFallback);
  if (hasLaneUI()) {
    $('sel-lane').value = s.activeLane || 'guest_free';
    $('sel-routing').value = s.routingMode || 'auto';
    renderOAuthStatus(s.openrouterOAuth);
    const adv = $('sec-advanced');
    if (adv) {
      adv.open = Boolean(s.localOnly || (s.activeLane && s.activeLane !== 'guest_free'));
    }
  }
  const verEl = $('app-version');
  if (verEl) {
    const v = chrome.runtime?.getManifest?.()?.version || '1.0.0';
    verEl.textContent = `v${v}`;
  }

  syncProviderInputs();
  syncLaneUI();
  renderMetrics(res.summary);
  renderPendingPermissions(res.pendingOrigins);
  renderSeriesSelect(res.seriesList);

  if (res.queuePaused && res.pauseReason) {
    showStatus(`Hàng đợi đang tạm dừng: ${res.pauseReason}`, true);
  }
}

function collectPatch() {
  const provider = $('sel-provider').value;
  const localOnly = $('chk-local-only').checked;
  const endpoint = $('inp-endpoint').value.trim();
  const apiKey = $('inp-apikey').value.trim();
  const model = $('inp-model').value.trim();

  const lane = hasLaneUI() ? $('sel-lane').value : null;
  const patch = {
    activeProvider: provider,
    localOnly,
    apiKeys: { [provider]: apiKey },
    // Do not wipe saved BYOK model when saving in guest_free mode (model comes from Guest Catalog)
    ...(lane !== 'guest_free' ? { models: { [provider]: model } } : {}),
    quality: $('sel-quality').value,
    chapterRequestBudget: Math.max(0, Number($('inp-chapter-budget').value) || 0),
    rpmLimit: Math.max(0, Number($('inp-rpm').value) || 0),
    rpdLimit: Math.max(0, Number($('inp-rpd').value) || 0),
    maxImageWidth: Number($('sel-max-width').value) || 1280,
    timeoutMs: Math.max(5000, Number($('inp-timeout').value) || 25000),
    allowProviderFallback: $('chk-fallback').checked,
    fallbackProvider: $('sel-fallback').value
  };
  if (provider === 'custom') {
    patch.customEndpoint = endpoint;
  }
  if (hasLaneUI()) {
    patch.activeLane = $('sel-lane').value;
    patch.routingMode = $('sel-routing').value;
  }
  return patch;
}

$('sel-provider').addEventListener('change', syncProviderInputs);
$('sel-lane')?.addEventListener('change', syncLaneUI);
$('sel-routing')?.addEventListener('change', updateSimpleSummary);

// Quick provider presets inside Custom/Local AI (Ollama, LM Studio, Pollinations, Groq)
for (const btn of document.querySelectorAll?.('[data-preset]') || []) {
  btn.addEventListener('click', () => {
    const preset = getProviderPreset(btn.dataset.preset);
    if (!preset) return;
    if (hasLaneUI()) {
      $('sel-lane').value = preset.lane;
      syncLaneUI();
    }
    $('sel-provider').value = preset.provider;
    syncProviderInputs();
    if (preset.endpoint) $('inp-endpoint').value = preset.endpoint;
    if (preset.defaultModel) $('inp-model').value = preset.defaultModel;
    showStatus(`Đã điền mẫu ${preset.name}. ${preset.notes || ''}`);
  });
}

$('btn-check-update')?.addEventListener('click', async () => {
  const statusEl = $('update-status');
  const currentVersion = chrome.runtime?.getManifest?.()?.version || '1.0.0';
  if (statusEl) statusEl.textContent = 'Đang kiểm tra bản mới...';
  const res = await checkForUpdate({ currentVersion, localOnly: isLocalOnlyNow() });
  if (!res.ok) {
    if (statusEl) statusEl.textContent = res.error || 'Không kiểm tra được.';
    return;
  }
  if (statusEl) {
    statusEl.textContent = res.hasUpdate
      ? `Có bản mới v${res.latestVersion}! Chạy "comiclens update" để cập nhật.`
      : `Bạn đang dùng bản mới nhất (v${res.currentVersion}).`;
  }
});
$('chk-fallback').addEventListener('change', () => {
  $('wrap-fallback').classList.toggle('hidden', !$('chk-fallback').checked);
});

$('btn-activate').addEventListener('click', async () => {
  const res = await sendBg({ type: 'POPUP_ACTIVATE_ACTIVE_TAB' });
  if (res.ok) {
    showStatus('Đã bật thanh điều khiển ComicLens trên tab hiện tại.');
    window.close();
  } else {
    showStatus(res.error || 'Không bật được trên tab này.', true);
  }
});

$('btn-save').addEventListener('click', async () => {
  const patch = collectPatch();
  const lane = patch.activeLane; // undefined only with the legacy DOM fixture
  const usesProviderFields = !lane || lane === 'byok' || lane === 'local_ai';
  if (patch.localOnly && (lane ? lane !== 'local_ai' : patch.activeProvider !== 'custom')) {
    showStatus('Đang bật chế độ "Chỉ dùng Local" — hãy chuyển Provider sang Custom/Local (loopback).', true);
    return;
  }
  if (lane === 'openrouter_oauth' && !currentState?.settings?.openrouterOAuth?.connected) {
    showStatus('Chưa kết nối OpenRouter. Hãy bấm "Kết nối OpenRouter" trước.', true);
    return;
  }
  if (lane === 'guest_free' && !currentState?.settings?.consentedLanes?.guest_free) {
    showStatus('Hãy bấm "Đồng ý & bật Free Guest" để xác nhận gửi dữ liệu tới Cloudflare.', true);
    return;
  }
  if (lane === 'local_ai' && patch.activeProvider !== 'custom') {
    showStatus('Local AI chỉ dùng provider Custom với endpoint loopback (127.0.0.1 / localhost).', true);
    return;
  }
  if (usesProviderFields && patch.activeProvider === 'custom') {
    const check = validateEndpointUrl(patch.customEndpoint, {
      localOnly: Boolean(patch.localOnly || lane === 'local_ai')
    });
    if (!check.ok) {
      showStatus(check.message, true);
      return;
    }
    if (lane === 'local_ai' && !check.isLoopback) {
      showStatus('Local AI chỉ dùng endpoint loopback (127.0.0.1 / localhost).', true);
      return;
    }
  }

  const hasFallback = Boolean(patch.allowProviderFallback && patch.fallbackProvider);
  const fallbackCustomEndpoint =
    patch.activeProvider === 'custom'
      ? patch.customEndpoint
      : currentState?.settings?.customEndpoint || '';

  if (hasFallback) {
    if (patch.localOnly && patch.fallbackProvider !== 'custom') {
      showStatus('Đang bật chế độ "Chỉ dùng Local" — không thể chọn provider dự phòng trên cloud.', true);
      return;
    }
    if (patch.fallbackProvider === 'custom') {
      const fbCheck = validateEndpointUrl(fallbackCustomEndpoint, { localOnly: patch.localOnly });
      if (!fbCheck.ok) {
        showStatus(fbCheck.message, true);
        return;
      }
    }
  }

  const permTargets = usesProviderFields
    ? [{ provider: patch.activeProvider, customEndpoint: patch.customEndpoint }]
    : [];
  if (hasFallback && (!usesProviderFields || patch.fallbackProvider !== patch.activeProvider)) {
    permTargets.push({ provider: patch.fallbackProvider, customEndpoint: fallbackCustomEndpoint });
  }

  const permOk = await ensureOptionalEndpointPermissions(permTargets);
  if (!permOk) {
    showStatus('Chưa cấp quyền truy cập host cho endpoint này.', true);
    return;
  }

  const res = await sendBg({ type: 'POPUP_SAVE_SETTINGS', patch });
  if (res.ok) {
    showStatus('Đã lưu cấu hình an toàn vào TRUSTED_CONTEXTS.');
    await loadState();
  } else {
    showStatus(res.error || 'Lỗi lưu cấu hình.', true);
  }
});

// Check existing host_permissions first; only invoke permissions.request (inside click gesture) if missing/revoked.
async function requestOrigin(originPattern) {
  try {
    if (await chrome.permissions.contains({ origins: [originPattern] })) return true;
    return await chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return false;
  }
}

$('btn-guest-optin')?.addEventListener('click', async () => {
  if (isLocalOnlyNow()) {
    showStatus('Chế độ chỉ dùng Local đang bật — không thể bật Free Guest (cloud).', true);
    return;
  }
  const gatewayUrl =
    currentState?.settings?.guestGatewayUrl || 'https://comiclens-guest-gateway.nhutlmao251.workers.dev';
  const originPattern = `${new URL(gatewayUrl).origin}/*`;
  if (!(await requestOrigin(originPattern))) {
    showStatus('Bạn chưa cấp quyền truy cập cổng Free Guest (Cloudflare).', true);
    return;
  }
  const res = await sendBg({ type: 'POPUP_GUEST_OPT_IN', localOnly: $('chk-local-only').checked });
  if (res.ok) {
    showStatus('Đã bật Free Guest (Cloudflare). Có thể dịch ngay trên trang truyện.');
    await loadState();
  } else {
    showStatus(res.error || 'Không bật được Free Guest.', true);
  }
});

$('btn-or-connect')?.addEventListener('click', async () => {
  if (isLocalOnlyNow()) {
    showStatus('Chế độ chỉ dùng Local đang bật — không kết nối OpenRouter (cloud).', true);
    return;
  }
  if (!(await requestOrigin(OPENROUTER_ORIGIN_PATTERN))) {
    showStatus('Bạn chưa cấp quyền truy cập https://openrouter.ai.', true);
    return;
  }
  showStatus('Đang mở cửa sổ đăng nhập OpenRouter...');
  const res = await sendBg({ type: 'POPUP_OPENROUTER_OAUTH_START', localOnly: $('chk-local-only').checked });
  if (res.ok) {
    showStatus('Đã kết nối OpenRouter. Khóa chỉ lưu trong TRUSTED_CONTEXTS.');
    await loadState();
  } else {
    showStatus(res.error || 'Kết nối OpenRouter thất bại.', true);
  }
});

$('btn-or-disconnect')?.addEventListener('click', async () => {
  const res = await sendBg({ type: 'POPUP_OPENROUTER_OAUTH_DISCONNECT' });
  if (res.ok) {
    showStatus(`Đã xóa khóa OpenRouter khỏi máy. Có thể thu hồi khóa tại ${res.revokeDashboardUrl}`);
    await loadState();
  } else {
    showStatus(res.error || 'Ngắt kết nối thất bại.', true);
  }
});

function resolvePopupActionTarget() {
  const lane = hasLaneUI() ? $('sel-lane').value : null;
  const localOnly = $('chk-local-only').checked;
  const effectiveLocalOnly = Boolean(localOnly || currentState?.settings?.localOnly || lane === 'local_ai');
  if (lane === 'guest_free') {
    return {
      ok: false,
      message: 'Free Guest sử dụng danh sách model tự động từ cổng Cloudflare — không dùng tải/thử bằng API Key riêng.'
    };
  }
  if (lane === 'openrouter_oauth') {
    if (effectiveLocalOnly) {
      return { ok: false, message: 'Chế độ chỉ dùng Local đang bật — từ chối gửi request ra cloud.' };
    }
    if (!currentState?.settings?.openrouterOAuth?.connected) {
      return { ok: false, message: 'Chưa kết nối OpenRouter. Hãy bấm "Kết nối OpenRouter" trước.' };
    }
    return { ok: true, lane, provider: 'openrouter', endpoint: '', apiKey: undefined, localOnly };
  }
  const provider = $('sel-provider').value;
  if (lane === 'local_ai' && provider !== 'custom') {
    return { ok: false, message: 'Local AI chỉ dùng provider Custom với endpoint loopback (127.0.0.1 / localhost).' };
  }
  const endpoint = provider === 'custom' ? $('inp-endpoint').value.trim() : '';
  const targetCheck = validateActionTarget(provider, endpoint, effectiveLocalOnly);
  if (!targetCheck.ok) return targetCheck;
  return {
    ok: true,
    lane: lane || undefined,
    provider,
    endpoint,
    apiKey: $('inp-apikey').value.trim(),
    localOnly: Boolean(localOnly || lane === 'local_ai')
  };
}

$('btn-fetch-models').addEventListener('click', async () => {
  const target = resolvePopupActionTarget();
  if (!target.ok) {
    $('sel-model-list').classList.add('hidden');
    showStatus(target.message, true);
    return;
  }
  const permOk = await ensureOptionalEndpointPermission(target.provider, target.endpoint);
  if (!permOk) {
    showStatus('Cần cấp quyền truy cập endpoint để tải danh sách model.', true);
    return;
  }

  showStatus('Đang tải danh sách model khả dụng...');
  const res = await sendBg({
    type: 'POPUP_LIST_MODELS',
    lane: target.lane,
    provider: target.provider,
    apiKey: target.apiKey,
    endpoint: target.provider === 'custom' ? target.endpoint : undefined,
    localOnly: target.localOnly
  });
  if (!res.ok) {
    showStatus(res.error || 'Không tải được danh sách model.', true);
    return;
  }
  const sel = $('sel-model-list');
  sel.replaceChildren();
  for (const m of res.models || []) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.displayName && m.displayName !== m.id ? `${m.id} — ${m.displayName}` : m.id;
    sel.appendChild(opt);
  }
  if (res.models?.length) {
    sel.classList.remove('hidden');
    showStatus(`Tìm thấy ${res.models.length} model khả dụng. Chọn model rồi bấm "Thử ảnh mẫu".`);
  } else {
    showStatus('Không tìm thấy model tương thích nào.', true);
  }
});

$('sel-model-list').addEventListener('change', () => {
  if ($('sel-model-list').value) {
    $('inp-model').value = $('sel-model-list').value;
  }
});

$('btn-test-sample').addEventListener('click', async () => {
  const box = $('sample-result');
  const target = resolvePopupActionTarget();
  if (!target.ok) {
    box.textContent = `✕ CHƯA ĐẠT: ${target.message}`;
    box.classList.remove('hidden');
    showStatus(target.message, true);
    return;
  }
  const permOk = await ensureOptionalEndpointPermission(target.provider, target.endpoint);
  if (!permOk) {
    showStatus('Cần cấp quyền host cho endpoint trước khi thử ảnh mẫu.', true);
    return;
  }

  box.textContent = 'Đang gửi ảnh mẫu có chữ Nhật/Anh để kiểm tra Vision, tọa độ box và schema JSON...';
  box.classList.remove('hidden');

  const res = await sendBg({
    type: 'POPUP_TEST_SAMPLE',
    lane: target.lane,
    provider: target.provider,
    apiKey: target.apiKey,
    model: $('inp-model').value.trim(),
    endpoint: target.provider === 'custom' ? target.endpoint : undefined,
    localOnly: target.localOnly
  });

  if (res.ok) {
    const lines = [
      `✓ ĐẠT kiểm thử Vision + JSON (${res.latencyMs}ms)`,
      `Model thực tế: ${res.provider} / ${res.model}`,
      `Phát hiện: ${res.bubbleCount} vùng thoại | Tọa độ: ${res.hasValidCoords ? 'Hợp lệ' : 'Lỗi'} | Tiếng Việt: ${res.hasVietnamese ? 'Đạt' : 'Cần kiểm tra'}`,
      `Tokens: in=${res.usage?.inputTokens || 0}, out=${res.usage?.outputTokens || 0}`,
      `Bản dịch thử: ${(res.sampleTranslations || []).join(' | ')}`
    ];
    if (res.warning) lines.push(`⚠ ${res.warning}`);
    box.textContent = lines.join('\n');
    showStatus('Model vượt qua kiểm thử ảnh mẫu! Bạn có thể lưu cấu hình để dùng.');
  } else {
    box.textContent = `✕ CHƯA ĐẠT: ${res.error || 'Không trả về JSON hợp lệ hoặc thiếu tọa độ.'}`;
    showStatus('Kiểm thử ảnh mẫu thất bại.', true);
  }
});

$('btn-clear-cache').addEventListener('click', async () => {
  const res = await sendBg({ type: 'POPUP_CLEAR_CACHE' });
  if (res.ok) {
    showStatus('Đã xóa cache dịch và vô hiệu hóa các tác vụ đang chạy cũ.');
    await loadState();
  }
});

$('btn-clear-series').addEventListener('click', async () => {
  const seriesId = $('sel-series-delete').value;
  if (!seriesId) return;
  const res = await sendBg({ type: 'POPUP_CLEAR_SERIES', seriesId });
  if (res.ok) {
    showStatus(`Đã xóa toàn bộ bộ nhớ, Glossary và cache của "${seriesId}".`);
    await loadState();
  }
});

$('btn-clear-all').addEventListener('click', async () => {
  const res = await sendBg({ type: 'POPUP_CLEAR_ALL' });
  if (res.ok) {
    showStatus('Đã xóa toàn bộ cache, bộ nhớ truyện, Glossary và tiến độ.');
    await loadState();
  }
});

loadState();
