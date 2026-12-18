import {
  PROMPT_VERSION,
  PIPELINE_VERSION,
  buildTranslationPrompt,
  buildQualityDetectPrompt,
  buildQualityTranslatePrompt,
  buildMissingTextRepairPrompt
} from '../core/prompt-builder.js';
import {
  parseTranslationResponse,
  revalidateMergedPage,
  sortReadingOrder
} from '../core/response-parser.js';
import { mergeSliceBubbles, mapBoxToPageNormalized, computeIoU } from '../core/slicer.js';
import {
  resolvePipelineFlags,
  createSliceTransform,
  createRepairState,
  fullNormBoxToOrigPx,
  origPxBoxToFullNorm
} from '../core/pipeline-contract.js';
import {
  mapDetectionsToOrigPx,
  groupLinesIntoTextRegions,
  deduplicateOverlapRegions,
  reconcileVisionWithRegions,
  sortRegionsPanelAware,
  isLikelyBackgroundTexture
} from '../core/text-regions.js';
import {
  sha256Hex,
  createEmptySeriesMemory,
  createEmptyChapterState,
  mergeSeriesMemory,
  resolvePrePageContext,
  resolvePrePageTimelineState,
  resolvePostPageTimelineState,
  createRelationEvent,
  diffPageRelationEvents,
  compareTimelinePoints,
  buildPostPageSnapshot,
  commitPageSnapshotToChapter,
  hashPrePageContext,
  buildCacheKey,
  buildGeometryCacheKey
} from '../core/context-memory.js';
import {
  RateLimiter,
  classifyApiError,
  DEFAULT_MAX_RETRIES
} from '../core/rate-limiter.js';
import {
  selectModelForChapter,
  selectFallbackModel,
  recordModelHealth,
  modelKeyOf
} from '../core/model-router.js';
import { getRoutingCatalog } from '../core/model-catalog.js';
import {
  getDataEpoch,
  getActiveConfigVersion,
  setActiveConfigVersion,
  getSeriesMemory,
  getChapterProgress,
  listChaptersForSeries,
  listRelationEventsForSeries,
  getGeometryCache,
  putGeometryCache,
  getRepairState,
  putRepairState,
  listRepairStatesForJob,
  getCachedTranslation,
  putJob,
  getAllJobs,
  updateJobFields,
  commitTranslationCompletion,
  getMetrics,
  recordMetricsDelta
} from './cache-db.js';
import { invokeProvider, GUEST_MAX_IMAGE_BYTES } from './ai-client.js';
import { defaultDetectorClient } from './detector-client.js';
import {
  fetchAuthorizedImageBytes,
  prepareImageForTranslation,
  createDetectorSliceTransform,
  samplePreSlicedBubblesBackground,
  samplePreSlicedRegionRgba,
  base64ToUint8Array,
  uint8ArrayToBase64,
  validateIncomingBase64Size
} from './image-pipeline.js';

const RETRY_ALARM_NAME = 'comiclens_retry_wakeup';
const MAX_FALLBACK_SWITCHES = 2;
const GUEST_MAX_WIDTH = 896; // calibrated live in probe-v2: -30-50% payload & <5ms Worker CPU, 100% OCR & 100% refined IoU
const GUEST_QUALITY_STEPS = [0.72, 0.58];
const GEOMETRY_DETECTOR_VERSION = 'ppocrv5-det-v1';
const GEOMETRY_REFINER_VERSION = 'v2';
const MAX_COLLAGE_CELLS = 6;

function routingLanguage(settings) {
  return ['ja', 'ko', 'zh', 'en'].includes(settings?.sourceLanguage) ? settings.sourceLanguage : 'auto';
}

function decodedBase64Bytes(base64) {
  if (!base64) return 0;
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - pad);
}

/**
 * Steps down JPEG quality (0.72 -> 0.58) and clamps width <= 1024 when a guest_free slice exceeds
 * the live-calibrated Worker Free 512 KiB cap before sending to the Guest Gateway.
 */
async function fitSliceForGuest(base64, maxBytes = GUEST_MAX_IMAGE_BYTES) {
  if (!base64 || decodedBase64Bytes(base64) <= maxBytes) return base64;
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return base64;

  let bitmap;
  try {
    bitmap = await createImageBitmap(new Blob([base64ToUint8Array(base64)], { type: 'image/jpeg' }));
  } catch {
    return base64;
  }

  try {
    const scale = bitmap.width > GUEST_MAX_WIDTH ? GUEST_MAX_WIDTH / bitmap.width : 1;
    const outW = Math.max(1, Math.round(bitmap.width * scale));
    const outH = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height, 0, 0, outW, outH);

    let best = base64;
    let bestBytes = decodedBase64Bytes(base64);
    for (const quality of GUEST_QUALITY_STEPS) {
      const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (bytes.byteLength < bestBytes) {
        best = uint8ArrayToBase64(bytes);
        bestBytes = bytes.byteLength;
      }
      if (bestBytes <= maxBytes) return best;
    }
    return best;
  } finally {
    try {
      bitmap.close();
    } catch {
      // already closed
    }
  }
}

function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    const err = new Error(signal.reason?.message || 'JOB_ABORTED');
    err.isUserAbort = true;
    err.cause = signal.reason;
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error(signal.reason?.message || 'JOB_ABORTED');
      err.isUserAbort = true;
      err.cause = signal.reason;
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function toPersistedJobRecord(record) {
  // NEVER persist raw Base64 image bytes to IndexedDB
  return {
    jobId: record.jobId,
    dedupKey: record.dedupKey,
    tabId: record.tabId,
    documentId: record.documentId,
    pageKey: record.pageKey,
    seriesId: record.seriesId,
    chapterId: record.chapterId,
    chapterNumber: record.chapterNumber ?? null,
    chapterKey: record.chapterKey,
    pageIndex: record.pageIndex,
    sliceIndex: record.sliceIndex || 0,
    totalSlices: record.totalSlices || 0,
    direction: record.direction || 'auto',
    stylePreset: record.stylePreset || 'auto',
    quality: record.quality || 'balanced',
    priority: record.priority ?? 10,
    forceRetranslate: Boolean(record.forceRetranslate),
    isPartialCapture: Boolean(record.isPartialCapture),
    captureRegion: record.captureRegion || null,
    imageUrl: record.imageUrl || null,
    imageSrc: record.imageSrc || null,
    imageHash: record.imageHash || null,
    mimeType: record.mimeType || 'image/jpeg',
    origWidth: record.origWidth || 0,
    origHeight: record.origHeight || 0,
    slicePlan: record.slicePlan || null,
    completedSlices: record.completedSlices || {},
    configVersion: record.configVersion || 1,
    dataEpoch: record.dataEpoch || 1,
    status: record.status || 'queued',
    billingUncertain: Boolean(record.billingUncertain),
    billingRetryConfirmed: Boolean(record.billingRetryConfirmed),
    needsImageReattach: Boolean(record.needsImageReattach),
    attempts: record.attempts || 0,
    nextRetryAt: record.nextRetryAt || 0,
    lastError: record.lastError || '',
    subscribers: Array.isArray(record.subscribers) ? record.subscribers : []
  };
}

/**
 * Builds a single compact collage image with cell borders, external cell IDs (R1..Rn),
 * and an exact cell -> original full-image pixel coordinate map for Auto Missing-Text Recovery.
 */
async function buildMissingTextCollage({
  candidates,
  prepared,
  maxWidth = GUEST_MAX_WIDTH,
  jpegQuality = 0.78,
  maxBytes = GUEST_MAX_IMAGE_BYTES
}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  if (typeof prepared?.encodeCropRegion !== 'function') return null;

  const selected = candidates.slice(0, MAX_COLLAGE_CELLS);
  const croppedItems = [];
  for (let i = 0; i < selected.length; i++) {
    const cand = selected[i];
    const [rawY1, rawX1, rawY2, rawX2] = cand.origBoxPx;
    const padPx = cand.kind === 'SEAM_RETRY' ? 0 : 24;
    const y1 = Math.max(0, Math.floor(rawY1 - padPx));
    const x1 = Math.max(0, Math.floor(rawX1 - padPx));
    const y2 = Math.min(prepared.origHeight, Math.ceil(rawY2 + padPx));
    const x2 = Math.min(prepared.origWidth, Math.ceil(rawX2 + padPx));
    if (y2 - y1 < 8 || x2 - x1 < 8) continue;

    const crop = await prepared.encodeCropRegion([y1, x1, y2, x2]);
    if (!crop?.base64) continue;
    croppedItems.push({
      cellId: `R${croppedItems.length + 1}`,
      candidate: cand,
      origBoxPx: crop.origBoxPx || [y1, x1, y2, x2],
      base64: crop.base64,
      cropW: Math.max(16, crop.cropW || x2 - x1),
      cropH: Math.max(16, crop.cropH || y2 - y1)
    });
  }

  if (croppedItems.length === 0) return null;

  const canCompose = typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function';
  if (!canCompose) {
    // Graceful single-cell fallback when OffscreenCanvas is unavailable
    const first = croppedItems[0];
    return {
      base64: first.base64,
      cells: [
        {
          cellId: first.cellId,
          regionId: first.candidate.regionId || first.cellId,
          ownerSlice: first.candidate.ownerSlice ?? 0,
          origBoxPx: first.origBoxPx,
          collageBoxNorm: [0, 0, 1000, 1000],
          candidate: first.candidate
        }
      ],
      droppedCount: Math.max(0, candidates.length - 1)
    };
  }

  const bitmaps = [];
  try {
    for (const item of croppedItems) {
      const bm = await createImageBitmap(new Blob([base64ToUint8Array(item.base64)], { type: 'image/jpeg' }));
      bitmaps.push(bm);
    }

    const n = croppedItems.length;
    const cols = n === 1 ? 1 : n <= 4 ? 2 : 3;
    const rows = Math.ceil(n / cols);
    const pad = 12;
    const labelH = 22;
    const targetTotalW = Math.min(Math.max(320, maxWidth || GUEST_MAX_WIDTH), 1024);
    const cellW = Math.max(120, Math.floor((targetTotalW - pad * (cols + 1)) / cols));

    const rowHeights = new Array(rows).fill(120);
    for (let idx = 0; idx < n; idx++) {
      const r = Math.floor(idx / cols);
      const bm = bitmaps[idx];
      const bw = Math.max(1, bm.width || croppedItems[idx].cropW);
      const bh = Math.max(1, bm.height || croppedItems[idx].cropH);
      const scaledH = Math.min(360, Math.max(80, Math.round((bh / bw) * cellW)));
      if (scaledH > rowHeights[r]) rowHeights[r] = scaledH;
    }

    const canvasW = pad + cols * (cellW + pad);
    const canvasH = pad + rowHeights.reduce((acc, h) => acc + labelH + h + pad, 0);
    const canvas = new OffscreenCanvas(canvasW, canvasH);
    const ctx = canvas.getContext('2d');

    if (ctx) {
      ctx.fillStyle = '#f3f4f6';
      ctx.fillRect?.(0, 0, canvasW, canvasH);
    }

    const cells = [];
    let curY = pad;
    for (let r = 0; r < rows; r++) {
      const rowH = rowHeights[r];
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        if (idx >= n) break;
        const item = croppedItems[idx];
        const bm = bitmaps[idx];
        const cellX = pad + c * (cellW + pad);
        const imgY = curY + labelH;

        const bw = Math.max(1, bm.width || item.cropW);
        const bh = Math.max(1, bm.height || item.cropH);
        const fitScale = Math.min(cellW / bw, rowH / bh);
        const drawW = Math.max(1, Math.round(bw * fitScale));
        const drawH = Math.max(1, Math.round(bh * fitScale));
        const drawX = cellX + Math.floor((cellW - drawW) / 2);
        const drawY = imgY + Math.floor((rowH - drawH) / 2);

        if (ctx) {
          ctx.fillStyle = '#111827';
          ctx.font = 'bold 14px sans-serif';
          ctx.fillText?.(item.cellId, cellX + 2, curY + 15);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect?.(cellX, imgY, cellW, rowH);
          ctx.drawImage(bm, 0, 0, bw, bh, drawX, drawY, drawW, drawH);
          ctx.strokeStyle = '#374151';
          ctx.lineWidth = 2;
          ctx.strokeRect?.(cellX, imgY, cellW, rowH);
        }

        const collageBoxNorm = [
          Math.round((drawY / canvasH) * 1000),
          Math.round((drawX / canvasW) * 1000),
          Math.round(((drawY + drawH) / canvasH) * 1000),
          Math.round(((drawX + drawW) / canvasW) * 1000)
        ];

        cells.push({
          cellId: item.cellId,
          regionId: item.candidate.regionId || item.cellId,
          ownerSlice: item.candidate.ownerSlice ?? 0,
          origBoxPx: item.origBoxPx,
          collageBoxNorm,
          candidate: item.candidate
        });
      }
      curY += labelH + rowH + pad;
    }

    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
    let base64 = uint8ArrayToBase64(new Uint8Array(await blob.arrayBuffer()));
    if (maxBytes && decodedBase64Bytes(base64) > maxBytes) {
      base64 = await fitSliceForGuest(base64, maxBytes);
    }

    return {
      base64,
      cells,
      droppedCount: Math.max(0, candidates.length - cells.length)
    };
  } catch {
    return null;
  } finally {
    for (const bm of bitmaps) {
      try {
        bm.close();
      } catch {
        // already closed
      }
    }
  }
}

function mapCollageBoxToPageNorm(boxNorm, cell, origWidth, origHeight) {
  if (!boxNorm || !cell) return null;
  const [cy1, cx1, cy2, cx2] = cell.collageBoxNorm;
  const cH = Math.max(1, cy2 - cy1);
  const cW = Math.max(1, cx2 - cx1);
  const relY1 = Math.max(0, Math.min(1, (boxNorm[0] - cy1) / cH));
  const relX1 = Math.max(0, Math.min(1, (boxNorm[1] - cx1) / cW));
  const relY2 = Math.max(0, Math.min(1, (boxNorm[2] - cy1) / cH));
  const relX2 = Math.max(0, Math.min(1, (boxNorm[3] - cx1) / cW));
  if (relY2 <= relY1 || relX2 <= relX1) return null;

  const [oy1, ox1, oy2, ox2] = cell.origBoxPx;
  const pxBox = [
    oy1 + relY1 * (oy2 - oy1),
    ox1 + relX1 * (ox2 - ox1),
    oy1 + relY2 * (oy2 - oy1),
    ox1 + relX2 * (ox2 - ox1)
  ];
  return origPxBoxToFullNorm(pxBox, origWidth, origHeight);
}

function findMatchingCollageCell(boxNorm, cells) {
  if (!boxNorm || !Array.isArray(cells) || cells.length === 0) return null;
  const cy = (boxNorm[0] + boxNorm[2]) / 2;
  const cx = (boxNorm[1] + boxNorm[3]) / 2;
  let best = null;
  let bestIoU = 0;
  for (const cell of cells) {
    const [y1, x1, y2, x2] = cell.collageBoxNorm;
    const centerInside = cy >= y1 && cy <= y2 && cx >= x1 && cx <= x2;
    const iou = computeIoU(boxNorm, cell.collageBoxNorm);
    if (centerInside) return cell;
    if (iou > bestIoU && iou >= 0.25) {
      bestIoU = iou;
      best = cell;
    }
  }
  return best;
}

export class TranslationJobQueue {
  constructor({
    getSettings,
    onJobEvent,
    getCatalog = getRoutingCatalog,
    detectorClient = defaultDetectorClient
  }) {
    this.getSettings = getSettings;
    this.onJobEvent = onJobEvent;
    this.getCatalog = getCatalog;
    this.detectorClient = detectorClient;
    // shortcut: chapter pins + model health live in SW memory only (lost on SW restart -> re-ranked), persist if pin churn shows up
    this.chapterPins = new Map(); // chapterKey -> { lane, provider, modelId, configVersion, pinnedAt }
    this.healthMap = new Map(); // modelKey -> circuit-breaker stats
    this._requestSeq = 0;
    this.limiter = new RateLimiter();
    this.pendingQueue = []; // queued, retry_wait, or paused job records
    this.activeJobs = new Map(); // jobId -> jobRecord (both pending AND currently running)
    this.inFlightMap = new Map(); // dedupKey -> jobId (strictly synced with activeJobs)
    this.activeAbortControllers = new Map(); // jobId -> AbortController
    this.runningJob = null;
    this.runningJobId = null;
    this.paused = false;
    this.pauseReason = '';
    this.activeChapterByTab = new Map(); // tabId -> chapterKey
    this._retryTimer = null;
    this._recovered = false;
    this._recoveryPromise = null;
    this._currentConfigVersion = 1;
  }

  async syncSettingsToLimiter() {
    const settings = await this.getSettings();
    this.limiter.updateLimits({
      rpm: settings.rpmLimit || 0,
      tpm: settings.tpmLimit || 0,
      rpd: settings.rpdLimit || 0,
      chapterRequestBudget: settings.chapterRequestBudget || 0
    });
    const storedCfgVer = await getActiveConfigVersion();
    const cfgVer = Number(settings.configVersion || 1);
    if (storedCfgVer === null || cfgVer > storedCfgVer) {
      await setActiveConfigVersion(cfgVer);
    }
    this._currentConfigVersion = Math.max(storedCfgVer || 1, cfgVer);
    return settings;
  }

  /**
   * Ensures interrupted jobs from IndexedDB are recovered once per service worker lifecycle
   * (invoked on startup, install, alarm wakeup, and incoming messages).
   */
  async ensureRecovered() {
    if (this._recovered) return null;
    if (!this._recoveryPromise) {
      this._recoveryPromise = this.recoverInterruptedJobs()
        .then((res) => {
          this._recovered = true;
          return res;
        })
        .finally(() => {
          this._recoveryPromise = null;
        });
    }
    return this._recoveryPromise;
  }

  /**
   * Full queue recovery from IndexedDB:
   * - Stale dataEpoch / configVersion jobs -> cancelled
   * - `running` -> `paused` with `billingUncertain: true` (never silently auto-retries!)
   * - `queued` -> restored to `pendingQueue` (or `paused` + `needsImageReattach` if image bytes were lost)
   * - `retry_wait` (due or future) -> restored with `nextRetryAt` / alarm scheduling (or `needsImageReattach`)
   * - `paused` -> restored to `pendingQueue` preserving `completedSlices`, `billingUncertain`, `needsImageReattach`
   */
  async recoverInterruptedJobs() {
    const settings = await this.syncSettingsToLimiter();
    const currentEpoch = await getDataEpoch();
    const currentConfigVersion = (await getActiveConfigVersion()) ?? (settings.configVersion || 1);
    this._currentConfigVersion = Math.max(currentConfigVersion, Number(settings.configVersion || 1));
    const jobs = await getAllJobs();
    const now = Date.now();

    let recoveredPaused = 0;
    let recoveredQueued = 0;
    let recoveredRetryWait = 0;
    let recoveredWaitingImage = 0;
    let cancelledStale = 0;

    for (const stored of jobs) {
      if (!stored || !stored.jobId) continue;
      if (stored.status === 'done' || stored.status === 'failed' || stored.status === 'cancelled') {
        continue;
      }
      if (this.activeJobs.has(stored.jobId)) continue;

      if (
        (stored.dataEpoch && stored.dataEpoch !== currentEpoch) ||
        (stored.configVersion && stored.configVersion !== currentConfigVersion)
      ) {
        await updateJobFields(stored.jobId, {
          status: 'cancelled',
          lastError: 'Dữ liệu hoặc cấu hình đã thay đổi trước khi khôi phục.'
        });
        cancelledStale++;
        continue;
      }

      const hasImageSource = Boolean(stored.imageUrl);
      const chapterKey = stored.chapterKey || `${stored.seriesId}::${stored.chapterId}`;
      const dedupKey =
        stored.dedupKey ||
        `${chapterKey}::${stored.pageIndex}::${stored.imageUrl || stored.imageHash || stored.imageSrc || stored.pageKey || stored.jobId}::std`;
      const subscribers =
        Array.isArray(stored.subscribers) && stored.subscribers.length > 0
          ? stored.subscribers
          : stored.tabId
            ? [{ tabId: stored.tabId, documentId: stored.documentId, pageKey: stored.pageKey }]
            : [];

      const record = {
        ...stored,
        dedupKey,
        chapterKey,
        includeSfx: true,
        imageBase64: null,
        preSliced: null,
        expectedImageHash: stored.imageHash || null,
        completedSlices:
          stored.completedSlices && typeof stored.completedSlices === 'object'
            ? { ...stored.completedSlices }
            : {},
        subscribers,
        _abortIntent: null,
        _pauseReason: '',
        _resumeRequested: null,
        _apiCallInFlight: false
      };

      if (stored.status === 'running') {
        record.status = 'paused';
        record.billingUncertain = true;
        record.billingRetryConfirmed = false;
        record.needsImageReattach = !hasImageSource;
        record.lastError = hasImageSource
          ? 'Tác vụ bị gián đoạn khi worker dừng (chưa rõ API đã tính phí hay chưa). Bấm Tiếp tục để xác nhận gọi lại.'
          : 'Tác vụ bị gián đoạn và mất nguồn ảnh tạm (chưa rõ API đã tính phí hay chưa). Mở lại trang truyện để xác minh hash và xác nhận tiếp tục.';
        await updateJobFields(record.jobId, {
          status: record.status,
          billingUncertain: true,
          billingRetryConfirmed: false,
          needsImageReattach: record.needsImageReattach,
          lastError: record.lastError
        });
        this._registerPendingJob(record);
        recoveredPaused++;
        if (record.needsImageReattach) recoveredWaitingImage++;
      } else if (stored.status === 'queued') {
        if (hasImageSource) {
          record.status = 'queued';
          record.needsImageReattach = false;
          record.nextRetryAt = 0;
          this._registerPendingJob(record);
          recoveredQueued++;
        } else {
          record.status = 'paused';
          record.billingUncertain = false;
          record.needsImageReattach = true;
          record.lastError =
            'Mất nguồn ảnh sau khi worker dừng. Mở lại trang truyện để tự khôi phục (xác minh hash).';
          await updateJobFields(record.jobId, {
            status: 'paused',
            needsImageReattach: true,
            lastError: record.lastError
          });
          this._registerPendingJob(record);
          recoveredPaused++;
          recoveredWaitingImage++;
        }
      } else if (stored.status === 'retry_wait') {
        if (!hasImageSource) {
          record.status = 'paused';
          record.needsImageReattach = true;
          record.lastError =
            'Worker khởi động lại khi đang chờ thử lại và mất nguồn ảnh tạm. Mở lại trang truyện để khôi phục.';
          await updateJobFields(record.jobId, {
            status: 'paused',
            needsImageReattach: true,
            lastError: record.lastError
          });
          this._registerPendingJob(record);
          recoveredPaused++;
          recoveredWaitingImage++;
        } else if (stored.nextRetryAt && stored.nextRetryAt > now) {
          record.status = 'retry_wait';
          record.needsImageReattach = false;
          record.nextRetryAt = stored.nextRetryAt;
          this._registerPendingJob(record);
          recoveredRetryWait++;
        } else {
          // Retry wait timer already elapsed while worker was asleep -> ready to retry immediately
          record.status = 'queued';
          record.needsImageReattach = false;
          record.nextRetryAt = 0;
          await updateJobFields(record.jobId, {
            status: 'queued',
            nextRetryAt: 0
          });
          this._registerPendingJob(record);
          recoveredQueued++;
        }
      } else if (stored.status === 'paused') {
        record.status = 'paused';
        record.needsImageReattach = Boolean(stored.needsImageReattach || !hasImageSource);
        if (record.needsImageReattach && !stored.needsImageReattach) {
          await updateJobFields(record.jobId, { needsImageReattach: true });
        }
        this._registerPendingJob(record);
        recoveredPaused++;
        if (record.needsImageReattach) recoveredWaitingImage++;
      }
    }

    this._recovered = true;
    this._sortPendingQueue();
    this._kick();

    return {
      recoveredPaused,
      recoveredQueued,
      recoveredRetryWait,
      recoveredWaitingImage,
      cancelledStale,
      totalRecovered: recoveredPaused + recoveredQueued + recoveredRetryWait
    };
  }

  getBillingUncertainJobs() {
    const list = [];
    for (const job of this.activeJobs.values()) {
      if (job.configVersion && this._currentConfigVersion && job.configVersion !== this._currentConfigVersion) {
        continue;
      }
      const pausedInFlight =
        job === this.runningJob && job._abortIntent === 'pause' && job._apiCallInFlight;
      if ((job.billingUncertain && !job.billingRetryConfirmed) || pausedInFlight) {
        list.push(job);
      }
    }
    return list;
  }

  hasBillingUncertainJobs() {
    return this.getBillingUncertainJobs().length > 0;
  }

  /**
   * Cancels stale queued/paused/retry_wait jobs after a translation-affecting config change,
   * leaving any actively running job to be caught by the live configVersion check on commit.
   */
  async pruneStaleConfigJobs(newConfigVersion) {
    const ver = Number(newConfigVersion) || 1;
    this._currentConfigVersion = Math.max(this._currentConfigVersion || 1, ver);
    const remaining = [];
    for (const item of this.pendingQueue) {
      if (item.configVersion && item.configVersion !== ver) {
        await updateJobFields(item.jobId, {
          status: 'cancelled',
          lastError: 'Cấu hình model/provider đã thay đổi.'
        });
        this._cleanupMapsForJob(item);
        this._emitToSubscribers(item, { status: 'cancelled', reason: 'CONFIG_VERSION_CHANGED' });
      } else {
        remaining.push(item);
      }
    }
    this.pendingQueue = remaining;
  }

  getRecoverableJobsForChapter(seriesId, chapterId) {
    const chapterKey = `${seriesId}::${chapterId}`;
    const result = [];
    for (const job of this.activeJobs.values()) {
      if (job.chapterKey !== chapterKey) continue;
      if (job.configVersion && this._currentConfigVersion && job.configVersion !== this._currentConfigVersion) {
        continue;
      }
      if (
        job.needsImageReattach ||
        job.status === 'paused' ||
        job.status === 'queued' ||
        job.status === 'retry_wait' ||
        job.status === 'running'
      ) {
        result.push({
          jobId: job.jobId,
          pageIndex: job.pageIndex,
          pageKey: job.pageKey,
          status: job.status,
          imageHash: job.imageHash || job.expectedImageHash || null,
          needsImageReattach: Boolean(job.needsImageReattach),
          billingUncertain: Boolean(job.billingUncertain && !job.billingRetryConfirmed),
          completedSliceCount: Object.keys(job.completedSlices || {}).length,
          totalSlices: job.totalSlices || 0,
          lastError: job.lastError || ''
        });
      }
    }
    return result;
  }

  /**
   * Re-attaches an image source (or attaches a reopened/reloaded tab subscriber) to a recovered job,
   * verifying imageHash so cached Webtoon slice progress is NEVER mixed with a modified image.
   */
  async reattachImageSource({
    jobId,
    tabId,
    documentId,
    pageKey,
    imageUrl = null,
    imageBase64 = null,
    preSliced = null,
    mimeType = 'image/jpeg',
    confirmBillingUncertain = false
  }) {
    const job = this.activeJobs.get(jobId);
    if (!job) {
      return { ok: false, code: 'JOB_NOT_FOUND', error: 'Không tìm thấy tác vụ cần khôi phục.' };
    }

    const expectedHash = job.expectedImageHash || job.imageHash || null;
    const hasIncomingImage = Boolean(
      imageBase64 || imageUrl || (preSliced && Array.isArray(preSliced.slices) && preSliced.slices.length > 0)
    );

    // If image source is already present (e.g. URL job recovered across SW restart), simply subscribe reopened tab
    if (!hasIncomingImage && !job.needsImageReattach) {
      const added = this._addSubscriber(job, { tabId, documentId, pageKey });
      if (added) {
        await updateJobFields(job.jobId, { subscribers: job.subscribers });
      }
      const needsConfirm = Boolean(job.billingUncertain && !job.billingRetryConfirmed);
      this._emit({
        type: 'JOB_UPDATE',
        tabId,
        documentId,
        pageKey,
        jobId: job.jobId,
        status: job.status,
        billingUncertain: needsConfirm,
        requiresConfirmation: job.status === 'paused' && needsConfirm,
        progress: job.status === 'running' ? 'Đang tiếp tục dịch...' : job.status === 'queued' ? 'Đang xếp hàng...' : undefined,
        error: job.status === 'paused' ? job.lastError || 'Tác vụ đang tạm dừng.' : undefined
      });
      return {
        ok: true,
        jobId: job.jobId,
        status: job.status,
        attached: true,
        requiresConfirmation: job.status === 'paused' && needsConfirm
      };
    }

    if (imageBase64) {
      const sizeCheck = validateIncomingBase64Size(imageBase64);
      if (!sizeCheck.ok) {
        return { ok: false, code: 'MESSAGE_TOO_LARGE', error: sizeCheck.message };
      }
      const incomingHash = await sha256Hex(base64ToUint8Array(imageBase64));
      if (expectedHash && incomingHash !== expectedHash) {
        return {
          ok: false,
          code: 'IMAGE_HASH_MISMATCH',
          error: 'Nội dung ảnh không khớp hash của tác vụ trước đó.'
        };
      }
      job.imageBase64 = imageBase64;
      job.imageHash = incomingHash;
    } else if (preSliced && Array.isArray(preSliced.slices) && preSliced.slices.length > 0) {
      if (expectedHash && preSliced.imageHash && preSliced.imageHash !== expectedHash) {
        return {
          ok: false,
          code: 'IMAGE_HASH_MISMATCH',
          error: 'Nội dung lát ảnh không khớp hash của tác vụ trước đó.'
        };
      }
      job.preSliced = preSliced;
      if (preSliced.imageHash) job.imageHash = preSliced.imageHash;
    } else if (imageUrl) {
      job.imageUrl = imageUrl;
      job.expectedImageHash = expectedHash;
    } else {
      return { ok: false, code: 'MISSING_IMAGE', error: 'Thiếu nguồn ảnh để khôi phục.' };
    }

    job.mimeType = mimeType || job.mimeType || 'image/jpeg';
    job.needsImageReattach = false;
    this._addSubscriber(job, { tabId, documentId, pageKey });

    const needsConfirm = Boolean(job.billingUncertain && !job.billingRetryConfirmed);
    if (!needsConfirm || confirmBillingUncertain) {
      if (needsConfirm) {
        job.billingUncertain = false;
        job.billingRetryConfirmed = true;
      }
      job.status = 'queued';
      job.nextRetryAt = 0;
      job.lastError = '';
    }

    await updateJobFields(job.jobId, {
      imageUrl: job.imageUrl,
      imageHash: job.imageHash,
      needsImageReattach: false,
      status: job.status,
      billingUncertain: Boolean(job.billingUncertain),
      billingRetryConfirmed: Boolean(job.billingRetryConfirmed),
      nextRetryAt: job.nextRetryAt,
      lastError: job.lastError,
      subscribers: job.subscribers
    });

    if (job.status === 'queued') {
      this._emitToSubscribers(job, {
        status: 'queued',
        progress: 'Đã khôi phục nguồn ảnh, tiếp tục dịch...'
      });
      this._kick();
    } else {
      this._emitToSubscribers(job, {
        status: 'paused',
        billingUncertain: true,
        requiresConfirmation: true,
        error: 'Đã khôi phục nguồn ảnh. Bấm Tiếp tục để xác nhận gọi lại phần chưa hoàn tất.'
      });
    }

    return {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      requiresConfirmation: job.status === 'paused' && Boolean(job.billingUncertain)
    };
  }

  pause(reason = 'Người dùng tạm dừng hàng đợi.') {
    this.paused = true;
    this.pauseReason = reason;
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this.runningJob) {
      this.runningJob._abortIntent = 'pause';
      this.runningJob._pauseReason = reason;
      this.runningJob._resumeRequested = null;
    }
    for (const [, controller] of this.activeAbortControllers) {
      controller.abort(new Error('JOB_PAUSED'));
    }
    this.activeAbortControllers.clear();
    this._emit({
      type: 'QUEUE_STATUS',
      paused: true,
      reason,
      hasBillingUncertainJobs: this.hasBillingUncertainJobs()
    });
  }

  resume({ confirmBillingUncertain = true } = {}) {
    this.paused = false;
    this.pauseReason = '';

    // Handle race where resume() is invoked before a paused _executeJob finishes unwinding
    if (this.runningJob && this.runningJob._abortIntent === 'pause') {
      this.runningJob._resumeRequested = { confirmBillingUncertain };
    }

    const skippedBillingUncertain = [];
    const skippedMissingImage = [];
    let resumedCount = 0;

    for (const job of this.pendingQueue) {
      if (job.status !== 'paused') continue;
      if (job.needsImageReattach) {
        skippedMissingImage.push(job.jobId);
        continue;
      }
      if (job.billingUncertain && !job.billingRetryConfirmed) {
        if (!confirmBillingUncertain) {
          skippedBillingUncertain.push(job.jobId);
          continue;
        }
        job.billingUncertain = false;
        job.billingRetryConfirmed = true;
      }
      job.status = 'queued';
      job.nextRetryAt = 0;
      job.lastError = '';
      resumedCount++;
      updateJobFields(job.jobId, {
        status: 'queued',
        billingUncertain: false,
        billingRetryConfirmed: Boolean(job.billingRetryConfirmed),
        nextRetryAt: 0,
        lastError: ''
      }).catch(() => {});
    }

    this._emit({
      type: 'QUEUE_STATUS',
      paused: false,
      reason: '',
      hasBillingUncertainJobs: this.hasBillingUncertainJobs()
    });
    this._kick();

    return {
      ok: true,
      resumedCount,
      skippedBillingUncertain,
      skippedMissingImage
    };
  }

  /**
   * Cancels a specific active job strictly for the owning tab/document subscriber.
   * Preserves the job for any other subscribed tabs if shared.
   */
  async cancelJob({ jobId, tabId, documentId, reason = 'Tác vụ đã bị hủy.' }) {
    const job = this.activeJobs.get(jobId);
    if (!job) {
      return { ok: true, cancelled: false };
    }
    if (job._abortIntent === 'cancel' && job.subscribers.length === 0) {
      return { ok: true, cancelled: false };
    }

    const isMatch = (s) => s.tabId === tabId && (!documentId || s.documentId === documentId);
    const removedSubs = job.subscribers.filter(isMatch);
    if (removedSubs.length === 0) {
      return {
        ok: false,
        code: 'FORBIDDEN_JOB',
        error: 'Không có quyền hủy tác vụ của tab/tài liệu khác.'
      };
    }

    job.subscribers = job.subscribers.filter((s) => !isMatch(s));
    let cancelled = false;

    if (job.subscribers.length > 0) {
      job.tabId = job.subscribers[0].tabId;
      await updateJobFields(job.jobId, {
        tabId: job.tabId,
        subscribers: job.subscribers
      });
    } else {
      cancelled = true;
      if (this.runningJob && this.runningJob.jobId === job.jobId) {
        job._abortIntent = 'cancel';
        job._cancelReason = reason;
        const ctrl = this.activeAbortControllers.get(job.jobId);
        if (ctrl) ctrl.abort(new Error('JOB_CANCELLED'));
        await updateJobFields(job.jobId, { status: 'cancelled', lastError: reason });
      } else {
        await updateJobFields(job.jobId, { status: 'cancelled', lastError: reason });
        this._removeActiveJob(job);
      }
    }

    for (const sub of removedSubs) {
      this._emit({
        type: 'JOB_UPDATE',
        tabId: sub.tabId,
        documentId: sub.documentId,
        pageKey: sub.pageKey,
        jobId: job.jobId,
        status: 'cancelled',
        reason
      });
    }

    return { ok: true, cancelled, unsubscribed: !cancelled };
  }

  async cancelForChapter(tabId, chapterKey, { keepManual = false } = {}) {
    if (
      this.runningJob &&
      this.runningJob.chapterKey === chapterKey &&
      this.runningJob.subscribers.some((s) => s.tabId === tabId) &&
      (!keepManual || this.runningJob.priority < 10)
    ) {
      this.runningJob.subscribers = this.runningJob.subscribers.filter((s) => s.tabId !== tabId);
      if (this.runningJob.subscribers.length > 0) {
        this.runningJob.tabId = this.runningJob.subscribers[0].tabId;
        await updateJobFields(this.runningJob.jobId, {
          tabId: this.runningJob.tabId,
          subscribers: this.runningJob.subscribers
        });
      } else {
        this.runningJob._abortIntent = 'cancel';
        const ctrl = this.activeAbortControllers.get(this.runningJob.jobId);
        if (ctrl) ctrl.abort(new Error('JOB_CANCELLED'));
      }
    }

    const remaining = [];
    for (const item of this.pendingQueue) {
      const hasTab = item.chapterKey === chapterKey && item.subscribers.some((s) => s.tabId === tabId);
      if (hasTab && (!keepManual || item.priority < 10)) {
        item.subscribers = item.subscribers.filter((s) => s.tabId !== tabId);
        if (item.subscribers.length > 0) {
          item.tabId = item.subscribers[0].tabId;
          await updateJobFields(item.jobId, {
            tabId: item.tabId,
            subscribers: item.subscribers
          });
          remaining.push(item);
        } else {
          await updateJobFields(item.jobId, { status: 'cancelled' });
          this._cleanupMapsForJob(item);
          this._emit({
            type: 'JOB_UPDATE',
            tabId,
            documentId: item.documentId,
            pageKey: item.pageKey,
            jobId: item.jobId,
            status: 'cancelled'
          });
        }
      } else {
        remaining.push(item);
      }
    }
    this.pendingQueue = remaining;
  }

  /**
   * Unsubscribes a closed tab from all jobs; cancels a job ONLY when no other tab remains subscribed.
   */
  async cancelForTab(tabId) {
    this.activeChapterByTab.delete(tabId);
    if (this.runningJob && this.runningJob.subscribers.some((s) => s.tabId === tabId)) {
      this.runningJob.subscribers = this.runningJob.subscribers.filter((s) => s.tabId !== tabId);
      if (this.runningJob.subscribers.length > 0) {
        this.runningJob.tabId = this.runningJob.subscribers[0].tabId;
        await updateJobFields(this.runningJob.jobId, {
          tabId: this.runningJob.tabId,
          subscribers: this.runningJob.subscribers
        });
      } else {
        this.runningJob._abortIntent = 'cancel';
        const ctrl = this.activeAbortControllers.get(this.runningJob.jobId);
        if (ctrl) ctrl.abort(new Error('JOB_CANCELLED'));
      }
    }

    const remaining = [];
    for (const item of this.pendingQueue) {
      if (item.subscribers.some((s) => s.tabId === tabId)) {
        item.subscribers = item.subscribers.filter((s) => s.tabId !== tabId);
        if (item.subscribers.length > 0) {
          item.tabId = item.subscribers[0].tabId;
          await updateJobFields(item.jobId, {
            tabId: item.tabId,
            subscribers: item.subscribers
          });
          remaining.push(item);
        } else {
          await updateJobFields(item.jobId, { status: 'cancelled', lastError: 'Tab đã đóng.' });
          this._cleanupMapsForJob(item);
        }
      } else {
        remaining.push(item);
      }
    }
    this.pendingQueue = remaining;
  }

  async cancelForSeries(seriesId, reason = 'Người dùng đã xóa dữ liệu bộ truyện.') {
    if (this.runningJob && this.runningJob.seriesId === seriesId) {
      this.runningJob._abortIntent = 'cancel';
      const ctrl = this.activeAbortControllers.get(this.runningJob.jobId);
      if (ctrl) ctrl.abort(new Error('JOB_CANCELLED'));
    }

    const remaining = [];
    for (const item of this.pendingQueue) {
      if (item.seriesId === seriesId) {
        await updateJobFields(item.jobId, { status: 'cancelled', lastError: reason });
        this._cleanupMapsForJob(item);
        this._emitToSubscribers(item, { status: 'cancelled', reason });
      } else {
        remaining.push(item);
      }
    }
    this.pendingQueue = remaining;
  }

  async cancelAll({ reason = 'Dữ liệu hoặc cấu hình thay đổi.' } = {}) {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this.runningJob) {
      this.runningJob._abortIntent = 'cancel';
      await updateJobFields(this.runningJob.jobId, { status: 'cancelled', lastError: reason });
      this._cleanupMapsForJob(this.runningJob);
    }
    for (const [, controller] of this.activeAbortControllers) {
      controller.abort(new Error('JOB_CANCELLED'));
    }
    this.activeAbortControllers.clear();

    for (const item of this.pendingQueue) {
      await updateJobFields(item.jobId, { status: 'cancelled', lastError: reason });
      this._cleanupMapsForJob(item);
      this._emitToSubscribers(item, { status: 'cancelled', reason });
    }
    this.pendingQueue = [];
    this.activeJobs.clear();
    this.inFlightMap.clear();
    this.runningJob = null;
    this.runningJobId = null;
    this._emit({ type: 'QUEUE_STATUS', paused: this.paused, reason });
  }

  /**
   * Enqueues a page translation job with priority ordering and cross-tab deduplication
   * across BOTH pending AND currently running jobs.
   */
  async enqueue(request) {
    const settings = await this.syncSettingsToLimiter();
    const dataEpoch = await getDataEpoch();
    const chapterKey = `${request.seriesId}::${request.chapterId}`;

    // If tab navigated to a new chapter, stop old chapter's auto/prefetch jobs
    const prevTabChapter = this.activeChapterByTab.get(request.tabId);
    if (prevTabChapter && prevTabChapter !== chapterKey) {
      await this.cancelForChapter(request.tabId, prevTabChapter, { keepManual: false });
    }
    this.activeChapterByTab.set(request.tabId, chapterKey);

    let sourceId = request.isPartialCapture
      ? null
      : request.imageUrl ||
        request.imageHash ||
        request.imageSrc ||
        request.preSliced?.imageHash ||
        null;
    if (!sourceId && request.imageBase64) {
      sourceId = await sha256Hex(base64ToUint8Array(request.imageBase64));
    }
    if (!sourceId) {
      sourceId = request.imageSrc || request.pageKey || `p_${request.pageIndex}`;
    }

    const cfgVer = Number(settings.configVersion || 1);
    const scopeTag = request.isPartialCapture ? 'partial' : 'full';
    const uniqTag = request.forceRetranslate
      ? `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      : `v${cfgVer}`;
    const dedupKey = `${chapterKey}::${request.pageIndex}::${sourceId}::${scopeTag}::${uniqTag}`;

    // Deduplicate identical in-flight requests across multiple tabs (both queued AND running!)
    if (!request.forceRetranslate && this.inFlightMap.has(dedupKey)) {
      const existingJobId = this.inFlightMap.get(dedupKey);
      const existing = this.activeJobs.get(existingJobId);
      const isStaleExisting =
        existing &&
        ((existing.configVersion && existing.configVersion !== cfgVer) ||
          (existing.dataEpoch && existing.dataEpoch !== dataEpoch));

      if (existing && !isStaleExisting) {
        const added = this._addSubscriber(existing, {
          tabId: request.tabId,
          documentId: request.documentId,
          pageKey: request.pageKey
        });
        if (added) {
          await updateJobFields(existing.jobId, { subscribers: existing.subscribers });
        }
        if ((request.priority ?? 10) > existing.priority) {
          existing.priority = request.priority ?? 10;
          this._sortPendingQueue();
        }
        if (existing.needsImageReattach && (request.imageUrl || request.imageBase64 || request.preSliced)) {
          const reattached = await this.reattachImageSource({
            jobId: existing.jobId,
            tabId: request.tabId,
            documentId: request.documentId,
            pageKey: request.pageKey,
            imageUrl: request.imageUrl,
            imageBase64: request.imageBase64,
            preSliced: request.preSliced,
            mimeType: request.mimeType,
            confirmBillingUncertain: Boolean(request.confirmBillingUncertain)
          });
          if (reattached.code === 'IMAGE_HASH_MISMATCH') {
            await updateJobFields(existing.jobId, {
              status: 'cancelled',
              lastError: 'Ảnh trang đã thay đổi (hash không khớp), tạo tác vụ mới.'
            });
            this._removeActiveJob(existing);
          } else {
            return {
              ok: reattached.ok,
              jobId: existingJobId,
              deduplicated: true,
              resumedRecovered: reattached.ok,
              requiresConfirmation: Boolean(reattached.requiresConfirmation),
              code: reattached.code,
              error: reattached.error
            };
          }
        } else if (existing.status === 'paused') {
          const needsConfirm = Boolean(existing.billingUncertain && !existing.billingRetryConfirmed);
          if (needsConfirm && request.confirmBillingUncertain) {
            existing.billingUncertain = false;
            existing.billingRetryConfirmed = true;
            existing.status = 'queued';
            existing.nextRetryAt = 0;
            existing.lastError = '';
            await updateJobFields(existing.jobId, {
              status: 'queued',
              billingUncertain: false,
              billingRetryConfirmed: true,
              nextRetryAt: 0,
              lastError: ''
            });
            this._emitToSubscribers(existing, { status: 'queued', progress: 'Đã xác nhận, tiếp tục dịch...' });
            this._kick();
            return { ok: true, jobId: existingJobId, deduplicated: true, resumedRecovered: true };
          }
          const pauseMsg =
            existing.lastError ||
            (needsConfirm
              ? 'Tác vụ đang tạm dừng (chưa rõ đã tính phí hay chưa). Bấm Tiếp tục để xác nhận gọi lại.'
              : 'Tác vụ đang tạm dừng.');
          this._emit({
            type: 'JOB_UPDATE',
            tabId: request.tabId,
            documentId: request.documentId,
            pageKey: request.pageKey,
            jobId: existing.jobId,
            status: 'paused',
            billingUncertain: needsConfirm,
            requiresConfirmation: needsConfirm,
            error: pauseMsg
          });
          return {
            ok: true,
            jobId: existingJobId,
            deduplicated: true,
            requiresConfirmation: needsConfirm
          };
        } else {
          // Notify newly attached tab of current status immediately
          this._emit({
            type: 'JOB_UPDATE',
            tabId: request.tabId,
            documentId: request.documentId,
            pageKey: request.pageKey,
            jobId: existing.jobId,
            status: existing.status,
            progress: existing.status === 'running' ? 'Đang dịch từ tab khác...' : 'Đang xếp hàng...'
          });
          return { ok: true, jobId: existingJobId, deduplicated: true };
        }
      } else {
        if (existing && existing.jobId !== this.runningJobId) {
          await updateJobFields(existing.jobId, {
            status: 'cancelled',
            lastError: 'Dữ liệu hoặc cấu hình đã thay đổi.'
          });
          this._removeActiveJob(existing);
        } else {
          this.inFlightMap.delete(dedupKey);
        }
      }
    }

    // If a recovered job for the same chapter + pageIndex is waiting for image re-attachment, verify hash & reuse it!
    if (!request.forceRetranslate && !request.isPartialCapture && (request.imageUrl || request.imageBase64 || request.preSliced)) {
      const waitingJob = this.pendingQueue.find(
        (j) =>
          j.needsImageReattach &&
          j.chapterKey === chapterKey &&
          j.pageIndex === request.pageIndex &&
          j.configVersion === cfgVer &&
          j.dataEpoch === dataEpoch
      );
      if (waitingJob) {
        const reattached = await this.reattachImageSource({
          jobId: waitingJob.jobId,
          tabId: request.tabId,
          documentId: request.documentId,
          pageKey: request.pageKey,
          imageUrl: request.imageUrl,
          imageBase64: request.imageBase64,
          preSliced: request.preSliced,
          mimeType: request.mimeType,
          confirmBillingUncertain: Boolean(request.confirmBillingUncertain)
        });
        if (reattached.ok) {
          return {
            ok: true,
            jobId: waitingJob.jobId,
            deduplicated: false,
            resumedRecovered: true,
            requiresConfirmation: reattached.requiresConfirmation
          };
        }
        if (reattached.code === 'IMAGE_HASH_MISMATCH') {
          // Page image changed since crash -> cancel obsolete recovered job and enqueue fresh
          await updateJobFields(waitingJob.jobId, {
            status: 'cancelled',
            lastError: 'Ảnh trang đã thay đổi (hash không khớp), tạo tác vụ mới.'
          });
          this._removeActiveJob(waitingJob);
        }
      }
    }

    const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      jobId,
      dedupKey,
      tabId: request.tabId,
      documentId: request.documentId,
      pageKey: request.pageKey,
      seriesId: request.seriesId,
      chapterId: request.chapterId,
      chapterNumber: request.chapterNumber ?? null,
      chapterKey,
      pageIndex: request.pageIndex,
      sliceIndex: 0,
      totalSlices: 0,
      direction: request.direction || 'rtl',
      stylePreset: request.stylePreset || 'auto',
      // Always detect & translate SFX in AI pipeline so toggling SFX in renderer is instant with 0 requests
      includeSfx: true,
      quality: request.quality || settings.quality || 'balanced',
      priority: request.priority ?? 10, // 10=manual, 5=auto-scroll, 1=prefetch
      forceRetranslate: Boolean(request.forceRetranslate),
      isPartialCapture: Boolean(request.isPartialCapture),
      captureRegion: request.captureRegion || null,
      imageUrl: request.imageUrl || null,
      imageSrc: request.imageSrc || null,
      imageHash: request.imageHash || request.preSliced?.imageHash || null,
      expectedImageHash: null,
      imageBase64: request.imageBase64 || null,
      preSliced: request.preSliced || null,
      mimeType: request.mimeType || 'image/jpeg',
      origWidth: 0,
      origHeight: 0,
      slicePlan: null,
      completedSlices: {},
      configVersion: settings.configVersion || 1,
      dataEpoch,
      status: 'queued',
      billingUncertain: false,
      billingRetryConfirmed: false,
      needsImageReattach: false,
      attempts: 0,
      nextRetryAt: 0,
      lastError: '',
      subscribers: [
        { tabId: request.tabId, documentId: request.documentId, pageKey: request.pageKey }
      ],
      _abortIntent: null,
      _pauseReason: '',
      _resumeRequested: null,
      _apiCallInFlight: false
    };

    // Persist full reconstructible job metadata (NEVER raw Base64 bytes)
    await putJob(toPersistedJobRecord(record));

    this._registerPendingJob(record);
    this._sortPendingQueue();

    this._emitToSubscribers(record, { status: 'queued' });
    this._kick();

    return { ok: true, jobId, deduplicated: false };
  }

  _registerPendingJob(record, { front = false } = {}) {
    this.activeJobs.set(record.jobId, record);
    this.inFlightMap.set(record.dedupKey, record.jobId);
    if (!this.pendingQueue.some((j) => j.jobId === record.jobId)) {
      if (front) this.pendingQueue.unshift(record);
      else this.pendingQueue.push(record);
    }
  }

  _sortPendingQueue() {
    this.pendingQueue.sort((a, b) => b.priority - a.priority || a.pageIndex - b.pageIndex);
  }

  _addSubscriber(job, sub) {
    if (!sub || sub.tabId === undefined) return false;
    const exists = job.subscribers.some(
      (s) => s.tabId === sub.tabId && s.documentId === sub.documentId && s.pageKey === sub.pageKey
    );
    if (exists) return false;
    job.subscribers.push({
      tabId: sub.tabId,
      documentId: sub.documentId,
      pageKey: sub.pageKey
    });
    return true;
  }

  _cleanupMapsForJob(job) {
    this.activeJobs.delete(job.jobId);
    if (this.inFlightMap.get(job.dedupKey) === job.jobId) {
      this.inFlightMap.delete(job.dedupKey);
    }
    job.imageBase64 = null;
    job.preSliced = null;
  }

  _removeActiveJob(job) {
    const idx = this.pendingQueue.findIndex((j) => j.jobId === job.jobId);
    if (idx !== -1) this.pendingQueue.splice(idx, 1);
    this._cleanupMapsForJob(job);
  }

  _isJobRunnable(job, now) {
    if (job.status === 'paused') return false;
    if (job.needsImageReattach) return false;
    if (job.billingUncertain && !job.billingRetryConfirmed) return false;
    if (job.nextRetryAt && job.nextRetryAt > now) return false;
    return true;
  }

  _scheduleRetryAlarm(nextRetryAt) {
    const delayMs = Math.max(50, (Number(nextRetryAt) || Date.now()) - Date.now());
    const delayMin = Math.max(0.05, delayMs / 60_000);
    chrome.alarms?.create(RETRY_ALARM_NAME, { delayInMinutes: delayMin });
    return delayMs;
  }

  _kick() {
    if (this.paused || this.runningJobId) return;
    const now = Date.now();
    const idx = this.pendingQueue.findIndex((j) => this._isJobRunnable(j, now));
    if (idx === -1) {
      // Schedule alarm if runnable jobs are waiting in retry_wait
      const waiting = this.pendingQueue.filter(
        (j) =>
          j.status !== 'paused' &&
          !j.needsImageReattach &&
          !(j.billingUncertain && !j.billingRetryConfirmed) &&
          j.nextRetryAt > now
      );
      if (waiting.length > 0) {
        const soonest = Math.min(...waiting.map((j) => j.nextRetryAt));
        const delayMs = this._scheduleRetryAlarm(soonest);
        if (this._retryTimer) clearTimeout(this._retryTimer);
        this._retryTimer = setTimeout(() => {
          this._retryTimer = null;
          this._kick();
        }, Math.min(30_000, delayMs + 25));
      }
      return;
    }

    const [job] = this.pendingQueue.splice(idx, 1);
    this.runningJob = job;
    this.runningJobId = job.jobId;
    this.activeJobs.set(job.jobId, job);

    this._executeJob(job)
      .catch(async (err) => {
        console.error('[ComicLens] Unhandled job error:', err);
        try {
          await this._failJob(job, err?.message || 'Lỗi không xác định khi dịch trang.', 'UNHANDLED_ERROR');
        } catch {
          this._removeActiveJob(job);
        }
      })
      .finally(() => {
        if (this.runningJobId === job.jobId) {
          this.runningJobId = null;
          this.runningJob = null;
        }
        this.activeAbortControllers.delete(job.jobId);
        this._kick();
      });
  }

  async onAlarm(alarmName) {
    await this.ensureRecovered();
    if (alarmName === RETRY_ALARM_NAME) {
      this._kick();
    }
  }

  async _pauseJobAndRequeue(job, { billingUncertain = false, sliceIndex = 0, reason = '' } = {}) {
    const resumeReq = job._resumeRequested;
    const isUncertain = Boolean(billingUncertain || job.billingUncertain);
    const pauseMsg =
      reason ||
      job._pauseReason ||
      (isUncertain
        ? 'Tác vụ đã tạm dừng khi đang gọi API (chưa rõ đã tính phí hay chưa). Bấm Tiếp tục để xác nhận gọi lại.'
        : 'Tác vụ đã tạm dừng.');

    job._abortIntent = null;
    job._pauseReason = '';
    job._resumeRequested = null;
    job._apiCallInFlight = false;

    // If user already called resume() while this job was unwinding its pause abort:
    if (resumeReq && !this.paused && (!isUncertain || resumeReq.confirmBillingUncertain)) {
      job.status = 'queued';
      job.billingUncertain = false;
      job.billingRetryConfirmed = true;
      job.lastError = '';
      this._registerPendingJob(job, { front: true });
      await updateJobFields(job.jobId, {
        status: 'queued',
        billingUncertain: false,
        billingRetryConfirmed: true,
        sliceIndex,
        completedSlices: job.completedSlices,
        lastError: ''
      });
      return;
    }

    job.status = 'paused';
    job.billingUncertain = isUncertain;
    job.billingRetryConfirmed = false;
    job.lastError = pauseMsg;
    this._registerPendingJob(job, { front: true });

    await updateJobFields(job.jobId, {
      status: 'paused',
      billingUncertain: isUncertain,
      billingRetryConfirmed: false,
      sliceIndex,
      completedSlices: job.completedSlices,
      lastError: pauseMsg
    });
    const metrics = await getMetrics();
    this._emitToSubscribers(job, {
      status: 'paused',
      billingUncertain: isUncertain,
      requiresConfirmation: isUncertain,
      metrics,
      error: pauseMsg
    });
  }

  async _finalizeCancelledJob(job) {
    const patch = { status: 'cancelled' };
    if (job._cancelReason) patch.lastError = job._cancelReason;
    await updateJobFields(job.jobId, patch);
    this._removeActiveJob(job);
    this._emitToSubscribers(job, {
      status: 'cancelled',
      ...(job._cancelReason ? { reason: job._cancelReason } : {})
    });
  }

  async _executeJob(job) {
    const settings = await this.syncSettingsToLimiter();
    const currentEpoch = await getDataEpoch();
    const liveConfigVersion = (await getActiveConfigVersion()) ?? (settings.configVersion || 1);
    const effectiveConfigVersion = Math.max(liveConfigVersion, Number(settings.configVersion || 1));

    if (currentEpoch !== job.dataEpoch || effectiveConfigVersion !== job.configVersion) {
      await updateJobFields(job.jobId, { status: 'cancelled' });
      this._removeActiveJob(job);
      this._emitToSubscribers(job, {
        status: 'cancelled',
        reason: currentEpoch !== job.dataEpoch ? 'DATA_EPOCH_CHANGED' : 'CONFIG_VERSION_CHANGED'
      });
      return;
    }

    if (job._abortIntent === 'cancel') {
      await this._finalizeCancelledJob(job);
      return;
    }

    job.status = 'running';
    await updateJobFields(job.jobId, { status: 'running' });
    if (job._abortIntent === 'cancel') {
      await this._finalizeCancelledJob(job);
      return;
    }
    this._emitToSubscribers(job, { status: 'running', progress: 'Đang đọc ảnh...' });

    // Route BEFORE image prep so slice width honors the routed model's maxImageWidth (§2.2)
    const catalog = await this.getCatalog(settings);
    const guestByteCap =
      Number(catalog?.maxImageBytes) > 0
        ? Math.min(Math.floor(Number(catalog.maxImageBytes)), GUEST_MAX_IMAGE_BYTES)
        : GUEST_MAX_IMAGE_BYTES;
    const route = selectModelForChapter({
      catalog,
      settings,
      chapterPin: this.chapterPins.get(job.chapterKey) || null,
      language: routingLanguage(settings),
      healthMap: this.healthMap
    });
    if (job._abortIntent === 'cancel') {
      await this._finalizeCancelledJob(job);
      return;
    }
    if (!route.ok) {
      await this._failJob(job, route.error, route.code);
      return;
    }
    if (route.pin) this.chapterPins.set(job.chapterKey, route.pin);
    const activeProvider = route.providerConfig;

    // 1. Obtain raw image bytes OR handle pre-sliced >4 MiB content transfer
    // Note: keep job.imageBase64 / job.preSliced until terminal state so pause/resume works reliably!
    let prepared;
    if (job.preSliced && Array.isArray(job.preSliced.slices) && job.preSliced.slices.length > 0) {
      const ps = job.preSliced;
      const slices = ps.slices.map((s) => ({
        index: s.index,
        offsetY: s.offsetY,
        sliceHeight: s.sliceHeight,
        scaledWidth: s.scaledWidth,
        scale: s.scale,
        origWidth: ps.origWidth,
        origHeight: ps.origHeight,
        overlapTop: s.overlapTop || 0,
        overlapBottom: s.overlapBottom || 0
      }));
      const preSlicedDescriptors = ps.slices.map((s, idx) => ({
        index: s.index ?? idx,
        offsetY: s.offsetY,
        sliceHeight: s.sliceHeight,
        scaledWidth: s.scaledWidth,
        scale: s.scale || 1,
        origWidth: ps.origWidth,
        origHeight: ps.origHeight,
        overlapTop: s.overlapTop || 0,
        overlapBottom: s.overlapBottom || 0,
        base64: s.imageBase64 || s.base64 || '',
        rgba: s.rgba || null,
        rgbaWidth: s.rgbaWidth || 0,
        rgbaHeight: s.rgbaHeight || 0
      }));
      prepared = {
        ok: true,
        imageHash: ps.imageHash,
        origWidth: ps.origWidth,
        origHeight: ps.origHeight,
        plan: { isLongStrip: slices.length > 1, slices },
        encodeSlice: async (slice) => {
          const b64 = ps.slices[slice.index]?.imageBase64 || ps.slices[slice.index]?.base64 || '';
          return { base64: b64, byteLength: Math.floor((b64.length * 3) / 4) };
        },
        prepareDetectorSlice: async (slice, opts = {}) => {
          const b64 = ps.slices[slice.index]?.imageBase64 || ps.slices[slice.index]?.base64 || '';
          const transform = createDetectorSliceTransform({
            imageHash: ps.imageHash,
            slice,
            captureRegion: opts.captureRegion || null
          });
          return { base64: b64, byteLength: Math.floor((b64.length * 3) / 4), transform };
        },
        encodeCropRegion: async (origBoxPx) => {
          if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return null;
          const [y1, x1, y2, x2] = origBoxPx;
          const midY = (y1 + y2) / 2;
          const owner = preSlicedDescriptors.find((d) => {
            const top = d.offsetY / (d.scale || 1);
            const bot = (d.offsetY + d.sliceHeight) / (d.scale || 1);
            return midY >= top && midY <= bot && d.base64;
          });
          if (!owner?.base64) return null;
          let bm;
          try {
            bm = await createImageBitmap(new Blob([base64ToUint8Array(owner.base64)], { type: 'image/jpeg' }));
            const scale = owner.scale || 1;
            const sTop = owner.offsetY / scale;
            const sx = Math.max(0, Math.round(x1 * scale));
            const sy = Math.max(0, Math.round((y1 - sTop) * scale));
            const sw = Math.max(16, Math.min(bm.width - sx, Math.round((x2 - x1) * scale)));
            const sh = Math.max(16, Math.min(bm.height - sy, Math.round((y2 - y1) * scale)));
            const canvas = new OffscreenCanvas(sw, sh);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(bm, sx, sy, sw, sh, 0, 0, sw, sh);
            const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: settings.jpegQuality || 0.82 });
            const bytes = new Uint8Array(await blob.arrayBuffer());
            return { base64: uint8ArrayToBase64(bytes), cropW: sw, cropH: sh, origBoxPx: [y1, x1, y2, x2] };
          } catch {
            return null;
          } finally {
            try {
              bm?.close();
            } catch {
              // ignore
            }
          }
        },
        sampleRegionRgba: (origBoxPx, padPx = 16) =>
          samplePreSlicedRegionRgba({
            origBoxPx,
            padPx,
            preSlicedDescriptors,
            origWidth: ps.origWidth,
            origHeight: ps.origHeight
          }),
        sampleBubblesBackground: async (bubbles, opts = {}) =>
          samplePreSlicedBubblesBackground({
            bubbles,
            preSlicedDescriptors,
            origWidth: ps.origWidth,
            origHeight: ps.origHeight,
            enableEnhancedMask: opts.enableEnhancedMask !== false
          }),
        dispose: () => {}
      };
    } else {
      let imageBytes;
      let mimeType = job.mimeType || 'image/jpeg';

      if (job.imageBase64) {
        const sizeCheck = validateIncomingBase64Size(job.imageBase64);
        if (!sizeCheck.ok) {
          await this._failJob(job, sizeCheck.message, 'MESSAGE_TOO_LARGE');
          return;
        }
        imageBytes = base64ToUint8Array(job.imageBase64);
      } else if (job.imageUrl) {
        const fetchCtrl = new AbortController();
        this.activeAbortControllers.set(job.jobId, fetchCtrl);
        const fetched = await fetchAuthorizedImageBytes(job.imageUrl, { signal: fetchCtrl.signal });
        if (this.activeAbortControllers.get(job.jobId) === fetchCtrl) {
          this.activeAbortControllers.delete(job.jobId);
        }
        if (!fetched.ok) {
          if (fetched.aborted || job._abortIntent === 'pause' || job._abortIntent === 'cancel') {
            if (job._abortIntent === 'cancel') {
              await this._finalizeCancelledJob(job);
              return;
            }
            if (job._abortIntent === 'pause' || fetched.cause?.message === 'JOB_PAUSED') {
              await this._pauseJobAndRequeue(job, {
                billingUncertain: false,
                sliceIndex: job.sliceIndex || 0
              });
              return;
            }
            await this._finalizeCancelledJob(job);
            return;
          }
          await this._failJob(job, fetched.message, fetched.code, {
            origin: fetched.origin,
            originPattern: fetched.originPattern
          });
          return;
        }
        imageBytes = fetched.bytes;
        mimeType = fetched.mimeType || 'image/jpeg';
      } else {
        job.needsImageReattach = true;
        await this._pauseJobAndRequeue(job, {
          billingUncertain: false,
          sliceIndex: job.sliceIndex || 0,
          reason: 'Thiếu dữ liệu nguồn ảnh. Mở lại trang truyện để khôi phục.'
        });
        await updateJobFields(job.jobId, { needsImageReattach: true });
        return;
      }

      if (job._abortIntent === 'cancel') {
        await this._finalizeCancelledJob(job);
        return;
      }

      // 2. Prepare image (decode, check 32M px limit, hash, plan Webtoon slices)
      prepared = await prepareImageForTranslation({
        imageBytes,
        mimeType,
        maxWidth: Math.min(
          settings.maxImageWidth || 1280,
          route.maxImageWidth || Infinity,
          route.lane === 'guest_free' ? GUEST_MAX_WIDTH : Infinity
        ),
        jpegQuality: settings.jpegQuality || 0.82
      });
      if (!prepared.ok) {
        if (job._abortIntent === 'cancel') {
          await this._finalizeCancelledJob(job);
          return;
        }
        await this._failJob(job, prepared.message, prepared.code);
        return;
      }
    }

    try {
      if (job._abortIntent === 'cancel') {
        await this._finalizeCancelledJob(job);
        return;
      }
      // Verify hash when resuming a recovered job whose image was re-attached/refetched
      if (job.expectedImageHash && prepared.imageHash !== job.expectedImageHash) {
        await this._failJob(
          job,
          'Ảnh trên trang đã thay đổi so với tác vụ đang khôi phục (hash không khớp).',
          'IMAGE_HASH_MISMATCH'
        );
        return;
      }

      const slices = prepared.plan.slices;
      const totalSlices = slices.length;

      // Discard persisted completedSlices if slice geometry changed
      if (job.totalSlices && job.totalSlices !== totalSlices) {
        job.completedSlices = {};
      }
      job.imageHash = prepared.imageHash;
      job.origWidth = prepared.origWidth;
      job.origHeight = prepared.origHeight;
      job.totalSlices = totalSlices;
      job.slicePlan = slices;

      await updateJobFields(job.jobId, {
        imageHash: prepared.imageHash,
        origWidth: prepared.origWidth,
        origHeight: prepared.origHeight,
        totalSlices,
        slicePlan: slices
      });

      // 3. Resolve Series Memory, 4-layer Timeline State & Pre-Page Context
      const flags = resolvePipelineFlags(settings);
      const seriesMemory =
        (await getSeriesMemory(job.seriesId)) || createEmptySeriesMemory(job.seriesId);
      const expectedGlossaryVersion = seriesMemory.glossaryVersion || 1;
      const expectedTimelineVersion = seriesMemory.timelineVersion || 1;
      const chapterState =
        (await getChapterProgress(job.seriesId, job.chapterId)) ||
        createEmptyChapterState(job.seriesId, job.chapterId, job.chapterNumber);
      const chapterOrder = Number.isFinite(Number(job.chapterNumber))
        ? Number(job.chapterNumber)
        : Number.isFinite(Number(chapterState.chapterNumber))
          ? Number(chapterState.chapterNumber)
          : 0;
      const timelinePoint = {
        seriesId: job.seriesId,
        chapterOrder,
        pageIndex: job.pageIndex
      };

      const allRelationEvents = flags.enableTimelineMemory
        ? await listRelationEventsForSeries(job.seriesId)
        : [];
      // BUG-02: strictly resolve PRE-PAGE state (bubbleOrder = 0) so same-page future events never leak!
      const effectiveSeriesMemory = flags.enableTimelineMemory
        ? resolvePrePageTimelineState({
            seriesMemory,
            events: allRelationEvents,
            chapterOrder,
            pageIndex: job.pageIndex
          })
        : seriesMemory;

      let prevChapterState = null;
      if (job.pageIndex === 0 && Number.isFinite(chapterState.chapterNumber)) {
        const allCh = await listChaptersForSeries(job.seriesId);
        prevChapterState =
          allCh.find((c) => c.chapterNumber === chapterState.chapterNumber - 1) || null;
      }

      const preContext = resolvePrePageContext({
        chapterState,
        pageIndex: job.pageIndex,
        prevChapterState
      });
      const preContextHash = await hashPrePageContext(preContext, effectiveSeriesMemory);

      const direction =
        job.direction === 'auto'
          ? prepared.plan.isLongStrip
            ? 'ltr'
            : 'rtl'
          : job.direction;

      const cacheKeyParams = {
        imageHash: prepared.imageHash,
        seriesId: job.seriesId,
        chapterId: job.chapterId,
        pageIndex: job.pageIndex,
        direction,
        stylePreset: job.stylePreset,
        glossaryVersion: expectedGlossaryVersion,
        contextHash: preContextHash,
        promptVersion: PROMPT_VERSION,
        pipelineVersion: PIPELINE_VERSION,
        provider: activeProvider.provider,
        model: activeProvider.model,
        quality: job.quality
      };
      const cacheKey = await buildCacheKey(cacheKeyParams);

      const slicePlanHash = await sha256Hex(
        JSON.stringify(slices.map((s) => [s.index, s.offsetY, s.sliceHeight, s.scaledWidth, s.scale]))
      );
      const geometryKey = await buildGeometryCacheKey({
        imageHash: prepared.imageHash,
        slicePlanHash,
        detectorVersion: GEOMETRY_DETECTOR_VERSION,
        refinerVersion: GEOMETRY_REFINER_VERSION
      });

      // 4. Cache lookup BEFORE rate-limiter / budget check!
      // Cache hits MUST NEVER be blocked by or consume chapter/RPM/RPD API request budget.
      if (!job.forceRetranslate && !job.isPartialCapture) {
        const cached = await getCachedTranslation(cacheKey);
        if (cached) {
          if (job._abortIntent === 'cancel') {
            await this._finalizeCancelledJob(job);
            return;
          }
          const restoredPost = buildPostPageSnapshot(preContext, {
            bubbles: cached.bubbles,
            memoryUpdate: cached.memoryUpdate,
            isPartialCapture: false
          });
          // BUG-16: re-validate cached relation events against current Glossary/locks and restore any missing/invalidated ones
          let eventsToRestore = [];
          if (flags.enableTimelineMemory) {
            const revalidatedCache = revalidateMergedPage({
              bubbles: cached.bubbles || [],
              memoryUpdate: cached.memoryUpdate || null,
              seriesMemory: effectiveSeriesMemory,
              timelinePoint,
              isRepair: false
            });
            const lockedPairs = new Set(
              (seriesMemory?.relationships || [])
                .filter((r) => r?.locked && r.speakerId && r.listenerId)
                .map((r) => `${r.speakerId}->${r.listenerId}`)
            );
            const hasViolation = (revalidatedCache.bubbles || []).some(
              (b) => b && (Boolean(b.lockedViolation) || b.needsReview === true)
            );
            let candidateEvents = revalidatedCache.relationshipPolicy?.verifiedEvents || [];
            if (
              candidateEvents.length === 0 &&
              !hasViolation &&
              Array.isArray(cached.verifiedRelationEvents) &&
              cached.verifiedRelationEvents.length > 0
            ) {
              candidateEvents = cached.verifiedRelationEvents
                .filter((ev) => ev?.speakerId && ev?.listenerId && !lockedPairs.has(`${ev.speakerId}->${ev.listenerId}`))
                .map((ev) =>
                  createRelationEvent({
                    seriesId: job.seriesId,
                    chapterOrder,
                    pageIndex: job.pageIndex,
                    bubbleOrder: ev.bubbleOrder || 1,
                    speakerId: ev.speakerId,
                    listenerId: ev.listenerId,
                    self: ev.self,
                    other: ev.other,
                    relationship: ev.relationship || '',
                    evidence: ev.evidence || null,
                    status: 'verified',
                    effective: true
                  })
                );
            }
            const activePagePairs = new Set(
              allRelationEvents
                .filter(
                  (ev) =>
                    ev &&
                    ev.status === 'verified' &&
                    ev.effective !== false &&
                    ev.chapterOrder === chapterOrder &&
                    ev.pageIndex === job.pageIndex
                )
                .map((ev) => `${ev.speakerId}->${ev.listenerId}`)
            );
            eventsToRestore = candidateEvents.filter(
              (ev) =>
                ev &&
                ev.speakerId &&
                ev.listenerId &&
                !lockedPairs.has(`${ev.speakerId}->${ev.listenerId}`) &&
                !activePagePairs.has(`${ev.speakerId}->${ev.listenerId}`)
            );
          }

          const postSeriesForHash = flags.enableTimelineMemory
            ? resolvePostPageTimelineState({
                seriesMemory,
                events: eventsToRestore.length > 0 ? [...allRelationEvents, ...eventsToRestore] : allRelationEvents,
                chapterOrder,
                pageIndex: job.pageIndex
              })
            : seriesMemory;
          const postHash = await hashPrePageContext(restoredPost, postSeriesForHash);
          const nextChapter = commitPageSnapshotToChapter(chapterState, {
            pageIndex: job.pageIndex,
            preContextHash,
            postContextHash: postHash,
            postSnapshot: restoredPost
          });

          const cacheCommit = await commitTranslationCompletion({
            jobId: job.jobId,
            expectedDataEpoch: job.dataEpoch,
            expectedConfigVersion: job.configVersion,
            expectedGlossaryVersion,
            expectedTimelineVersion,
            seriesId: job.seriesId,
            cacheEntry: null,
            seriesMemory: null,
            chapterState: nextChapter,
            relationEvents: eventsToRestore,
            restoreFromCache: eventsToRestore.length > 0,
            isPartialCapture: false
          });

          this._removeActiveJob(job);
          if (!cacheCommit.committed) {
            this._emitToSubscribers(job, { status: 'cancelled', reason: cacheCommit.reason });
            return;
          }

          const metrics = await recordMetricsDelta({ cacheHits: 1 });
          this._emitToSubscribers(job, {
            status: 'done',
            pageStatus: 'DONE',
            fromCache: true,
            missingContext: preContext.missingContext,
            metrics,
            result: cached
          });
          return;
        }
      }

      // Check if paused/cancelled before hitting network
      if (job._abortIntent === 'cancel') {
        await this._finalizeCancelledJob(job);
        return;
      }
      if (this.paused || job._abortIntent === 'pause') {
        await this._pauseJobAndRequeue(job, { billingUncertain: false, sliceIndex: 0 });
        return;
      }

      // Check rate limiter allowance ONLY when cache missed and an AI network call is needed
      const hasUncachedSlice = slices.some((_, idx) => !job.completedSlices?.[idx]);
      if (hasUncachedSlice) {
        const allowance = this.limiter.checkAllowance({ chapterKey: job.chapterKey });
        if (!allowance.allowed) {
          if (allowance.pauseQueue) {
            this.pause(allowance.message || 'Đã chạm giới hạn quota/ngân sách.');
            await this._pauseJobAndRequeue(job, {
              billingUncertain: false,
              sliceIndex: job.sliceIndex || 0,
              reason: allowance.message
            });
            return;
          }
          job.status = 'retry_wait';
          job.nextRetryAt = Date.now() + allowance.waitMs;
          this._registerPendingJob(job);
          await updateJobFields(job.jobId, {
            status: 'retry_wait',
            nextRetryAt: job.nextRetryAt
          });
          this._emitToSubscribers(job, {
            status: 'retry_wait',
            message: `Chờ giới hạn tần suất (${Math.ceil(allowance.waitMs / 1000)}s)...`
          });
          return;
        }
      }

      // 5. Translate slices sequentially with temporary intra-page context, parallel Hybrid OCR & persisted progress
      const sliceResults = [];
      let intraPageContext = structuredClone(preContext);
      let combinedMemoryUpdate = { scene_summary: '', characters: [], relationships: [] };
      const providersUsed = new Set();
      const cacheModelsUsed = new Set();
      let actualProviderUsed = activeProvider.provider;
      let actualModelUsed = activeProvider.model;
      let actualCacheModelUsed = activeProvider.model;
      const failedSlices = [];
      const sliceRetryCandidates = [];

      // Check Geometry Cache separately from Translation Cache before launching local detector
      const cachedGeometry =
        flags.enableLocalDetector && !job.isPartialCapture
          ? await getGeometryCache(geometryKey)
          : null;
      const useCachedGeometry = Boolean(cachedGeometry && Array.isArray(cachedGeometry.regions));
      const perSliceRegions = new Array(totalSlices).fill(null).map(() => []);
      let detectorRanSuccessfully = false;

      const recordProviderUsage = (providerName, servedModel, cacheModel) => {
        if (providerName) {
          actualProviderUsed = providerName;
          providersUsed.add(providerName);
        }
        if (servedModel) {
          actualModelUsed = servedModel;
        }
        const keyModel = cacheModel || servedModel;
        if (keyModel) {
          actualCacheModelUsed = keyModel;
          cacheModelsUsed.add(keyModel);
        }
      };

      const accumulateSliceOutcome = (parsedSlice, sliceIdx, sliceMeta, providerName, servedModel, cacheModel) => {
        recordProviderUsage(providerName, servedModel, cacheModel);
        sliceResults.push(parsedSlice);

        if (Array.isArray(parsedSlice.retryCandidates) && parsedSlice.retryCandidates.length > 0) {
          for (const cand of parsedSlice.retryCandidates) {
            if (!cand?.box) continue;
            const pageNorm = mapBoxToPageNormalized(cand.box, sliceMeta);
            const origBoxPx = fullNormBoxToOrigPx(pageNorm, prepared.origWidth, prepared.origHeight);
            const targetBubble =
              Number.isInteger(cand.index) && cand.index >= 0 ? parsedSlice.bubbles?.[cand.index] : null;
            const mappedTemplate = cand.template
              ? {
                  ...cand.template,
                  text_box: cand.template.text_box
                    ? mapBoxToPageNormalized(cand.template.text_box, sliceMeta)
                    : pageNorm,
                  bubble_box: cand.template.bubble_box
                    ? mapBoxToPageNormalized(cand.template.bubble_box, sliceMeta)
                    : null
                }
              : null;
            sliceRetryCandidates.push({
              kind: cand.reason || 'LOW_CONFIDENCE',
              ownerSlice: sliceIdx,
              regionId: `retry_s${sliceIdx}_${sliceRetryCandidates.length}`,
              origBoxPx,
              pageNorm,
              targetTextBoxNorm: targetBubble?.text_box
                ? mapBoxToPageNormalized(targetBubble.text_box, sliceMeta)
                : pageNorm,
              template: mappedTemplate,
              priorityScore: cand.reason === 'EMPTY_TRANSLATION' ? 3 : 2
            });
          }
        }

        // Update temporary intra-page context for next slice (already sanitized by relationship-policy)
        intraPageContext = buildPostPageSnapshot(intraPageContext, {
          bubbles: parsedSlice.bubbles,
          memoryUpdate: parsedSlice.memoryUpdate,
          isPartialCapture: false,
          sceneOverrides: parsedSlice.relationshipPolicy?.sceneOnly || null
        });

        if (parsedSlice.memoryUpdate) {
          const mu = parsedSlice.memoryUpdate;
          if (mu.scene_summary) {
            combinedMemoryUpdate.scene_summary = combinedMemoryUpdate.scene_summary
              ? `${combinedMemoryUpdate.scene_summary} ${mu.scene_summary}`
              : mu.scene_summary;
          }
          combinedMemoryUpdate.characters.push(...(mu.characters || []));
          combinedMemoryUpdate.relationships.push(...(mu.relationships || []));
        }
      };

      const runDetectorForSlice = async (slice, sliceIdx, fallbackBase64) => {
        if (!flags.enableLocalDetector || useCachedGeometry || !this.detectorClient?.detectSlice) {
          return;
        }
        try {
          if (typeof this.detectorClient.init === 'function') {
            const initRes = await this.detectorClient.init();
            if (!initRes?.ok) return;
          }
          const detPrepared =
            typeof prepared.prepareDetectorSlice === 'function'
              ? await prepared.prepareDetectorSlice(slice, { captureRegion: job.captureRegion || null })
              : {
                  base64: fallbackBase64,
                  transform: createDetectorSliceTransform({
                    imageHash: prepared.imageHash,
                    slice,
                    captureRegion: job.captureRegion || null
                  })
                };
          if (!detPrepared?.base64 || !detPrepared?.transform) return;
          const detRes = await this.detectorClient.detectSlice({
            jobId: job.jobId,
            documentId: job.documentId || '',
            imageVersion: prepared.imageHash,
            sliceId: detPrepared.transform.sliceId,
            jpegBase64: detPrepared.base64
          });
          if (detRes?.ok && Array.isArray(detRes.detections)) {
            detectorRanSuccessfully = true;
            const effectiveTransform =
              detRes.dims && detRes.dims.scaledWidth > 0 && detRes.dims.scaledHeight > 0
                ? createSliceTransform({
                    ...detPrepared.transform,
                    scaledWidth: detRes.dims.scaledWidth,
                    scaledHeight: detRes.dims.scaledHeight,
                    padLeft: detRes.dims.padLeft ?? 0,
                    padTop: detRes.dims.padTop ?? 0,
                    padRight: detRes.dims.padRight ?? 0,
                    padBottom: detRes.dims.padBottom ?? 0
                  })
                : detPrepared.transform;
            const mappedLines = mapDetectionsToOrigPx(detRes.detections, effectiveTransform);
            const grouped = groupLinesIntoTextRegions(mappedLines, {
              sliceId: detPrepared.transform.sliceId,
              sliceIndex: sliceIdx,
              origWidth: prepared.origWidth,
              origHeight: prepared.origHeight
            });
            perSliceRegions[sliceIdx] = grouped.regions;
          }
        } catch {
          // Graceful degradation: Vision + box-refiner continues uninterrupted
        }
      };

      let sliceProvider = activeProvider; // follows a successful fallback for the rest of the page
      let lastGatewayQuota = null;
      for (let i = 0; i < totalSlices; i++) {
        const slice = slices[i];
        // Reuse already validated slice from persisted Webtoon progress without re-calling AI!
        const persistedSlice = job.completedSlices?.[i];
        if (persistedSlice?.parsed) {
          this._emitToSubscribers(job, {
            status: 'running',
            progress: `Khôi phục lát ${i + 1}/${totalSlices} đã dịch...`,
            sliceIndex: i,
            totalSlices
          });
          accumulateSliceOutcome(
            persistedSlice.parsed,
            i,
            slice,
            persistedSlice.provider || activeProvider.provider,
            persistedSlice.model || activeProvider.model,
            persistedSlice.cacheModel || persistedSlice.model || activeProvider.model
          );
          continue;
        }

        if (job._abortIntent === 'cancel') {
          await this._finalizeCancelledJob(job);
          return;
        }
        if (this.paused || job._abortIntent === 'pause') {
          await this._pauseJobAndRequeue(job, { billingUncertain: false, sliceIndex: i });
          return;
        }

        job.sliceIndex = i;
        await updateJobFields(job.jobId, { sliceIndex: i });
        this._emitToSubscribers(job, {
          status: 'running',
          progress: totalSlices > 1 ? `Đang dịch lát ${i + 1}/${totalSlices}...` : 'Đang dịch bằng AI...',
          sliceIndex: i,
          totalSlices
        });

        const { base64 } = await prepared.encodeSlice(slice);

        // Run local PP-OCRv5 detector IN PARALLEL with primary Vision AI call when enabled
        const detectPromise = runDetectorForSlice(slice, i, base64);
        const callRes = await this._callWithRetryAndBudget({
          job,
          settings,
          providerConfig: sliceProvider,
          base64,
          direction,
          seriesMemory: effectiveSeriesMemory,
          chapterContext: intraPageContext,
          sliceInfo: { index: i, totalSlices },
          quality: job.quality,
          maxGuestImageBytes: guestByteCap,
          timelinePoint
        });
        await detectPromise;

        if (!callRes.ok) {
          if (callRes.paused) {
            await this._pauseJobAndRequeue(job, {
              billingUncertain: Boolean(callRes.billingUncertain),
              sliceIndex: i,
              reason: callRes.error || ''
            });
            return;
          }
          if (callRes.aborted) {
            await this._finalizeCancelledJob(job);
            return;
          }
          if (callRes.requeued) {
            return;
          }
          job.attempts = 0;
          failedSlices.push({ index: i, error: callRes.error });
          sliceResults.push({ bubbles: [] });
          continue;
        }

        // Persist validated slice result immediately so pause/restart never loses it!
        if (callRes.providerConfig) sliceProvider = callRes.providerConfig;
        if (callRes.quota) lastGatewayQuota = callRes.quota;
        job.attempts = 0;
        job.completedSlices[i] = {
          parsed: callRes.parsed,
          provider: callRes.provider,
          model: callRes.model,
          cacheModel: callRes.cacheModel || callRes.model
        };
        job.sliceIndex = i + 1;
        await updateJobFields(job.jobId, {
          sliceIndex: i + 1,
          attempts: 0,
          completedSlices: job.completedSlices
        });

        if (job._abortIntent === 'cancel') {
          await this._finalizeCancelledJob(job);
          return;
        }

        accumulateSliceOutcome(
          callRes.parsed,
          i,
          slice,
          callRes.provider,
          callRes.model,
          callRes.cacheModel || callRes.model
        );
      }

      // If ALL slices failed, fail job without mutating memory!
      if (failedSlices.length === totalSlices) {
        await this._failJob(job, failedSlices[0]?.error || 'Dịch trang thất bại.', 'ALL_SLICES_FAILED');
        return;
      }

      // 6. Merge slices, deduplicate overlap band, and reconcile with Hybrid OCR TextRegions
      let merged = mergeSliceBubbles(sliceResults, slices, { direction });

      if (job._abortIntent === 'cancel') {
        await this._finalizeCancelledJob(job);
        return;
      }

      let geometryCacheEntry = null;
      let detectorMissingCandidates = [];
      if (flags.enableLocalDetector) {
        const pageRegions = useCachedGeometry
          ? cachedGeometry.regions
          : deduplicateOverlapRegions(perSliceRegions, slices);
        if (!useCachedGeometry && (detectorRanSuccessfully || pageRegions.length > 0)) {
          geometryCacheEntry = {
            geometryKey,
            seriesId: job.seriesId,
            imageHash: prepared.imageHash,
            slicePlanHash,
            detectorVersion: GEOMETRY_DETECTOR_VERSION,
            refinerVersion: GEOMETRY_REFINER_VERSION,
            regions: pageRegions
          };
          // Persist geometry cache independently of translation cache (survives translation cache clear/retranslate)
          if (!job.isPartialCapture) {
            await putGeometryCache(geometryCacheEntry).catch(() => {});
          }
        }
        if (pageRegions.length > 0) {
          const reconciled = reconcileVisionWithRegions({
            visionBubbles: merged.bubbles,
            regions: pageRegions,
            origWidth: prepared.origWidth,
            origHeight: prepared.origHeight
          });
          merged.bubbles = reconciled.bubbles;
          // BUG-09 & BUG-13: filter out repetitive background hatching/stripes/screentone (including preSliced strips!) BEFORE triggering repair
          const filteredMissing = [];
          for (const reg of reconciled.missingCandidates) {
            if (typeof prepared.sampleRegionRgba !== 'function') {
              filteredMissing.push(reg);
              continue;
            }
            try {
              const crop = await prepared.sampleRegionRgba(reg.box, 16);
              if (!crop) {
                filteredMissing.push(reg);
                continue;
              }
              const check = isLikelyBackgroundTexture({
                rgba: crop.rgba,
                imgWidth: crop.width,
                imgHeight: crop.height,
                boxPx: crop.localBoxPx
              });
              if (!check.isTexture) {
                filteredMissing.push(reg);
              }
            } catch {
              filteredMissing.push(reg);
            }
          }
          detectorMissingCandidates = filteredMissing.map((reg) => ({
            kind: 'MISSING_REGION',
            ownerSlice: reg.ownerSlice ?? 0,
            regionId: reg.regionId,
            origBoxPx: reg.box,
            detectorScore: reg.detectorScore ?? 0.8,
            priorityScore: 2.5 + (reg.detectorScore ?? 0) * 0.5
          }));
        }
      }

      // 6b. Unified Budgeted Auto Missing-Text Recovery (<= 1 request per standalone page or ownerSlice)
      // Single-pass `fast` mode keeps 0 repair calls; rollback flag disables cleanly.
      let unresolvedMissingText = false;
      let unresolvedRegionIds = [];
      let lastRepairState = null;
      if (flags.enableMissingTextRecovery && job.quality !== 'fast') {
        const seamCandidates = (merged.seamRetryRegions || []).map((region, idx) => ({
          kind: 'SEAM_RETRY',
          ownerSlice: 0,
          regionId: `seam_${idx}`,
          origBoxPx: [region.origY1, 0, region.origY2, prepared.origWidth],
          seamRegion: region,
          priorityScore: 1.5
        }));
        const allRecoveryCandidates = [
          ...detectorMissingCandidates,
          ...sliceRetryCandidates,
          ...seamCandidates
        ];
        // BUG-06: also check persisted repair_states for this job (e.g. SW restarted after primary slices + repair)
        const priorRepairStates = (await listRepairStatesForJob(job.jobId).catch(() => [])).filter(
          (st) => st && st.imageHash === prepared.imageHash
        );
        if (allRecoveryCandidates.length > 0 || priorRepairStates.length > 0) {
          const recoveryRes = await this._runBudgetedMissingTextRecovery({
            job,
            settings,
            providerConfig: sliceProvider,
            prepared,
            mergedBubbles: merged.bubbles,
            candidates: allRecoveryCandidates,
            priorRepairStates,
            direction,
            seriesMemory: effectiveSeriesMemory,
            chapterContext: intraPageContext,
            slicePlanHash,
            maxGuestImageBytes: guestByteCap,
            recordProviderUsage
          });
          merged.bubbles = recoveryRes.bubbles;
          unresolvedMissingText = recoveryRes.hasUnresolved;
          unresolvedRegionIds = recoveryRes.unresolvedRegionIds || [];
          lastRepairState = recoveryRes.lastRepairState;
        }
      }

      // 6c. Post-merge re-validation of character IDs, lock violations & relationship policy
      // Ensures 0 ungrounded A->B leaks and preserves lockedViolation flags before DB/cache commit!
      const revalidated = revalidateMergedPage({
        bubbles: merged.bubbles,
        memoryUpdate: combinedMemoryUpdate,
        seriesMemory: effectiveSeriesMemory,
        timelinePoint,
        isRepair: false
      });
      merged.bubbles = revalidated.bubbles;
      combinedMemoryUpdate = revalidated.memoryUpdate;
      const verifiedRelationEvents = revalidated.relationshipPolicy?.verifiedEvents || [];

      // 7. Sample clean background colors & refine boxes for Smart Mask (Mode 2)
      const styledBubbles = await prepared.sampleBubblesBackground(merged.bubbles, {
        enableEnhancedMask: flags.enableEnhancedMask
      });

      // Recompute cacheKey using the ACTUAL provider & configured model used
      // (prevents fallback provider cache pollution AND keeps OpenRouter `:free` lookup keys deterministic!)
      const finalProviderForKey =
        providersUsed.size > 1 ? [...providersUsed].sort().join('+') : actualProviderUsed;
      const finalModelForKey =
        cacheModelsUsed.size > 1 ? [...cacheModelsUsed].sort().join('+') : actualCacheModelUsed;

      const finalCacheKey =
        finalProviderForKey === activeProvider.provider && finalModelForKey === activeProvider.model
          ? cacheKey
          : await buildCacheKey({
              ...cacheKeyParams,
              provider: finalProviderForKey,
              model: finalModelForKey
            });

      const lockedViolationCount = styledBubbles.filter(
        (b) => b && (Boolean(b.lockedViolation) || b.needsReview === true)
      ).length;
      const hasLockedViolations = lockedViolationCount > 0;
      const pageStatus = hasLockedViolations
        ? 'NEEDS_REVIEW'
        : failedSlices.length > 0 || unresolvedMissingText
          ? 'PARTIAL'
          : 'DONE';

      const finalResult = {
        cacheKey: finalCacheKey,
        imageHash: prepared.imageHash,
        seriesId: job.seriesId,
        chapterId: job.chapterId,
        pageIndex: job.pageIndex,
        direction,
        stylePreset: job.stylePreset,
        provider: actualProviderUsed,
        model: actualModelUsed,
        quality: job.quality,
        origWidth: prepared.origWidth,
        origHeight: prepared.origHeight,
        totalSlices,
        failedSlices,
        isPartialCapture: job.isPartialCapture,
        captureRegion: job.captureRegion || null,
        missingContext: preContext.missingContext,
        pageStatus,
        unresolvedMissingText,
        unresolvedRegionIds,
        hasLockedViolations,
        lockedViolationCount,
        bubbles: styledBubbles,
        memoryUpdate: combinedMemoryUpdate,
        verifiedRelationEvents: verifiedRelationEvents.map((ev) => ({
          speakerId: ev.speakerId,
          listenerId: ev.listenerId,
          self: ev.self,
          other: ev.other,
          relationship: ev.relationship || '',
          bubbleOrder: ev.bubbleOrder || 1,
          evidence: ev.evidence || null
        })),
        preContextHash,
        createdAt: Date.now()
      };

      // Re-check live settings configVersion and cancel intent before commit
      if (job._abortIntent === 'cancel') {
        await this._finalizeCancelledJob(job);
        return;
      }
      const latestSettings = await this.getSettings();
      const latestCfgVer = Number(latestSettings.configVersion || 1);
      if (latestCfgVer !== job.configVersion) {
        await setActiveConfigVersion(latestCfgVer);
        await updateJobFields(job.jobId, { status: 'cancelled', lastError: 'CONFIG_VERSION_CHANGED' });
        this._removeActiveJob(job);
        this._emitToSubscribers(job, { status: 'cancelled', reason: 'CONFIG_VERSION_CHANGED' });
        return;
      }

      // 8. Commit cache + memory + timeline events + chapter snapshot atomically
      // BUG-03 & BUG-04: ONLY complete, verified pages commit to translationCache, chapterProgress, and long-term memory!
      const isCompletePage =
        !job.isPartialCapture &&
        failedSlices.length === 0 &&
        !unresolvedMissingText &&
        !hasLockedViolations;
      let nextChapter = null;
      let invalidateDownstreamFrom = null;
      let replacePageAt = null;

      // When rewinding to an earlier chapter (e.g. Ch 5 after Ch 80), never overwrite newer pairs on seriesMemory
      let seriesUpdateForCommit = combinedMemoryUpdate;
      if (flags.enableTimelineMemory && allRelationEvents.length > 0 && combinedMemoryUpdate.relationships?.length > 0) {
        const filteredRels = combinedMemoryUpdate.relationships.filter((rel) => {
          const hasNewer = allRelationEvents.some(
            (ev) =>
              ev.status === 'verified' &&
              ev.effective !== false &&
              ev.speakerId === rel.speakerId &&
              ev.listenerId === rel.listenerId &&
              compareTimelinePoints(ev, timelinePoint) > 0
          );
          return !hasNewer;
        });
        seriesUpdateForCommit = {
          ...combinedMemoryUpdate,
          relationships: filteredRels
        };
      }

      if (isCompletePage) {
        const previewSeries = mergeSeriesMemory(effectiveSeriesMemory, seriesUpdateForCommit, timelinePoint);
        const postSnap = buildPostPageSnapshot(preContext, {
          bubbles: styledBubbles,
          memoryUpdate: combinedMemoryUpdate,
          isPartialCapture: false,
          sceneOverrides: revalidated.relationshipPolicy?.sceneOnly || null
        });
        const postHash = await hashPrePageContext(postSnap, previewSeries);
        finalResult.postContextHash = postHash;
        const prevPageSnap = chapterState?.snapshotsByPage?.[job.pageIndex];
        const postContextChanged = Boolean(
          prevPageSnap?.postContextHash && prevPageSnap.postContextHash !== postHash
        );
        const priorCurrentPageEvents = allRelationEvents.filter(
          (ev) =>
            ev &&
            ev.status === 'verified' &&
            ev.effective !== false &&
            ev.chapterOrder === chapterOrder &&
            ev.pageIndex === job.pageIndex
        );
        const relDiff = diffPageRelationEvents(priorCurrentPageEvents, verifiedRelationEvents);
        nextChapter = commitPageSnapshotToChapter(chapterState, {
          pageIndex: job.pageIndex,
          preContextHash,
          postContextHash: postHash,
          postSnapshot: postSnap
        });
        // BUG-11, BUG-15, BUG-21 & BUG-05:
        // - Replace current page events when either end-of-page relations OR intra-page bubbleOrder shifted (BUG-21).
        // - Only invalidate downstream pages when end-of-page relations or postContext actually changed (BUG-15).
        if (flags.enableTimelineMemory && job.forceRetranslate) {
          if (relDiff.pageEventsChanged) {
            replacePageAt = { chapterOrder, pageIndex: job.pageIndex };
          }
          if (relDiff.relationsChanged || postContextChanged) {
            invalidateDownstreamFrom = {
              fromPoint: {
                chapterOrder,
                pageIndex: job.pageIndex,
                bubbleOrder: Number.MAX_SAFE_INTEGER
              },
              inclusive: false,
              invalidateEvents: relDiff.relationsChanged,
              onlyPairKeys: relDiff.changedPairKeys,
              invalidateSnapshots: true
            };
          }
        }
      }

      const commit = await commitTranslationCompletion({
        jobId: job.jobId,
        expectedDataEpoch: job.dataEpoch,
        expectedConfigVersion: job.configVersion,
        expectedGlossaryVersion,
        expectedTimelineVersion: flags.enableTimelineMemory ? expectedTimelineVersion : null,
        seriesId: job.seriesId,
        seriesMemoryUpdate: isCompletePage ? seriesUpdateForCommit : null,
        timelinePoint: flags.enableTimelineMemory ? timelinePoint : null,
        invalidateDownstreamFrom,
        replacePageAt,
        cacheEntry: isCompletePage ? finalResult : null,
        seriesMemory: null,
        chapterState: isCompletePage ? nextChapter : null,
        relationEvents: isCompletePage && flags.enableTimelineMemory ? verifiedRelationEvents : [],
        geometryCacheEntry: isCompletePage ? geometryCacheEntry : null,
        repairState: lastRepairState,
        isPartialCapture: job.isPartialCapture
      });

      this._removeActiveJob(job);
      if (!commit.committed) {
        this._emitToSubscribers(job, { status: 'cancelled', reason: commit.reason });
        return;
      }

      const warnings = [];
      if (failedSlices.length > 0) {
        warnings.push(`Còn ${failedSlices.length} lát lỗi, bạn có thể thử lại.`);
      }
      if (unresolvedMissingText) {
        const missingCount = unresolvedRegionIds.length || 1;
        warnings.push(`Còn ${missingCount} vùng thoại chưa dịch bù được — giữ bản dịch hiện có.`);
      }
      if (hasLockedViolations) {
        warnings.push(`Có ${lockedViolationCount} thoại vi phạm khóa xưng hô cần kiểm tra.`);
      }

      const metrics = await getMetrics();
      this._emitToSubscribers(job, {
        status: 'done',
        pageStatus,
        fromCache: false,
        missingContext: preContext.missingContext,
        unresolvedMissingText,
        unresolvedRegionIds,
        hasLockedViolations,
        lockedViolationCount,
        glossaryConflict: Boolean(commit.glossaryConflict),
        partialWarning: warnings.join(' '),
        metrics,
        ...(lastGatewayQuota ? { quota: lastGatewayQuota } : {}),
        result: finalResult
      });
    } finally {
      prepared.dispose();
    }
  }

  /** Guest Gateway correlation/dedup id: fresh per call, `[a-zA-Z0-9_-]{8,64}` (api-contract §1.1). */
  _requestMeta(job, tag, attempt, direction, settings, maxImageBytes = GUEST_MAX_IMAGE_BYTES) {
    this._requestSeq++;
    const safeJob = String(job.jobId || 'job').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36);
    return {
      requestId: `req_${safeJob}_${tag}${attempt}_${this._requestSeq.toString(36)}`,
      languageHint: routingLanguage(settings),
      direction,
      stylePreset: job.stylePreset || 'auto',
      maxImageBytes
    };
  }

  async _waitForAllowance(job, controller) {
    while (true) {
      if (job._abortIntent === 'cancel') return { ok: false, aborted: true };
      if (this.paused || job._abortIntent === 'pause') {
        return { ok: false, paused: true, billingUncertain: false };
      }
      const allowance = this.limiter.checkAllowance({ chapterKey: job.chapterKey });
      if (allowance.allowed) return { ok: true };
      if (allowance.pauseQueue) {
        this.pause(allowance.message);
        return { ok: false, paused: true, billingUncertain: false, error: allowance.message };
      }
      const nextRetryAt = Date.now() + allowance.waitMs;
      this._scheduleRetryAlarm(nextRetryAt);
      try {
        await sleepAbortable(Math.min(15_000, allowance.waitMs), controller.signal);
      } catch (err) {
        if (job._abortIntent === 'cancel') {
          return { ok: false, aborted: true };
        }
        if (job._abortIntent === 'pause' || err.cause?.message === 'JOB_PAUSED' || err.message === 'JOB_PAUSED') {
          return { ok: false, paused: true, billingUncertain: false };
        }
        return { ok: false, aborted: true };
      }
    }
  }

  /**
   * Unified Auto Missing-Text Recovery:
   * - Groups all candidates (detector missing regions, empty/low-confidence retries, seam retries) by `ownerSlice`.
   * - Enforces STRICTLY <= 1 repair request per standalone page or per `ownerSlice` (counting errors/timeouts/quota).
   * - Persists `RepairState` (`reserved -> sent -> merged | unresolved`) BEFORE calling upstream; after SW restart
   *   NEVER auto-resends uncertain `sent` requests.
   * - Never overwrites verified primary translations; NEVER accepts long-term relationship updates (`isRepair: true`).
   * - On quota/network/parse failure, preserves and delivers all primary bubbles cleanly!
   */
  async _runBudgetedMissingTextRecovery({
    job,
    settings,
    providerConfig,
    prepared,
    mergedBubbles,
    candidates,
    priorRepairStates = [],
    direction,
    seriesMemory,
    chapterContext,
    slicePlanHash,
    maxGuestImageBytes = GUEST_MAX_IMAGE_BYTES,
    recordProviderUsage
  }) {
    const bubbles = mergedBubbles.map((b) => ({ ...b }));
    const byOwner = new Map();
    for (const c of candidates) {
      const owner = Number.isInteger(c.ownerSlice) ? c.ownerSlice : 0;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push(c);
    }
    for (const st of Array.isArray(priorRepairStates) ? priorRepairStates : []) {
      const owner = Number.isInteger(st?.ownerSlice) ? st.ownerSlice : 0;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
    }

    let hasUnresolved = false;
    const allUnresolvedRegionIds = new Set();
    let lastRepairState = null;
    const knownCharIds = (seriesMemory?.characters || []).map((c) => c.id);
    const surroundingLines = bubbles
      .filter((b) => b.type !== 'sfx' && !b.lockedViolation && !b.needsReview && b.translation?.trim())
      .slice(-6)
      .map((b) => ({
        speakerId: b.speakerId || 'unknown',
        listenerId: b.listenerId || 'unknown',
        translation: b.translation.trim()
      }));

    for (const [ownerSlice, rawList] of byOwner.entries()) {
      const sortedList = [...rawList].sort((a, b) => (b.priorityScore || 0) - (a.priorityScore || 0));
      const ownerRequested = sortedList.map((c, idx) => c.regionId || `reg_${ownerSlice}_${idx}`);

      if (job._abortIntent === 'cancel' || this.paused || job._abortIntent === 'pause') {
        hasUnresolved = true;
        for (const id of ownerRequested) allUnresolvedRegionIds.add(id);
        break;
      }

      const repairKey = `${job.jobId}::${prepared.imageHash}::${ownerSlice}`;
      const existingState = await getRepairState(repairKey).catch(() => null);

      // After SW restart or prior attempt: NEVER auto-resend uncertain `sent` or already-attempted repair!
      // BUG-06: rehydrate saved `recoveredBubbles` from merged/partial checkpoint so SW restart never loses them!
      if (
        existingState &&
        (existingState.attemptsSent >= 1 ||
          existingState.status === 'sent' ||
          existingState.status === 'merged' ||
          existingState.status === 'partial' ||
          existingState.status === 'unresolved')
      ) {
        if (
          (existingState.status === 'merged' || existingState.status === 'partial') &&
          Array.isArray(existingState.recoveredBubbles) &&
          existingState.recoveredBubbles.length > 0
        ) {
          for (const rec of existingState.recoveredBubbles) {
            if (!rec || !rec.bubble || !rec.bubble.translation?.trim()) continue;
            if (rec.kind === 'LOW_CONFIDENCE' && rec.targetTextBoxNorm) {
              const targetIdx = bubbles.findIndex(
                (b) =>
                  (b.confidence ?? 1) < 0.55 &&
                  computeIoU(b.text_box || b.bubble_box, rec.targetTextBoxNorm) >= 0.45
              );
              if (targetIdx !== -1) {
                bubbles[targetIdx] = { ...bubbles[targetIdx], ...rec.bubble, translationSource: 'repair' };
              }
            } else {
              const refBox = rec.bubble.text_box || rec.bubble.bubble_box;
              const collides =
                refBox &&
                bubbles.some((existing) => {
                  const eRef = existing.text_box || existing.bubble_box;
                  return eRef && computeIoU(eRef, refBox) >= 0.35;
                });
              if (!collides) {
                bubbles.push({
                  ...rec.bubble,
                  order: bubbles.length + 1,
                  translationSource: 'repair'
                });
              }
            }
          }
        }
        lastRepairState = existingState;
        const savedUnresolved = Array.isArray(existingState.unresolved) ? existingState.unresolved : [];
        if (existingState.status !== 'merged' || savedUnresolved.length > 0) {
          hasUnresolved = true;
          const missingIds = savedUnresolved.length > 0 ? savedUnresolved : ownerRequested;
          for (const id of missingIds) allUnresolvedRegionIds.add(id);
        }
        continue;
      }

      if (sortedList.length === 0) {
        continue;
      }

      const allowance = this.limiter.checkAllowance({ chapterKey: job.chapterKey });
      if (!allowance.allowed) {
        hasUnresolved = true;
        for (const id of ownerRequested) allUnresolvedRegionIds.add(id);
        const skippedState = createRepairState({
          jobId: job.jobId,
          imageHash: prepared.imageHash,
          slicePlanHash,
          ownerSlice,
          regionIds: ownerRequested,
          requested: ownerRequested,
          resolved: [],
          unresolved: ownerRequested,
          recoveredBubbles: [],
          requestId: '',
          status: 'unresolved',
          attemptsSent: 0
        });
        await putRepairState({ ...skippedState, seriesId: job.seriesId }).catch(() => {});
        lastRepairState = { ...skippedState, seriesId: job.seriesId };
        continue;
      }

      const collage = await buildMissingTextCollage({
        candidates: sortedList,
        prepared,
        maxWidth: Math.min(
          settings.maxImageWidth || 1280,
          providerConfig.provider === 'guest_free' ? GUEST_MAX_WIDTH : 1024
        ),
        jpegQuality: settings.jpegQuality || 0.78,
        maxBytes: providerConfig.provider === 'guest_free' ? maxGuestImageBytes : undefined
      });
      if (!collage || !collage.base64 || collage.cells.length === 0) {
        hasUnresolved = true;
        for (const id of ownerRequested) allUnresolvedRegionIds.add(id);
        continue;
      }

      const reqMeta = this._requestMeta(job, `rep${ownerSlice}_`, 0, direction, settings, maxGuestImageBytes);

      // 1. Persist `reserved` BEFORE calling upstream — BUG-08: abort repair if IndexedDB write fails!
      const reservedState = {
        ...createRepairState({
          jobId: job.jobId,
          imageHash: prepared.imageHash,
          slicePlanHash,
          ownerSlice,
          regionIds: ownerRequested,
          requested: ownerRequested,
          resolved: [],
          unresolved: ownerRequested,
          recoveredBubbles: [],
          requestId: reqMeta.requestId,
          status: 'reserved',
          attemptsSent: 0
        }),
        seriesId: job.seriesId
      };
      try {
        await putRepairState(reservedState);
      } catch (err) {
        console.warn('[ComicLens] Repair checkpoint (reserved) write failed; skipping upstream repair:', err?.message || err);
        hasUnresolved = true;
        for (const id of ownerRequested) allUnresolvedRegionIds.add(id);
        continue;
      }

      const prompt = buildMissingTextRepairPrompt({
        cells: collage.cells.map((c) => ({ cellId: c.cellId, regionId: c.regionId })),
        direction,
        stylePreset: job.stylePreset,
        sourceLang: routingLanguage(settings),
        seriesMemory,
        chapterContext,
        surroundingLines
      });

      // 2. Transition to `sent` (attemptsSent: 1) IMMEDIATELY before upstream call — BUG-08: MUST succeed before calling AI!
      const sentState = {
        ...reservedState,
        status: 'sent',
        attemptsSent: 1,
        updatedAt: Date.now()
      };
      try {
        await putRepairState(sentState);
      } catch (err) {
        console.warn('[ComicLens] Repair checkpoint (sent) write failed; aborting upstream repair:', err?.message || err);
        hasUnresolved = true;
        for (const id of ownerRequested) allUnresolvedRegionIds.add(id);
        continue;
      }
      lastRepairState = sentState;

      let callBase64 = collage.base64;
      if (providerConfig.provider === 'guest_free') {
        callBase64 = await fitSliceForGuest(callBase64, maxGuestImageBytes);
      }

      this.limiter.recordRequest({ chapterKey: job.chapterKey });
      const controller = new AbortController();
      this.activeAbortControllers.set(job.jobId, controller);

      // BUG-07 & BUG-06: track resolution per regionId and keep validated recoveredBubbles for restart safety
      const ownerResolvedSet = new Set();
      const ownerRecoveredBubbles = [];
      try {
        job._apiCallInFlight = true;
        const response = await invokeProvider({
          providerConfig,
          systemInstruction: prompt.systemInstruction,
          userText: prompt.userText,
          imageBase64: callBase64,
          schemaType: 'full',
          localOnly: Boolean(settings.localOnly),
          signal: controller.signal,
          requestMeta: reqMeta
        });
        job._apiCallInFlight = false;

        await recordMetricsDelta({
          requests: 1,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          latencyMs: response.latencyMs
        });
        this.limiter.recordActualTokens(response.usage.totalTokens);

        const parsed = parseTranslationResponse(response.rawText, {
          direction,
          knownCharacterIds: knownCharIds,
          requireTranslation: true,
          seriesMemory,
          isRepair: true // STRICTLY blocks long-term relationship mutations from repair collage!
        });

        if (parsed.ok && parsed.bubbles.length > 0) {
          recordProviderUsage(response.provider, response.model, providerConfig.model || response.model);

          for (const rb of parsed.bubbles) {
            if (!rb.translation?.trim()) continue;
            const refBox = rb.text_box || rb.bubble_box;
            const cell = findMatchingCollageCell(refBox, collage.cells);
            if (!cell) continue; // drop boxes falling in margins/borders outside cells

            const cand = cell.candidate;
            const candRegionId = cand.regionId || cell.regionId;
            if (cand.kind === 'LOW_CONFIDENCE') {
              // Update ONLY the targeted low-confidence bubble; never overwrite verified high-confidence bubbles!
              const targetIdx = bubbles.findIndex(
                (b) =>
                  (b.confidence ?? 1) < 0.55 &&
                  computeIoU(b.text_box || b.bubble_box, cand.targetTextBoxNorm) >= 0.45
              );
              if (targetIdx !== -1) {
                const updatedBubble = {
                  ...bubbles[targetIdx],
                  translation: rb.translation,
                  original: rb.original || bubbles[targetIdx].original,
                  confidence: Math.max(bubbles[targetIdx].confidence || 0, rb.confidence || 0.8),
                  translationSource: 'repair'
                };
                bubbles[targetIdx] = updatedBubble;
                if (candRegionId) ownerResolvedSet.add(candRegionId);
                ownerRecoveredBubbles.push({
                  kind: 'LOW_CONFIDENCE',
                  regionId: candRegionId,
                  targetTextBoxNorm: cand.targetTextBoxNorm,
                  bubble: updatedBubble
                });
              }
              continue;
            }

            if (cand.kind === 'EMPTY_TRANSLATION' && cand.template) {
              const recovered = {
                ...cand.template,
                order: bubbles.length + 1,
                original: rb.original || cand.template.original,
                translation: rb.translation,
                confidence: rb.confidence,
                translationSource: 'repair'
              };
              bubbles.push(recovered);
              if (candRegionId) ownerResolvedSet.add(candRegionId);
              ownerRecoveredBubbles.push({
                kind: 'EMPTY_TRANSLATION',
                regionId: candRegionId,
                bubble: recovered
              });
              continue;
            }

            // MISSING_REGION or SEAM_RETRY -> map back to original full-image normalized box
            const mappedTextBox =
              cand.kind === 'MISSING_REGION'
                ? origPxBoxToFullNorm(cand.origBoxPx, prepared.origWidth, prepared.origHeight)
                : mapCollageBoxToPageNorm(rb.text_box || rb.bubble_box, cell, prepared.origWidth, prepared.origHeight);
            if (!mappedTextBox) continue;
            const mappedBubbleBox = rb.bubble_box
              ? mapCollageBoxToPageNorm(rb.bubble_box, cell, prepared.origWidth, prepared.origHeight) || mappedTextBox
              : null;

            // Never overwrite or duplicate an already-verified primary bubble!
            const collidesPrimary = bubbles.some((existing) => {
              const eRef = existing.text_box || existing.bubble_box;
              return eRef && computeIoU(eRef, mappedTextBox) >= 0.35;
            });
            if (collidesPrimary) continue;

            const newBubble = {
              ...rb,
              order: bubbles.length + 1,
              text_box: mappedTextBox,
              bubble_box: mappedBubbleBox,
              regionIds: candRegionId ? [candRegionId] : [],
              translationSource: 'repair'
            };
            bubbles.push(newBubble);
            if (candRegionId) ownerResolvedSet.add(candRegionId);
            ownerRecoveredBubbles.push({
              kind: cand.kind,
              regionId: candRegionId,
              bubble: newBubble
            });
          }
        }
      } catch {
        // STRICTLY <= 1 repair request: never retry, never fail/pause job, preserve primary bubbles!
        job._apiCallInFlight = false;
      } finally {
        if (this.activeAbortControllers.get(job.jobId) === controller) {
          this.activeAbortControllers.delete(job.jobId);
        }
      }

      const resolvedIds = ownerRequested.filter((id) => ownerResolvedSet.has(id));
      const unresolvedIds = ownerRequested.filter((id) => !ownerResolvedSet.has(id));
      const terminalStatus =
        resolvedIds.length > 0 && unresolvedIds.length === 0
          ? 'merged'
          : resolvedIds.length > 0
            ? 'partial'
            : 'unresolved';

      const terminalState = {
        ...sentState,
        status: terminalStatus,
        requested: ownerRequested,
        resolved: resolvedIds,
        unresolved: unresolvedIds,
        recoveredBubbles: ownerRecoveredBubbles,
        updatedAt: Date.now()
      };
      try {
        await putRepairState(terminalState);
      } catch (err) {
        console.warn('[ComicLens] Repair terminal checkpoint write failed:', err?.message || err);
      }
      lastRepairState = terminalState;
      if (unresolvedIds.length > 0 || terminalStatus !== 'merged') {
        hasUnresolved = true;
        for (const id of unresolvedIds) allUnresolvedRegionIds.add(id);
      }
    }

    const ordered = sortRegionsPanelAware(bubbles, {
      direction,
      isLongStrip: Boolean(prepared.plan?.isLongStrip)
    }).map((b, idx) => ({ ...b, order: idx + 1 }));

    return {
      bubbles: ordered,
      hasUnresolved,
      unresolvedRegionIds: [...allUnresolvedRegionIds],
      lastRepairState
    };
  }

  async _callWithRetryAndBudget({
    job,
    settings,
    providerConfig,
    base64,
    direction,
    seriesMemory,
    chapterContext,
    sliceInfo,
    retryRegions = null,
    quality = 'balanced',
    maxGuestImageBytes = GUEST_MAX_IMAGE_BYTES,
    timelinePoint = null
  }) {
    const knownCharIds = (seriesMemory?.characters || []).map((c) => c.id);
    let activeConfig = providerConfig;
    let fallbackSwitches = 0;
    let fallbackPin = null;
    let guestFittedBase64 = null;
    const triedModelKeys = [modelKeyOf(providerConfig)];
    const startAttempt = Math.max(0, Number(job.attempts) || 0);
    const succeed = (parsedResult, response) => {
      recordModelHealth(this.healthMap, modelKeyOf(activeConfig), { ok: true });
      if (activeConfig !== providerConfig) {
        // §4.4: on fallback success, re-pin the chapter to the working model
        if (fallbackPin) this.chapterPins.set(job.chapterKey, fallbackPin);
        else this.chapterPins.delete(job.chapterKey);
      }
      return {
        ok: true,
        parsed: parsedResult,
        provider: response.provider,
        model: response.model,
        cacheModel: activeConfig.model || response.model,
        quota: response.quota || null,
        providerConfig: activeConfig
      };
    };

    for (let attempt = startAttempt; attempt <= DEFAULT_MAX_RETRIES; attempt++) {
      if (job._abortIntent === 'cancel') {
        return { ok: false, aborted: true };
      }
      if (this.paused || job._abortIntent === 'pause') {
        return { ok: false, paused: true, billingUncertain: false };
      }

      const controller = new AbortController();
      this.activeAbortControllers.set(job.jobId, controller);

      const allowWait = await this._waitForAllowance(job, controller);
      if (!allowWait.ok) return allowWait;

      try {
        if (attempt > 0) {
          await updateJobFields(job.jobId, { status: 'running', nextRetryAt: 0 });
        }
        let callBase64 = base64;
        if (activeConfig.provider === 'guest_free' && base64) {
          if (guestFittedBase64 === null) {
            guestFittedBase64 = await fitSliceForGuest(base64, maxGuestImageBytes);
          }
          callBase64 = guestFittedBase64;
        }
        this.limiter.recordRequest({ chapterKey: job.chapterKey });
        let response;
        let parsed;

        if (quality === 'quality' && !retryRegions) {
          // Two-stage Quality pipeline: Stage 1 OCR/Detect -> Stage 2 Context Translation
          const detectPrompt = buildQualityDetectPrompt({ direction, includeSfx: true });
          job._apiCallInFlight = true;
          const detectRes = await invokeProvider({
            providerConfig: activeConfig,
            systemInstruction: detectPrompt.systemInstruction,
            userText: detectPrompt.userText,
            imageBase64: callBase64,
            schemaType: 'detect',
            localOnly: Boolean(settings.localOnly),
            signal: controller.signal,
            requestMeta: this._requestMeta(job, 'd', attempt, direction, settings, maxGuestImageBytes)
          });
          job._apiCallInFlight = false;

          await recordMetricsDelta({
            requests: 1,
            inputTokens: detectRes.usage.inputTokens,
            outputTokens: detectRes.usage.outputTokens,
            latencyMs: detectRes.latencyMs
          });
          this.limiter.recordActualTokens(detectRes.usage.totalTokens);

          const detected = parseTranslationResponse(detectRes.rawText, {
            direction,
            knownCharacterIds: knownCharIds,
            requireTranslation: false
          });
          if (!detected.ok) {
            throw Object.assign(new Error(detected.errorMessage), { code: detected.errorCode, status: 422 });
          }
          if (detected.bubbles.length === 0) {
            return succeed(detected, detectRes);
          }

          // Check pause/cancel & allowance BEFORE Stage 2 so quality mode respects chapter/RPM/RPD limits
          if (job._abortIntent === 'cancel') {
            return { ok: false, aborted: true };
          }
          if (this.paused || job._abortIntent === 'pause') {
            job.billingUncertain = true; // Stage 1 already billed the provider
            return { ok: false, paused: true, billingUncertain: true };
          }
          const stage2Allow = await this._waitForAllowance(job, controller);
          if (!stage2Allow.ok) {
            if (stage2Allow.paused) {
              return { ...stage2Allow, billingUncertain: true };
            }
            return stage2Allow;
          }

          // Stage 2: Text-only context translation of ordered dialogue list
          this.limiter.recordRequest({ chapterKey: job.chapterKey });
          const transPrompt = buildQualityTranslatePrompt({
            detectedBubbles: detected.bubbles,
            sceneHint: detected.sceneHint,
            stylePreset: job.stylePreset,
            seriesMemory,
            chapterContext
          });
          job._apiCallInFlight = true;
          response = await invokeProvider({
            providerConfig: activeConfig,
            systemInstruction: transPrompt.systemInstruction,
            userText: transPrompt.userText,
            imageBase64: null,
            schemaType: 'full',
            localOnly: Boolean(settings.localOnly),
            signal: controller.signal,
            requestMeta: this._requestMeta(job, 't', attempt, direction, settings, maxGuestImageBytes)
          });
          job._apiCallInFlight = false;

          await recordMetricsDelta({
            requests: 1,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            latencyMs: response.latencyMs
          });
          this.limiter.recordActualTokens(response.usage.totalTokens);
          parsed = parseTranslationResponse(response.rawText, {
            direction,
            knownCharacterIds: knownCharIds,
            requireTranslation: true,
            seriesMemory,
            timelinePoint
          });
        } else {
          // Single-pass Vision call (Fast / Balanced)
          const prompt = buildTranslationPrompt({
            direction,
            stylePreset: job.stylePreset,
            sourceLang: routingLanguage(settings),
            seriesMemory,
            chapterContext,
            sliceInfo,
            retryRegions,
            includeSfx: true
          });
          job._apiCallInFlight = true;
          response = await invokeProvider({
            providerConfig: activeConfig,
            systemInstruction: prompt.systemInstruction,
            userText: prompt.userText,
            imageBase64: callBase64,
            schemaType: 'full',
            localOnly: Boolean(settings.localOnly),
            signal: controller.signal,
            requestMeta: this._requestMeta(job, retryRegions ? 'r' : 's', attempt, direction, settings, maxGuestImageBytes)
          });
          job._apiCallInFlight = false;

          await recordMetricsDelta({
            requests: 1,
            inputTokens: response.usage.inputTokens,
            outputTokens: response.usage.outputTokens,
            latencyMs: response.latencyMs
          });
          this.limiter.recordActualTokens(response.usage.totalTokens);

          parsed = parseTranslationResponse(response.rawText, {
            direction,
            knownCharacterIds: knownCharIds,
            requireTranslation: true,
            seriesMemory,
            timelinePoint
          });
        }

        if (!parsed.ok) {
          if (attempt < DEFAULT_MAX_RETRIES) {
            job.attempts = attempt + 1;
            await recordMetricsDelta({ retries: 1 });
            continue;
          }
          throw Object.assign(new Error(parsed.errorMessage), {
            code: parsed.errorCode || 'MODEL_OUTPUT_INVALID',
            status: 422,
            gatewayMessage: parsed.errorMessage
          });
        }

        return succeed(parsed, response);
      } catch (err) {
        const wasApiInFlight = Boolean(job._apiCallInFlight);
        job._apiCallInFlight = false;

        if (err.isUserAbort || err.message === 'JOB_ABORTED' || err.message === 'JOB_PAUSED') {
          if (job._abortIntent === 'cancel') {
            return { ok: false, aborted: true };
          }
          if (
            job._abortIntent === 'pause' ||
            err.cause?.message === 'JOB_PAUSED' ||
            err.message === 'JOB_PAUSED'
          ) {
            if (wasApiInFlight) job.billingUncertain = true;
            return { ok: false, paused: true, billingUncertain: wasApiInFlight };
          }
          return { ok: false, aborted: true };
        }

        const classified = classifyApiError({
          status: err.status || 0,
          retryAfterHeader: err.retryAfterHeader,
          bodyText: err.bodyText || err.message,
          isTimeout: Boolean(err.isTimeout),
          isNetworkError: Boolean(err.isNetworkError),
          attempt,
          maxRetries: DEFAULT_MAX_RETRIES
        });

        if (classified.kind === 'rate_limit' && classified.delayMs > 0) {
          this.limiter.setCooldown(classified.delayMs);
        }

        if (classified.retryable) {
          await recordMetricsDelta({ retries: 1 });
          job.attempts = attempt + 1;
          const nextRetryAt = Date.now() + classified.delayMs;
          // Schedule MV3 alarm wakeup in case the service worker suspends during retry_wait
          this._scheduleRetryAlarm(nextRetryAt);
          await updateJobFields(job.jobId, {
            status: 'retry_wait',
            attempts: job.attempts,
            nextRetryAt,
            lastError: classified.message
          });
          this._emitToSubscribers(job, { status: 'retry_wait', message: classified.message });
          try {
            await sleepAbortable(classified.delayMs, controller.signal);
          } catch (sleepErr) {
            if (job._abortIntent === 'cancel') {
              return { ok: false, aborted: true };
            }
            if (
              job._abortIntent === 'pause' ||
              sleepErr.cause?.message === 'JOB_PAUSED' ||
              sleepErr.message === 'JOB_PAUSED'
            ) {
              return { ok: false, paused: true, billingUncertain: false };
            }
            return { ok: false, aborted: true };
          }
          continue;
        }

        // Router-governed fallback: same-lane model rotation (auto, model-specific errors) or an explicitly
        // permitted+consented provider/lane when allowProviderFallback === true; never cloud in localOnly.
        const errorCode = err.code || (classified.kind === 'daily_quota' ? 'DAILY_QUOTA' : `HTTP_${err.status || 0}`);
        recordModelHealth(this.healthMap, modelKeyOf(activeConfig), { ok: false, errorCode });
        if (fallbackSwitches < MAX_FALLBACK_SWITCHES) {
          const fb = selectFallbackModel({
            catalog: await this.getCatalog(settings),
            settings,
            failedCandidate: { ...activeConfig, modelKey: modelKeyOf(activeConfig) },
            errorCode,
            language: routingLanguage(settings),
            excludeModelKeys: triedModelKeys,
            healthMap: this.healthMap
          });
          if (fb.ok) {
            fallbackSwitches++;
            triedModelKeys.push(fb.modelKey);
            activeConfig = fb.providerConfig;
            fallbackPin = fb.pin;
            // Clear primary provider's transient 429 cooldown when switching to a separate provider
            this.limiter.cooldownUntil = 0;
            job.attempts = 0;
            attempt = -1; // fresh attempts on explicitly approved fallback
            continue;
          }
        }

        const userMessage = err.gatewayMessage || classified.message;
        if (classified.pauseQueue) {
          this.pause(userMessage);
          return { ok: false, paused: true, billingUncertain: false, error: userMessage };
        }

        return { ok: false, error: userMessage || err.message };
      }
    }

    return { ok: false, error: 'Hết số lần thử lại.' };
  }

  async _failJob(job, message, code = 'FAILED', extra = {}) {
    await updateJobFields(job.jobId, { status: 'failed', lastError: message });
    this._removeActiveJob(job);
    const metrics = await getMetrics();
    this._emitToSubscribers(job, {
      status: 'failed',
      error: message,
      errorCode: code,
      metrics,
      ...extra
    });
  }

  _emitToSubscribers(job, payload) {
    for (const sub of job.subscribers) {
      this._emit({
        type: 'JOB_UPDATE',
        tabId: sub.tabId,
        documentId: sub.documentId,
        pageKey: sub.pageKey,
        jobId: job.jobId,
        ...payload
      });
    }
  }

  _emit(event) {
    try {
      this.onJobEvent?.(event);
    } catch {
      // ignore listener disconnects
    }
  }
}
