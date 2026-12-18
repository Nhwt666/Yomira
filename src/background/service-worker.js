import {
  createEmptySeriesMemory,
  applyUserGlossaryEdit,
  diffGlossaryEdits,
  deriveScopeIds
} from '../core/context-memory.js';
import { DEFAULT_PIPELINE_FLAGS, resolvePipelineFlags } from '../core/pipeline-contract.js';
import { validateEndpointUrl } from '../core/rate-limiter.js';
import { defaultDetectorClient } from './detector-client.js';
import {
  getSeriesMemory,
  updateSeriesMemory,
  invalidateSeriesTimelineFrom,
  setActiveConfigVersion,
  listAllSeriesMemories,
  clearTranslationCache,
  clearSeriesData,
  clearAllData,
  getMetrics,
  getStorageSummary,
  getAllJobs
} from './cache-db.js';
import {
  DEFAULT_GEMINI_MODEL,
  OPENROUTER_DEFAULT_ENDPOINT,
  listGeminiModels,
  listOpenAICompatibleModels,
  verifyModelWithSample
} from './ai-client.js';
import {
  cropCapturedViewport,
  uint8ArrayToBase64,
  validateIncomingBase64Size,
  base64ToUint8Array,
  computePreSlicedImageHash
} from './image-pipeline.js';
import { sha256Hex } from '../core/context-memory.js';
import { TranslationJobQueue } from './job-queue.js';
import {
  OPENROUTER_ORIGIN_PATTERN,
  OPENROUTER_KEYS_DASHBOARD_URL,
  runOpenRouterOAuth
} from './oauth.js';

const LANES = ['guest_free', 'openrouter_oauth', 'byok', 'local_ai'];
const NO_LANE_CONSENT = { guest_free: false, openrouter_oauth: false, byok: false, local_ai: false };
const DISCONNECTED_OAUTH = { connected: false, apiKey: '', userId: '', connectedAt: 0 };

const DEFAULT_SETTINGS = {
  configVersion: 1,
  consentAccepted: false, // legacy single-lane consent; superseded by consentedLanes
  localOnly: false,
  allowProviderFallback: false,
  activeProvider: 'gemini', // 'gemini' | 'openrouter' | 'custom'
  fallbackProvider: '',
  apiKeys: {
    gemini: '',
    openrouter: '',
    custom: ''
  },
  models: {
    gemini: DEFAULT_GEMINI_MODEL,
    openrouter: 'google/gemma-4-31b-it:free',
    custom: 'gemma4'
  },
  customEndpoint: 'http://127.0.0.1:11434/v1/chat/completions',
  quality: 'balanced', // 'fast' | 'balanced' | 'quality'
  maxImageWidth: 1280,
  jpegQuality: 0.82,
  rpmLimit: 0,
  tpmLimit: 0,
  rpdLimit: 0,
  chapterRequestBudget: 60,
  timeoutMs: 25_000,
  defaultMode: 'callout', // 'original' | 'callout' | 'mask'
  showSfx: true,
  autoScroll: false, // default OFF per plan
  // Lanes (docs/api-contract.md §4.2) — fresh-install values; upgrades are migrated in getSettings()
  routingMode: 'auto', // 'auto' | 'manual'
  activeLane: 'guest_free',
  permittedLanes: [],
  consentedLanes: NO_LANE_CONSENT,
  guestGatewayUrl: 'https://comiclens-guest-gateway.nhutlmao251.workers.dev',
  guestClientId: '',
  openrouterOAuth: DISCONNECTED_OAUTH,
  pipelineFlags: { ...DEFAULT_PIPELINE_FLAGS }
};

const CONTENT_SCRIPT_FILES = [
  'src/content/page-scanner.js',
  'src/content/overlay-renderer.js',
  'src/content/floating-toolbar.js',
  'src/content/content-main.js'
];

async function enforceTrustedStorageAccess() {
  try {
    if (chrome.storage?.local?.setAccessLevel) {
      await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    }
  } catch (err) {
    console.warn('[ComicLens] setAccessLevel failed:', err);
  }
}

/** Contract §2.2: custom loopback -> local_ai, every other BYOK provider -> byok. */
function resolveLaneForProvider(provider, customEndpoint) {
  if (provider !== 'custom') return 'byok';
  const check = validateEndpointUrl(customEndpoint);
  return check.ok && check.isLoopback ? 'local_ai' : 'byok';
}

function addLane(lanes, lane) {
  return lanes.includes(lane) ? [...lanes] : [...lanes, lane];
}

function guestOriginPattern(settings) {
  return `${new URL(settings.guestGatewayUrl).origin}/*`;
}

async function getSettings() {
  const stored = await chrome.storage.local.get('comiclens_settings');
  const raw = stored.comiclens_settings;
  const src = raw || {};
  const settings = {
    ...DEFAULT_SETTINGS,
    ...src,
    apiKeys: { ...DEFAULT_SETTINGS.apiKeys, ...(src.apiKeys || {}) },
    models: { ...DEFAULT_SETTINGS.models, ...(src.models || {}) },
    consentedLanes: { ...NO_LANE_CONSENT, ...(src.consentedLanes || {}) },
    openrouterOAuth: { ...DISCONNECTED_OAUTH, ...(src.openrouterOAuth || {}) },
    permittedLanes: Array.isArray(src.permittedLanes) ? src.permittedLanes.filter((l) => LANES.includes(l)) : [],
    pipelineFlags: resolvePipelineFlags({ pipelineFlags: src.pipelineFlags })
  };

  // Upgrade migration (contract §4.2): never auto-enable guest_free for existing BYOK/local users,
  // and carry legacy consent only to the lane they were already using.
  if (raw && !LANES.includes(raw.activeLane)) {
    const lane = settings.localOnly ? 'local_ai' : resolveLaneForProvider(settings.activeProvider, settings.customEndpoint);
    settings.activeLane = lane;
    settings.routingMode = 'manual';
    settings.permittedLanes = [lane];
    settings.consentedLanes = { ...NO_LANE_CONSENT, [lane]: Boolean(raw.consentAccepted) };
  }
  if (!settings.guestClientId) {
    settings.guestClientId = crypto.randomUUID();
  }
  if (!raw || raw.activeLane !== settings.activeLane || raw.guestClientId !== settings.guestClientId) {
    await enforceTrustedStorageAccess();
    await chrome.storage.local.set({ comiclens_settings: settings });
  }
  return settings;
}

function isLaneConsented(settings, lane = settings.activeLane) {
  return settings.consentedLanes?.[lane] === true;
}

function hasActiveCredential(settings) {
  switch (settings.activeLane) {
    case 'guest_free':
    case 'local_ai':
      return true;
    case 'openrouter_oauth':
      return Boolean(settings.openrouterOAuth?.connected && settings.openrouterOAuth?.apiKey);
    default:
      return settings.activeProvider === 'custom' || Boolean(settings.apiKeys?.[settings.activeProvider]?.trim());
  }
}

/**
 * Strips every secret (BYOK keys, OAuth key, guest client id) before settings reach content scripts.
 */
function sanitizeSettingsForContent(settings) {
  const { apiKeys, openrouterOAuth, guestClientId, ...safe } = settings;
  const activeKeyPresent =
    settings.activeProvider === 'custom'
      ? true // local Ollama may not require key
      : Boolean(apiKeys?.[settings.activeProvider]?.trim());
  return {
    ...safe,
    hasActiveApiKey: activeKeyPresent,
    hasActiveCredential: hasActiveCredential(settings),
    openrouterConnected: Boolean(openrouterOAuth?.connected && openrouterOAuth?.apiKey)
  };
}

/** Popup gets BYOK keys (it edits them) but never the OAuth key. */
function settingsForPopup(settings) {
  const { apiKey, ...oauthPublic } = settings.openrouterOAuth || {};
  return { ...settings, openrouterOAuth: oauthPublic };
}

const CONFIG_VERSION_SCALAR_KEYS = [
  'activeProvider',
  'fallbackProvider',
  'allowProviderFallback',
  'localOnly',
  'customEndpoint',
  'quality',
  'maxImageWidth',
  'jpegQuality',
  'activeLane',
  'routingMode'
];

function didTranslationConfigChange(current, next) {
  for (const key of CONFIG_VERSION_SCALAR_KEYS) {
    if (current[key] !== next[key]) return true;
  }
  for (const p of ['gemini', 'openrouter', 'custom']) {
    if ((current.models?.[p] || '') !== (next.models?.[p] || '')) return true;
    if ((current.apiKeys?.[p] || '') !== (next.apiKeys?.[p] || '')) return true;
  }
  if ((current.openrouterOAuth?.apiKey || '') !== (next.openrouterOAuth?.apiKey || '')) return true;
  for (const fk of ['enableLocalDetector', 'enableMissingTextRecovery', 'enableTimelineMemory']) {
    if (Boolean(current.pipelineFlags?.[fk]) !== Boolean(next.pipelineFlags?.[fk])) return true;
  }
  return false;
}

async function saveSettings(patch) {
  await enforceTrustedStorageAccess();
  const current = await getSettings();

  const merged = {
    ...current,
    ...patch,
    apiKeys: { ...current.apiKeys, ...(patch.apiKeys || {}) },
    models: { ...current.models, ...(patch.models || {}) },
    consentedLanes: { ...current.consentedLanes, ...(patch.consentedLanes || {}) },
    openrouterOAuth: { ...current.openrouterOAuth, ...(patch.openrouterOAuth || {}) },
    pipelineFlags: resolvePipelineFlags({
      pipelineFlags: { ...(current.pipelineFlags || {}), ...(patch.pipelineFlags || {}) }
    })
  };

  const touchesProviderConfig =
    'customEndpoint' in patch ||
    'activeProvider' in patch ||
    'localOnly' in patch ||
    'allowProviderFallback' in patch ||
    'fallbackProvider' in patch ||
    'activeLane' in patch ||
    'routingMode' in patch;

  if (touchesProviderConfig) {
    const validProviders = new Set(['gemini', 'openrouter', 'custom']);
    if (!validProviders.has(merged.activeProvider)) {
      return { ok: false, error: 'Provider chính không hợp lệ.' };
    }
    if (merged.fallbackProvider && !validProviders.has(merged.fallbackProvider)) {
      return { ok: false, error: 'Provider dự phòng không hợp lệ.' };
    }
    if (!LANES.includes(merged.activeLane)) {
      return { ok: false, error: 'Chế độ dịch (lane) không hợp lệ.' };
    }
    if (!['auto', 'manual'].includes(merged.routingMode)) {
      return { ok: false, error: 'Chế độ chọn model không hợp lệ.' };
    }
    // byok/local_ai are not free choices: they follow the configured provider + endpoint (contract §2.2)
    if (merged.activeLane === 'byok' || merged.activeLane === 'local_ai') {
      const derivedLane = resolveLaneForProvider(merged.activeProvider, merged.customEndpoint);
      if (patch.activeLane === 'local_ai' && derivedLane !== 'local_ai') {
        return { ok: false, error: 'Local AI chỉ dùng provider Custom với endpoint loopback (127.0.0.1 / localhost).' };
      }
      merged.activeLane = derivedLane;
    }
    if (merged.activeLane === 'openrouter_oauth' && !(merged.openrouterOAuth.connected && merged.openrouterOAuth.apiKey)) {
      return { ok: false, error: 'Chưa kết nối OpenRouter. Hãy bấm "Kết nối OpenRouter" trước.' };
    }
    if (merged.localOnly && merged.activeLane !== 'local_ai') {
      return {
        ok: false,
        error: 'Đang bật chế độ "Chỉ dùng Local" — hãy chuyển Provider sang Custom/Local (loopback).'
      };
    }
    if (
      merged.localOnly &&
      merged.allowProviderFallback &&
      merged.fallbackProvider &&
      merged.fallbackProvider !== 'custom'
    ) {
      return {
        ok: false,
        error: 'Đang bật chế độ "Chỉ dùng Local" — không thể chọn provider dự phòng trên cloud.'
      };
    }
    const needsCustomEndpoint =
      Boolean(patch.customEndpoint) ||
      ((merged.activeLane === 'byok' || merged.activeLane === 'local_ai') && merged.activeProvider === 'custom') ||
      (merged.allowProviderFallback && merged.fallbackProvider === 'custom');
    if (needsCustomEndpoint) {
      const check = validateEndpointUrl(merged.customEndpoint, {
        localOnly: Boolean(merged.localOnly)
      });
      if (!check.ok) {
        return { ok: false, error: check.message };
      }
    }
    // Saving a BYOK/local lane in popup is an explicit choice; callers passing explicit permittedLanes (e.g. disconnect) control it directly
    if (
      !('permittedLanes' in patch) &&
      ('activeLane' in patch || 'activeProvider' in patch || 'customEndpoint' in patch) &&
      (merged.activeLane === 'byok' || merged.activeLane === 'local_ai')
    ) {
      merged.permittedLanes = addLane(merged.permittedLanes, merged.activeLane);
    }
  }

  const configChanged = didTranslationConfigChange(current, merged);
  const next = {
    ...merged,
    configVersion: configChanged ? (current.configVersion || 1) + 1 : current.configVersion || 1
  };
  await chrome.storage.local.set({ comiclens_settings: next });
  await setActiveConfigVersion(next.configVersion);
  return { ok: true, settings: next, configChanged };
}

// Tracks origins that recently needed optional permission so Popup can offer a 1-click grant button
const blockedOriginsByTab = new Map();
// Tracks tabs known to have ComicLens content scripts active (rebuilt via inject/messages)
const injectedTabs = new Set();
// Temporary sequential upload sessions for >4 MiB blob/canvas pages (cleared immediately on finish/abort)
const stagedSliceUploads = new Map();
const MAX_STAGED_SLICES = 200;
const MAX_STAGED_SESSION_BYTES = 20 * 1024 * 1024; // 20 MiB total across all slices in a session
const STAGED_UPLOAD_TTL_MS = 5 * 60_000;

async function broadcastSanitizedSettings(settings) {
  const sanitized = sanitizeSettingsForContent(settings);
  const tabIds = new Set(injectedTabs);
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs || []) {
      if (t?.id !== undefined) tabIds.add(t.id);
    }
  } catch {
    // fallback to tracked injectedTabs only
  }
  await Promise.all(
    [...tabIds].map((tabId) =>
      chrome.tabs
        .sendMessage(tabId, {
          channel: 'COMICLENS_BG_EVENT',
          type: 'SETTINGS_UPDATED',
          settings: sanitized
        })
        .catch(() => {})
    )
  );
}

const queue = new TranslationJobQueue({
  getSettings,
  onJobEvent: (event) => {
    if (event.errorCode === 'ORIGIN_PERMISSION_REQUIRED' && event.originPattern && event.tabId) {
      const set = blockedOriginsByTab.get(event.tabId) || new Set();
      set.add(event.originPattern);
      blockedOriginsByTab.set(event.tabId, set);
    }
    if (event.tabId) {
      chrome.tabs.sendMessage(event.tabId, { channel: 'COMICLENS_BG_EVENT', ...event }).catch(() => {
        // tab closed or content script detached
      });
    }
  }
});

// --- Lifecycle & Startup Recovery ---

chrome.runtime.onInstalled.addListener(async () => {
  await enforceTrustedStorageAccess();
  await queue.ensureRecovered();
});

chrome.runtime.onStartup.addListener(async () => {
  await enforceTrustedStorageAccess();
  await queue.ensureRecovered();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  queue.onAlarm(alarm.name).catch((err) => {
    console.warn('[ComicLens] Alarm handling failed:', err);
  });
});

chrome.tabs?.onRemoved?.addListener((tabId) => {
  blockedOriginsByTab.delete(tabId);
  injectedTabs.delete(tabId);
  for (const [uploadId, session] of stagedSliceUploads.entries()) {
    if (session.tabId === tabId) stagedSliceUploads.delete(uploadId);
  }
  queue.cancelForTab(tabId).catch((err) => {
    console.warn('[ComicLens] Tab cleanup failed:', err);
  });
});

/**
 * Injects content scripts cleanly into an active tab (strictly main frame, idempotent).
 */
async function injectIntoTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url || !/^https?:|^file:/i.test(tab.url)) {
    return { ok: false, error: 'Không thể chạy trên trang hệ thống của trình duyệt.' };
  }

  // Probe whether already injected
  const probe = await chrome.scripting.executeScript({
    target: { tabId, allFrames: false },
    func: () => Boolean(window.__COMICLENS_INJECTED__)
  });

  if (!probe?.[0]?.result) {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: CONTENT_SCRIPT_FILES
    });
  }

  injectedTabs.add(tabId);
  const settings = await getSettings();
  const metrics = await getMetrics();
  await chrome.tabs.sendMessage(tabId, {
    channel: 'COMICLENS_BG_EVENT',
    type: 'ACTIVATE_TOOLBAR',
    settings: sanitizeSettingsForContent(settings),
    scope: deriveScopeIds(tab.url),
    metrics
  });
  return { ok: true };
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-mode') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, { channel: 'COMICLENS_BG_EVENT', type: 'CYCLE_MODE' }).catch(() => {});
    }
  }
});

// --- Strict Message Validation & Routing ---

const CONTENT_ALLOWED_TYPES = new Set([
  'GET_INIT_STATE',
  'ACCEPT_CONSENT',
  'ENQUEUE_TRANSLATION',
  'REATTACH_JOB_IMAGE',
  'SLICE_UPLOAD_START',
  'SLICE_UPLOAD_PART',
  'SLICE_UPLOAD_FINISH',
  'PAUSE_QUEUE',
  'RESUME_QUEUE',
  'CANCEL_JOB',
  'CANCEL_CHAPTER_QUEUE',
  'GET_SERIES_MEMORY',
  'SAVE_SERIES_GLOSSARY',
  'CAPTURE_VISIBLE_REGION',
  'CHECK_ORIGIN_PERMISSION',
  'UPDATE_UI_PREFS'
]);

const POPUP_ALLOWED_TYPES = new Set([
  'POPUP_GET_STATE',
  'POPUP_SAVE_SETTINGS',
  'POPUP_ACTIVATE_ACTIVE_TAB',
  'POPUP_LIST_MODELS',
  'POPUP_TEST_SAMPLE',
  'POPUP_CLEAR_CACHE',
  'POPUP_CLEAR_SERIES',
  'POPUP_CLEAR_ALL',
  'POPUP_LIST_SERIES',
  'POPUP_GET_JOBS',
  'POPUP_CLEAR_BLOCKED_ORIGINS',
  'POPUP_GUEST_OPT_IN',
  'POPUP_OPENROUTER_OAUTH_START',
  'POPUP_OPENROUTER_OAUTH_DISCONNECT',
  'POPUP_OPENROUTER_OAUTH_STATUS'
]);

// Single in-flight OAuth flow; its PKCE verifier lives only inside runOpenRouterOAuth()
let oauthInFlight = false;

async function afterSettingsSaved(res) {
  if (!res.ok) return res;
  await queue.syncSettingsToLimiter();
  if (res.configChanged) {
    await queue.pruneStaleConfigJobs(res.settings.configVersion);
  }
  await broadcastSanitizedSettings(res.settings);
  return res;
}

// Fields only the service worker may set (consent, OAuth key, guest identity) — never via a popup patch
const POPUP_PATCH_FORBIDDEN_KEYS = [
  'consentAccepted',
  'consentedLanes',
  'permittedLanes',
  'openrouterOAuth',
  'guestClientId',
  'guestGatewayUrl',
  'configVersion'
];

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    sendResponse({ ok: false, error: 'Message không hợp lệ.' });
    return false;
  }

  // Extension pages (Popup, Options, or popup.html opened in a top-level tab) are privileged;
  // regular web tabs are untrusted content contexts.
  const extOriginPrefix = chrome.runtime?.getURL ? chrome.runtime.getURL('') : '';
  const isPrivilegedExtensionContext =
    sender.id === chrome.runtime.id &&
    (!sender.tab ||
      (sender.frameId === 0 &&
        extOriginPrefix &&
        typeof sender.url === 'string' &&
        sender.url.startsWith(extOriginPrefix)));

  if (!isPrivilegedExtensionContext && sender.tab) {
    // Reject sub-frames (iframe khác nguồn) and unknown message types
    if (sender.frameId !== 0) {
      sendResponse({ ok: false, error: 'Không hỗ trợ chạy từ iframe.' });
      return false;
    }
    if (!CONTENT_ALLOWED_TYPES.has(message.type)) {
      sendResponse({ ok: false, error: `Lệnh không được phép từ trang web: ${message.type}` });
      return false;
    }
    handleContentMessage(message, sender).then(sendResponse).catch((err) => {
      sendResponse({ ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message });
    });
    return true;
  }

  // Privileged extension context (Popup / Options)
  if (!isPrivilegedExtensionContext || !POPUP_ALLOWED_TYPES.has(message.type)) {
    sendResponse({ ok: false, error: 'Nguồn message không hợp lệ.' });
    return false;
  }

  handlePopupMessage(message).then(sendResponse).catch((err) => {
    sendResponse({ ok: false, ...(err?.code ? { code: err.code } : {}), error: err.message });
  });
  return true;
});

function sanitizeCaptureRegion(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const offsetX = Number(raw.offsetX);
  const offsetY = Number(raw.offsetY);
  const width = Number(raw.width);
  const height = Number(raw.height);
  const fullWidth = Number(raw.fullWidth);
  const fullHeight = Number(raw.fullHeight);
  if (
    !Number.isFinite(offsetX) ||
    !Number.isFinite(offsetY) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    offsetX < 0 ||
    offsetY < 0 ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  const region = { offsetX, offsetY, width, height };
  if (Number.isFinite(fullWidth) && fullWidth > 0) region.fullWidth = fullWidth;
  if (Number.isFinite(fullHeight) && fullHeight > 0) region.fullHeight = fullHeight;
  return region;
}

async function handleContentMessage(msg, sender) {
  // Always recover any interrupted/queued jobs when worker wakes up on a message
  await queue.ensureRecovered();

  const tabId = sender.tab.id;
  injectedTabs.add(tabId);
  const documentId = sender.documentId || `${tabId}:${sender.url || ''}`;
  const tabUrl = sender.url || sender.tab.url || '';

  switch (msg.type) {
    case 'GET_INIT_STATE': {
      const settings = await getSettings();
      const scope = deriveScopeIds(tabUrl);
      const seriesMemory =
        (await getSeriesMemory(scope.seriesId)) || createEmptySeriesMemory(scope.seriesId);
      const summary = await getStorageSummary();
      return {
        ok: true,
        settings: sanitizeSettingsForContent(settings),
        scope,
        seriesMemory,
        metrics: summary.metrics,
        queuePaused: queue.paused,
        hasBillingUncertainJobs: queue.hasBillingUncertainJobs(),
        recoverableJobs: queue.getRecoverableJobsForChapter(scope.seriesId, scope.chapterId)
      };
    }

    case 'ACCEPT_CONSENT': {
      const settings = await getSettings();
      const lane = msg.lane ?? settings.activeLane;
      // Consent is granted only for the lane the user is actually about to send to
      if (lane !== settings.activeLane) {
        return { ok: false, code: 'LANE_MISMATCH', error: 'Chế độ dịch đã thay đổi. Hãy thử dịch lại.' };
      }
      if (lane === 'guest_free' && !(await chrome.permissions.contains({ origins: [guestOriginPattern(settings)] }))) {
        return {
          ok: false,
          code: 'GUEST_PERMISSION_REQUIRED',
          error: 'Mở Popup Yomira và bấm "Bật Free Guest" để cấp quyền cho cổng Cloudflare.'
        };
      }
      const res = await saveSettings({
        consentAccepted: true,
        permittedLanes: addLane(settings.permittedLanes, lane),
        consentedLanes: { ...settings.consentedLanes, [lane]: true }
      });
      if (!res.ok) {
        return { ok: false, error: res.error || 'Không lưu được xác nhận gửi dữ liệu.' };
      }
      await afterSettingsSaved(res);
      return { ok: true, settings: sanitizeSettingsForContent(res.settings) };
    }

    case 'UPDATE_UI_PREFS': {
      // Allow content toolbar to update ONLY safe display preferences (never keys/endpoints!)
      const safePatch = {};
      if (['original', 'callout', 'mask'].includes(msg.defaultMode)) {
        safePatch.defaultMode = msg.defaultMode;
      }
      if (typeof msg.showSfx === 'boolean') safePatch.showSfx = msg.showSfx;
      if (typeof msg.autoScroll === 'boolean') safePatch.autoScroll = msg.autoScroll;
      const res = await saveSettings(safePatch);
      return { ok: res.ok, settings: sanitizeSettingsForContent(res.settings) };
    }

    case 'GET_SERIES_MEMORY': {
      const seriesId = String(msg.seriesId || '').trim();
      if (!seriesId) return { ok: false, error: 'Thiếu seriesId.' };
      const mem = (await getSeriesMemory(seriesId)) || createEmptySeriesMemory(seriesId);
      return { ok: true, seriesMemory: mem };
    }

    case 'SAVE_SERIES_GLOSSARY': {
      const seriesId = String(msg.seriesId || '').trim();
      if (!seriesId) return { ok: false, error: 'Thiếu seriesId.' };
      const edits = msg.edits || {};
      const existing = (await getSeriesMemory(seriesId)) || createEmptySeriesMemory(seriesId);
      const diff = diffGlossaryEdits(existing, edits);
      if (!diff.hasChanges && !msg.invalidateEvents) {
        return {
          ok: true,
          seriesMemory: existing,
          changed: false,
          invalidation: {
            invalidatedEventCount: 0,
            invalidatedSnapshotCount: 0,
            timelineVersion: existing.timelineVersion || 1
          }
        };
      }
      const updated = await updateSeriesMemory(seriesId, (cur) => applyUserGlossaryEdit(cur, edits));
      // Only invalidate downstream events for relationship pairs actually edited/removed (BUG-17)
      const affectedPairKeys = [...new Set([...diff.changedRelationships, ...diff.removedRelationships])];
      const fromPoint = msg.fromPoint || { chapterOrder: 0, pageIndex: 0, bubbleOrder: 0 };
      const invalidation = await invalidateSeriesTimelineFrom(seriesId, fromPoint, {
        inclusive: true,
        invalidateEvents: affectedPairKeys.length > 0 || Boolean(msg.invalidateEvents),
        onlyPairKeys: affectedPairKeys.length > 0 && !msg.invalidateEvents ? affectedPairKeys : null,
        bumpTimelineVersion: false // already bumped atomically by applyUserGlossaryEdit
      });
      return { ok: true, seriesMemory: updated, changed: true, invalidation };
    }

    case 'CHECK_ORIGIN_PERMISSION': {
      let originPattern;
      try {
        const u = new URL(msg.imageUrl);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') {
          return { ok: false, error: 'Chỉ kiểm tra quyền cho HTTP(S).' };
        }
        originPattern = `${u.origin}/*`;
      } catch {
        return { ok: false, error: 'URL không hợp lệ.' };
      }
      const granted = await chrome.permissions.contains({ origins: [originPattern] });
      return { ok: true, granted, originPattern };
    }

    case 'PAUSE_QUEUE':
      queue.pause('Người dùng tạm dừng.');
      return { ok: true, hasBillingUncertainJobs: queue.hasBillingUncertainJobs() };

    case 'RESUME_QUEUE': {
      const uncertain = queue.getBillingUncertainJobs();
      if (uncertain.length > 0 && msg.confirmBillingUncertain !== true) {
        return {
          ok: false,
          code: 'CONFIRM_BILLING_RETRY_REQUIRED',
          uncertainCount: uncertain.length,
          uncertainJobIds: uncertain.map((j) => j.jobId),
          error:
            'Có tác vụ bị tạm dừng/gián đoạn khi đang gọi AI (chưa rõ nhà cung cấp đã tính phí hay chưa). Cần xác nhận trước khi gọi lại.'
        };
      }
      const res = queue.resume({ confirmBillingUncertain: msg.confirmBillingUncertain !== false });
      return { ok: true, ...res };
    }

    case 'REATTACH_JOB_IMAGE': {
      const jobId = String(msg.jobId || '').trim();
      if (!jobId) return { ok: false, error: 'Thiếu jobId cần khôi phục.' };
      let imageUrl = null;
      if (msg.imageUrl) {
        try {
          const parsed = new URL(msg.imageUrl);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return { ok: false, error: 'URL ảnh không hợp lệ.' };
          }
          imageUrl = parsed.href;
        } catch {
          return { ok: false, error: 'URL ảnh không hợp lệ.' };
        }
      }
      return queue.reattachImageSource({
        jobId,
        tabId,
        documentId,
        pageKey: String(msg.pageKey || ''),
        imageUrl,
        imageBase64: typeof msg.imageBase64 === 'string' ? msg.imageBase64 : null,
        mimeType: 'image/jpeg',
        confirmBillingUncertain: Boolean(msg.confirmBillingUncertain)
      });
    }

    case 'CANCEL_JOB': {
      const jobId = String(msg.jobId || '').trim();
      if (!jobId) return { ok: false, error: 'Thiếu jobId cần hủy.' };
      return queue.cancelJob({
        jobId,
        tabId,
        documentId,
        reason:
          typeof msg.reason === 'string' && msg.reason.trim()
            ? msg.reason.trim().slice(0, 200)
            : 'Tác vụ đã bị hủy.'
      });
    }

    case 'CANCEL_CHAPTER_QUEUE':
      await queue.cancelForChapter(tabId, `${msg.seriesId}::${msg.chapterId}`, { keepManual: false });
      return { ok: true };

    case 'ENQUEUE_TRANSLATION': {
      const settings = await getSettings();
      if (!isLaneConsented(settings)) {
        return { ok: false, code: 'CONSENT_REQUIRED', error: 'Cần xác nhận quyền gửi dữ liệu trước lần dịch đầu tiên.' };
      }

      // Validate imageUrl if supplied (only http/https, no file/chrome/javascript)
      let imageUrl = null;
      if (msg.imageUrl) {
        try {
          const parsed = new URL(msg.imageUrl);
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            return { ok: false, error: 'URL ảnh không hợp lệ.' };
          }
          imageUrl = parsed.href;
        } catch {
          return { ok: false, error: 'URL ảnh không hợp lệ.' };
        }
      }

      // Validate incoming inline Base64 before queue.enqueue decodes it for dedup hashing
      if (typeof msg.imageBase64 === 'string') {
        if (!msg.imageBase64.trim()) {
          return { ok: false, code: 'INVALID_REQUEST', error: 'Dữ liệu ảnh Base64 rỗng.' };
        }
        const sizeCheck = validateIncomingBase64Size(msg.imageBase64);
        if (!sizeCheck.ok) {
          return { ok: false, code: 'MESSAGE_TOO_LARGE', error: sizeCheck.message };
        }
      }

      return queue.enqueue({
        tabId,
        documentId,
        pageKey: String(msg.pageKey || ''),
        seriesId: String(msg.seriesId || deriveScopeIds(tabUrl).seriesId),
        chapterId: String(msg.chapterId || deriveScopeIds(tabUrl).chapterId),
        chapterNumber: msg.chapterNumber ?? null,
        pageIndex: Number.isInteger(msg.pageIndex) ? msg.pageIndex : 0,
        direction: ['auto', 'rtl', 'ltr'].includes(msg.direction) ? msg.direction : 'auto',
        stylePreset: String(msg.stylePreset || 'auto'),
        includeSfx: true,
        quality: settings.quality,
        priority: Number(msg.priority) || 10,
        forceRetranslate: Boolean(msg.forceRetranslate),
        confirmBillingUncertain: Boolean(msg.confirmBillingUncertain),
        isPartialCapture: false,
        imageUrl,
        imageSrc: typeof msg.imageSrc === 'string' ? msg.imageSrc : null,
        imageBase64: typeof msg.imageBase64 === 'string' ? msg.imageBase64 : null,
        mimeType: 'image/jpeg'
      });
    }

    case 'SLICE_UPLOAD_START': {
      const now = Date.now();
      for (const [id, sess] of stagedSliceUploads.entries()) {
        // Prune expired sessions and cap at 1 active staged upload session per tab
        if (now - sess.createdAt > STAGED_UPLOAD_TTL_MS || sess.tabId === tabId) {
          stagedSliceUploads.delete(id);
        }
      }
      const uploadId = `up_${now}_${Math.random().toString(36).slice(2, 8)}`;
      stagedSliceUploads.set(uploadId, {
        tabId,
        documentId,
        meta: msg.meta || {},
        slices: [],
        totalBytes: 0,
        createdAt: now
      });
      return { ok: true, uploadId };
    }

    case 'SLICE_UPLOAD_PART': {
      const session = stagedSliceUploads.get(msg.uploadId);
      if (!session || session.tabId !== tabId || session.documentId !== documentId) {
        return { ok: false, error: 'Phiên truyền lát ảnh không hợp lệ.' };
      }
      if (session.slices.length >= MAX_STAGED_SLICES) {
        stagedSliceUploads.delete(msg.uploadId);
        return { ok: false, error: 'Số lượng lát ảnh vượt quá giới hạn cho phép.' };
      }
      const sizeCheck = validateIncomingBase64Size(msg.imageBase64);
      if (!sizeCheck.ok) {
        stagedSliceUploads.delete(msg.uploadId);
        return { ok: false, error: sizeCheck.message };
      }
      if (session.totalBytes + sizeCheck.approxBytes > MAX_STAGED_SESSION_BYTES) {
        stagedSliceUploads.delete(msg.uploadId);
        return {
          ok: false,
          code: 'IMAGE_TOO_LARGE_BYTES',
          error: 'Tổng dung lượng các lát ảnh vượt quá giới hạn 20 MiB.'
        };
      }
      let bytes;
      try {
        bytes = base64ToUint8Array(msg.imageBase64);
      } catch {
        stagedSliceUploads.delete(msg.uploadId);
        return { ok: false, error: 'Dữ liệu Base64 của lát ảnh không hợp lệ.' };
      }
      if (session.totalBytes + bytes.byteLength > MAX_STAGED_SESSION_BYTES) {
        stagedSliceUploads.delete(msg.uploadId);
        return {
          ok: false,
          code: 'IMAGE_TOO_LARGE_BYTES',
          error: 'Tổng dung lượng các lát ảnh vượt quá giới hạn 20 MiB.'
        };
      }
      const sliceHash = await sha256Hex(bytes);
      session.totalBytes += bytes.byteLength;
      session.slices.push({
        ...msg.sliceMeta,
        imageBase64: msg.imageBase64,
        sliceHash
      });
      return { ok: true, ackIndex: msg.sliceMeta?.index ?? session.slices.length - 1 };
    }

    case 'SLICE_UPLOAD_FINISH': {
      const session = stagedSliceUploads.get(msg.uploadId);
      stagedSliceUploads.delete(msg.uploadId);
      if (!session || session.tabId !== tabId || session.documentId !== documentId) {
        return { ok: false, error: 'Phiên truyền lát ảnh không tồn tại.' };
      }
      if (session.slices.length === 0) {
        return { ok: false, error: 'Không có lát ảnh nào được truyền lên.' };
      }
      const settings = await getSettings();
      if (!isLaneConsented(settings)) {
        return { ok: false, code: 'CONSENT_REQUIRED', error: 'Cần xác nhận quyền gửi dữ liệu trước khi dịch.' };
      }
      const combinedHash = await computePreSlicedImageHash(session.slices);
      const m = session.meta;
      return queue.enqueue({
        tabId,
        documentId,
        pageKey: String(m.pageKey || ''),
        seriesId: String(m.seriesId || deriveScopeIds(tabUrl).seriesId),
        chapterId: String(m.chapterId || deriveScopeIds(tabUrl).chapterId),
        chapterNumber: m.chapterNumber ?? null,
        pageIndex: Number.isInteger(m.pageIndex) ? m.pageIndex : 0,
        direction: ['auto', 'rtl', 'ltr'].includes(m.direction) ? m.direction : 'auto',
        stylePreset: String(m.stylePreset || 'auto'),
        includeSfx: true,
        quality: settings.quality,
        priority: Number(m.priority) || 10,
        forceRetranslate: Boolean(m.forceRetranslate),
        confirmBillingUncertain: Boolean(m.confirmBillingUncertain),
        isPartialCapture: false,
        imageSrc: typeof m.imageSrc === 'string' ? m.imageSrc : null,
        preSliced: {
          imageHash: combinedHash,
          origWidth: m.origWidth,
          origHeight: m.origHeight,
          slices: session.slices
        }
      });
    }

    case 'CAPTURE_VISIBLE_REGION': {
      // Never allow captureVisibleTab for prefetch!
      if (msg.isPrefetch) {
        return { ok: false, error: 'Không cho phép dùng captureVisibleTab cho prefetch.' };
      }
      const settings = await getSettings();
      if (!isLaneConsented(settings)) {
        return { ok: false, code: 'CONSENT_REQUIRED', error: 'Cần xác nhận trước khi dịch.' };
      }

      // Verify active tab matches sender BEFORE capture
      const [activeBefore] = await chrome.tabs.query({ active: true, windowId: sender.tab.windowId });
      if (!activeBefore || activeBefore.id !== tabId) {
        return { ok: false, code: 'TAB_NOT_ACTIVE', error: 'Tab không còn hoạt động, đã hủy chụp.' };
      }

      let dataUrl;
      try {
        dataUrl = await chrome.tabs.captureVisibleTab(sender.tab.windowId, { format: 'png' });
      } catch (err) {
        return { ok: false, code: 'CAPTURE_FAILED', error: `Không chụp được vùng nhìn thấy: ${err.message}` };
      }

      // Verify active tab STILL matches AFTER capture
      const [activeAfter] = await chrome.tabs.query({ active: true, windowId: sender.tab.windowId });
      if (!activeAfter || activeAfter.id !== tabId || activeAfter.url !== sender.tab.url) {
        return { ok: false, code: 'TAB_CHANGED', error: 'Tab hoặc trang đã thay đổi trong lúc chụp, đã hủy.' };
      }

      const cropped = await cropCapturedViewport({
        dataUrl,
        viewportWidth: Number(msg.viewportWidth) || 1,
        viewportHeight: Number(msg.viewportHeight) || 1,
        cropRect: msg.cropRect
      });

      if (!cropped.ok) {
        return cropped;
      }

      const captureRegion = sanitizeCaptureRegion(msg.captureRegion);

      return queue.enqueue({
        tabId,
        documentId,
        pageKey: String(msg.pageKey || ''),
        seriesId: String(msg.seriesId || deriveScopeIds(tabUrl).seriesId),
        chapterId: String(msg.chapterId || deriveScopeIds(tabUrl).chapterId),
        chapterNumber: msg.chapterNumber ?? null,
        pageIndex: Number.isInteger(msg.pageIndex) ? msg.pageIndex : 0,
        direction: ['auto', 'rtl', 'ltr'].includes(msg.direction) ? msg.direction : 'auto',
        stylePreset: String(msg.stylePreset || 'auto'),
        includeSfx: true,
        quality: settings.quality,
        priority: 10,
        forceRetranslate: true,
        isPartialCapture: true, // NEVER overwrites full-page cache or chapter story memory!
        captureRegion,
        imageBase64: uint8ArrayToBase64(cropped.bytes),
        mimeType: 'image/jpeg'
      });
    }

    default:
      return { ok: false, error: 'Lệnh không được hỗ trợ.' };
  }
}

async function handlePopupMessage(msg) {
  await queue.ensureRecovered();

  switch (msg.type) {
    case 'POPUP_GET_STATE': {
      const settings = await getSettings();
      const summary = await getStorageSummary();
      const seriesList = await listAllSeriesMemories();
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const pendingOrigins = activeTab?.id
        ? [...(blockedOriginsByTab.get(activeTab.id) || [])]
        : [];
      return {
        ok: true,
        settings: settingsForPopup(settings),
        summary,
        pendingOrigins,
        activeTabOrigin: activeTab?.url && /^https?:/i.test(activeTab.url) ? `${new URL(activeTab.url).origin}/*` : '',
        seriesList: seriesList.map((s) => ({
          seriesId: s.seriesId,
          characterCount: s.characters?.length || 0,
          relationshipCount: s.relationships?.length || 0,
          updatedAt: s.updatedAt
        })),
        queuePaused: queue.paused,
        pauseReason: queue.pauseReason,
        hasBillingUncertainJobs: queue.hasBillingUncertainJobs()
      };
    }

    case 'POPUP_CLEAR_BLOCKED_ORIGINS': {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (activeTab?.id && msg.originPattern) {
        blockedOriginsByTab.get(activeTab.id)?.delete(msg.originPattern);
      }
      return { ok: true };
    }

    case 'POPUP_SAVE_SETTINGS': {
      const patch = { ...(msg.patch || {}) };
      for (const key of POPUP_PATCH_FORBIDDEN_KEYS) delete patch[key];
      const res = await afterSettingsSaved(await saveSettings(patch));
      return res.ok ? { ...res, settings: settingsForPopup(res.settings) } : res;
    }

    case 'POPUP_GUEST_OPT_IN': {
      const settings = await getSettings();
      if (msg.localOnly === true || settings.localOnly) {
        return { ok: false, code: 'LOCAL_ONLY_BLOCKED', error: 'Chế độ chỉ dùng Local đang bật — không thể bật Free Guest (cloud).' };
      }
      if (!(await chrome.permissions.contains({ origins: [guestOriginPattern(settings)] }))) {
        return { ok: false, code: 'GUEST_PERMISSION_REQUIRED', error: 'Chưa cấp quyền truy cập cổng Free Guest (Cloudflare).' };
      }
      const res = await afterSettingsSaved(
        await saveSettings({
          activeLane: 'guest_free',
          permittedLanes: addLane(settings.permittedLanes, 'guest_free'),
          consentedLanes: { ...settings.consentedLanes, guest_free: true }
        })
      );
      return res.ok ? { ok: true, activeLane: 'guest_free' } : res;
    }

    case 'POPUP_OPENROUTER_OAUTH_START': {
      const settings = await getSettings();
      if (msg.localOnly === true || settings.localOnly) {
        return { ok: false, code: 'OAUTH_LOCAL_ONLY_BLOCKED', error: 'Chế độ chỉ dùng Local đang bật — không kết nối OpenRouter (cloud).' };
      }
      if (!(await chrome.permissions.contains({ origins: [OPENROUTER_ORIGIN_PATTERN] }))) {
        return { ok: false, code: 'OAUTH_PERMISSION_REQUIRED', error: 'Chưa cấp quyền truy cập https://openrouter.ai.' };
      }
      if (oauthInFlight) {
        return { ok: false, code: 'OAUTH_IN_PROGRESS', error: 'Đang có một phiên đăng nhập OpenRouter khác.' };
      }
      oauthInFlight = true;
      try {
        const { key, userId } = await runOpenRouterOAuth({ identity: chrome.identity });
        // The interactive flow can take minutes: re-check localOnly before storing/using the key
        const latest = await getSettings();
        if (latest.localOnly) {
          return { ok: false, code: 'OAUTH_LOCAL_ONLY_BLOCKED', error: 'Chế độ chỉ dùng Local vừa được bật — đã bỏ khóa OpenRouter.' };
        }
        const connectedAt = Date.now();
        const res = await afterSettingsSaved(
          await saveSettings({
            openrouterOAuth: { connected: true, apiKey: key, userId, connectedAt },
            activeLane: 'openrouter_oauth',
            permittedLanes: addLane(latest.permittedLanes, 'openrouter_oauth'),
            consentedLanes: { ...latest.consentedLanes, openrouter_oauth: true }
          })
        );
        return res.ok ? { ok: true, connected: true, userId, connectedAt } : res;
      } catch (err) {
        return { ok: false, code: err.code || 'OAUTH_EXCHANGE_FAILED', error: err.message };
      } finally {
        oauthInFlight = false;
      }
    }

    case 'POPUP_OPENROUTER_OAUTH_DISCONNECT': {
      const settings = await getSettings();
      const cleanedPermitted = settings.permittedLanes.filter((l) => l !== 'openrouter_oauth');
      // Step 1 wipes the key unconditionally (no provider validation can block data removal)
      const wipeRes = await saveSettings({
        openrouterOAuth: { ...DISCONNECTED_OAUTH },
        permittedLanes: cleanedPermitted,
        consentedLanes: { ...settings.consentedLanes, openrouter_oauth: false }
      });
      let finalRes = wipeRes;
      let anyConfigChanged = Boolean(wipeRes.configChanged);
      if (settings.activeLane === 'openrouter_oauth') {
        let switchPatch;
        if (settings.localOnly) {
          const endpointOk = validateEndpointUrl(settings.customEndpoint, { localOnly: true }).ok;
          switchPatch = {
            activeLane: 'local_ai',
            activeProvider: 'custom',
            ...(endpointOk ? {} : { customEndpoint: DEFAULT_SETTINGS.customEndpoint }),
            permittedLanes: cleanedPermitted
          };
        } else {
          const byokLane = resolveLaneForProvider(settings.activeProvider, settings.customEndpoint);
          if (byokLane === 'local_ai') {
            switchPatch = { activeLane: 'local_ai', activeProvider: 'custom', permittedLanes: cleanedPermitted };
          } else if (settings.apiKeys?.[settings.activeProvider]?.trim()) {
            switchPatch = { activeLane: 'byok', activeProvider: settings.activeProvider, permittedLanes: cleanedPermitted };
          } else if (settings.apiKeys?.gemini?.trim()) {
            switchPatch = { activeLane: 'byok', activeProvider: 'gemini', permittedLanes: cleanedPermitted };
          } else if (settings.apiKeys?.openrouter?.trim()) {
            switchPatch = { activeLane: 'byok', activeProvider: 'openrouter', permittedLanes: cleanedPermitted };
          } else {
            switchPatch = { activeLane: 'guest_free', permittedLanes: cleanedPermitted };
          }
        }
        const step2 = await saveSettings(switchPatch);
        if (step2.ok) {
          finalRes = step2;
          anyConfigChanged = anyConfigChanged || Boolean(step2.configChanged);
        }
      }
      if (finalRes.ok) {
        await afterSettingsSaved({ ...finalRes, configChanged: anyConfigChanged });
      }
      return { ok: true, disconnected: true, revokeDashboardUrl: OPENROUTER_KEYS_DASHBOARD_URL };
    }

    case 'POPUP_OPENROUTER_OAUTH_STATUS': {
      const { connected, userId, connectedAt } = (await getSettings()).openrouterOAuth;
      return { ok: true, connected: Boolean(connected), userId, connectedAt };
    }

    case 'POPUP_ACTIVATE_ACTIVE_TAB': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return { ok: false, error: 'Không tìm thấy tab đang mở.' };
      return injectIntoTab(tab.id);
    }

    case 'POPUP_LIST_MODELS': {
      const settings = await getSettings();
      if (msg.lane === 'guest_free') {
        return { ok: false, error: 'Free Guest sử dụng danh sách model tự động từ cổng Cloudflare.' };
      }
      const provider = msg.lane === 'openrouter_oauth' ? 'openrouter' : msg.provider || settings.activeProvider;
      if (!['gemini', 'openrouter', 'custom'].includes(provider)) {
        return { ok: false, error: 'Provider không hợp lệ.' };
      }
      const effectiveLocalOnly = Boolean(
        (typeof msg.localOnly === 'boolean' && msg.localOnly) || settings.localOnly || msg.lane === 'local_ai'
      );
      if (msg.lane === 'local_ai' && provider !== 'custom') {
        return { ok: false, code: 'LOCAL_ONLY_BLOCKED', error: 'Local AI chỉ dùng provider Custom với endpoint loopback.' };
      }
      if (provider === 'gemini') {
        const models = await listGeminiModels({
          apiKey: msg.apiKey ?? settings.apiKeys.gemini,
          localOnly: effectiveLocalOnly
        });
        return { ok: true, models };
      }
      const endpoint =
        provider === 'openrouter'
          ? OPENROUTER_DEFAULT_ENDPOINT
          : msg.endpoint !== undefined
            ? String(msg.endpoint).trim()
            : settings.customEndpoint;
      let apiKey;
      if (provider === 'openrouter') {
        if (msg.lane === 'openrouter_oauth') {
          apiKey = settings.openrouterOAuth?.connected ? settings.openrouterOAuth.apiKey : '';
          if (!apiKey) return { ok: false, error: 'Chưa kết nối OpenRouter OAuth.' };
        } else {
          apiKey =
            msg.apiKey !== undefined && String(msg.apiKey).trim()
              ? String(msg.apiKey).trim()
              : settings.apiKeys.openrouter ||
                (settings.activeLane === 'openrouter_oauth' && settings.openrouterOAuth?.connected
                  ? settings.openrouterOAuth.apiKey
                  : '');
        }
      } else {
        apiKey = msg.apiKey ?? settings.apiKeys.custom;
      }
      const models = await listOpenAICompatibleModels({
        endpoint,
        apiKey,
        localOnly: effectiveLocalOnly
      });
      return { ok: true, models };
    }

    case 'POPUP_TEST_SAMPLE': {
      const settings = await getSettings();
      if (msg.lane === 'guest_free') {
        return { ok: false, error: 'Free Guest sử dụng model đã kiểm chứng từ cổng Cloudflare.' };
      }
      const provider = msg.lane === 'openrouter_oauth' ? 'openrouter' : msg.provider || settings.activeProvider;
      if (!['gemini', 'openrouter', 'custom'].includes(provider)) {
        return { ok: false, error: 'Provider không hợp lệ.' };
      }
      const effectiveLocalOnly = Boolean(
        (typeof msg.localOnly === 'boolean' && msg.localOnly) || settings.localOnly || msg.lane === 'local_ai'
      );
      if (msg.lane === 'local_ai' && provider !== 'custom') {
        return { ok: false, code: 'LOCAL_ONLY_BLOCKED', error: 'Local AI chỉ dùng provider Custom với endpoint loopback.' };
      }
      const customEndpoint =
        msg.endpoint !== undefined ? String(msg.endpoint).trim() : settings.customEndpoint;
      let openrouterKey = '';
      if (provider === 'openrouter') {
        if (msg.lane === 'openrouter_oauth') {
          openrouterKey = settings.openrouterOAuth?.connected ? settings.openrouterOAuth.apiKey : '';
          if (!openrouterKey) return { ok: false, error: 'Chưa kết nối OpenRouter OAuth.' };
        } else {
          openrouterKey =
            (msg.apiKey !== undefined && String(msg.apiKey).trim()) ||
            settings.apiKeys.openrouter ||
            (settings.activeLane === 'openrouter_oauth' && settings.openrouterOAuth?.connected
              ? settings.openrouterOAuth.apiKey
              : '');
        }
      }
      const providerConfig =
        provider === 'gemini'
          ? {
              provider: 'gemini',
              endpoint: 'https://generativelanguage.googleapis.com/v1beta',
              apiKey: msg.apiKey ?? settings.apiKeys.gemini,
              model: msg.model || settings.models.gemini,
              timeoutMs: settings.timeoutMs
            }
          : provider === 'openrouter'
            ? {
                provider: 'openrouter',
                endpoint: OPENROUTER_DEFAULT_ENDPOINT,
                apiKey: openrouterKey,
                model: msg.model || settings.models.openrouter,
                timeoutMs: Math.max(30_000, settings.timeoutMs || 30_000)
              }
            : {
                provider: 'custom',
                endpoint: customEndpoint,
                apiKey: msg.apiKey ?? settings.apiKeys.custom,
                model: msg.model || settings.models.custom,
                timeoutMs: Math.max(60_000, settings.timeoutMs || 60_000)
              };

      const endpointCheck = validateEndpointUrl(providerConfig.endpoint, {
        localOnly: effectiveLocalOnly
      });
      if (!endpointCheck.ok) {
        return { ok: false, code: endpointCheck.code, error: endpointCheck.message };
      }

      return verifyModelWithSample({
        providerConfig,
        localOnly: effectiveLocalOnly
      });
    }

    case 'POPUP_CLEAR_CACHE':
      await queue.cancelAll({ reason: 'Người dùng đã xóa cache.' });
      await defaultDetectorClient.dispose().catch(() => {});
      await clearTranslationCache();
      return { ok: true };

    case 'POPUP_CLEAR_SERIES':
      if (!msg.seriesId) return { ok: false, error: 'Thiếu seriesId.' };
      await queue.cancelForSeries(msg.seriesId);
      await defaultDetectorClient.dispose().catch(() => {});
      await clearSeriesData(msg.seriesId);
      return { ok: true };

    case 'POPUP_CLEAR_ALL':
      stagedSliceUploads.clear();
      await queue.cancelAll({ reason: 'Người dùng đã xóa toàn bộ dữ liệu.' });
      await defaultDetectorClient.dispose().catch(() => {});
      await clearAllData();
      return { ok: true };

    case 'POPUP_LIST_SERIES': {
      const list = await listAllSeriesMemories();
      return { ok: true, seriesList: list };
    }

    case 'POPUP_GET_JOBS': {
      const jobs = await getAllJobs();
      return { ok: true, jobs: jobs.slice(-30) };
    }

    default:
      return { ok: false, error: 'Lệnh popup không hợp lệ.' };
  }
}
