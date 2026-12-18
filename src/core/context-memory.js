export const MAX_SUMMARY_CHARS = 420;
export const MAX_RECENT_LINES = 4;

/**
 * Stable deterministic JSON serializer (sorted object keys) for cache/context hashing.
 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`);
  return `{${pairs.join(',')}}`;
}

/**
 * SHA-256 hex digest using standard WebCrypto (works in Chrome MV3 Service Worker & Node 22+).
 */
export async function sha256Hex(input) {
  const data =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Infers seriesId & chapterId from common comic URL patterns.
 * Falls back to document-scoped ID if ambiguous so different stories never mix.
 */
export function deriveScopeIds(urlString) {
  try {
    const u = new URL(urlString);
    const host = u.host.toLowerCase();
    const segments = u.pathname.split('/').filter(Boolean);

    // Match explicit chapter segment: chapter-39, chap-12, ch-5, ep-10, episode-4, c12
    const chapterIdx = segments.findIndex((seg) =>
      /^(?:chapter|chap|ch|episode|ep|chuong|c)[-_.]?(\d+(?:\.\d+)?)$/i.test(seg)
    );

    if (chapterIdx >= 1) {
      const chSeg = segments[chapterIdx];
      const match = chSeg.match(/(\d+(?:\.\d+)?)/);
      const chapterNumber = match ? Number(match[1]) : null;
      const seriesPath = segments.slice(0, chapterIdx).join('/');
      return {
        seriesId: `${host}/${seriesPath}`,
        chapterId: chSeg.toLowerCase(),
        chapterNumber,
        isScopedToDocument: false
      };
    }

    // Match query param chapter_no / episode_no (e.g. Webtoons)
    const epParam = u.searchParams.get('episode_no') || u.searchParams.get('chapter');
    const titleParam = u.searchParams.get('title_no') || u.searchParams.get('manga');
    if (epParam && (titleParam || segments.length >= 2)) {
      const seriesPart = titleParam ? `title-${titleParam}` : segments.slice(0, 2).join('/');
      const num = Number(epParam);
      return {
        seriesId: `${host}/${seriesPart}`,
        chapterId: `ep-${epParam}`,
        chapterNumber: Number.isFinite(num) ? num : null,
        isScopedToDocument: false
      };
    }

    // Ambiguous URL -> isolate to current document scope so stories never mix
    const docScope = `doc:${host}${u.pathname}${u.search}`;
    return {
      seriesId: docScope,
      chapterId: 'doc',
      chapterNumber: null,
      isScopedToDocument: true
    };
  } catch {
    return {
      seriesId: 'doc:unknown',
      chapterId: 'doc',
      chapterNumber: null,
      isScopedToDocument: true
    };
  }
}

export function createEmptySeriesMemory(seriesId) {
  return {
    seriesId,
    glossaryVersion: 1,
    timelineVersion: 1,
    direction: 'auto', // 'auto' | 'rtl' | 'ltr'
    stylePreset: 'auto',
    characters: [], // Layer 1: { id, name, aliases: [], locked: false }
    relationships: [], // Layer 2: { speakerId, listenerId, self, other, relationship, locked: false }
    terms: [], // { source, target, locked: false }
    updatedAt: Date.now()
  };
}

export function createEmptyChapterState(seriesId, chapterId, chapterNumber = null) {
  return {
    key: `${seriesId}::${chapterId}`,
    seriesId,
    chapterId,
    chapterNumber,
    snapshotsByPage: {}, // pageIndex -> { preContextHash, postContextHash, sceneSummary, recentLines, missingContext, needsReview, updatedAt }
    lastMainPageIndex: -1,
    updatedAt: Date.now()
  };
}

/**
 * Layer 3 (Scene Memory): holds ephemeral scene tone/emotion overrides that NEVER mutate long-term memory.
 */
export function createSceneMemory({ sceneSummary = '', recentLines = [], sceneOverrides = [] } = {}) {
  return {
    sceneSummary: String(sceneSummary || ''),
    recentLines: Array.isArray(recentLines) ? recentLines.slice(-MAX_RECENT_LINES) : [],
    sceneOverrides: Array.isArray(sceneOverrides) ? [...sceneOverrides] : []
  };
}

/**
 * Compares two timeline points (chapterOrder, pageIndex, bubbleOrder).
 * Returns < 0 if a < b, 0 if equal, > 0 if a > b.
 */
export function compareTimelinePoints(a, b) {
  const chA = Number(a?.chapterOrder ?? 0);
  const chB = Number(b?.chapterOrder ?? 0);
  if (chA !== chB) return chA - chB;

  const pgA = Number(a?.pageIndex ?? 0);
  const pgB = Number(b?.pageIndex ?? 0);
  if (pgA !== pgB) return pgA - pgB;

  const bbA = Number(a?.bubbleOrder ?? 0);
  const bbB = Number(b?.bubbleOrder ?? 0);
  return bbA - bbB;
}

/**
 * Layer 4 (Timeline Memory): canonical RelationEvent factory keyed by
 * (seriesId, chapterOrder, pageIndex, bubbleOrder, version) with deterministic dedupKey.
 */
export function createRelationEvent({
  seriesId = '',
  chapterOrder = 0,
  pageIndex = 0,
  bubbleOrder = 1,
  speakerId,
  listenerId,
  self,
  other,
  relationship = '',
  status = 'verified',
  evidence = null,
  version = 1,
  effective = true,
  eventId = null
}) {
  const ch = Number.isFinite(Number(chapterOrder)) ? Number(chapterOrder) : 0;
  const pg = Number.isFinite(Number(pageIndex)) ? Number(pageIndex) : 0;
  const bb = Number.isFinite(Number(bubbleOrder)) ? Number(bubbleOrder) : 1;
  const ver = Number.isFinite(Number(version)) ? Number(version) : 1;
  const sId = String(speakerId || '').trim();
  const lId = String(listenerId || '').trim();
  const selfP = String(self || '').trim();
  const otherP = String(other || '').trim();

  const pairKey = `${seriesId}::${sId}->${lId}`;
  const dedupKey = `${seriesId}::${ch}::${pg}::${bb}::${sId}->${lId}::${selfP.toLowerCase()}/${otherP.toLowerCase()}`;
  const canonicalId = eventId || `${seriesId}::ch${ch}::p${pg}::b${bb}::${sId}->${lId}`;

  return {
    eventId: canonicalId,
    dedupKey,
    seriesId: String(seriesId || ''),
    chapterKey: `${seriesId}::ch${ch}`,
    pairKey,
    chapterOrder: ch,
    pageIndex: pg,
    bubbleOrder: bb,
    speakerId: sId,
    listenerId: lId,
    self: selfP,
    other: otherP,
    relationship: String(relationship || '').trim(),
    status, // 'verified' | 'invalidated'
    evidence: evidence || null,
    version: ver,
    effective: Boolean(effective),
    createdAt: Date.now()
  };
}

function normalizeTimelinePoint(pt, defaultBubbleOrder = 1) {
  if (!pt || typeof pt !== 'object') return null;
  if (pt.chapterOrder === undefined && pt.pageIndex === undefined && pt.bubbleOrder === undefined) {
    return null;
  }
  return {
    chapterOrder: Number.isFinite(Number(pt.chapterOrder)) ? Number(pt.chapterOrder) : 0,
    pageIndex: Number.isFinite(Number(pt.pageIndex)) ? Number(pt.pageIndex) : 0,
    bubbleOrder: Number.isFinite(Number(pt.bubbleOrder)) ? Number(pt.bubbleOrder) : defaultBubbleOrder
  };
}

function normalizeDatedEntry(raw, fallbackPoint = null) {
  if (typeof raw === 'string') {
    const value = raw.trim();
    if (!value) return null;
    const pt = normalizeTimelinePoint(fallbackPoint);
    return pt ? { value, revealedAt: pt } : { value, revealedAt: null };
  }
  if (raw && typeof raw === 'object') {
    const value = typeof raw.value === 'string' ? raw.value.trim() : '';
    if (!value) return null;
    const pt = normalizeTimelinePoint(raw.revealedAt || raw.firstSeen || fallbackPoint);
    return {
      value,
      revealedAt: pt,
      ...(raw.locked ? { locked: true } : {})
    };
  }
  return null;
}

function isRevealedAtOrBefore(point, target, locked = false) {
  if (locked) return true;
  const normPt = normalizeTimelinePoint(point, 1);
  if (!normPt) return true;
  return compareTimelinePoints(normPt, target) <= 0;
}

function mergeDatedEntries(existingList, incomingList, fallbackPoint, excludeNormValue = null) {
  const byNorm = new Map();
  const upsert = (raw, pt) => {
    const entry = normalizeDatedEntry(raw, pt);
    if (!entry) return;
    const k = normName(entry.value);
    if (!k || (excludeNormValue && k === excludeNormValue)) return;
    const prev = byNorm.get(k);
    if (!prev) {
      byNorm.set(k, entry);
      return;
    }
    const mergedLocked = Boolean(prev.locked || entry.locked);
    let earliest = prev.revealedAt;
    if (!earliest || !entry.revealedAt) {
      earliest = null; // undated/global visibility is strictly earlier than a future reveal
    } else if (compareTimelinePoints(entry.revealedAt, earliest) < 0) {
      earliest = entry.revealedAt;
    }
    byNorm.set(k, {
      value: prev.value,
      revealedAt: earliest,
      ...(mergedLocked ? { locked: true } : {})
    });
  };

  for (const item of Array.isArray(existingList) ? existingList : []) {
    upsert(item, null);
  }
  for (const item of Array.isArray(incomingList) ? incomingList : []) {
    upsert(item, fallbackPoint);
  }

  return [...byNorm.values()].map((entry) =>
    entry.revealedAt || entry.locked ? entry : entry.value
  );
}

function resolveCharacterAtTarget(ch, target) {
  if (!ch || !ch.id) return null;
  const locked = Boolean(ch.locked);

  // Exclude characters first introduced strictly after target unless user-locked
  if (!isRevealedAtOrBefore(ch.firstSeen, target, locked)) {
    return null;
  }

  // Resolve visible nameHistory entries <= target
  const rawNameHistory = Array.isArray(ch.nameHistory) && ch.nameHistory.length > 0
    ? ch.nameHistory
    : ch.name
      ? [{ value: ch.name, revealedAt: ch.firstSeen || null, locked }]
      : [];

  const visibleNames = rawNameHistory
    .map((entry) => normalizeDatedEntry(entry, ch.firstSeen || null))
    .filter((entry) => entry && isRevealedAtOrBefore(entry.revealedAt, target, locked || Boolean(entry.locked)))
    .sort((a, b) => {
      if (!a.revealedAt && !b.revealedAt) return 0;
      if (!a.revealedAt) return -1;
      if (!b.revealedAt) return 1;
      return compareTimelinePoints(a.revealedAt, b.revealedAt);
    });

  const resolvedName = locked
    ? String(ch.name || '').trim()
    : (visibleNames[0]?.value || (!ch.firstSeen ? String(ch.name || '').trim() : ''));
  if (!resolvedName) return null;

  const resolvedNameNorm = normName(resolvedName);
  const aliasSet = new Map();
  const addVisibleAlias = (entry) => {
    if (!entry) return;
    if (!isRevealedAtOrBefore(entry.revealedAt, target, Boolean(entry.locked))) return;
    const k = normName(entry.value);
    if (!k || k === resolvedNameNorm) return;
    if (!aliasSet.has(k)) aliasSet.set(k, entry.value);
  };

  // Secondary visible names from nameHistory (e.g. real name revealed at Ch 80, only visible >= Ch 80)
  for (const vn of visibleNames.slice(1)) {
    addVisibleAlias(vn);
  }
  for (const rawAlias of Array.isArray(ch.aliases) ? ch.aliases : []) {
    addVisibleAlias(normalizeDatedEntry(rawAlias, null));
  }

  const rawRoles = Array.isArray(ch.roleHistory)
    ? ch.roleHistory
    : ch.role
      ? [{ value: ch.role, revealedAt: ch.roleRevealedAt || ch.firstSeen || null, locked }]
      : [];
  const visibleRoles = rawRoles
    .map((entry) => normalizeDatedEntry(entry, ch.firstSeen || null))
    .filter((entry) => entry && isRevealedAtOrBefore(entry.revealedAt, target, Boolean(entry.locked)))
    .sort((a, b) => {
      if (!a.revealedAt && !b.revealedAt) return 0;
      if (!a.revealedAt) return -1;
      if (!b.revealedAt) return 1;
      return compareTimelinePoints(a.revealedAt, b.revealedAt);
    });
  const resolvedRole = visibleRoles.length > 0 ? visibleRoles[visibleRoles.length - 1].value : '';

  const visibleFacts = [];
  const seenFacts = new Set();
  for (const rawFact of Array.isArray(ch.facts) ? ch.facts : []) {
    const entry = normalizeDatedEntry(rawFact, null);
    if (!entry || !isRevealedAtOrBefore(entry.revealedAt, target, Boolean(entry.locked))) continue;
    const k = normName(entry.value);
    if (!k || seenFacts.has(k)) continue;
    seenFacts.add(k);
    visibleFacts.push(entry.value);
  }

  return {
    id: ch.id,
    name: resolvedName,
    aliases: [...aliasSet.values()],
    ...(resolvedRole ? { role: resolvedRole } : {}),
    ...(visibleFacts.length > 0 ? { facts: visibleFacts } : {}),
    locked
  };
}

/**
 * Resolves the exact story state at (chapterOrder, pageIndex, bubbleOrder) without leaking
 * any future events, future characters, future aliases/identities, or same-page future events.
 * - Defaults `bubbleOrder` to `0` (strictly BEFORE bubble 1 on `(chapterOrder, pageIndex)` = pre-page state).
 * - Starts from nearest valid prior snapshot strictly <= target (if provided and version-compatible).
 * - Replays verified RelationEvents strictly <= target in chronological order.
 * - Filters Character Memory (`firstSeen`, `nameHistory`, `aliases`, `roleHistory`, `facts`) strictly <= target.
 * - Always enforces user-locked characters, relationships, and terms with top priority.
 */
export function resolveTimelineStateAt({
  seriesMemory = null,
  events = [],
  snapshots = [],
  chapterOrder = 0,
  pageIndex = 0,
  bubbleOrder = 0
} = {}) {
  const target = {
    chapterOrder: Number(chapterOrder) || 0,
    pageIndex: Number(pageIndex) || 0,
    bubbleOrder: Number.isFinite(Number(bubbleOrder)) ? Number(bubbleOrder) : 0
  };

  const base = seriesMemory || createEmptySeriesMemory('');
  const glossaryVersion = base.glossaryVersion || 1;
  const timelineVersion = base.timelineVersion || 1;

  // Find nearest valid prior snapshot strictly <= target with matching glossaryVersion
  let bestSnap = null;
  if (Array.isArray(snapshots)) {
    for (const snap of snapshots) {
      if (!snap || snap.invalidated || snap.needsReview) continue;
      if (snap.glossaryVersion && snap.glossaryVersion !== glossaryVersion) continue;
      if (compareTimelinePoints(snap, target) <= 0) {
        if (!bestSnap || compareTimelinePoints(snap, bestSnap) > 0) {
          bestSnap = snap;
        }
      }
    }
  }

  const relMap = new Map();
  const lockedRelationships = [];
  const legacyUnverifiedRelationships = [];

  // Seed from snapshot relationships if available
  if (bestSnap && Array.isArray(bestSnap.relationships)) {
    for (const r of bestSnap.relationships) {
      if (r?.speakerId && r?.listenerId) {
        relMap.set(`${r.speakerId}->${r.listenerId}`, { ...r });
      }
    }
  }

  // Separate user locks vs user-edited unlocked vs dated AI vs legacy unverified relationships on seriesMemory (BUG-20)
  for (const r of base.relationships || []) {
    if (!r?.speakerId || !r?.listenerId) continue;
    const key = `${r.speakerId}->${r.listenerId}`;
    if (r.locked) {
      lockedRelationships.push({ ...r });
    } else if (r.source === 'user') {
      const effPt =
        normalizeTimelinePoint(r.effectiveFrom, 0) ||
        (r.chapterOrder !== undefined && r.chapterOrder !== null ? normalizeTimelinePoint(r, 0) : null);
      if (!effPt || compareTimelinePoints(effPt, target) <= 0) {
        relMap.set(key, { ...r });
      }
    } else if (r.chapterOrder === undefined || r.chapterOrder === null) {
      legacyUnverifiedRelationships.push({ ...r, unverifiedLegacy: true });
    } else if (compareTimelinePoints(r, target) <= 0) {
      if (!bestSnap || compareTimelinePoints(r, bestSnap) > 0) {
        relMap.set(key, { ...r });
      }
    }
  }

  // Replay verified RelationEvents strictly <= target (and > bestSnap if snapshot used)
  const eligibleEvents = (Array.isArray(events) ? events : [])
    .filter((ev) => {
      if (!ev || ev.status !== 'verified' || ev.effective === false) return false;
      if (base.seriesId && ev.seriesId && ev.seriesId !== base.seriesId) return false;
      if (compareTimelinePoints(ev, target) > 0) return false;
      if (bestSnap && compareTimelinePoints(ev, bestSnap) <= 0) return false;
      return true;
    })
    .sort((a, b) => compareTimelinePoints(a, b) || (Number(a.version || 1) - Number(b.version || 1)));

  for (const ev of eligibleEvents) {
    const key = `${ev.speakerId}->${ev.listenerId}`;
    relMap.set(key, {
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

  // User-locked relationships ALWAYS override replayed model events
  for (const locked of lockedRelationships) {
    relMap.set(`${locked.speakerId}->${locked.listenerId}`, { ...locked });
  }

  // Filter characters, names, aliases, roles, and facts strictly <= target (zero future identity spoilers!)
  const resolvedCharacters = Array.isArray(base.characters)
    ? base.characters.map((c) => resolveCharacterAtTarget(c, target)).filter(Boolean)
    : [];

  return {
    seriesId: base.seriesId,
    glossaryVersion,
    timelineVersion,
    direction: base.direction || 'auto',
    stylePreset: base.stylePreset || 'auto',
    characters: resolvedCharacters,
    relationships: [...relMap.values()],
    lockedRelationships,
    legacyUnverifiedRelationships,
    terms: Array.isArray(base.terms) ? base.terms.map((t) => ({ ...t })) : [],
    appliedEventCount: eligibleEvents.length,
    resolvedAt: target
  };
}

/** Pre-page story state strictly BEFORE bubble 1 on `(chapterOrder, pageIndex)`. */
export function resolvePrePageTimelineState({
  seriesMemory = null,
  events = [],
  snapshots = [],
  chapterOrder = 0,
  pageIndex = 0
} = {}) {
  return resolveTimelineStateAt({
    seriesMemory,
    events,
    snapshots,
    chapterOrder,
    pageIndex,
    bubbleOrder: 0
  });
}

/** Intra-page story state strictly BEFORE `bubbleOrder` on `(chapterOrder, pageIndex)`. */
export function resolveBeforeBubbleTimelineState({
  seriesMemory = null,
  events = [],
  snapshots = [],
  chapterOrder = 0,
  pageIndex = 0,
  bubbleOrder = 1
} = {}) {
  return resolveTimelineStateAt({
    seriesMemory,
    events,
    snapshots,
    chapterOrder,
    pageIndex,
    bubbleOrder: Math.max(0, Number(bubbleOrder) - 1)
  });
}

/** Post-page story state AFTER all bubbles on `(chapterOrder, pageIndex)`. */
export function resolvePostPageTimelineState({
  seriesMemory = null,
  events = [],
  snapshots = [],
  chapterOrder = 0,
  pageIndex = 0
} = {}) {
  return resolveTimelineStateAt({
    seriesMemory,
    events,
    snapshots,
    chapterOrder,
    pageIndex,
    bubbleOrder: Number.MAX_SAFE_INTEGER
  });
}

/**
 * Invalidates downstream timeline events and snapshots from `fromPoint` onward
 * (for Glossary edits, re-translation, or flashback correction) without mutating earlier points.
 */
export function invalidateTimelineFrom({ events = [], snapshots = [], fromPoint, inclusive = false } = {}) {
  const isAffected = (pt) => {
    const cmp = compareTimelinePoints(pt, fromPoint);
    return inclusive ? cmp >= 0 : cmp > 0;
  };

  const activeEvents = [];
  const invalidatedEvents = [];
  for (const ev of Array.isArray(events) ? events : []) {
    if (isAffected(ev)) {
      invalidatedEvents.push({ ...ev, status: 'invalidated', effective: false, needsReview: true });
    } else {
      activeEvents.push({ ...ev });
    }
  }

  const nextSnapshots = (Array.isArray(snapshots) ? snapshots : []).map((snap) =>
    isAffected(snap) ? { ...snap, needsReview: true, invalidated: true } : { ...snap }
  );

  return {
    activeEvents,
    invalidatedEvents,
    snapshots: nextSnapshots
  };
}

function normName(s) {
  return String(s || '')
    .trim()
    .toLowerCase();
}

/**
 * Merges model-emitted memory_update into SeriesMemory.
 * - Character Memory: matches strictly by stable `id`, NEVER merges distinct IDs just by duplicate name.
 * - Stamps timeline metadata (`firstSeen`, `nameHistory`, dated `aliases`, `roleHistory`, `facts`)
 *   when `timelinePoint` is supplied so re-reading earlier chapters NEVER leaks future reveals!
 * - Never overwrites locked characters or locked directed relationships.
 * - Never lets model set `locked: true`.
 * - Ignores `unknown` speakers/listeners for long-term relationships.
 * - Keeps A -> B completely independent from B -> A.
 */
export function mergeSeriesMemory(existingSeries, memoryUpdate, timelinePoint = null) {
  const base = existingSeries
    ? structuredClone(existingSeries)
    : createEmptySeriesMemory('doc:unknown');

  if (!base.timelineVersion) base.timelineVersion = 1;

  if (!memoryUpdate || typeof memoryUpdate !== 'object') {
    return base;
  }

  const effectivePoint = normalizeTimelinePoint(timelinePoint || memoryUpdate.timelinePoint, 1);
  const charById = new Map(base.characters.map((c) => [c.id, c]));

  if (Array.isArray(memoryUpdate.characters)) {
    for (const inc of memoryUpdate.characters) {
      if (!inc || !inc.id || inc.id === 'unknown' || !inc.name?.trim()) continue;
      const incomingId = inc.id.trim();
      const incomingName = inc.name.trim();
      const incPoint = normalizeTimelinePoint(inc.firstSeen || inc.revealedAt || effectivePoint, 1);
      const incomingAliases = Array.isArray(inc.aliases) ? inc.aliases : [];
      const incomingRoles = [
        ...(typeof inc.role === 'string' && inc.role.trim()
          ? [{ value: inc.role.trim(), revealedAt: inc.roleRevealedAt || incPoint }]
          : []),
        ...(Array.isArray(inc.roleHistory) ? inc.roleHistory : [])
      ];
      const incomingFacts = Array.isArray(inc.facts) ? inc.facts : [];

      // Match strictly by stable ID — never merge distinct characters just by duplicate display name
      const existing = charById.get(incomingId);
      if (existing) {
        if (existing.locked) {
          // Locked character: keep name & locked state strictly untouched
          continue;
        }
        // Pull firstSeen earlier if an earlier chapter was visited after a later one
        if (incPoint) {
          const prevFirst = normalizeTimelinePoint(existing.firstSeen, 1);
          if (prevFirst && compareTimelinePoints(incPoint, prevFirst) < 0) {
            existing.firstSeen = incPoint;
          }
        }
        const seedHistory = Array.isArray(existing.nameHistory) && existing.nameHistory.length > 0
          ? existing.nameHistory
          : [{ value: existing.name, revealedAt: normalizeTimelinePoint(existing.firstSeen, 1) }];
        existing.nameHistory = mergeDatedEntries(
          seedHistory,
          [{ value: incomingName, revealedAt: incPoint }],
          incPoint
        );

        const extraAliases = [];
        if (normName(incomingName) !== normName(existing.name)) {
          extraAliases.push(incPoint ? { value: incomingName, revealedAt: incPoint } : incomingName);
        }
        for (const a of incomingAliases) {
          extraAliases.push(a);
        }
        existing.aliases = mergeDatedEntries(
          existing.aliases || [],
          extraAliases,
          incPoint,
          normName(existing.name)
        );

        if (incomingRoles.length > 0) {
          const prevRoles = Array.isArray(existing.roleHistory)
            ? existing.roleHistory
            : existing.role
              ? [{ value: existing.role, revealedAt: normalizeTimelinePoint(existing.firstSeen, 1) }]
              : [];
          existing.roleHistory = mergeDatedEntries(prevRoles, incomingRoles, incPoint);
        }
        if (incomingFacts.length > 0) {
          existing.facts = mergeDatedEntries(existing.facts || [], incomingFacts, incPoint);
        }
      } else {
        const mergedAliases = mergeDatedEntries(
          [],
          incomingAliases,
          incPoint,
          normName(incomingName)
        );
        const created = {
          id: incomingId,
          name: incomingName,
          ...(incPoint ? { firstSeen: incPoint } : {}),
          ...(incPoint ? { nameHistory: [{ value: incomingName, revealedAt: incPoint }] } : {}),
          aliases: mergedAliases,
          ...(incomingRoles.length > 0
            ? { roleHistory: mergeDatedEntries([], incomingRoles, incPoint) }
            : {}),
          ...(incomingFacts.length > 0
            ? { facts: mergeDatedEntries([], incomingFacts, incPoint) }
            : {}),
          locked: false // model can never set locked
        };
        base.characters.push(created);
        charById.set(created.id, created);
      }
    }
  }

  const relKey = (s, l) => `${s}->${l}`;
  const relMap = new Map(base.relationships.map((r) => [relKey(r.speakerId, r.listenerId), r]));

  if (Array.isArray(memoryUpdate.relationships)) {
    for (const rel of memoryUpdate.relationships) {
      if (!rel) continue;
      const speakerId = String(rel.speakerId || '').trim();
      const listenerId = String(rel.listenerId || '').trim();
      if (!speakerId || !listenerId || speakerId === 'unknown' || listenerId === 'unknown') {
        continue;
      }
      if (speakerId === listenerId) continue;

      const key = relKey(speakerId, listenerId);
      const existing = relMap.get(key);
      if (existing) {
        if (existing.locked) {
          // Locked directed pronoun pair: never overwrite
          continue;
        }
        if (rel.self?.trim()) existing.self = rel.self.trim();
        if (rel.other?.trim()) existing.other = rel.other.trim();
        if (rel.relationship?.trim()) existing.relationship = rel.relationship.trim();
        if (effectivePoint) {
          existing.chapterOrder = effectivePoint.chapterOrder;
          existing.pageIndex = effectivePoint.pageIndex;
          existing.bubbleOrder = effectivePoint.bubbleOrder;
        }
      } else if (rel.self?.trim() && rel.other?.trim()) {
        const created = {
          speakerId,
          listenerId,
          self: rel.self.trim(),
          other: rel.other.trim(),
          relationship: (rel.relationship || '').trim(),
          ...(effectivePoint
            ? {
                chapterOrder: effectivePoint.chapterOrder,
                pageIndex: effectivePoint.pageIndex,
                bubbleOrder: effectivePoint.bubbleOrder
              }
            : {}),
          locked: false // model can never set locked
        };
        base.relationships.push(created);
        relMap.set(key, created);
      }
    }
  }

  base.updatedAt = Date.now();
  return base;
}

function isPatchGlossaryEdit(edits) {
  if (!edits || typeof edits !== 'object') return false;
  return (
    Array.isArray(edits.updatedCharacters) ||
    Array.isArray(edits.removedCharacterIds) ||
    Array.isArray(edits.updatedRelationships) ||
    Array.isArray(edits.removedRelationshipKeys) ||
    Array.isArray(edits.updatedTerms) ||
    Array.isArray(edits.removedTermSources)
  );
}

/**
 * Diffs explicit user Glossary edits against persisted SeriesMemory so no-op saves do nothing,
 * multi-tab patch edits never drop unseen AI/other-tab records, and single-character edits
 * never invalidate unrelated relationship timelines (BUG-14, BUG-17, BUG-19).
 */
export function diffGlossaryEdits(existingSeries, edits = {}) {
  const base = existingSeries || createEmptySeriesMemory('');
  const e = edits && typeof edits === 'object' ? edits : {};
  const patchMode = isPatchGlossaryEdit(e);
  const changedCharacters = [];
  const changedRelationships = [];
  const removedRelationships = [];
  const changedTerms = [];
  const changedSettings = [];

  const normAliasValues = (list) =>
    [
      ...new Set(
        (Array.isArray(list) ? list : [])
          .map((a) => (typeof a === 'string' ? a.trim() : typeof a?.value === 'string' ? a.value.trim() : ''))
          .map(normName)
          .filter(Boolean)
      )
    ].sort();

  const oldCharMap = new Map(
    (base.characters || []).filter((c) => c && c.id).map((c) => [String(c.id).trim(), c])
  );
  if (patchMode) {
    for (const rawId of Array.isArray(e.removedCharacterIds) ? e.removedCharacterIds : []) {
      const id = String(rawId || '').trim();
      if (id && oldCharMap.has(id)) changedCharacters.push(id);
    }
    for (const inc of Array.isArray(e.updatedCharacters) ? e.updatedCharacters : []) {
      if (!inc || !inc.id || !String(inc.name || '').trim()) continue;
      const id = String(inc.id).trim();
      const old = oldCharMap.get(id);
      if (!old) {
        changedCharacters.push(id);
        continue;
      }
      const sameName = String(old.name || '').trim() === String(inc.name || '').trim();
      const sameLock = Boolean(old.locked) === Boolean(inc.locked);
      const sameAliases =
        !Array.isArray(inc.aliases) ||
        JSON.stringify(normAliasValues(old.aliases)) === JSON.stringify(normAliasValues(inc.aliases));
      if (!sameName || !sameLock || !sameAliases) {
        if (!changedCharacters.includes(id)) changedCharacters.push(id);
      }
    }
  } else if (Array.isArray(e.characters)) {
    const baseCharIdSet = Array.isArray(e.baseCharacterIds)
      ? new Set(e.baseCharacterIds.map((id) => String(id || '').trim()).filter(Boolean))
      : null;
    const incMap = new Map();
    for (const c of e.characters) {
      if (!c || !c.id || !c.name?.trim()) continue;
      incMap.set(String(c.id).trim(), c);
    }
    for (const id of oldCharMap.keys()) {
      if (!incMap.has(id) && (!baseCharIdSet || baseCharIdSet.has(id))) {
        changedCharacters.push(id);
      }
    }
    for (const [id, inc] of incMap.entries()) {
      const old = oldCharMap.get(id);
      if (!old) {
        changedCharacters.push(id);
        continue;
      }
      const sameName = String(old.name || '').trim() === String(inc.name || '').trim();
      const sameLock = Boolean(old.locked) === Boolean(inc.locked);
      const sameAliases =
        !Array.isArray(inc.aliases) ||
        JSON.stringify(normAliasValues(old.aliases)) === JSON.stringify(normAliasValues(inc.aliases));
      if (!sameName || !sameLock || !sameAliases) {
        changedCharacters.push(id);
      }
    }
  }

  const oldRelMap = new Map();
  for (const r of base.relationships || []) {
    if (!r?.speakerId || !r?.listenerId) continue;
    const pk = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
    oldRelMap.set(pk, {
      self: String(r.self || '').trim(),
      other: String(r.other || '').trim(),
      relationship: String(r.relationship || '').trim(),
      locked: Boolean(r.locked)
    });
  }
  if (patchMode) {
    const readdedPairs = new Set();
    for (const r of Array.isArray(e.updatedRelationships) ? e.updatedRelationships : []) {
      if (!r || !r.speakerId || !r.listenerId || r.speakerId === 'unknown' || r.listenerId === 'unknown') continue;
      const pk = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
      readdedPairs.add(pk);
      const old = oldRelMap.get(pk);
      const inc = {
        self: String(r.self || '').trim(),
        other: String(r.other || '').trim(),
        relationship: String(r.relationship || '').trim(),
        locked: Boolean(r.locked)
      };
      if (
        !old ||
        old.self !== inc.self ||
        old.other !== inc.other ||
        old.relationship !== inc.relationship ||
        old.locked !== inc.locked
      ) {
        changedRelationships.push(pk);
      }
    }
    for (const rawPk of Array.isArray(e.removedRelationshipKeys) ? e.removedRelationshipKeys : []) {
      const pk = String(rawPk || '').trim();
      if (pk && oldRelMap.has(pk) && !readdedPairs.has(pk)) {
        removedRelationships.push(pk);
      }
    }
  } else if (Array.isArray(e.relationships)) {
    const baseRelKeySet = Array.isArray(e.baseRelationshipKeys)
      ? new Set(e.baseRelationshipKeys.map((k) => String(k || '').trim()).filter(Boolean))
      : null;
    const incRelMap = new Map();
    for (const r of e.relationships) {
      if (!r || !r.speakerId || !r.listenerId || r.speakerId === 'unknown' || r.listenerId === 'unknown') continue;
      const pk = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
      incRelMap.set(pk, {
        self: String(r.self || '').trim(),
        other: String(r.other || '').trim(),
        relationship: String(r.relationship || '').trim(),
        locked: Boolean(r.locked)
      });
    }
    for (const [pk, inc] of incRelMap.entries()) {
      const old = oldRelMap.get(pk);
      if (
        !old ||
        old.self !== inc.self ||
        old.other !== inc.other ||
        old.relationship !== inc.relationship ||
        old.locked !== inc.locked
      ) {
        changedRelationships.push(pk);
      }
    }
    for (const pk of oldRelMap.keys()) {
      if (!incRelMap.has(pk) && (!baseRelKeySet || baseRelKeySet.has(pk))) {
        removedRelationships.push(pk);
      }
    }
  }

  const canonTerms = (list) => {
    const m = new Map();
    for (const t of Array.isArray(list) ? list : []) {
      if (!t || !t.source?.trim() || !t.target?.trim()) continue;
      const src = String(t.source).trim();
      m.set(src, { source: src, target: String(t.target).trim(), locked: Boolean(t.locked) });
    }
    return m;
  };
  const oldT = canonTerms(base.terms);
  if (patchMode) {
    const readdedSrc = new Set();
    for (const t of Array.isArray(e.updatedTerms) ? e.updatedTerms : []) {
      if (!t || !t.source?.trim() || !t.target?.trim()) continue;
      const src = String(t.source).trim();
      readdedSrc.add(src);
      const old = oldT.get(src);
      if (!old || old.target !== String(t.target).trim() || old.locked !== Boolean(t.locked)) {
        changedTerms.push(src);
      }
    }
    for (const rawSrc of Array.isArray(e.removedTermSources) ? e.removedTermSources : []) {
      const src = String(rawSrc || '').trim();
      if (src && oldT.has(src) && !readdedSrc.has(src)) changedTerms.push(src);
    }
  } else if (Array.isArray(e.terms)) {
    const incT = canonTerms(e.terms);
    for (const [src, inc] of incT.entries()) {
      const old = oldT.get(src);
      if (!old || old.target !== inc.target || old.locked !== inc.locked) changedTerms.push(src);
    }
    for (const src of oldT.keys()) {
      if (!incT.has(src)) changedTerms.push(src);
    }
  }

  if (e.direction && e.direction !== base.direction) changedSettings.push('direction');
  if (e.stylePreset && e.stylePreset !== base.stylePreset) changedSettings.push('stylePreset');

  return {
    hasChanges:
      changedCharacters.length > 0 ||
      changedRelationships.length > 0 ||
      removedRelationships.length > 0 ||
      changedTerms.length > 0 ||
      changedSettings.length > 0,
    changedCharacters,
    changedRelationships,
    removedRelationships,
    changedTerms,
    changedSettings
  };
}

/**
 * Diffs prior vs new verified RelationEvents for a single page so:
 * - Identical retranslations never invalidate unrelated downstream page/chapter relationships (BUG-15).
 * - Intra-page `bubbleOrder` shifts (e.g. bubble 2 -> bubble 9) are detected separately via `positionsChanged` (BUG-21).
 */
export function diffPageRelationEvents(priorEvents = [], nextEvents = []) {
  const buildMaps = (events) => {
    const sorted = (Array.isArray(events) ? events : [])
      .filter((ev) => ev && ev.status !== 'invalidated' && ev.effective !== false && ev.speakerId && ev.listenerId)
      .slice()
      .sort((a, b) => Number(a.bubbleOrder || 0) - Number(b.bubbleOrder || 0));
    const endMap = new Map();
    const seqMap = new Map();
    for (const ev of sorted) {
      const pk = `${String(ev.speakerId).trim()}->${String(ev.listenerId).trim()}`;
      const normRel = {
        self: normName(ev.self),
        other: normName(ev.other),
        relationship: normName(ev.relationship)
      };
      endMap.set(pk, normRel);
      if (!seqMap.has(pk)) seqMap.set(pk, []);
      seqMap.get(pk).push([
        Number.isFinite(Number(ev.bubbleOrder)) ? Number(ev.bubbleOrder) : 1,
        normRel.self,
        normRel.other,
        normRel.relationship
      ]);
    }
    return { endMap, seqMap };
  };
  const prior = buildMaps(priorEvents);
  const next = buildMaps(nextEvents);
  const allPairs = new Set([...prior.endMap.keys(), ...next.endMap.keys()]);
  const changedPairKeys = [];
  const positionChangedPairKeys = [];
  for (const pk of allPairs) {
    const p = prior.endMap.get(pk);
    const n = next.endMap.get(pk);
    if (!p || !n || p.self !== n.self || p.other !== n.other || p.relationship !== n.relationship) {
      changedPairKeys.push(pk);
    }
    const pSeq = JSON.stringify(prior.seqMap.get(pk) || []);
    const nSeq = JSON.stringify(next.seqMap.get(pk) || []);
    if (pSeq !== nSeq) {
      positionChangedPairKeys.push(pk);
    }
  }
  return {
    relationsChanged: changedPairKeys.length > 0,
    changedPairKeys,
    positionsChanged: positionChangedPairKeys.length > 0,
    positionChangedPairKeys,
    pageEventsChanged: changedPairKeys.length > 0 || positionChangedPairKeys.length > 0
  };
}

/**
 * Applies explicit user edits (patch mode for multi-tab safety OR legacy full-array mode) while preserving
 * character timeline metadata (`firstSeen`, `nameHistory`, dated `aliases`, `roleHistory`, `facts`),
 * tagging user-edited relationships with `source: 'user'` (BUG-20), and skipping no-op saves (BUG-14, BUG-17, BUG-19).
 */
export function applyUserGlossaryEdit(seriesMemory, edits) {
  const diff = diffGlossaryEdits(seriesMemory, edits);
  if (!diff.hasChanges) {
    return seriesMemory;
  }

  const next = structuredClone(seriesMemory || createEmptySeriesMemory(''));
  const patchMode = isPatchGlossaryEdit(edits);

  const mergeCharacterRecord = (c, prev) => {
    const id = String(c.id).trim();
    const newName = String(c.name).trim();
    const newLocked = Boolean(c.locked);

    const prevAliasByNorm = new Map();
    for (const pa of Array.isArray(prev?.aliases) ? prev.aliases : []) {
      const val = typeof pa === 'string' ? pa.trim() : typeof pa?.value === 'string' ? pa.value.trim() : '';
      const k = normName(val);
      if (k && !prevAliasByNorm.has(k)) {
        prevAliasByNorm.set(k, typeof pa === 'object' ? structuredClone(pa) : val);
      }
    }

    let aliases;
    if (!Array.isArray(c.aliases)) {
      aliases = structuredClone(prev?.aliases || []);
    } else {
      const seen = new Set();
      aliases = [];
      for (const raw of c.aliases) {
        const val =
          typeof raw === 'string' ? raw.trim() : typeof raw?.value === 'string' ? raw.value.trim() : '';
        const k = normName(val);
        if (!k || seen.has(k)) continue;
        seen.add(k);
        if (raw && typeof raw === 'object' && raw.revealedAt) {
          aliases.push({ ...structuredClone(raw), value: val });
        } else if (prevAliasByNorm.has(k)) {
          aliases.push(prevAliasByNorm.get(k));
        } else {
          aliases.push(val);
        }
      }
    }

    let nameHistory;
    if (prev?.nameHistory) {
      if (newName === String(prev.name || '').trim()) {
        nameHistory = structuredClone(prev.nameHistory);
      } else {
        const nameNorm = normName(newName);
        nameHistory = [
          { value: newName, revealedAt: null, ...(newLocked ? { locked: true } : {}) },
          ...structuredClone(prev.nameHistory).filter((entry) => {
            const ev = typeof entry === 'string' ? entry : entry?.value;
            return normName(ev) !== nameNorm;
          })
        ];
      }
    } else if (prev && prev.name && newName !== String(prev.name).trim()) {
      nameHistory = [{ value: newName, revealedAt: null, ...(newLocked ? { locked: true } : {}) }];
    }

    return {
      ...(prev?.firstSeen ? { firstSeen: prev.firstSeen } : {}),
      ...(nameHistory ? { nameHistory } : {}),
      ...(prev?.role ? { role: prev.role } : {}),
      ...(prev?.roleRevealedAt ? { roleRevealedAt: prev.roleRevealedAt } : {}),
      ...(prev?.roleHistory ? { roleHistory: prev.roleHistory } : {}),
      ...(prev?.facts ? { facts: prev.facts } : {}),
      id,
      name: newName,
      aliases,
      locked: newLocked
    };
  };

  const mergeRelationshipRecord = (r, prev) => {
    const speakerId = String(r.speakerId).trim();
    const listenerId = String(r.listenerId).trim();
    const self = String(r.self || '').trim();
    const other = String(r.other || '').trim();
    const relationship = String(r.relationship || '').trim();
    const locked = Boolean(r.locked);
    if (
      prev &&
      String(prev.self || '').trim() === self &&
      String(prev.other || '').trim() === other &&
      String(prev.relationship || '').trim() === relationship &&
      Boolean(prev.locked) === locked
    ) {
      return structuredClone(prev);
    }
    const effFrom =
      normalizeTimelinePoint(r.effectiveFrom, 0) ||
      normalizeTimelinePoint(prev?.effectiveFrom, 0);
    return {
      speakerId,
      listenerId,
      self,
      other,
      relationship,
      locked,
      source: 'user',
      ...(effFrom ? { effectiveFrom: effFrom } : {}),
      ...(prev && Number.isFinite(Number(prev.chapterOrder))
        ? {
            chapterOrder: Number(prev.chapterOrder),
            pageIndex: Number.isFinite(Number(prev.pageIndex)) ? Number(prev.pageIndex) : 0,
            bubbleOrder: Number.isFinite(Number(prev.bubbleOrder)) ? Number(prev.bubbleOrder) : 0
          }
        : {})
    };
  };

  const existingCharsById = new Map((next.characters || []).map((c) => [String(c.id).trim(), c]));
  const existingRelByPair = new Map(
    (next.relationships || [])
      .filter((r) => r?.speakerId && r?.listenerId)
      .map((r) => [`${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`, r])
  );

  if (patchMode) {
    // Patch mode: preserve every unseen character/relationship/term added concurrently in another tab or by AI (BUG-19)
    const removedCharIds = new Set(
      (Array.isArray(edits.removedCharacterIds) ? edits.removedCharacterIds : [])
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    );
    const updatedChars = (Array.isArray(edits.updatedCharacters) ? edits.updatedCharacters : []).filter(
      (c) => c && c.id && String(c.name || '').trim()
    );
    const updatedCharIds = new Set(updatedChars.map((c) => String(c.id).trim()));
    const keptChars = (next.characters || []).filter(
      (c) => c?.id && !removedCharIds.has(String(c.id).trim()) && !updatedCharIds.has(String(c.id).trim())
    );
    for (const c of updatedChars) {
      keptChars.push(mergeCharacterRecord(c, existingCharsById.get(String(c.id).trim())));
    }
    if (updatedChars.length > 0 || removedCharIds.size > 0) {
      next.characters = keptChars;
    }

    const removedRelKeys = new Set(
      (Array.isArray(edits.removedRelationshipKeys) ? edits.removedRelationshipKeys : [])
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    );
    const updatedRels = (Array.isArray(edits.updatedRelationships) ? edits.updatedRelationships : []).filter(
      (r) => r && r.speakerId && r.listenerId && r.speakerId !== 'unknown' && r.listenerId !== 'unknown'
    );
    const updatedRelKeys = new Set(
      updatedRels.map((r) => `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`)
    );
    const keptRels = (next.relationships || []).filter((r) => {
      if (!r?.speakerId || !r?.listenerId) return false;
      const pk = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
      return !removedRelKeys.has(pk) && !updatedRelKeys.has(pk);
    });
    for (const r of updatedRels) {
      const pk = `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`;
      keptRels.push(mergeRelationshipRecord(r, existingRelByPair.get(pk)));
    }
    if (updatedRels.length > 0 || removedRelKeys.size > 0) {
      next.relationships = keptRels;
    }

    const removedTermSrc = new Set(
      (Array.isArray(edits.removedTermSources) ? edits.removedTermSources : [])
        .map((s) => String(s || '').trim())
        .filter(Boolean)
    );
    const updatedTerms = (Array.isArray(edits.updatedTerms) ? edits.updatedTerms : []).filter(
      (t) => t && t.source?.trim() && t.target?.trim()
    );
    const updatedTermSrc = new Set(updatedTerms.map((t) => String(t.source).trim()));
    if (updatedTerms.length > 0 || removedTermSrc.size > 0) {
      const keptTerms = (next.terms || []).filter(
        (t) => t?.source && !removedTermSrc.has(String(t.source).trim()) && !updatedTermSrc.has(String(t.source).trim())
      );
      for (const t of updatedTerms) {
        keptTerms.push({ source: String(t.source).trim(), target: String(t.target).trim(), locked: Boolean(t.locked) });
      }
      next.terms = keptTerms;
    }
  } else {
    // Legacy full-array mode (with optional baseCharacterIds/baseRelationshipKeys concurrency protection)
    if (Array.isArray(edits.characters)) {
      const baseCharIdSet = Array.isArray(edits.baseCharacterIds)
        ? new Set(edits.baseCharacterIds.map((id) => String(id || '').trim()).filter(Boolean))
        : null;
      const incoming = edits.characters.filter((c) => c && c.id && c.name?.trim());
      const incIds = new Set(incoming.map((c) => String(c.id).trim()));
      const mergedChars = incoming.map((c) => mergeCharacterRecord(c, existingCharsById.get(String(c.id).trim())));
      if (baseCharIdSet) {
        for (const [id, prev] of existingCharsById.entries()) {
          if (!incIds.has(id) && !baseCharIdSet.has(id)) mergedChars.push(structuredClone(prev));
        }
      }
      next.characters = mergedChars;
    }
    if (Array.isArray(edits.relationships)) {
      const baseRelKeySet = Array.isArray(edits.baseRelationshipKeys)
        ? new Set(edits.baseRelationshipKeys.map((k) => String(k || '').trim()).filter(Boolean))
        : null;
      const incoming = edits.relationships.filter(
        (r) => r && r.speakerId && r.listenerId && r.speakerId !== 'unknown' && r.listenerId !== 'unknown'
      );
      const incKeys = new Set(incoming.map((r) => `${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`));
      const mergedRels = incoming.map((r) =>
        mergeRelationshipRecord(r, existingRelByPair.get(`${String(r.speakerId).trim()}->${String(r.listenerId).trim()}`))
      );
      if (baseRelKeySet) {
        for (const [pk, prev] of existingRelByPair.entries()) {
          if (!incKeys.has(pk) && !baseRelKeySet.has(pk)) mergedRels.push(structuredClone(prev));
        }
      }
      next.relationships = mergedRels;
    }
    if (Array.isArray(edits.terms)) {
      next.terms = edits.terms
        .filter((t) => t && t.source?.trim() && t.target?.trim())
        .map((t) => ({
          source: String(t.source).trim(),
          target: String(t.target).trim(),
          locked: Boolean(t.locked)
        }));
    }
  }

  if (edits.direction) next.direction = edits.direction;
  if (edits.stylePreset) next.stylePreset = edits.stylePreset;

  next.glossaryVersion = (next.glossaryVersion || 1) + 1;
  next.updatedAt = Date.now();
  return next;
}

function isValidSnapshot(snap) {
  return Boolean(snap && !snap.needsReview && !snap.invalidated);
}

/**
 * Resolves the pre-page context for translating `pageIndex`.
 * - Never reads from future pages (> pageIndex).
 * - Never reuses stale `needsReview` or `invalidated` snapshots (BUG-10);
 *   walks back to nearest valid prior snapshot and marks `missingContext: true` when a gap exists.
 * - Chains summary across chapters ONLY when previous chapter is confirmed consecutive.
 */
export function resolvePrePageContext({ chapterState, pageIndex, prevChapterState = null }) {
  const snapshots = chapterState?.snapshotsByPage || {};

  if (pageIndex === 0) {
    // Check if consecutive previous chapter exists
    const isConsecutive =
      prevChapterState &&
      Number.isFinite(prevChapterState.chapterNumber) &&
      Number.isFinite(chapterState?.chapterNumber) &&
      prevChapterState.chapterNumber + 1 === chapterState.chapterNumber &&
      prevChapterState.lastMainPageIndex >= 0;

    if (isConsecutive) {
      const lastIdx = prevChapterState.lastMainPageIndex;
      const lastSnap = prevChapterState.snapshotsByPage?.[lastIdx];
      if (isValidSnapshot(lastSnap)) {
        return {
          sceneSummary: lastSnap.sceneSummary || '',
          recentLines: [], // fresh chapter starts with chained summary, no stale bubble lines
          missingContext: Boolean(lastSnap.missingContext)
        };
      }
      // Last snapshot in prevChapter was invalidated/stale -> find nearest valid earlier snapshot & mark gap
      for (let i = lastIdx - 1; i >= 0; i--) {
        const snap = prevChapterState.snapshotsByPage?.[i];
        if (isValidSnapshot(snap)) {
          return {
            sceneSummary: snap.sceneSummary || '',
            recentLines: [],
            missingContext: true
          };
        }
      }
      return {
        sceneSummary: '',
        recentLines: [],
        missingContext: Boolean(lastSnap)
      };
    }
    return {
      sceneSummary: '',
      recentLines: [],
      missingContext: false
    };
  }

  const immediatePrev = snapshots[pageIndex - 1];
  if (isValidSnapshot(immediatePrev)) {
    return {
      sceneSummary: immediatePrev.sceneSummary || '',
      recentLines: Array.isArray(immediatePrev.recentLines)
        ? immediatePrev.recentLines.slice(-MAX_RECENT_LINES)
        : [],
      missingContext: Boolean(immediatePrev.missingContext)
    };
  }

  // Immediate previous snapshot missing or invalidated/needsReview -> fall back to nearest valid prior page & flag gap
  for (let i = pageIndex - 2; i >= 0; i--) {
    const snap = snapshots[i];
    if (isValidSnapshot(snap)) {
      return {
        sceneSummary: snap.sceneSummary || '',
        recentLines: Array.isArray(snap.recentLines) ? snap.recentLines.slice(-MAX_RECENT_LINES) : [],
        missingContext: true
      };
    }
  }

  // Page jumped ahead or all prior snapshots invalidated -> standalone without borrowing stale/future pages
  return {
    sceneSummary: '',
    recentLines: [],
    missingContext: true
  };
}

/**
 * Computes post-page context snapshot from pre-page context + merged page bubbles + memoryUpdate.
 * Never mutates story memory for partial captureVisibleTab translations.
 */
export function buildPostPageSnapshot(
  preContext,
  { bubbles = [], memoryUpdate = null, isPartialCapture = false, sceneOverrides = null }
) {
  if (isPartialCapture) {
    return structuredClone(preContext);
  }

  const incomingSummary = (memoryUpdate?.scene_summary || '').trim();
  let sceneSummary = preContext.sceneSummary || '';
  if (incomingSummary) {
    if (!sceneSummary) {
      sceneSummary = incomingSummary;
    } else if (incomingSummary.length > 60) {
      // Combine concise rolling history while keeping bounded length
      const combined = `${sceneSummary} ${incomingSummary}`.trim();
      sceneSummary =
        combined.length <= MAX_SUMMARY_CHARS
          ? combined
          : combined.slice(combined.length - MAX_SUMMARY_CHARS).replace(/^\S*\s+/, '');
    } else {
      const combined = `${sceneSummary} ${incomingSummary}`.trim();
      sceneSummary = combined.slice(-MAX_SUMMARY_CHARS);
    }
  }

  // BUG-04 guard: NEVER leak locked-pronoun / needsReview / unverified translations into rolling context!
  const hasViolations = bubbles.some(
    (b) => b && (Boolean(b.lockedViolation) || b.needsReview === true || b.verified === false)
  );
  const spokenLines = bubbles
    .filter(
      (b) =>
        b &&
        b.type !== 'sfx' &&
        !b.lockedViolation &&
        b.needsReview !== true &&
        b.verified !== false &&
        typeof b.translation === 'string' &&
        b.translation.trim()
    )
    .map((b) => ({
      speakerId: b.speakerId || 'unknown',
      listenerId: b.listenerId || 'unknown',
      translation: b.translation.trim()
    }));

  // Keep strictly 4 most recent lines without duplicating on cache restore
  const recentLines = [...(preContext.recentLines || []), ...spokenLines].slice(-MAX_RECENT_LINES);

  const snapshot = {
    sceneSummary,
    recentLines,
    missingContext: Boolean(preContext.missingContext),
    ...(hasViolations ? { hasLockedViolations: true, needsReview: true } : {})
  };
  if (Array.isArray(sceneOverrides) && sceneOverrides.length > 0) {
    snapshot.sceneOverrides = sceneOverrides.slice(-4);
  }
  return snapshot;
}

export async function hashPrePageContext(preContext, seriesMemory) {
  // Hash effective pre-page prompt state deterministically (BUG-12):
  // includes sceneSummary, recentLines, glossaryVersion, effectiveCharacters, effectiveRelationships (both AI-verified and locked), and lockedTerms,
  // while sorting arrays and stripping timestamps/timeline-event metadata so identical prompt states always match cache!
  const normalizeTextList = (list) =>
    (Array.isArray(list) ? list : [])
      .map((item) => (typeof item === 'string' ? item.trim() : typeof item?.value === 'string' ? item.value.trim() : ''))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));

  const effectiveCharacters = (seriesMemory?.characters || [])
    .filter((c) => c && c.id)
    .map((c) => ({
      id: String(c.id).trim(),
      name: String(c.name || '').trim(),
      aliases: normalizeTextList(c.aliases),
      role: String(c.role || '').trim(),
      facts: normalizeTextList(c.facts),
      locked: Boolean(c.locked)
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const effectiveRelationships = (seriesMemory?.relationships || [])
    .filter((r) => r && r.speakerId && r.listenerId)
    .map((r) => ({
      speakerId: String(r.speakerId).trim(),
      listenerId: String(r.listenerId).trim(),
      self: String(r.self || '').trim(),
      other: String(r.other || '').trim(),
      relationship: String(r.relationship || '').trim(),
      locked: Boolean(r.locked)
    }))
    .sort((a, b) => `${a.speakerId}->${a.listenerId}`.localeCompare(`${b.speakerId}->${b.listenerId}`));

  const lockedTerms = (seriesMemory?.terms || [])
    .filter((t) => t?.locked)
    .map((t) => ({ source: String(t.source || '').trim(), target: String(t.target || '').trim() }))
    .sort((a, b) => `${a.source}=>${a.target}`.localeCompare(`${b.source}=>${b.target}`));

  return sha256Hex(
    stableStringify({
      sceneSummary: preContext?.sceneSummary || '',
      recentLines: (preContext?.recentLines || []).map((l) => ({
        speakerId: l?.speakerId || 'unknown',
        listenerId: l?.listenerId || 'unknown',
        translation: String(l?.translation || '').trim()
      })),
      missingContext: Boolean(preContext?.missingContext),
      glossaryVersion: seriesMemory?.glossaryVersion || 1,
      effectiveCharacters,
      effectiveRelationships,
      lockedTerms
    })
  );
}

/**
 * Updates chapter state after completing pageIndex.
 * - Never overwrites main progression if `missingContext` (jumped page).
 * - If re-translating pageIndex changes postContextHash, marks pages > pageIndex as `needsReview: true`.
 */
export function commitPageSnapshotToChapter(
  chapterState,
  { pageIndex, preContextHash, postContextHash, postSnapshot }
) {
  const next = structuredClone(chapterState);
  const existing = next.snapshotsByPage[pageIndex];
  const contextChanged = existing && existing.postContextHash && existing.postContextHash !== postContextHash;

  next.snapshotsByPage[pageIndex] = {
    preContextHash,
    postContextHash,
    sceneSummary: postSnapshot.sceneSummary,
    recentLines: postSnapshot.recentLines,
    missingContext: Boolean(postSnapshot.missingContext),
    needsReview: false,
    updatedAt: Date.now()
  };

  // Only advance main progression if this page is contiguous with main context
  if (!postSnapshot.missingContext && pageIndex >= next.lastMainPageIndex) {
    next.lastMainPageIndex = pageIndex;
  }

  // Flag downstream pages as needing review without auto-retranslating
  if (contextChanged) {
    for (const key of Object.keys(next.snapshotsByPage)) {
      const idx = Number(key);
      if (idx > pageIndex) {
        next.snapshotsByPage[key].needsReview = true;
      }
    }
  }

  next.updatedAt = Date.now();
  return next;
}

/**
 * Computes translation cache key (13 core components + optional timelineVersion).
 */
export async function buildCacheKey({
  imageHash,
  seriesId,
  chapterId,
  pageIndex,
  direction,
  stylePreset,
  glossaryVersion,
  contextHash,
  promptVersion,
  pipelineVersion,
  provider,
  model,
  quality,
  timelineVersion
}) {
  const payload = {
    imageHash,
    seriesId,
    chapterId,
    pageIndex,
    direction,
    stylePreset,
    glossaryVersion,
    contextHash,
    promptVersion,
    pipelineVersion,
    provider,
    model,
    quality
  };
  if (timelineVersion !== undefined && timelineVersion !== null) {
    payload.timelineVersion = timelineVersion;
  }
  return sha256Hex(stableStringify(payload));
}

/**
 * Computes geometry/detector cache key completely separated from translation/display state.
 * Changing font, zoom, display mode, stylePreset, or Glossary never invalidates geometry cache.
 */
export async function buildGeometryCacheKey({
  imageHash,
  slicePlanHash = '',
  detectorVersion = 'v1',
  refinerVersion = 'v1'
}) {
  return sha256Hex(
    stableStringify({
      imageHash: String(imageHash || ''),
      slicePlanHash: String(slicePlanHash || ''),
      detectorVersion: String(detectorVersion || 'v1'),
      refinerVersion: String(refinerVersion || 'v1')
    })
  );
}
