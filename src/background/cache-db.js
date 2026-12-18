import {
  applyUserGlossaryEdit,
  compareTimelinePoints,
  createEmptySeriesMemory,
  createRelationEvent,
  diffGlossaryEdits,
  diffPageRelationEvents,
  invalidateTimelineFrom,
  mergeSeriesMemory
} from '../core/context-memory.js';

const DB_NAME = 'ComicLensDB';
export const DB_VERSION = 2;
export const MAX_CACHE_ENTRIES = 500;
export const MAX_GEOMETRY_CACHE_ENTRIES = 500;

let dbPromise = null;

export function resetDBConnection() {
  if (dbPromise) {
    dbPromise.then((db) => db?.close?.()).catch(() => {});
  }
  dbPromise = null;
}

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      // v1 stores (preserved non-destructively during v1 -> v2 upgrade)
      if (!db.objectStoreNames.contains('translationCache')) {
        const store = db.createObjectStore('translationCache', { keyPath: 'cacheKey' });
        store.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
        store.createIndex('seriesId', 'seriesId', { unique: false });
      }
      if (!db.objectStoreNames.contains('jobs')) {
        const store = db.createObjectStore('jobs', { keyPath: 'jobId' });
        store.createIndex('status', 'status', { unique: false });
        store.createIndex('chapterKey', 'chapterKey', { unique: false });
        store.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('seriesMemory')) {
        db.createObjectStore('seriesMemory', { keyPath: 'seriesId' });
      }
      if (!db.objectStoreNames.contains('chapterProgress')) {
        const store = db.createObjectStore('chapterProgress', { keyPath: 'key' });
        store.createIndex('seriesId', 'seriesId', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }

      // v2 stores: timeline relation events, geometry cache, and missing-text repair states
      if (!db.objectStoreNames.contains('relation_events')) {
        const store = db.createObjectStore('relation_events', { keyPath: 'eventId' });
        store.createIndex('seriesId', 'seriesId', { unique: false });
        store.createIndex('chapterKey', 'chapterKey', { unique: false });
        store.createIndex('pairKey', 'pairKey', { unique: false });
        store.createIndex('dedupKey', 'dedupKey', { unique: false });
      }
      if (!db.objectStoreNames.contains('geometry_cache')) {
        const store = db.createObjectStore('geometry_cache', { keyPath: 'geometryKey' });
        store.createIndex('seriesId', 'seriesId', { unique: false });
        store.createIndex('imageHash', 'imageHash', { unique: false });
        store.createIndex('lastAccessAt', 'lastAccessAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('repair_states')) {
        const store = db.createObjectStore('repair_states', { keyPath: 'key' });
        store.createIndex('jobId', 'jobId', { unique: false });
        store.createIndex('seriesId', 'seriesId', { unique: false });
        store.createIndex('imageHash', 'imageHash', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

function deleteByIndexCursor(index, query) {
  return new Promise((resolve, reject) => {
    const req = index.openCursor(query);
    req.onsuccess = (e) => {
      const c = e.target.result;
      if (!c) return resolve();
      c.delete();
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export async function getMeta(key, fallback = null) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readonly');
  const rec = await reqToPromise(tx.objectStore('meta').get(key));
  return rec ? rec.value : fallback;
}

export async function setMeta(key, value) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put({ key, value, updatedAt: Date.now() });
  await txDone(tx);
  return value;
}

export async function getDataEpoch() {
  return (await getMeta('dataEpoch', 1)) || 1;
}

export async function bumpDataEpoch() {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  const store = tx.objectStore('meta');
  const cur = await reqToPromise(store.get('dataEpoch'));
  const next = ((cur && Number(cur.value)) || 1) + 1;
  store.put({ key: 'dataEpoch', value: next, updatedAt: Date.now() });
  await txDone(tx);
  return next;
}

export async function getActiveConfigVersion() {
  const val = await getMeta('configVersion', null);
  return val === null || val === undefined ? null : Number(val);
}

export async function setActiveConfigVersion(version) {
  const num = Number(version);
  if (!Number.isFinite(num) || num < 1) return null;
  return setMeta('configVersion', num);
}

export async function getMetrics() {
  return (
    (await getMeta('metrics', null)) || {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      retries: 0,
      cacheHits: 0,
      totalLatencyMs: 0,
      lastUpdatedAt: 0
    }
  );
}

export async function recordMetricsDelta({
  requests = 0,
  inputTokens = 0,
  outputTokens = 0,
  retries = 0,
  cacheHits = 0,
  latencyMs = 0
} = {}) {
  const db = await openDB();
  const tx = db.transaction('meta', 'readwrite');
  const store = tx.objectStore('meta');
  const rec = await reqToPromise(store.get('metrics'));
  const cur = rec?.value || {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    retries: 0,
    cacheHits: 0,
    totalLatencyMs: 0,
    lastUpdatedAt: 0
  };
  const next = {
    requests: cur.requests + requests,
    inputTokens: cur.inputTokens + inputTokens,
    outputTokens: cur.outputTokens + outputTokens,
    retries: cur.retries + retries,
    cacheHits: cur.cacheHits + cacheHits,
    totalLatencyMs: cur.totalLatencyMs + latencyMs,
    lastUpdatedAt: Date.now()
  };
  store.put({ key: 'metrics', value: next, updatedAt: Date.now() });
  await txDone(tx);
  return next;
}

// --- Series Memory & Chapter Progress (separated from LRU cache) ---

export async function getSeriesMemory(seriesId) {
  const db = await openDB();
  const tx = db.transaction('seriesMemory', 'readonly');
  return (await reqToPromise(tx.objectStore('seriesMemory').get(seriesId))) || null;
}

export async function saveSeriesMemory(seriesMemory) {
  const db = await openDB();
  const tx = db.transaction('seriesMemory', 'readwrite');
  tx.objectStore('seriesMemory').put(seriesMemory);
  await txDone(tx);
  return seriesMemory;
}

/**
 * Atomically reads, transforms, and persists SeriesMemory inside a single readwrite transaction
 * so concurrent user Glossary edits never race with in-flight translation commits.
 */
export async function updateSeriesMemory(seriesId, updaterFn) {
  const db = await openDB();
  const tx = db.transaction('seriesMemory', 'readwrite');
  const store = tx.objectStore('seriesMemory');
  const existing = (await reqToPromise(store.get(seriesId))) || createEmptySeriesMemory(seriesId);
  const updated = updaterFn(existing);
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function listAllSeriesMemories() {
  const db = await openDB();
  const tx = db.transaction('seriesMemory', 'readonly');
  return (await reqToPromise(tx.objectStore('seriesMemory').getAll())) || [];
}

export async function getChapterProgress(seriesId, chapterId) {
  const db = await openDB();
  const tx = db.transaction('chapterProgress', 'readonly');
  return (await reqToPromise(tx.objectStore('chapterProgress').get(`${seriesId}::${chapterId}`))) || null;
}

export async function listChaptersForSeries(seriesId) {
  const db = await openDB();
  const tx = db.transaction('chapterProgress', 'readonly');
  const idx = tx.objectStore('chapterProgress').index('seriesId');
  return (await reqToPromise(idx.getAll(seriesId))) || [];
}

export async function saveChapterProgress(chapterState) {
  const db = await openDB();
  const tx = db.transaction('chapterProgress', 'readwrite');
  tx.objectStore('chapterProgress').put(chapterState);
  await txDone(tx);
  return chapterState;
}

// --- v2 Stores: Timeline Relation Events, Geometry Cache, Repair States ---

export async function putRelationEvent(rawEvent) {
  const event = rawEvent?.dedupKey && rawEvent?.eventId ? rawEvent : createRelationEvent(rawEvent);
  const db = await openDB();
  const tx = db.transaction('relation_events', 'readwrite');
  const store = tx.objectStore('relation_events');
  const existing = await reqToPromise(store.index('dedupKey').getAll(event.dedupKey));
  if (Array.isArray(existing) && existing.length > 0) {
    await txDone(tx);
    return { inserted: false, deduplicated: true, event: existing[0] };
  }
  store.put(event);
  await txDone(tx);
  return { inserted: true, deduplicated: false, event };
}

export async function listRelationEventsForSeries(seriesId) {
  const db = await openDB();
  const tx = db.transaction('relation_events', 'readonly');
  const idx = tx.objectStore('relation_events').index('seriesId');
  const list = (await reqToPromise(idx.getAll(seriesId))) || [];
  list.sort((a, b) => compareTimelinePoints(a, b) || (Number(a.version || 1) - Number(b.version || 1)));
  return list;
}

export async function deleteRelationEventsFrom(seriesId, fromPoint, { inclusive = false } = {}) {
  const db = await openDB();
  const tx = db.transaction('relation_events', 'readwrite');
  const idx = tx.objectStore('relation_events').index('seriesId');
  let deleted = 0;
  await new Promise((resolve, reject) => {
    const req = idx.openCursor(seriesId);
    req.onsuccess = (e) => {
      const c = e.target.result;
      if (!c) return resolve();
      const cmp = compareTimelinePoints(c.value, fromPoint);
      if (inclusive ? cmp >= 0 : cmp > 0) {
        c.delete();
        deleted++;
      }
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
  return deleted;
}

export async function getGeometryCache(geometryKey) {
  const db = await openDB();
  const tx = db.transaction('geometry_cache', 'readwrite');
  const store = tx.objectStore('geometry_cache');
  const item = await reqToPromise(store.get(geometryKey));
  if (item) {
    item.lastAccessAt = Date.now();
    store.put(item);
  }
  await txDone(tx);
  return item || null;
}

export async function putGeometryCache(entry) {
  const db = await openDB();
  const tx = db.transaction('geometry_cache', 'readwrite');
  tx.objectStore('geometry_cache').put({
    ...entry,
    lastAccessAt: Date.now()
  });
  await txDone(tx);
  return entry;
}

export async function getRepairState(key) {
  const db = await openDB();
  const tx = db.transaction('repair_states', 'readonly');
  return (await reqToPromise(tx.objectStore('repair_states').get(key))) || null;
}

export async function putRepairState(state) {
  const db = await openDB();
  const tx = db.transaction('repair_states', 'readwrite');
  tx.objectStore('repair_states').put({
    ...state,
    updatedAt: Date.now()
  });
  await txDone(tx);
  return state;
}

export async function listRepairStatesForJob(jobId) {
  const db = await openDB();
  const tx = db.transaction('repair_states', 'readonly');
  const idx = tx.objectStore('repair_states').index('jobId');
  return (await reqToPromise(idx.getAll(jobId))) || [];
}

// --- LRU Translation Cache ---

export async function getCachedTranslation(cacheKey) {
  const db = await openDB();
  const tx = db.transaction('translationCache', 'readwrite');
  const store = tx.objectStore('translationCache');
  const item = await reqToPromise(store.get(cacheKey));
  if (item) {
    item.lastAccessAt = Date.now();
    store.put(item);
  }
  await txDone(tx);
  return item || null;
}

export async function evictCacheIfNeeded(maxEntries = MAX_CACHE_ENTRIES) {
  let effectiveMax = maxEntries;
  try {
    if (navigator.storage?.estimate) {
      const { usage = 0, quota = 0 } = await navigator.storage.estimate();
      if (quota > 0 && usage / quota > 0.8) {
        effectiveMax = Math.floor(maxEntries * 0.6);
      }
    }
  } catch {
    // ignore storage estimate unavailability
  }

  const db = await openDB();
  const tx = db.transaction('translationCache', 'readwrite');
  const store = tx.objectStore('translationCache');
  const total = await reqToPromise(store.count());
  if (total <= effectiveMax) {
    await txDone(tx);
    return 0;
  }

  const toDelete = total - effectiveMax;
  let deleted = 0;
  await new Promise((resolve, reject) => {
    const cursorReq = store.index('lastAccessAt').openCursor();
    cursorReq.onsuccess = (e) => {
      const cursor = e.target.result;
      if (!cursor || deleted >= toDelete) {
        resolve();
        return;
      }
      cursor.delete();
      deleted++;
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
  await txDone(tx);
  return deleted;
}

// --- Persistent Jobs Store ---

export async function putJob(job) {
  const db = await openDB();
  const tx = db.transaction('jobs', 'readwrite');
  tx.objectStore('jobs').put({ ...job, updatedAt: Date.now() });
  await txDone(tx);
}

export async function getJob(jobId) {
  const db = await openDB();
  const tx = db.transaction('jobs', 'readonly');
  return (await reqToPromise(tx.objectStore('jobs').get(jobId))) || null;
}

export async function getAllJobs() {
  const db = await openDB();
  const tx = db.transaction('jobs', 'readonly');
  return (await reqToPromise(tx.objectStore('jobs').getAll())) || [];
}

export async function updateJobFields(jobId, patch) {
  const db = await openDB();
  const tx = db.transaction('jobs', 'readwrite');
  const store = tx.objectStore('jobs');
  const existing = await reqToPromise(store.get(jobId));
  if (!existing) {
    await txDone(tx);
    return null;
  }
  const updated = { ...existing, ...patch, updatedAt: Date.now() };
  store.put(updated);
  await txDone(tx);
  return updated;
}

/**
 * Atomically writes cache entry, updates seriesMemory + chapterProgress + relation_events +
 * geometry_cache + repair_states, and marks job as done in a single short IndexedDB transaction.
 * Rejects stale writes if dataEpoch, configVersion, timelineVersion changed or job was cancelled/superseded.
 * Protects newer user Glossary edits by checking glossaryVersion inside the commit transaction.
 * Deduplicates RelationEvents across concurrent two-tab commits via `dedupKey`.
 */
export async function commitTranslationCompletion({
  jobId,
  expectedDataEpoch,
  expectedConfigVersion,
  expectedGlossaryVersion = null,
  expectedTimelineVersion = null,
  seriesId = null,
  seriesMemoryUpdate = null,
  timelinePoint = null,
  invalidateDownstreamFrom = null,
  replacePageAt = null,
  restoreFromCache = false,
  cacheEntry,
  seriesMemory,
  chapterState,
  relationEvents = [],
  geometryCacheEntry = null,
  repairState = null,
  isPartialCapture = false
}) {
  const db = await openDB();
  const stores = [
    'translationCache',
    'seriesMemory',
    'chapterProgress',
    'jobs',
    'meta',
    'relation_events',
    'geometry_cache',
    'repair_states'
  ];
  const tx = db.transaction(stores, 'readwrite');

  const metaStore = tx.objectStore('meta');
  const metaRec = await reqToPromise(metaStore.get('dataEpoch'));
  const currentEpoch = (metaRec && Number(metaRec.value)) || 1;
  if (currentEpoch !== expectedDataEpoch) {
    tx.abort();
    return { committed: false, reason: 'DATA_EPOCH_CHANGED' };
  }

  const cfgMeta = await reqToPromise(metaStore.get('configVersion'));
  const currentConfigVersion = cfgMeta ? Number(cfgMeta.value) : null;
  if (
    expectedConfigVersion &&
    currentConfigVersion !== null &&
    currentConfigVersion !== expectedConfigVersion
  ) {
    tx.abort();
    return { committed: false, reason: 'CONFIG_VERSION_CHANGED' };
  }

  const jobStore = tx.objectStore('jobs');
  const jobRec = await reqToPromise(jobStore.get(jobId));
  if (!jobRec || jobRec.status === 'cancelled' || jobRec.status === 'done') {
    tx.abort();
    return { committed: false, reason: 'JOB_INVALID_OR_DONE' };
  }
  if (expectedConfigVersion && jobRec.configVersion !== expectedConfigVersion) {
    tx.abort();
    return { committed: false, reason: 'CONFIG_VERSION_CHANGED' };
  }

  let glossaryConflict = false;
  let committedSeriesMemory = null;
  let insertedEventCount = 0;
  let deduplicatedEventCount = 0;

  // Partial capture results MUST NOT be written as full-page cache or mutate story memory
  if (!isPartialCapture) {
    const targetSeriesId = seriesId || seriesMemory?.seriesId || jobRec.seriesId || null;
    const seriesStore = tx.objectStore('seriesMemory');
    const latestSeries = targetSeriesId ? await reqToPromise(seriesStore.get(targetSeriesId)) : null;

    if (
      targetSeriesId &&
      expectedTimelineVersion !== null &&
      expectedTimelineVersion !== undefined
    ) {
      const latestTimelineVersion = latestSeries?.timelineVersion || 1;
      if (latestTimelineVersion !== expectedTimelineVersion) {
        tx.abort();
        return { committed: false, reason: 'TIMELINE_VERSION_CHANGED' };
      }
    }

    if (cacheEntry) {
      tx.objectStore('translationCache').put({
        ...cacheEntry,
        lastAccessAt: Date.now()
      });
    }

    if (geometryCacheEntry && geometryCacheEntry.geometryKey) {
      tx.objectStore('geometry_cache').put({
        ...geometryCacheEntry,
        seriesId: geometryCacheEntry.seriesId || targetSeriesId || '',
        lastAccessAt: Date.now()
      });
    }

    if (targetSeriesId && (seriesMemoryUpdate || seriesMemory)) {
      const latestGlossaryVersion = latestSeries?.glossaryVersion || 1;

      if (
        expectedGlossaryVersion !== null &&
        expectedGlossaryVersion !== undefined &&
        latestGlossaryVersion !== expectedGlossaryVersion
      ) {
        // User edited Glossary while translation was in-flight: keep latest user Glossary intact!
        glossaryConflict = true;
        committedSeriesMemory = latestSeries;
      } else if (seriesMemoryUpdate) {
        const baseSeries = latestSeries || createEmptySeriesMemory(targetSeriesId);
        committedSeriesMemory = mergeSeriesMemory(baseSeries, seriesMemoryUpdate, timelinePoint);
        seriesStore.put(committedSeriesMemory);
      } else if (seriesMemory) {
        committedSeriesMemory = seriesMemory;
        seriesStore.put(seriesMemory);
      }
    }

    // Optional atomic page event replacement + diff-scoped downstream timeline invalidation (BUG-11, BUG-15, BUG-05)
    let replacedCurrentPageEventCount = 0;
    let invalidatedEventCount = 0;
    const replacedCurrentEvents = [];
    if (!glossaryConflict && targetSeriesId && (replacePageAt || invalidateDownstreamFrom?.fromPoint)) {
      const relStore = tx.objectStore('relation_events');
      const existingEvents = (await reqToPromise(relStore.index('seriesId').getAll(targetSeriesId))) || [];

      if (
        replacePageAt &&
        Number.isFinite(Number(replacePageAt.chapterOrder)) &&
        Number.isFinite(Number(replacePageAt.pageIndex))
      ) {
        const repCh = Number(replacePageAt.chapterOrder);
        const repPg = Number(replacePageAt.pageIndex);
        for (let i = 0; i < existingEvents.length; i++) {
          const ev = existingEvents[i];
          if (
            ev &&
            ev.status === 'verified' &&
            ev.effective !== false &&
            ev.chapterOrder === repCh &&
            ev.pageIndex === repPg
          ) {
            replacedCurrentEvents.push(ev);
            const invEv = { ...ev, status: 'invalidated', effective: false, needsReview: true };
            relStore.put(invEv);
            existingEvents[i] = invEv;
            replacedCurrentPageEventCount++;
          }
        }
      }

      let effectiveInvFrom = invalidateDownstreamFrom?.fromPoint ? invalidateDownstreamFrom : null;
      if (!effectiveInvFrom && replacedCurrentPageEventCount > 0) {
        const relDiff = diffPageRelationEvents(replacedCurrentEvents, relationEvents);
        if (relDiff.relationsChanged) {
          effectiveInvFrom = {
            fromPoint: {
              chapterOrder: Number(replacePageAt.chapterOrder),
              pageIndex: Number(replacePageAt.pageIndex),
              bubbleOrder: Number.MAX_SAFE_INTEGER
            },
            inclusive: false,
            invalidateEvents: true,
            onlyPairKeys: relDiff.changedPairKeys,
            invalidateSnapshots: true
          };
        }
      }

      if (effectiveInvFrom?.fromPoint) {
        if (effectiveInvFrom.invalidateEvents !== false) {
          const onlyPairs = Array.isArray(effectiveInvFrom.onlyPairKeys) ? effectiveInvFrom.onlyPairKeys : null;
          if (!Array.isArray(effectiveInvFrom.onlyPairKeys) || onlyPairs.length > 0) {
            const invRes = invalidateTimelineFrom({
              events: existingEvents.filter((e) => {
                if (!e || e.status !== 'verified' || e.effective === false) return false;
                if (onlyPairs && onlyPairs.length > 0) {
                  return onlyPairs.includes(`${e.speakerId}->${e.listenerId}`);
                }
                return true;
              }),
              snapshots: [],
              fromPoint: effectiveInvFrom.fromPoint,
              inclusive: Boolean(effectiveInvFrom.inclusive)
            });
            for (const invEv of invRes.invalidatedEvents) {
              relStore.put(invEv);
              invalidatedEventCount++;
            }
          }
        }

        if (effectiveInvFrom.invalidateSnapshots !== false) {
          const chStore = tx.objectStore('chapterProgress');
          const allChapters = (await reqToPromise(chStore.index('seriesId').getAll(targetSeriesId))) || [];
          for (const ch of allChapters) {
            if (!ch || !ch.snapshotsByPage) continue;
            // Skip current chapter if chapterState will overwrite it cleanly below
            if (chapterState && ch.key === chapterState.key) continue;
            const chOrder = Number.isFinite(Number(ch.chapterNumber)) ? Number(ch.chapterNumber) : 0;
            const snapEntries = Object.entries(ch.snapshotsByPage).map(([pgKey, snap]) => ({
              ...snap,
              _pgKey: pgKey,
              chapterOrder: chOrder,
              pageIndex: Number(pgKey) || 0,
              bubbleOrder: 0
            }));
            const snapInv = invalidateTimelineFrom({
              events: [],
              snapshots: snapEntries,
              fromPoint: effectiveInvFrom.fromPoint,
              inclusive: Boolean(effectiveInvFrom.inclusive)
            });
            let changed = false;
            for (const s of snapInv.snapshots) {
              if (s.invalidated && !ch.snapshotsByPage[s._pgKey]?.invalidated) {
                ch.snapshotsByPage[s._pgKey] = {
                  ...ch.snapshotsByPage[s._pgKey],
                  needsReview: true,
                  invalidated: true
                };
                changed = true;
              }
            }
            if (changed) {
              ch.updatedAt = Date.now();
              chStore.put(ch);
            }
          }
        }
      }
    }

    // Deduplicate and persist verified RelationEvents (two-tab concurrent commit & BUG-16 cache restore safe)
    if (!glossaryConflict && Array.isArray(relationEvents) && relationEvents.length > 0) {
      const relStore = tx.objectStore('relation_events');
      const dedupIdx = relStore.index('dedupKey');
      const lockedPairs = new Set(
        (latestSeries?.relationships || [])
          .filter((r) => r?.locked && r.speakerId && r.listenerId)
          .map((r) => `${r.speakerId}->${r.listenerId}`)
      );
      for (const rawEv of relationEvents) {
        if (!rawEv || rawEv.status === 'invalidated') continue;
        const ev =
          rawEv.dedupKey && rawEv.eventId
            ? rawEv
            : createRelationEvent({
                ...rawEv,
                seriesId: rawEv.seriesId || targetSeriesId || ''
              });
        if (restoreFromCache && lockedPairs.has(`${ev.speakerId}->${ev.listenerId}`)) {
          continue;
        }
        const existingMatches = await reqToPromise(dedupIdx.getAll(ev.dedupKey));
        const activeMatches = (existingMatches || []).filter((m) => m && m.status !== 'invalidated');
        if (activeMatches.length > 0) {
          deduplicatedEventCount++;
          continue;
        }
        relStore.put(ev);
        insertedEventCount++;
      }
    }

    // Rebuild SeriesMemory.relationships strictly from remaining verified events + user locks when events changed/restored (BUG-11, BUG-15, BUG-16)
    if (
      !glossaryConflict &&
      targetSeriesId &&
      (replacePageAt ||
        replacedCurrentPageEventCount > 0 ||
        invalidatedEventCount > 0 ||
        (restoreFromCache && insertedEventCount > 0))
    ) {
      const relStore = tx.objectStore('relation_events');
      const allAfter = (await reqToPromise(relStore.index('seriesId').getAll(targetSeriesId))) || [];
      const activeSorted = allAfter
        .filter((e) => e && e.status === 'verified' && e.effective !== false)
        .sort((a, b) => compareTimelinePoints(a, b) || (Number(a.version || 1) - Number(b.version || 1)));

      const baseMem = committedSeriesMemory || latestSeries || createEmptySeriesMemory(targetSeriesId);
      const rebuiltRelMap = new Map();

      if (!replacePageAt) {
        for (const r of baseMem.relationships || []) {
          if (r && !r.locked && (r.chapterOrder === undefined || r.chapterOrder === null) && r.speakerId && r.listenerId) {
            rebuiltRelMap.set(`${r.speakerId}->${r.listenerId}`, { ...r });
          }
        }
      }
      // Preserve unlocked user-edited relationships across event rebuilds (BUG-20)
      for (const r of baseMem.relationships || []) {
        if (r && !r.locked && r.source === 'user' && r.speakerId && r.listenerId) {
          rebuiltRelMap.set(`${r.speakerId}->${r.listenerId}`, { ...r });
        }
      }
      for (const ev of activeSorted) {
        if (!ev.speakerId || !ev.listenerId) continue;
        rebuiltRelMap.set(`${ev.speakerId}->${ev.listenerId}`, {
          speakerId: ev.speakerId,
          listenerId: ev.listenerId,
          self: ev.self,
          other: ev.other,
          relationship: ev.relationship || '',
          locked: false,
          chapterOrder: ev.chapterOrder,
          pageIndex: ev.pageIndex,
          bubbleOrder: ev.bubbleOrder,
          eventId: ev.eventId
        });
      }
      for (const r of baseMem.relationships || []) {
        if (r?.locked && r.speakerId && r.listenerId) {
          rebuiltRelMap.set(`${r.speakerId}->${r.listenerId}`, { ...r });
        }
      }

      committedSeriesMemory = {
        ...baseMem,
        relationships: [...rebuiltRelMap.values()],
        updatedAt: Date.now()
      };
      seriesStore.put(committedSeriesMemory);
    }

    if (
      !glossaryConflict &&
      (insertedEventCount > 0 || invalidatedEventCount > 0 || replacedCurrentPageEventCount > 0) &&
      targetSeriesId
    ) {
      const curSeries = committedSeriesMemory || latestSeries || createEmptySeriesMemory(targetSeriesId);
      committedSeriesMemory = {
        ...curSeries,
        timelineVersion: (curSeries.timelineVersion || 1) + 1,
        updatedAt: Date.now()
      };
      seriesStore.put(committedSeriesMemory);
    }

    if (chapterState) {
      tx.objectStore('chapterProgress').put(chapterState);
    }
  }

  if (repairState && repairState.key) {
    // Strip heavy recoveredBubbles payload once the complete page has committed cleanly (BUG-06)
    const compactRepair =
      cacheEntry && repairState.status === 'merged'
        ? { ...repairState, recoveredBubbles: [], updatedAt: Date.now() }
        : { ...repairState, updatedAt: Date.now() };
    tx.objectStore('repair_states').put(compactRepair);
  }

  jobStore.put({
    ...jobRec,
    status: 'done',
    billingUncertain: false,
    needsImageReattach: false,
    completedAt: Date.now(),
    updatedAt: Date.now()
  });

  await txDone(tx);
  if (!isPartialCapture) {
    await evictCacheIfNeeded();
  }
  return {
    committed: true,
    glossaryConflict,
    seriesMemory: committedSeriesMemory,
    insertedEventCount,
    deduplicatedEventCount
  };
}

// --- Timeline Invalidation & Separate Data Deletion Operations ---

/**
 * Atomically invalidates downstream RelationEvents & ChapterProgress snapshots for `seriesId`
 * from `fromPoint` onward using `invalidateTimelineFrom`, and optionally bumps `timelineVersion`.
 * Used for Glossary edits, relationship corrections, and explicit re-translations (BUG-05).
 */
export async function invalidateSeriesTimelineFrom(
  seriesId,
  fromPoint = { chapterOrder: 0, pageIndex: 0, bubbleOrder: 0 },
  { inclusive = false, invalidateEvents = true, bumpTimelineVersion = true, onlyPairKeys = null } = {}
) {
  if (!seriesId) {
    return { invalidatedEventCount: 0, invalidatedSnapshotCount: 0, timelineVersion: 1 };
  }
  const db = await openDB();
  const tx = db.transaction(['seriesMemory', 'relation_events', 'chapterProgress'], 'readwrite');
  const seriesStore = tx.objectStore('seriesMemory');
  const relStore = tx.objectStore('relation_events');
  const chStore = tx.objectStore('chapterProgress');

  let invalidatedEventCount = 0;
  let invalidatedSnapshotCount = 0;

  if (invalidateEvents) {
    const existingEvents = (await reqToPromise(relStore.index('seriesId').getAll(seriesId))) || [];
    const activeEvents = existingEvents.filter((ev) => {
      if (!ev || ev.status !== 'verified' || ev.effective === false) return false;
      if (Array.isArray(onlyPairKeys) && onlyPairKeys.length > 0) {
        return onlyPairKeys.includes(`${ev.speakerId}->${ev.listenerId}`);
      }
      return true;
    });
    const inv = invalidateTimelineFrom({
      events: activeEvents,
      snapshots: [],
      fromPoint,
      inclusive
    });
    for (const ev of inv.invalidatedEvents) {
      relStore.put(ev);
      invalidatedEventCount++;
    }
  }

  const chapters = (await reqToPromise(chStore.index('seriesId').getAll(seriesId))) || [];
  for (const ch of chapters) {
    if (!ch || !ch.snapshotsByPage) continue;
    const chOrder = Number.isFinite(Number(ch.chapterNumber)) ? Number(ch.chapterNumber) : 0;
    const snapList = Object.entries(ch.snapshotsByPage).map(([pgKey, snap]) => ({
      ...snap,
      _pgKey: pgKey,
      chapterOrder: chOrder,
      pageIndex: Number(pgKey) || 0,
      bubbleOrder: 0
    }));
    const invSnap = invalidateTimelineFrom({
      events: [],
      snapshots: snapList,
      fromPoint,
      inclusive
    });
    let changed = false;
    for (const s of invSnap.snapshots) {
      if (s.invalidated && !ch.snapshotsByPage[s._pgKey]?.invalidated) {
        ch.snapshotsByPage[s._pgKey] = {
          ...ch.snapshotsByPage[s._pgKey],
          needsReview: true,
          invalidated: true
        };
        invalidatedSnapshotCount++;
        changed = true;
      }
    }
    if (changed) {
      ch.updatedAt = Date.now();
      chStore.put(ch);
    }
  }

  const series = (await reqToPromise(seriesStore.get(seriesId))) || createEmptySeriesMemory(seriesId);
  let nextTimelineVersion = series.timelineVersion || 1;
  if (bumpTimelineVersion) {
    nextTimelineVersion += 1;
    seriesStore.put({
      ...series,
      timelineVersion: nextTimelineVersion,
      updatedAt: Date.now()
    });
  }

  await txDone(tx);
  return {
    invalidatedEventCount,
    invalidatedSnapshotCount,
    timelineVersion: nextTimelineVersion
  };
}

/**
 * Atomically applies user Glossary edits (patch or legacy full-array) AND invalidates affected
 * downstream RelationEvents / ChapterProgress snapshots inside ONE IndexedDB transaction (BUG-19, BUG-22).
 * Any mid-transaction error/abort rolls back all three stores together.
 */
export async function commitUserGlossaryEdit(
  seriesId,
  edits = {},
  { fromPoint = { chapterOrder: 0, pageIndex: 0, bubbleOrder: 0 }, invalidateEvents = false } = {}
) {
  if (!seriesId) {
    return { ok: false, error: 'Thiếu seriesId.' };
  }
  const db = await openDB();
  const tx = db.transaction(['seriesMemory', 'relation_events', 'chapterProgress'], 'readwrite');
  const seriesStore = tx.objectStore('seriesMemory');
  const relStore = tx.objectStore('relation_events');
  const chStore = tx.objectStore('chapterProgress');

  const existing = (await reqToPromise(seriesStore.get(seriesId))) || createEmptySeriesMemory(seriesId);
  const diff = diffGlossaryEdits(existing, edits);

  if (!diff.hasChanges && !invalidateEvents) {
    await txDone(tx);
    return {
      ok: true,
      changed: false,
      seriesMemory: existing,
      diff,
      invalidation: {
        invalidatedEventCount: 0,
        invalidatedSnapshotCount: 0,
        timelineVersion: existing.timelineVersion || 1
      }
    };
  }

  const updated = diff.hasChanges ? applyUserGlossaryEdit(existing, edits) : existing;
  if (diff.hasChanges) {
    seriesStore.put(updated);
  }

  const affectedPairKeys = [...new Set([...diff.changedRelationships, ...diff.removedRelationships])];
  const shouldInvalidateEvents = affectedPairKeys.length > 0 || Boolean(invalidateEvents);
  const onlyPairKeys = affectedPairKeys.length > 0 && !invalidateEvents ? affectedPairKeys : null;

  let invalidatedEventCount = 0;
  let invalidatedSnapshotCount = 0;

  if (shouldInvalidateEvents) {
    const existingEvents = (await reqToPromise(relStore.index('seriesId').getAll(seriesId))) || [];
    const activeEvents = existingEvents.filter((ev) => {
      if (!ev || ev.status !== 'verified' || ev.effective === false) return false;
      if (Array.isArray(onlyPairKeys) && onlyPairKeys.length > 0) {
        return onlyPairKeys.includes(`${ev.speakerId}->${ev.listenerId}`);
      }
      return true;
    });
    const inv = invalidateTimelineFrom({
      events: activeEvents,
      snapshots: [],
      fromPoint,
      inclusive: true
    });
    for (const ev of inv.invalidatedEvents) {
      relStore.put(ev);
      invalidatedEventCount++;
    }
  }

  const chapters = (await reqToPromise(chStore.index('seriesId').getAll(seriesId))) || [];
  for (const ch of chapters) {
    if (!ch || !ch.snapshotsByPage) continue;
    const chOrder = Number.isFinite(Number(ch.chapterNumber)) ? Number(ch.chapterNumber) : 0;
    const snapList = Object.entries(ch.snapshotsByPage).map(([pgKey, snap]) => ({
      ...snap,
      _pgKey: pgKey,
      chapterOrder: chOrder,
      pageIndex: Number(pgKey) || 0,
      bubbleOrder: 0
    }));
    const invSnap = invalidateTimelineFrom({
      events: [],
      snapshots: snapList,
      fromPoint,
      inclusive: true
    });
    let changed = false;
    for (const s of invSnap.snapshots) {
      if (s.invalidated && !ch.snapshotsByPage[s._pgKey]?.invalidated) {
        ch.snapshotsByPage[s._pgKey] = {
          ...ch.snapshotsByPage[s._pgKey],
          needsReview: true,
          invalidated: true
        };
        invalidatedSnapshotCount++;
        changed = true;
      }
    }
    if (changed) {
      ch.updatedAt = Date.now();
      chStore.put(ch);
    }
  }

  await txDone(tx);
  return {
    ok: true,
    changed: true,
    seriesMemory: updated,
    diff,
    invalidation: {
      invalidatedEventCount,
      invalidatedSnapshotCount,
      timelineVersion: updated.timelineVersion || 1
    }
  };
}

export async function clearTranslationCache() {
  const nextEpoch = await bumpDataEpoch();
  const db = await openDB();
  const tx = db.transaction('translationCache', 'readwrite');
  tx.objectStore('translationCache').clear();
  await txDone(tx);
  return { dataEpoch: nextEpoch };
}

export async function clearSeriesData(seriesId) {
  const nextEpoch = await bumpDataEpoch();
  const db = await openDB();
  const tx = db.transaction(
    [
      'seriesMemory',
      'chapterProgress',
      'translationCache',
      'jobs',
      'relation_events',
      'geometry_cache',
      'repair_states'
    ],
    'readwrite'
  );

  tx.objectStore('seriesMemory').delete(seriesId);

  await deleteByIndexCursor(tx.objectStore('chapterProgress').index('seriesId'), seriesId);
  await deleteByIndexCursor(tx.objectStore('translationCache').index('seriesId'), seriesId);
  await deleteByIndexCursor(tx.objectStore('relation_events').index('seriesId'), seriesId);
  await deleteByIndexCursor(tx.objectStore('geometry_cache').index('seriesId'), seriesId);
  await deleteByIndexCursor(tx.objectStore('repair_states').index('seriesId'), seriesId);

  const jobStore = tx.objectStore('jobs');
  await new Promise((resolve, reject) => {
    const req = jobStore.openCursor();
    req.onsuccess = (e) => {
      const c = e.target.result;
      if (!c) return resolve();
      if (c.value.seriesId === seriesId) {
        c.update({ ...c.value, status: 'cancelled', updatedAt: Date.now() });
      }
      c.continue();
    };
    req.onerror = () => reject(req.error);
  });

  await txDone(tx);
  return { dataEpoch: nextEpoch };
}

export async function clearAllData() {
  const nextEpoch = await bumpDataEpoch();
  const db = await openDB();
  const tx = db.transaction(
    [
      'translationCache',
      'seriesMemory',
      'chapterProgress',
      'jobs',
      'relation_events',
      'geometry_cache',
      'repair_states'
    ],
    'readwrite'
  );
  tx.objectStore('translationCache').clear();
  tx.objectStore('seriesMemory').clear();
  tx.objectStore('chapterProgress').clear();
  tx.objectStore('jobs').clear();
  tx.objectStore('relation_events').clear();
  tx.objectStore('geometry_cache').clear();
  tx.objectStore('repair_states').clear();
  await txDone(tx);
  await setMeta('metrics', {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    retries: 0,
    cacheHits: 0,
    totalLatencyMs: 0,
    lastUpdatedAt: Date.now()
  });
  return { dataEpoch: nextEpoch };
}

export async function getStorageSummary() {
  const db = await openDB();
  const tx = db.transaction(
    [
      'translationCache',
      'seriesMemory',
      'chapterProgress',
      'jobs',
      'relation_events',
      'geometry_cache',
      'repair_states'
    ],
    'readonly'
  );
  const [
    cacheCount,
    seriesCount,
    chapterCount,
    jobCount,
    relationEventCount,
    geometryCacheCount,
    repairStateCount
  ] = await Promise.all([
    reqToPromise(tx.objectStore('translationCache').count()),
    reqToPromise(tx.objectStore('seriesMemory').count()),
    reqToPromise(tx.objectStore('chapterProgress').count()),
    reqToPromise(tx.objectStore('jobs').count()),
    reqToPromise(tx.objectStore('relation_events').count()),
    reqToPromise(tx.objectStore('geometry_cache').count()),
    reqToPromise(tx.objectStore('repair_states').count())
  ]);
  const metrics = await getMetrics();
  return {
    cacheCount,
    seriesCount,
    chapterCount,
    jobCount,
    relationEventCount,
    geometryCacheCount,
    repairStateCount,
    metrics
  };
}
