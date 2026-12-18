import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockIndexedDB } from './helpers/mock-env.js';
import {
  REASON_CODES,
  checkLockedViolations,
  validateRelationshipUpdates
} from '../src/core/relationship-policy.js';
import {
  STYLE_PRESETS,
  buildTranslationPrompt,
  buildQualityDetectPrompt,
  buildQualityTranslatePrompt,
  buildMissingTextRepairPrompt
} from '../src/core/prompt-builder.js';
import {
  parseTranslationResponse,
  revalidateMergedPage
} from '../src/core/response-parser.js';
import {
  createEmptySeriesMemory,
  createEmptyChapterState,
  createSceneMemory,
  createRelationEvent,
  resolveTimelineStateAt,
  resolvePrePageTimelineState,
  resolveBeforeBubbleTimelineState,
  resolvePostPageTimelineState,
  resolvePrePageContext,
  commitPageSnapshotToChapter,
  hashPrePageContext,
  invalidateTimelineFrom,
  mergeSeriesMemory,
  applyUserGlossaryEdit,
  diffGlossaryEdits,
  diffPageRelationEvents,
  buildPostPageSnapshot,
  buildCacheKey,
  buildGeometryCacheKey
} from '../src/core/context-memory.js';
import {
  DB_VERSION,
  resetDBConnection,
  getSeriesMemory,
  saveSeriesMemory,
  getCachedTranslation,
  getChapterProgress,
  saveChapterProgress,
  putJob,
  putRelationEvent,
  listRelationEventsForSeries,
  invalidateSeriesTimelineFrom,
  commitUserGlossaryEdit,
  getGeometryCache,
  putGeometryCache,
  getRepairState,
  putRepairState,
  commitTranslationCompletion,
  clearSeriesData,
  getStorageSummary
} from '../src/background/cache-db.js';

// --- 1. Mandatory Timeline Scenario ---

test('Timeline: Ch 1-20 Tớ-cậu -> Ch 21-50 Anh-em -> Ch 45 fight Tôi-cô (sceneOnly) -> Ch 46 Anh-em -> jump back to Ch 5 resolves Tớ-cậu without mutating Ch 46/80', () => {
  const seriesId = 'site/romance-story';
  let series = createEmptySeriesMemory(seriesId);
  series = mergeSeriesMemory(series, {
    characters: [
      { id: 'c01', name: 'Minh', aliases: [] },
      { id: 'c02', name: 'Lan', aliases: [] }
    ],
    relationships: []
  });

  // Ch 1: confirmed Tớ - cậu (verified speech c01 -> c02)
  const ch1Res = parseTranslationResponse(
    JSON.stringify({
      bubbles: [
        {
          order: 1,
          bubble_box: [100, 100, 260, 360],
          text_box: [120, 120, 240, 340],
          type: 'speech',
          emotion: 'friendly',
          speakerId: 'c01',
          listenerId: 'c02',
          confidence: 0.95,
          original: 'おはよう',
          translation: 'Chào cậu, tớ tới rồi đây!'
        }
      ],
      memory_update: {
        scene_summary: 'Minh chào Lan ở trường.',
        characters: [],
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn cùng lớp' }
        ]
      }
    }),
    {
      seriesMemory: series,
      timelinePoint: { seriesId, chapterOrder: 1, pageIndex: 0 }
    }
  );
  assert.equal(ch1Res.ok, true);
  assert.equal(ch1Res.relationshipPolicy.verifiedEvents.length, 1);
  const evCh1 = createRelationEvent(ch1Res.relationshipPolicy.verifiedEvents[0]);

  // Ch 21: confirmed transition to Anh - em
  const stateBeforeCh21 = resolveTimelineStateAt({
    seriesMemory: series,
    events: [evCh1],
    chapterOrder: 21,
    pageIndex: 0
  });
  const ch21Res = parseTranslationResponse(
    JSON.stringify({
      bubbles: [
        {
          order: 1,
          bubble_box: [100, 100, 260, 360],
          text_box: [120, 120, 240, 340],
          type: 'speech',
          emotion: 'warm',
          speakerId: 'c01',
          listenerId: 'c02',
          confidence: 0.96,
          original: 'これからは俺に任せて',
          translation: 'Từ giờ cứ để anh lo cho em nhé.'
        }
      ],
      memory_update: {
        scene_summary: 'Hai người chính thức hẹn hò và đổi cách xưng hô.',
        characters: [],
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu' }
        ]
      }
    }),
    {
      seriesMemory: series,
      existingRelationships: stateBeforeCh21.relationships,
      timelinePoint: { seriesId, chapterOrder: 21, pageIndex: 0 }
    }
  );
  assert.equal(ch21Res.ok, true);
  assert.equal(ch21Res.relationshipPolicy.verifiedEvents.length, 1);
  const evCh21 = createRelationEvent(ch21Res.relationshipPolicy.verifiedEvents[0]);

  // Ch 45: temporary fight -> Tôi - cô MUST go to sceneOnly, NOT verifiedEvents!
  const stateBeforeCh45 = resolveTimelineStateAt({
    seriesMemory: series,
    events: [evCh1, evCh21],
    chapterOrder: 45,
    pageIndex: 0
  });
  const ch45Res = parseTranslationResponse(
    JSON.stringify({
      bubbles: [
        {
          order: 1,
          bubble_box: [100, 100, 260, 360],
          text_box: [120, 120, 240, 340],
          type: 'speech',
          emotion: 'angry',
          speakerId: 'c01',
          listenerId: 'c02',
          confidence: 0.92,
          original: 'もういい、勝手にしろ！',
          translation: 'Thôi đủ rồi, tôi không nói với cô nữa!'
        }
      ],
      memory_update: {
        scene_summary: 'Hai người cãi nhau kịch liệt.',
        characters: [],
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'tôi', other: 'cô', relationship: 'đang cãi nhau' }
        ]
      }
    }),
    {
      seriesMemory: series,
      existingRelationships: stateBeforeCh45.relationships,
      timelinePoint: { seriesId, chapterOrder: 45, pageIndex: 0 }
    }
  );
  assert.equal(ch45Res.ok, true);
  assert.equal(ch45Res.relationshipPolicy.verifiedEvents.length, 0);
  assert.equal(ch45Res.relationshipPolicy.sceneOnly.length, 1);
  assert.equal(ch45Res.relationshipPolicy.sceneOnly[0].reasonCode, REASON_CODES.TEMPORARY_SCENE_EMOTION);
  assert.equal(ch45Res.relationshipPolicy.sceneOnly[0].self, 'tôi');
  assert.equal(ch45Res.relationshipPolicy.sceneOnly[0].other, 'cô');

  // Layer 3 Scene Memory holds the temporary fight override without mutating timeline events
  const ch45Scene = createSceneMemory({
    sceneSummary: ch45Res.memoryUpdate.scene_summary,
    sceneOverrides: ch45Res.relationshipPolicy.sceneOnly
  });
  assert.equal(ch45Scene.sceneOverrides.length, 1);

  const timelineEvents = [evCh1, evCh21];

  // Ch 46 (reconcile) and Ch 80 MUST still resolve Anh - em (never overwritten by Ch 45 fight!)
  const stateCh46 = resolveTimelineStateAt({
    seriesMemory: series,
    events: timelineEvents,
    chapterOrder: 46,
    pageIndex: 0
  });
  const relCh46 = stateCh46.relationships.find((r) => r.speakerId === 'c01' && r.listenerId === 'c02');
  assert.equal(relCh46.self, 'anh');
  assert.equal(relCh46.other, 'em');

  const stateCh80Before = resolveTimelineStateAt({
    seriesMemory: series,
    events: timelineEvents,
    chapterOrder: 80,
    pageIndex: 3
  });
  assert.equal(stateCh80Before.relationships[0].self, 'anh');
  assert.equal(stateCh80Before.relationships[0].other, 'em');

  // Jump back to Ch 5 after reading Ch 80 -> MUST resolve Tớ - cậu!
  const stateCh5 = resolveTimelineStateAt({
    seriesMemory: series,
    events: timelineEvents,
    chapterOrder: 5,
    pageIndex: 2
  });
  const relCh5 = stateCh5.relationships.find((r) => r.speakerId === 'c01' && r.listenerId === 'c02');
  assert.equal(relCh5.self, 'tớ');
  assert.equal(relCh5.other, 'cậu');
  assert.equal(stateCh5.appliedEventCount, 1);

  // Reverse B->A (c02 -> c01) MUST NEVER be inferred automatically
  assert.equal(
    stateCh5.relationships.some((r) => r.speakerId === 'c02' && r.listenerId === 'c01'),
    false
  );

  // Re-checking Ch 46 & Ch 80 after jumping to Ch 5 -> progress & timeline completely unmutated!
  const stateCh80After = resolveTimelineStateAt({
    seriesMemory: series,
    events: timelineEvents,
    chapterOrder: 80,
    pageIndex: 3
  });
  assert.equal(stateCh80After.relationships[0].self, 'anh');
  assert.equal(stateCh80After.relationships[0].other, 'em');
  assert.equal(timelineEvents.length, 2);
});

// --- 2. Ungrounded Relationship Bug Reproduction & Fix ---

test('Ungrounded relationship: speaker A + listener unknown proposing A->B is REJECTED with 0 leak into context, summary, or memory', () => {
  const series = createEmptySeriesMemory('site/ungrounded');
  const raw = JSON.stringify({
    bubbles: [
      {
        order: 1,
        bubble_box: [100, 100, 260, 360],
        text_box: [120, 120, 240, 340],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'c01',
        listenerId: 'unknown', // listener is UNKNOWN!
        confidence: 0.99, // high confidence alone is NOT enough!
        original: 'もう帰るの？',
        translation: 'Về rồi à?'
      }
    ],
    memory_update: {
      scene_summary: 'c01 gọi c02 là thầy trò thân thiết với xưng hô em/thầy.',
      characters: [
        { id: 'c01', name: 'Aoi', aliases: [] },
        { id: 'c02', name: 'Kenji', aliases: [] }
      ],
      relationships: [
        { speakerId: 'c01', listenerId: 'c02', self: 'em', other: 'thầy', relationship: 'thầy trò' }
      ]
    }
  });

  const parsed = parseTranslationResponse(raw, { seriesMemory: series });
  assert.equal(parsed.ok, true);
  // Translation itself is preserved and usable!
  assert.equal(parsed.bubbles[0].translation, 'Về rồi à?');
  assert.equal(parsed.bubbles[0].speakerId, 'c01');
  assert.equal(parsed.bubbles[0].listenerId, 'unknown');

  // Proposal MUST be rejected with reason code, 0 verified events, 0 sanitized relationships!
  assert.equal(parsed.relationshipPolicy.verifiedEvents.length, 0);
  assert.equal(parsed.relationshipPolicy.rejected.length, 1);
  assert.equal(parsed.relationshipPolicy.rejected[0].reasonCode, REASON_CODES.NO_SAME_DIRECTION_EVIDENCE);
  assert.equal(parsed.memoryUpdate.relationships.length, 0);

  // Scene summary MUST NOT leak the rejected "thầy trò" / "em/thầy" relationship!
  assert.equal(parsed.memoryUpdate.scene_summary.includes('thầy trò'), false);

  // Rolling context snapshot & merged series memory MUST have 0 leaked relationships
  const snap = buildPostPageSnapshot(
    { sceneSummary: '', recentLines: [], missingContext: false },
    { bubbles: parsed.bubbles, memoryUpdate: parsed.memoryUpdate }
  );
  assert.equal(snap.sceneSummary.includes('thầy trò'), false);

  const merged = mergeSeriesMemory(series, parsed.memoryUpdate);
  assert.equal(merged.relationships.length, 0);
});

test('Empty knownCharacterIds MUST NOT allow hallucinated IDs, and co-occurrence alone is rejected', () => {
  // Case A: empty knownCharacterIds + undeclared IDs in bubbles & relationships
  const hallucinated = parseTranslationResponse(
    JSON.stringify({
      bubbles: [
        {
          order: 1,
          bubble_box: [50, 50, 200, 250],
          text_box: [60, 60, 190, 240],
          type: 'speech',
          emotion: 'neutral',
          speakerId: 'ghost_1',
          listenerId: 'ghost_2',
          confidence: 0.99,
          original: 'やあ',
          translation: 'Chào!'
        }
      ],
      memory_update: {
        scene_summary: '',
        characters: [], // NOT declared!
        relationships: [
          { speakerId: 'ghost_1', listenerId: 'ghost_2', self: 'tớ', other: 'cậu', relationship: 'bạn' }
        ]
      }
    })
  );
  assert.equal(hallucinated.ok, true);
  assert.equal(hallucinated.bubbles[0].speakerId, 'unknown');
  assert.equal(hallucinated.bubbles[0].listenerId, 'unknown');
  assert.equal(hallucinated.memoryUpdate.relationships.length, 0);
  assert.equal(hallucinated.relationshipPolicy.rejected[0].reasonCode, REASON_CODES.UNDECLARED_CHARACTER);

  // Case B: Co-occurrence only (A speaks to unknown, B speaks to unknown -> NO A->B evidence)
  const coOccur = validateRelationshipUpdates({
    bubbles: [
      { order: 1, type: 'speech', speakerId: 'c01', listenerId: 'unknown', emotion: 'neutral', translation: 'Đi thôi.' },
      { order: 2, type: 'speech', speakerId: 'c02', listenerId: 'unknown', emotion: 'neutral', translation: 'Ừ.' }
    ],
    memoryUpdate: {
      scene_summary: '',
      characters: [
        { id: 'c01', name: 'A', aliases: [] },
        { id: 'c02', name: 'B', aliases: [] }
      ],
      relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'anh em' }]
    }
  });
  assert.equal(coOccur.verifiedEvents.length, 0);
  assert.equal(coOccur.rejected[0].reasonCode, REASON_CODES.CO_OCCURRENCE_ONLY);

  // Case C: Re-validation after slice merge accepts A->B once merged bubbles contain A->B speech
  const mergedCheck = revalidateMergedPage({
    bubbles: [
      { order: 1, type: 'speech', speakerId: 'c01', listenerId: 'c02', emotion: 'neutral', translation: 'Chào cậu!' }
    ],
    memoryUpdate: {
      scene_summary: '',
      characters: [
        { id: 'c01', name: 'A', aliases: [] },
        { id: 'c02', name: 'B', aliases: [] }
      ],
      relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn' }]
    }
  });
  assert.equal(mergedCheck.relationshipPolicy.verifiedEvents.length, 1);
  assert.equal(mergedCheck.memoryUpdate.relationships.length, 1);

  // Case D: Repair composite image MUST NEVER emit long-term relationships
  const repairCheck = revalidateMergedPage({
    bubbles: [
      { order: 1, type: 'speech', speakerId: 'c01', listenerId: 'c02', emotion: 'neutral', translation: 'Chào cậu!' }
    ],
    memoryUpdate: {
      scene_summary: '',
      characters: [
        { id: 'c01', name: 'A', aliases: [] },
        { id: 'c02', name: 'B', aliases: [] }
      ],
      relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn' }]
    },
    isRepair: true
  });
  assert.equal(repairCheck.relationshipPolicy.verifiedEvents.length, 0);
  assert.equal(
    repairCheck.relationshipPolicy.rejected[0].reasonCode,
    REASON_CODES.REPAIR_IMAGE_NO_LONG_TERM_MEMORY
  );
});

// --- 3. User Lock 100% Enforcement + Violation Flagging Without Blind String Replace ---

test('User locks: 100% protected in prompt & memory, flags violations without blind string replace in quotes/narration/thoughts', () => {
  let series = createEmptySeriesMemory('site/locked-test');
  series = applyUserGlossaryEdit(series, {
    characters: [
      { id: 'c01', name: 'Kindaichi', aliases: ['Kim Điền Nhất'], locked: true },
      { id: 'c02', name: 'Miyuki', aliases: [], locked: false }
    ],
    relationships: [
      { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn thân', locked: true }
    ],
    terms: [{ source: '金田一', target: 'Kindaichi', locked: true }]
  });

  // 1) Locked entries MUST appear before unlocked items and never be truncated in prompts
  const manyUnlocked = Array.from({ length: 50 }, (_, i) => ({
    id: `u${i}`,
    name: `Extra ${i}`,
    aliases: [],
    locked: false
  }));
  const prompt = buildTranslationPrompt({
    stylePreset: 'romance',
    seriesMemory: { ...series, characters: [...manyUnlocked, ...series.characters] }
  });
  assert.match(prompt.userText, /c01: Kindaichi.*\[KHÓA/);
  assert.match(prompt.userText, /c01 -> c02: tự xưng "tớ", gọi đối phương "cậu".*\[KHÓA/);
  assert.match(prompt.systemInstruction, /THỨ TỰ ƯU TIÊN/);
  assert.match(prompt.systemInstruction, /Về rồi à\?/);
  assert.ok(STYLE_PRESETS.romance && STYLE_PRESETS.historical);

  const repairPrompt = buildMissingTextRepairPrompt({
    cells: [{ cellId: 'R1' }],
    seriesMemory: series
  });
  assert.match(repairPrompt.systemInstruction, /DỮ LIỆU cần dịch/);
  assert.match(repairPrompt.systemInstruction, /"relationships": \[\]/);
  assert.match(repairPrompt.userText, /\[KHÓA/);

  // 2) Violation flagging WITHOUT blind string-replace!
  const bubbles = [
    // Speech violating locked tớ/cậu by using tôi/cô -> MUST flag lockedViolation & keep translation untouched!
    {
      order: 1,
      type: 'speech',
      speakerId: 'c01',
      listenerId: 'c02',
      emotion: 'neutral',
      original: '君に用がある',
      translation: 'Tôi có chuyện cần nói với cô.'
    },
    // Speech quoting someone else ("Tôi không biết") while using tớ/cậu outside quotes -> NO violation!
    {
      order: 2,
      type: 'speech',
      speakerId: 'c01',
      listenerId: 'c02',
      emotion: 'neutral',
      original: '「私は知らない」ってさ',
      translation: 'Cậu nghe rồi đấy, hắn bảo "Tôi không biết" cơ mà!'
    },
    // Narration & thought bubbles -> MUST NOT be flagged for spoken pronoun pair!
    {
      order: 3,
      type: 'thought',
      speakerId: 'c01',
      listenerId: 'c02',
      emotion: 'tense',
      original: '俺はどうすれば…',
      translation: 'Tôi phải làm sao đây…'
    },
    {
      order: 4,
      type: 'narration',
      speakerId: 'c01',
      listenerId: 'c02',
      emotion: 'neutral',
      original: '彼は去った',
      translation: 'Anh ta đã rời đi.'
    }
  ];

  const { bubbles: checked, violations } = checkLockedViolations(bubbles, series);
  // Bubble 1 flagged, translation NOT mutated
  assert.equal(checked[0].translation, 'Tôi có chuyện cần nói với cô.');
  assert.equal(checked[0].lockedViolation?.code, 'LOCKED_PRONOUN_VIOLATION');
  assert.equal(checked[0].needsReview, true);
  assert.equal(checked[0].verified, false);

  // Bubbles 2, 3, 4 NOT falsely flagged & NOT mutated
  assert.equal(checked[1].lockedViolation, undefined);
  assert.equal(checked[2].lockedViolation, undefined);
  assert.equal(checked[3].lockedViolation, undefined);
  assert.equal(violations.length, 1);

  // 3) Model proposing to overwrite locked c01->c02 is rejected AND violating bubble cannot be evidence
  const policy = validateRelationshipUpdates({
    bubbles: [bubbles[0]],
    memoryUpdate: {
      scene_summary: '',
      characters: [{ id: 'c01', name: 'Kim Điền Nhất', aliases: [] }],
      relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tôi', other: 'cô', relationship: 'lạ' }]
    },
    seriesMemory: series
  });
  assert.equal(policy.verifiedEvents.length, 0);
  assert.ok(policy.rejected.some((r) => r.reasonCode === REASON_CODES.LOCKED_CHARACTER_PROTECTED));
  assert.ok(policy.rejected.some((r) => r.reasonCode === REASON_CODES.LOCKED_RELATIONSHIP_PROTECTED));

  // 4) Character Memory NEVER merges two distinct IDs just because they share a duplicate name
  const dupNameSeries = mergeSeriesMemory(createEmptySeriesMemory('site/dup'), {
    characters: [
      { id: 'c01', name: 'Ken', aliases: [] },
      { id: 'c02', name: 'Ken', aliases: ['Ken (bố)'] }
    ],
    relationships: []
  });
  assert.equal(dupNameSeries.characters.length, 2);
  assert.deepEqual(
    dupNameSeries.characters.map((c) => c.id),
    ['c01', 'c02']
  );
});

test('Timeline invalidation & separate geometry vs translation cache keys', async () => {
  const ev1 = createRelationEvent({
    seriesId: 's1',
    chapterOrder: 1,
    pageIndex: 0,
    bubbleOrder: 1,
    speakerId: 'c01',
    listenerId: 'c02',
    self: 'tớ',
    other: 'cậu'
  });
  const ev2 = createRelationEvent({
    seriesId: 's1',
    chapterOrder: 10,
    pageIndex: 2,
    bubbleOrder: 1,
    speakerId: 'c01',
    listenerId: 'c02',
    self: 'anh',
    other: 'em'
  });

  const inv = invalidateTimelineFrom({
    events: [ev1, ev2],
    snapshots: [
      { chapterOrder: 1, pageIndex: 0, bubbleOrder: 5 },
      { chapterOrder: 10, pageIndex: 2, bubbleOrder: 1 }
    ],
    fromPoint: { chapterOrder: 5, pageIndex: 0, bubbleOrder: 0 }
  });
  assert.equal(inv.activeEvents.length, 1);
  assert.equal(inv.invalidatedEvents.length, 1);
  assert.equal(inv.invalidatedEvents[0].chapterOrder, 10);
  assert.equal(inv.snapshots[0].needsReview, undefined);
  assert.equal(inv.snapshots[1].needsReview, true);

  // Geometry cache key is independent of translation settings (glossary/style/model)
  const g1 = await buildGeometryCacheKey({ imageHash: 'imgA', slicePlanHash: 'sp1', detectorVersion: 'v1', refinerVersion: 'v1' });
  const g2 = await buildGeometryCacheKey({ imageHash: 'imgA', slicePlanHash: 'sp1', detectorVersion: 'v1', refinerVersion: 'v1' });
  const g3 = await buildGeometryCacheKey({ imageHash: 'imgA', slicePlanHash: 'sp1', detectorVersion: 'v2', refinerVersion: 'v1' });
  assert.equal(g1, g2);
  assert.notEqual(g1, g3);

  const t1 = await buildCacheKey({
    imageHash: 'imgA',
    seriesId: 's1',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: 'ctx',
    promptVersion: 'v2.0',
    pipelineVersion: 'v2.0',
    provider: 'gemini',
    model: 'm1',
    quality: 'balanced',
    timelineVersion: 1
  });
  const t2 = await buildCacheKey({
    imageHash: 'imgA',
    seriesId: 's1',
    chapterId: 'ch-1',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: 'ctx',
    promptVersion: 'v2.0',
    pipelineVersion: 'v2.0',
    provider: 'gemini',
    model: 'm1',
    quality: 'balanced',
    timelineVersion: 2
  });
  assert.notEqual(t1, t2);
});

// --- 4. DB v1 -> v2 Safe Migration + Delete-Series Full Cleanup + Two-Tab Commit Idempotency ---

test('DB v1 -> v2 safe migration preserves old Glossary/cache/progress, deduplicates two-tab commits, and delete-series cleans all v2 stores', async () => {
  assert.equal(DB_VERSION, 2);
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  // 1) Seed a realistic v1 database BEFORE opening with v2 cache-db.js
  await new Promise((resolve, reject) => {
    const req = indexedDB.open('ComicLensDB', 1);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      const tc = db.createObjectStore('translationCache', { keyPath: 'cacheKey' });
      tc.createIndex('lastAccessAt', 'lastAccessAt');
      tc.createIndex('seriesId', 'seriesId');
      const jobs = db.createObjectStore('jobs', { keyPath: 'jobId' });
      jobs.createIndex('status', 'status');
      jobs.createIndex('chapterKey', 'chapterKey');
      jobs.createIndex('updatedAt', 'updatedAt');
      db.createObjectStore('seriesMemory', { keyPath: 'seriesId' });
      const cp = db.createObjectStore('chapterProgress', { keyPath: 'key' });
      cp.createIndex('seriesId', 'seriesId');
      db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = (e) => {
      const db = e.target.result;
      const tx = db.transaction(['seriesMemory', 'translationCache', 'chapterProgress', 'meta'], 'readwrite');
      tx.objectStore('seriesMemory').put({
        seriesId: 'site/old-series',
        glossaryVersion: 3,
        characters: [{ id: 'c01', name: 'LockedHero', aliases: [], locked: true }],
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn', locked: true }
        ],
        terms: []
      });
      tx.objectStore('translationCache').put({
        cacheKey: 'legacy-cache-1',
        seriesId: 'site/old-series',
        bubbles: [{ order: 1, translation: 'Old cached line' }],
        lastAccessAt: 1000
      });
      tx.objectStore('chapterProgress').put({
        key: 'site/old-series::ch-1',
        seriesId: 'site/old-series',
        chapterId: 'ch-1',
        lastMainPageIndex: 4,
        snapshotsByPage: {}
      });
      tx.objectStore('meta').put({ key: 'dataEpoch', value: 1 });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });

  // 2) Open with v2 cache-db.js -> all v1 data MUST be preserved intact!
  resetDBConnection();
  const migratedSeries = await getSeriesMemory('site/old-series');
  assert.equal(migratedSeries.glossaryVersion, 3);
  assert.equal(migratedSeries.characters[0].name, 'LockedHero');
  assert.equal(migratedSeries.characters[0].locked, true);

  const migratedCache = await getCachedTranslation('legacy-cache-1');
  assert.equal(migratedCache.bubbles[0].translation, 'Old cached line');

  const migratedProgress = await getChapterProgress('site/old-series', 'ch-1');
  assert.equal(migratedProgress.lastMainPageIndex, 4);

  // 3) Two-tab concurrent commit idempotency: same RelationEvent committed by two jobs -> deduplicated to 1!
  const seriesA = 'site/two-tab';
  await saveSeriesMemory(createEmptySeriesMemory(seriesA));
  await putJob({ jobId: 'tab1-job', seriesId: seriesA, status: 'running', configVersion: 1 });
  await putJob({ jobId: 'tab2-job', seriesId: seriesA, status: 'running', configVersion: 1 });

  const sharedEvent = createRelationEvent({
    seriesId: seriesA,
    chapterOrder: 1,
    pageIndex: 0,
    bubbleOrder: 1,
    speakerId: 'c01',
    listenerId: 'c02',
    self: 'tớ',
    other: 'cậu',
    relationship: 'bạn thân'
  });

  const c1 = await commitTranslationCompletion({
    jobId: 'tab1-job',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    expectedGlossaryVersion: 1,
    expectedTimelineVersion: 1,
    seriesId: seriesA,
    cacheEntry: { cacheKey: 'k-tab1', seriesId: seriesA, bubbles: [] },
    relationEvents: [sharedEvent],
    geometryCacheEntry: { geometryKey: 'geo-A', seriesId: seriesA, imageHash: 'imgA', regions: [] },
    repairState: { key: 'tab1-job::imgA::0', jobId: 'tab1-job', seriesId: seriesA, imageHash: 'imgA', status: 'merged' }
  });
  assert.equal(c1.committed, true);
  assert.equal(c1.insertedEventCount, 1);
  assert.equal(c1.deduplicatedEventCount, 0);
  assert.equal(c1.seriesMemory.timelineVersion, 2);

  // Tab 2 commits the exact same event (with updated timelineVersion or without strict timeline check)
  const c2 = await commitTranslationCompletion({
    jobId: 'tab2-job',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    expectedGlossaryVersion: 1,
    seriesId: seriesA,
    cacheEntry: { cacheKey: 'k-tab2', seriesId: seriesA, bubbles: [] },
    relationEvents: [sharedEvent]
  });
  assert.equal(c2.committed, true);
  assert.equal(c2.insertedEventCount, 0);
  assert.equal(c2.deduplicatedEventCount, 1);

  const eventsForA = await listRelationEventsForSeries(seriesA);
  assert.equal(eventsForA.length, 1); // ZERO duplicates!

  // Stale timelineVersion commit MUST be rejected atomically!
  await putJob({ jobId: 'stale-tl-job', seriesId: seriesA, status: 'running', configVersion: 1 });
  const staleRes = await commitTranslationCompletion({
    jobId: 'stale-tl-job',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    expectedTimelineVersion: 1, // stale! live timelineVersion is 2
    seriesId: seriesA,
    relationEvents: [
      createRelationEvent({
        seriesId: seriesA,
        chapterOrder: 2,
        pageIndex: 0,
        bubbleOrder: 1,
        speakerId: 'c01',
        listenerId: 'c02',
        self: 'anh',
        other: 'em'
      })
    ]
  });
  assert.equal(staleRes.committed, false);
  assert.equal(staleRes.reason, 'TIMELINE_VERSION_CHANGED');
  assert.equal((await listRelationEventsForSeries(seriesA)).length, 1);

  // Verify geometry cache & repair state stored
  assert.ok(await getGeometryCache('geo-A'));
  assert.ok(await getRepairState('tab1-job::imgA::0'));

  // 4) Delete-series MUST clean seriesMemory, chapterProgress, translationCache, relation_events, geometry_cache, repair_states
  // while keeping 'site/old-series' completely untouched!
  await putRelationEvent(
    createRelationEvent({
      seriesId: 'site/old-series',
      chapterOrder: 1,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'tớ',
      other: 'cậu'
    })
  );
  await putGeometryCache({ geometryKey: 'geo-old', seriesId: 'site/old-series', imageHash: 'imgOld', regions: [] });
  await putRepairState({ key: 'old::imgOld::0', jobId: 'old-job', seriesId: 'site/old-series', imageHash: 'imgOld', status: 'merged' });

  await clearSeriesData(seriesA);

  assert.equal(await getSeriesMemory(seriesA), null);
  assert.equal((await listRelationEventsForSeries(seriesA)).length, 0);
  assert.equal(await getGeometryCache('geo-A'), null);
  assert.equal(await getRepairState('tab1-job::imgA::0'), null);

  // Other series MUST remain intact
  assert.ok(await getSeriesMemory('site/old-series'));
  assert.equal((await listRelationEventsForSeries('site/old-series')).length, 1);
  assert.ok(await getGeometryCache('geo-old'));
  assert.ok(await getRepairState('old::imgOld::0'));

  const summary = await getStorageSummary();
  assert.equal(summary.relationEventCount, 1);
  assert.equal(summary.geometryCacheCount, 1);
  assert.equal(summary.repairStateCount, 1);
});

// --- 5. Stabilization Regression Tests (BUG-01, BUG-02, BUG-04, BUG-05) ---

test('BUG-01: Timeline Memory never leaks future character names, aliases, roles, facts, or later-introduced characters into Ch 5 prompt', () => {
  const seriesId = 'site/mystery-spoilers';
  let series = createEmptySeriesMemory(seriesId);

  // Ch 5 p2: mysterious figure first seen
  series = mergeSeriesMemory(
    series,
    {
      characters: [{ id: 'character_01', name: 'Người bí ẩn', aliases: [] }],
      relationships: []
    },
    { chapterOrder: 5, pageIndex: 2 }
  );

  // Ch 40 p1: revealed to be the villain
  series = mergeSeriesMemory(
    series,
    {
      characters: [
        {
          id: 'character_01',
          name: 'Người bí ẩn',
          aliases: [],
          role: 'Phản diện',
          facts: ['Đứng sau vụ án']
        }
      ],
      relationships: []
    },
    { chapterOrder: 40, pageIndex: 1 }
  );

  // Ch 60 p0: a brand new character introduced much later
  series = mergeSeriesMemory(
    series,
    {
      characters: [{ id: 'character_02', name: 'Trùm Cuối Ch60', aliases: ['Hắc Thủ'] }],
      relationships: []
    },
    { chapterOrder: 60, pageIndex: 0 }
  );

  // Ch 80 p5: real identity & alias revealed for character_01
  series = mergeSeriesMemory(
    series,
    {
      characters: [
        {
          id: 'character_01',
          name: 'Tên thật Ch80',
          aliases: ['Bí danh thật Ch80']
        }
      ],
      relationships: []
    },
    { chapterOrder: 80, pageIndex: 5 }
  );

  // Jump back to Ch 5 p3 (just after Ch 5 p2): ONLY 'Người bí ẩn' visible, ZERO Ch40/60/80 spoilers!
  const stateCh5 = resolvePrePageTimelineState({
    seriesMemory: series,
    events: [],
    chapterOrder: 5,
    pageIndex: 3
  });
  const ch5Prompt = buildTranslationPrompt({ seriesMemory: stateCh5 });
  assert.equal(stateCh5.characters.length, 1);
  assert.equal(stateCh5.characters[0].name, 'Người bí ẩn');
  assert.deepEqual(stateCh5.characters[0].aliases, []);
  assert.equal(ch5Prompt.userText.includes('Tên thật Ch80'), false, 'Future real name MUST NOT leak into Ch 5 prompt');
  assert.equal(ch5Prompt.userText.includes('Bí danh thật Ch80'), false, 'Future alias MUST NOT leak into Ch 5 prompt');
  assert.equal(ch5Prompt.userText.includes('Phản diện'), false, 'Future role MUST NOT leak into Ch 5 prompt');
  assert.equal(ch5Prompt.userText.includes('Đứng sau vụ án'), false, 'Future fact MUST NOT leak into Ch 5 prompt');
  assert.equal(ch5Prompt.userText.includes('Trùm Cuối Ch60'), false, 'Future character MUST NOT leak into Ch 5 prompt');

  // At Ch 40 p2: Ch 40 role & facts visible, Ch 60 & Ch 80 STILL hidden!
  const stateCh40 = resolvePrePageTimelineState({
    seriesMemory: series,
    events: [],
    chapterOrder: 40,
    pageIndex: 2
  });
  const ch40Prompt = buildTranslationPrompt({ seriesMemory: stateCh40 });
  assert.equal(ch40Prompt.userText.includes('Phản diện'), true);
  assert.equal(ch40Prompt.userText.includes('Đứng sau vụ án'), true);
  assert.equal(ch40Prompt.userText.includes('Tên thật Ch80'), false);
  assert.equal(ch40Prompt.userText.includes('Trùm Cuối Ch60'), false);

  // At Ch 80 p6: ALL revealed names, aliases, roles, facts, and Ch 60 character visible!
  const stateCh80 = resolvePrePageTimelineState({
    seriesMemory: series,
    events: [],
    chapterOrder: 80,
    pageIndex: 6
  });
  const ch80Prompt = buildTranslationPrompt({ seriesMemory: stateCh80 });
  assert.equal(stateCh80.characters.length, 2);
  assert.equal(ch80Prompt.userText.includes('Tên thật Ch80'), true);
  assert.equal(ch80Prompt.userText.includes('Bí danh thật Ch80'), true);
  assert.equal(ch80Prompt.userText.includes('Trùm Cuối Ch60'), true);

  // Direct structured aliases [{ value, revealedAt }] on SeriesMemory also filtered cleanly
  const directSeries = {
    ...createEmptySeriesMemory('site/direct'),
    characters: [
      {
        id: 'c01',
        name: 'Người lạ',
        firstSeen: { chapterOrder: 5, pageIndex: 2 },
        aliases: [{ value: 'Tên thật bí mật', revealedAt: { chapterOrder: 80, pageIndex: 5 } }],
        locked: false
      }
    ]
  };
  const directCh5 = resolveTimelineStateAt({ seriesMemory: directSeries, chapterOrder: 5, pageIndex: 3 });
  assert.deepEqual(directCh5.characters[0].aliases, []);
  const directCh80 = resolveTimelineStateAt({ seriesMemory: directSeries, chapterOrder: 80, pageIndex: 6 });
  assert.deepEqual(directCh80.characters[0].aliases, ['Tên thật bí mật']);
});

test('BUG-02: Same-page future event (bubble 9) NEVER leaks into pre-page or earlier-bubble state on retranslate', () => {
  const seriesId = 'site/same-page';
  let series = createEmptySeriesMemory(seriesId);
  series = mergeSeriesMemory(
    series,
    {
      characters: [
        { id: 'c01', name: 'An', aliases: [] },
        { id: 'c02', name: 'Bình', aliases: [] }
      ],
      relationships: []
    },
    { chapterOrder: 1, pageIndex: 0 }
  );

  // Prior chapter event: tôi - cô
  const evPrior = createRelationEvent({
    seriesId,
    chapterOrder: 1,
    pageIndex: 0,
    bubbleOrder: 1,
    speakerId: 'c01',
    listenerId: 'c02',
    self: 'tôi',
    other: 'cô',
    relationship: 'đồng nghiệp'
  });

  // Page 2 has 10 bubbles: bubbles 1..8 use tôi-cô, bubble 9 switches to anh-em!
  const bubbles = [];
  for (let i = 1; i <= 8; i++) {
    bubbles.push({
      order: i,
      type: 'speech',
      emotion: 'neutral',
      speakerId: 'c01',
      listenerId: 'c02',
      original: '...',
      translation: `Tôi hỏi cô câu số ${i}.`
    });
  }
  bubbles.push({
    order: 9,
    type: 'speech',
    emotion: 'warm',
    speakerId: 'c01',
    listenerId: 'c02',
    original: '好きだ',
    translation: 'Anh thích em thật lòng đấy!'
  });
  bubbles.push({
    order: 10,
    type: 'speech',
    emotion: 'happy',
    speakerId: 'c01',
    listenerId: 'c02',
    original: 'これからもよろしく',
    translation: 'Từ nay anh sẽ chăm sóc em.'
  });

  const policy = validateRelationshipUpdates({
    bubbles,
    memoryUpdate: {
      scene_summary: 'Hai người xác nhận tình cảm ở cuối trang.',
      characters: [],
      relationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', relationship: 'người yêu' }]
    },
    seriesMemory: series,
    existingRelationships: [{ speakerId: 'c01', listenerId: 'c02', self: 'tôi', other: 'cô' }],
    timelinePoint: { seriesId, chapterOrder: 2, pageIndex: 2 }
  });
  assert.equal(policy.verifiedEvents.length, 1);
  assert.equal(policy.verifiedEvents[0].bubbleOrder, 9, 'Event MUST be stamped at bubble 9, not bubble 1');

  const evSamePage = createRelationEvent(policy.verifiedEvents[0]);
  const allEvents = [evPrior, evSamePage];

  // Default resolveTimelineStateAt (without bubbleOrder) AND resolvePrePageTimelineState MUST have 0 same-page future events!
  const prePageDefault = resolveTimelineStateAt({
    seriesMemory: series,
    events: allEvents,
    chapterOrder: 2,
    pageIndex: 2
  });
  assert.equal(prePageDefault.appliedEventCount, 1, 'Only prior-chapter event applies at page start');
  assert.equal(prePageDefault.relationships[0].self, 'tôi');
  assert.equal(prePageDefault.relationships[0].other, 'cô');

  const prePageExplicit = resolvePrePageTimelineState({
    seriesMemory: series,
    events: [evSamePage],
    chapterOrder: 2,
    pageIndex: 2
  });
  assert.equal(prePageExplicit.appliedEventCount, 0, 'Same-page future event count at page start MUST be 0');

  // Before bubble 8 -> still tôi/cô; before bubble 10 -> anh/em; post-page -> anh/em
  const beforeB8 = resolveBeforeBubbleTimelineState({
    seriesMemory: series,
    events: allEvents,
    chapterOrder: 2,
    pageIndex: 2,
    bubbleOrder: 8
  });
  assert.equal(beforeB8.relationships[0].self, 'tôi');

  const beforeB10 = resolveBeforeBubbleTimelineState({
    seriesMemory: series,
    events: allEvents,
    chapterOrder: 2,
    pageIndex: 2,
    bubbleOrder: 10
  });
  assert.equal(beforeB10.relationships[0].self, 'anh');
  assert.equal(beforeB10.relationships[0].other, 'em');

  const postPage = resolvePostPageTimelineState({
    seriesMemory: series,
    events: allEvents,
    chapterOrder: 2,
    pageIndex: 2
  });
  assert.equal(postPage.relationships[0].self, 'anh');
});

test('BUG-04: Locked violation / needsReview bubbles are NEVER added to recentLines or leaked through sceneSummary', () => {
  const pre = {
    sceneSummary: 'Cảnh trước ổn định.',
    recentLines: [{ speakerId: 'c01', listenerId: 'c02', translation: 'Anh tới đón em rồi.' }],
    missingContext: false
  };
  const snap = buildPostPageSnapshot(pre, {
    bubbles: [
      {
        order: 1,
        type: 'speech',
        speakerId: 'c01',
        listenerId: 'c02',
        translation: 'WRONG_PRONOUN_TOI_CO',
        lockedViolation: { code: 'LOCKED_PRONOUN_VIOLATION', expected: { self: 'anh', other: 'em' }, found: ['tôi', 'cô'] },
        needsReview: true,
        verified: false
      },
      {
        order: 2,
        type: 'speech',
        speakerId: 'c01',
        listenerId: 'c02',
        translation: 'Anh nhớ em lắm.'
      }
    ],
    memoryUpdate: { scene_summary: '' }
  });

  assert.equal(
    snap.recentLines.some((l) => l.translation.includes('WRONG_PRONOUN_TOI_CO')),
    false,
    'Violating bubble MUST NEVER enter recentLines'
  );
  assert.equal(snap.recentLines.length, 2);
  assert.equal(snap.recentLines[1].translation, 'Anh nhớ em lắm.');
  assert.equal(snap.hasLockedViolations, true);
  assert.equal(snap.needsReview, true);
});

test('BUG-05: invalidateSeriesTimelineFrom marks downstream RelationEvents & ChapterProgress snapshots stale in IndexedDB', async () => {
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  const seriesId = 'site/inv-db';
  await saveSeriesMemory(createEmptySeriesMemory(seriesId));
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 1,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'tớ',
      other: 'cậu'
    })
  );
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 5,
      pageIndex: 1,
      bubbleOrder: 2,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'anh',
      other: 'em'
    })
  );
  const ch1 = createEmptyChapterState(seriesId, 'ch-1', 1);
  ch1.snapshotsByPage[0] = { sceneSummary: 'Ch1 p0', recentLines: [], needsReview: false };
  const ch5 = createEmptyChapterState(seriesId, 'ch-5', 5);
  ch5.snapshotsByPage[1] = { sceneSummary: 'Ch5 p1', recentLines: [], needsReview: false };
  await saveChapterProgress(ch1);
  await saveChapterProgress(ch5);

  const res = await invalidateSeriesTimelineFrom(
    seriesId,
    { chapterOrder: 2, pageIndex: 0, bubbleOrder: 0 },
    { inclusive: true }
  );
  assert.equal(res.invalidatedEventCount, 1);
  assert.equal(res.invalidatedSnapshotCount, 1);
  assert.equal(res.timelineVersion, 2);

  const events = await listRelationEventsForSeries(seriesId);
  const evCh1 = events.find((e) => e.chapterOrder === 1);
  const evCh5 = events.find((e) => e.chapterOrder === 5);
  assert.equal(evCh1.status, 'verified');
  assert.equal(evCh5.status, 'invalidated');
  assert.equal(evCh5.effective, false);

  const storedCh1 = await getChapterProgress(seriesId, 'ch-1');
  const storedCh5 = await getChapterProgress(seriesId, 'ch-5');
  assert.equal(storedCh1.snapshotsByPage[0].needsReview, false);
  assert.equal(storedCh5.snapshotsByPage[1].needsReview, true);
  assert.equal(storedCh5.snapshotsByPage[1].invalidated, true);
  assert.equal((await getSeriesMemory(seriesId)).timelineVersion, 2);
});

// --- 6. Stabilization Regression Tests (BUG-10, BUG-11, BUG-12) ---

test('BUG-10: resolvePrePageContext NEVER reuses needsReview or invalidated snapshots (same chapter & next chapter)', () => {
  // 1) Same chapter: page 0 valid ("Anh trai"), page 1 stale/needsReview ("stale"), page 2 requests pre-context
  let ch1 = createEmptyChapterState('site/bug10', 'ch-1', 1);
  ch1.snapshotsByPage[0] = {
    sceneSummary: 'A là anh trai B (hợp lệ trang 0).',
    recentLines: [{ speakerId: 'A', listenerId: 'B', translation: 'Anh đây.' }],
    missingContext: false,
    needsReview: false,
    postContextHash: 'h0_new'
  };
  ch1.snapshotsByPage[1] = {
    sceneSummary: 'stale',
    recentLines: [{ speakerId: 'A', listenerId: 'B', translation: 'stale tớ-cậu' }],
    missingContext: false,
    needsReview: true
  };
  ch1.lastMainPageIndex = 1;

  const pre2 = resolvePrePageContext({ chapterState: ch1, pageIndex: 2 });
  assert.equal(pre2.sceneSummary.includes('stale'), false, 'Same-chapter MUST skip needsReview snapshot');
  assert.equal(pre2.sceneSummary, 'A là anh trai B (hợp lệ trang 0).');
  assert.equal(pre2.missingContext, true, 'Must flag gap when immediate previous page was invalidated/stale');

  // If page 0 is ALSO invalidated -> must return empty + missingContext=true
  ch1.snapshotsByPage[0].invalidated = true;
  const pre2AllInvalid = resolvePrePageContext({ chapterState: ch1, pageIndex: 2 });
  assert.equal(pre2AllInvalid.sceneSummary, '');
  assert.equal(pre2AllInvalid.recentLines.length, 0);
  assert.equal(pre2AllInvalid.missingContext, true);

  // 2) Cross chapter: prevChapter lastMainPageIndex is stale -> walks back to nearest valid or empties cleanly
  const prevCh = createEmptyChapterState('site/bug10', 'ch-1', 1);
  prevCh.snapshotsByPage[0] = { sceneSummary: 'Ch1 p0 hợp lệ.', recentLines: [], needsReview: false };
  prevCh.snapshotsByPage[1] = { sceneSummary: 'stale', recentLines: [], needsReview: true };
  prevCh.lastMainPageIndex = 1;
  const ch2 = createEmptyChapterState('site/bug10', 'ch-2', 2);

  const nextPreFallback = resolvePrePageContext({ chapterState: ch2, pageIndex: 0, prevChapterState: prevCh });
  assert.equal(nextPreFallback.sceneSummary.includes('stale'), false, 'Next chapter MUST NOT inherit stale summary');
  assert.equal(nextPreFallback.sceneSummary, 'Ch1 p0 hợp lệ.');
  assert.equal(nextPreFallback.missingContext, true);

  // If even p0 in prevCh is invalidated/needsReview -> next chapter gets empty summary, never 'stale'
  prevCh.snapshotsByPage[0].invalidated = true;
  const nextPreCleanEmpty = resolvePrePageContext({ chapterState: ch2, pageIndex: 0, prevChapterState: prevCh });
  assert.equal(nextPreCleanEmpty.sceneSummary, '');
  assert.equal(nextPreCleanEmpty.missingContext, true);
});

test('BUG-11: Retranslating a page (replacePageAt) invalidates stale events of THAT page while keeping other pages and user locks intact', async () => {
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  const seriesId = 'site/bug11';
  let seed = applyUserGlossaryEdit(createEmptySeriesMemory(seriesId), {
    characters: [
      { id: 'A', name: 'An', aliases: [], locked: false },
      { id: 'B', name: 'Bình', aliases: [], locked: false },
      { id: 'C', name: 'Chi', aliases: [], locked: false },
      { id: 'D', name: 'Dũng', aliases: [], locked: false },
      { id: 'E', name: 'Em', aliases: [], locked: true },
      { id: 'F', name: 'Phúc', aliases: [], locked: true }
    ],
    relationships: [
      { speakerId: 'E', listenerId: 'F', self: 'huynh', other: 'muội', relationship: 'sư huynh muội', locked: true }
    ]
  });
  await saveSeriesMemory(seed);

  // Commit Ch 1 p0: verified A->B (tớ/cậu) from independent earlier page
  await putJob({ jobId: 'j_ch1_p0', seriesId, status: 'running', configVersion: 1 });
  const c1 = await commitTranslationCompletion({
    jobId: 'j_ch1_p0',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    seriesId,
    timelinePoint: { seriesId, chapterOrder: 1, pageIndex: 0 },
    seriesMemoryUpdate: {
      characters: [],
      relationships: [{ speakerId: 'A', listenerId: 'B', self: 'tớ', other: 'cậu', relationship: 'bạn' }]
    },
    relationEvents: [
      createRelationEvent({
        seriesId,
        chapterOrder: 1,
        pageIndex: 0,
        bubbleOrder: 1,
        speakerId: 'A',
        listenerId: 'B',
        self: 'tớ',
        other: 'cậu',
        relationship: 'bạn'
      })
    ]
  });
  assert.equal(c1.committed, true);

  // Commit Ch 3 p1: AI mistakenly classifies A->B (anh/em) AND hallucinated C->D (anh/em)
  await putJob({ jobId: 'j_ch3_p1_v1', seriesId, status: 'running', configVersion: 1 });
  const c2 = await commitTranslationCompletion({
    jobId: 'j_ch3_p1_v1',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    seriesId,
    timelinePoint: { seriesId, chapterOrder: 3, pageIndex: 1 },
    seriesMemoryUpdate: {
      characters: [],
      relationships: [
        { speakerId: 'A', listenerId: 'B', self: 'anh', other: 'em', relationship: 'người yêu' },
        { speakerId: 'C', listenerId: 'D', self: 'anh', other: 'em', relationship: 'người yêu' }
      ]
    },
    relationEvents: [
      createRelationEvent({
        seriesId,
        chapterOrder: 3,
        pageIndex: 1,
        bubbleOrder: 1,
        speakerId: 'A',
        listenerId: 'B',
        self: 'anh',
        other: 'em',
        relationship: 'người yêu'
      }),
      createRelationEvent({
        seriesId,
        chapterOrder: 3,
        pageIndex: 1,
        bubbleOrder: 2,
        speakerId: 'C',
        listenerId: 'D',
        self: 'anh',
        other: 'em',
        relationship: 'người yêu'
      })
    ]
  });
  assert.equal(c2.committed, true);

  // Retranslate Ch 3 p1: AI now finds insufficient evidence -> emits NO relationships!
  await putJob({ jobId: 'j_ch3_p1_v2', seriesId, status: 'running', configVersion: 1 });
  const c3 = await commitTranslationCompletion({
    jobId: 'j_ch3_p1_v2',
    expectedDataEpoch: 1,
    expectedConfigVersion: 1,
    seriesId,
    timelinePoint: { seriesId, chapterOrder: 3, pageIndex: 1 },
    replacePageAt: { chapterOrder: 3, pageIndex: 1 },
    seriesMemoryUpdate: { characters: [], relationships: [] },
    relationEvents: []
  });
  assert.equal(c3.committed, true);

  const eventsAfter = await listRelationEventsForSeries(seriesId);
  const activeEvents = eventsAfter.filter((e) => e.status === 'verified' && e.effective !== false);
  const ch3Invalid = eventsAfter.filter((e) => e.chapterOrder === 3 && e.pageIndex === 1 && e.status === 'invalidated');
  assert.equal(ch3Invalid.length, 2, 'Both prior Ch 3 p1 wrong events MUST be invalidated');
  assert.equal(activeEvents.length, 1, 'Only Ch 1 p0 event remains verified');
  assert.equal(activeEvents[0].self, 'tớ');

  const memAfter = await getSeriesMemory(seriesId);
  const ab = memAfter.relationships.find((r) => r.speakerId === 'A' && r.listenerId === 'B');
  const cd = memAfter.relationships.find((r) => r.speakerId === 'C' && r.listenerId === 'D');
  const ef = memAfter.relationships.find((r) => r.speakerId === 'E' && r.listenerId === 'F');
  assert.deepEqual({ self: ab?.self, other: ab?.other }, { self: 'tớ', other: 'cậu' }, 'A->B MUST revert to Ch 1 p0 tớ/cậu');
  assert.equal(cd, undefined, 'Replaced wrong C->D relationship MUST be completely removed');
  assert.deepEqual({ self: ef?.self, other: ef?.other, locked: ef?.locked }, { self: 'huynh', other: 'muội', locked: true }, 'User lock preserved');
});

test('BUG-12: hashPrePageContext reflects verified AI relationship/character changes deterministically without timestamp sensitivity', async () => {
  const pre = {
    sceneSummary: 'A và B nói chuyện.',
    recentLines: [{ speakerId: 'A', listenerId: 'B', translation: 'Chào.' }],
    missingContext: false
  };

  const baseMem = {
    ...createEmptySeriesMemory('site/bug12'),
    characters: [
      { id: 'A', name: 'An', aliases: ['An (bí danh)'], locked: false, updatedAt: 111 },
      { id: 'B', name: 'Bình', aliases: [], locked: false, updatedAt: 222 }
    ],
    relationships: []
  };

  const memWithAiRel = {
    ...baseMem,
    relationships: [
      {
        speakerId: 'A',
        listenerId: 'B',
        self: 'anh',
        other: 'em',
        relationship: 'người yêu',
        locked: false,
        chapterOrder: 2,
        pageIndex: 1,
        bubbleOrder: 3,
        eventId: 'ev_1'
      }
    ]
  };

  const memWithChangedAiRel = {
    ...baseMem,
    relationships: [
      {
        speakerId: 'A',
        listenerId: 'B',
        self: 'tớ',
        other: 'cậu',
        relationship: 'bạn',
        locked: false,
        chapterOrder: 5,
        pageIndex: 0,
        bubbleOrder: 1,
        eventId: 'ev_999'
      }
    ]
  };

  const memWithChangedCharName = {
    ...memWithAiRel,
    characters: [
      { id: 'B', name: 'Bình', aliases: [], locked: false, updatedAt: 999 },
      { id: 'A', name: 'An (Thân phận mới)', aliases: ['An (bí danh)'], locked: false, updatedAt: 888 }
    ]
  };

  const memSameDifferentOrderAndTimestamps = {
    ...memWithAiRel,
    characters: [
      { id: 'B', name: 'Bình', aliases: [], locked: false, updatedAt: 99999 },
      { id: 'A', name: 'An', aliases: ['An (bí danh)'], locked: false, updatedAt: 88888 }
    ],
    relationships: [
      {
        speakerId: 'A',
        listenerId: 'B',
        self: 'anh',
        other: 'em',
        relationship: 'người yêu',
        locked: false,
        chapterOrder: 99,
        pageIndex: 42,
        bubbleOrder: 7,
        eventId: 'completely_different_event_id'
      }
    ]
  };

  const hNoRel = await hashPrePageContext(pre, baseMem);
  const hWithAiRel = await hashPrePageContext(pre, memWithAiRel);
  const hChangedRel = await hashPrePageContext(pre, memWithChangedAiRel);
  const hChangedChar = await hashPrePageContext(pre, memWithChangedCharName);
  const hReordered = await hashPrePageContext(pre, memSameDifferentOrderAndTimestamps);

  assert.notEqual(hNoRel, hWithAiRel, 'Adding AI relationship MUST change contextHash');
  assert.notEqual(hWithAiRel, hChangedRel, 'Changing AI relationship pronouns MUST change contextHash');
  assert.notEqual(hWithAiRel, hChangedChar, 'Changing effective character identity MUST change contextHash');
  assert.equal(hWithAiRel, hReordered, 'Identical logical prompt state with different array order/timestamps MUST hash identically');
});

test('BUG-14: applyUserGlossaryEdit preserves dated aliases, nameHistory, roleHistory, facts & locked Ch5 leaks zero Ch80 secrets', () => {
  const seriesId = 'site/bug14';
  let mem = createEmptySeriesMemory(seriesId);
  mem = mergeSeriesMemory(
    mem,
    {
      characters: [
        {
          id: 'A',
          name: 'Masked',
          aliases: [],
          role: 'stranger'
        }
      ]
    },
    { chapterOrder: 1, pageIndex: 0, bubbleOrder: 1 }
  );
  mem = mergeSeriesMemory(
    mem,
    {
      characters: [
        {
          id: 'A',
          name: 'Secret80',
          aliases: ['Secret80'],
          role: 'villain',
          facts: ['Brother of MC']
        }
      ]
    },
    { chapterOrder: 80, pageIndex: 1, bubbleOrder: 1 }
  );

  // Confirm pre-edit Ch5 hides Ch80 secrets
  const ch5Before = resolvePrePageTimelineState({ seriesMemory: mem, events: [], chapterOrder: 5, pageIndex: 0 });
  assert.equal(ch5Before.characters.length, 1);
  assert.equal(ch5Before.characters[0].name, 'Masked');
  assert.deepEqual(ch5Before.characters[0].aliases, []);
  const promptBefore = buildTranslationPrompt({
    seriesMemory: ch5Before,
    chapterContext: { sceneSummary: '', recentLines: [] },
    direction: 'rtl',
    stylePreset: 'auto'
  });
  assert.equal(JSON.stringify(promptBefore).includes('Secret80'), false, 'Pre-edit Ch5 prompt must not leak Ch80 alias');

  // 1) No-op Glossary save with existing data MUST preserve version AND dated metadata verbatim!
  const afterNoop = applyUserGlossaryEdit(mem, {
    characters: mem.characters.map((c) => ({
      id: c.id,
      name: c.name,
      aliases: (c.aliases || []).map((a) => (typeof a === 'string' ? a : a.value)),
      locked: Boolean(c.locked)
    })),
    relationships: mem.relationships,
    terms: mem.terms
  });
  assert.equal(afterNoop.glossaryVersion, mem.glossaryVersion, 'No-op save MUST NOT bump glossaryVersion');
  const ch5AfterNoop = resolvePrePageTimelineState({
    seriesMemory: afterNoop,
    events: [],
    chapterOrder: 5,
    pageIndex: 0
  });
  assert.equal(ch5AfterNoop.characters[0].aliases.includes('Secret80'), false);

  // 2) Locking Character A display name or renaming Character B MUST NOT strip Ch80 revealedAt or leak into Ch5!
  const afterLock = applyUserGlossaryEdit(mem, {
    characters: [
      {
        id: 'A',
        name: 'Masked',
        aliases: ['Secret80'],
        locked: true
      },
      { id: 'B', name: 'Hero', aliases: [], locked: true }
    ],
    relationships: [],
    terms: []
  });
  assert.equal(afterLock.glossaryVersion, mem.glossaryVersion + 1);
  const savedCharA = afterLock.characters.find((c) => c.id === 'A');
  assert.ok(savedCharA.nameHistory?.length >= 1, 'nameHistory MUST be preserved');
  assert.ok(savedCharA.aliases.some((a) => typeof a === 'object' && a.value === 'Secret80' && a.revealedAt?.chapterOrder === 80));

  const ch5AfterLock = resolvePrePageTimelineState({
    seriesMemory: afterLock,
    events: [],
    chapterOrder: 5,
    pageIndex: 0
  });
  assert.equal(ch5AfterLock.characters.find((c) => c.id === 'A').aliases.includes('Secret80'), false, 'Locked Ch A MUST still hide Ch80 alias at Ch5');
  assert.notEqual(ch5AfterLock.characters.find((c) => c.id === 'A').role, 'villain');
  const promptAfterLock = buildTranslationPrompt({
    seriesMemory: ch5AfterLock,
    chapterContext: { sceneSummary: '', recentLines: [] },
    direction: 'rtl',
    stylePreset: 'auto'
  });
  assert.equal(JSON.stringify(promptAfterLock).includes('Secret80'), false, 'Ch5 prompt after Glossary save MUST NOT contain Secret80');

  // Ch80 MUST still see Secret80 and villain role!
  const ch80AfterLock = resolvePrePageTimelineState({
    seriesMemory: afterLock,
    events: [],
    chapterOrder: 80,
    pageIndex: 5
  });
  assert.equal(ch80AfterLock.characters.find((c) => c.id === 'A').aliases.includes('Secret80'), true);
});

test('BUG-17: diffGlossaryEdits skips no-op saves & prevents character-only edits from invalidating unrelated relationships', async () => {
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  const seriesId = 'site/bug17';
  let mem = createEmptySeriesMemory(seriesId);
  mem = mergeSeriesMemory(
    mem,
    {
      characters: [
        { id: 'c01', name: 'An' },
        { id: 'c02', name: 'Binh' },
        { id: 'c03', name: 'Cuong' },
        { id: 'c04', name: 'Dung' }
      ],
      relationships: [
        { speakerId: 'c01', listenerId: 'c02', self: 'anh', other: 'em', evidence: { bubbleOrder: 1 } },
        { speakerId: 'c03', listenerId: 'c04', self: 'toi', other: 'ban', evidence: { bubbleOrder: 2 } }
      ]
    },
    { chapterOrder: 1, pageIndex: 0, bubbleOrder: 1 }
  );
  await saveSeriesMemory(mem);
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 2,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'c01',
      listenerId: 'c02',
      self: 'anh',
      other: 'em'
    })
  );
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 2,
      pageIndex: 1,
      bubbleOrder: 1,
      speakerId: 'c03',
      listenerId: 'c04',
      self: 'toi',
      other: 'ban'
    })
  );

  // User edits ONLY c01 name while UI submits all existing relationships unchanged
  const editPayload = {
    characters: [
      { id: 'c01', name: 'An (Edited)', aliases: [], locked: true },
      { id: 'c02', name: 'Binh', aliases: [], locked: false },
      { id: 'c03', name: 'Cuong', aliases: [], locked: false },
      { id: 'c04', name: 'Dung', aliases: [], locked: false }
    ],
    relationships: mem.relationships,
    terms: []
  };
  const diff = diffGlossaryEdits(mem, editPayload);
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(diff.changedCharacters, ['c01']);
  assert.deepEqual(diff.changedRelationships, []);
  assert.deepEqual(diff.removedRelationships, []);

  const affectedPairKeys = [...new Set([...diff.changedRelationships, ...diff.removedRelationships])];
  assert.equal(affectedPairKeys.length, 0);

  const updated = applyUserGlossaryEdit(mem, editPayload);
  await saveSeriesMemory(updated);
  await invalidateSeriesTimelineFrom(seriesId, { chapterOrder: 0, pageIndex: 0, bubbleOrder: 0 }, {
    inclusive: true,
    invalidateEvents: affectedPairKeys.length > 0,
    onlyPairKeys: affectedPairKeys.length > 0 ? affectedPairKeys : null,
    bumpTimelineVersion: false
  });

  const eventsAfter = await listRelationEventsForSeries(seriesId);
  assert.equal(eventsAfter.find((e) => e.speakerId === 'c01')?.status, 'verified', 'Unchanged c01->c02 MUST remain verified');
  assert.equal(eventsAfter.find((e) => e.speakerId === 'c03')?.status, 'verified', 'Unchanged c03->c04 MUST remain verified');
  assert.equal((await getSeriesMemory(seriesId)).timelineVersion, mem.timelineVersion, 'TimelineVersion MUST not bump for name-only edit without relationship change');
});

// --- 7. Multi-Tab Glossary Patch, Unlocked User Relationship & Atomic Rollback Tests (BUG-19, BUG-20, BUG-22) ---

test('BUG-19: Concurrent two-tab Glossary patch save preserves AI/Tab-2 discoveries and deletes only explicitly removed entries', async () => {
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  const seriesId = 'site/bug19';
  // Initial state when Tab 1 opens Glossary: A, B, A->B
  let mem = mergeSeriesMemory(
    createEmptySeriesMemory(seriesId),
    {
      characters: [
        { id: 'A', name: 'An', aliases: [] },
        { id: 'B', name: 'Bình', aliases: [] }
      ],
      relationships: [
        { speakerId: 'A', listenerId: 'B', self: 'tớ', other: 'cậu', relationship: 'bạn' }
      ]
    },
    { chapterOrder: 1, pageIndex: 0, bubbleOrder: 1 }
  );
  await saveSeriesMemory(mem);

  // Tab 2 / background AI discovers character C and relationship C->B before Tab 1 clicks Save!
  mem = mergeSeriesMemory(
    mem,
    {
      characters: [{ id: 'C', name: 'Cường', aliases: [] }],
      relationships: [
        { speakerId: 'C', listenerId: 'B', self: 'em', other: 'chị', relationship: 'em trai' }
      ]
    },
    { chapterOrder: 2, pageIndex: 0, bubbleOrder: 1 }
  );
  await saveSeriesMemory(mem);
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 2,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'C',
      listenerId: 'B',
      self: 'em',
      other: 'chị'
    })
  );

  // Tab 1 sends a stale patch locking only A (never saw C or C->B!)
  const saveRes = await commitUserGlossaryEdit(seriesId, {
    baseGlossaryVersion: 1,
    updatedCharacters: [{ id: 'A', name: 'An', locked: true }],
    removedCharacterIds: [],
    updatedRelationships: [],
    removedRelationshipKeys: []
  });
  assert.equal(saveRes.ok, true);
  assert.equal(saveRes.changed, true);

  const after = await getSeriesMemory(seriesId);
  assert.deepEqual(after.characters.map((c) => c.id).sort(), ['A', 'B', 'C'], 'Tab 2 character C MUST survive Tab 1 stale patch save');
  assert.equal(after.characters.find((c) => c.id === 'A').locked, true);
  assert.ok(after.relationships.some((r) => r.speakerId === 'C' && r.listenerId === 'B'), 'C->B relationship MUST survive');
  const evCB = (await listRelationEventsForSeries(seriesId)).find((e) => e.speakerId === 'C' && e.listenerId === 'B');
  assert.equal(evCB?.status, 'verified', 'Unedited C->B RelationEvent MUST stay verified');

  // Explicit deletion removes ONLY targeted character B while keeping A and C
  await commitUserGlossaryEdit(seriesId, {
    updatedCharacters: [],
    removedCharacterIds: ['B'],
    updatedRelationships: [],
    removedRelationshipKeys: ['A->B']
  });
  const afterDel = await getSeriesMemory(seriesId);
  assert.deepEqual(afterDel.characters.map((c) => c.id).sort(), ['A', 'C']);
  assert.equal(afterDel.relationships.some((r) => r.speakerId === 'A' && r.listenerId === 'B'), false);
  assert.equal(afterDel.relationships.some((r) => r.speakerId === 'C' && r.listenerId === 'B'), true);
});

test('BUG-20: Unlocked user-edited relationship stays visible in timeline & prompt and evolves cleanly; locked stays protected', () => {
  const seriesId = 'site/bug20';
  let mem = mergeSeriesMemory(
    createEmptySeriesMemory(seriesId),
    {
      characters: [
        { id: 'A', name: 'An', aliases: [] },
        { id: 'B', name: 'Bình', aliases: [] }
      ],
      relationships: [
        { speakerId: 'A', listenerId: 'B', self: 'tớ', other: 'cậu', relationship: 'bạn' }
      ]
    },
    { chapterOrder: 1, pageIndex: 0, bubbleOrder: 1 }
  );

  // User edits A->B to newSelf/newOther WITHOUT locking!
  const edited = applyUserGlossaryEdit(mem, {
    updatedRelationships: [
      { speakerId: 'A', listenerId: 'B', self: 'newSelf', other: 'newOther', relationship: 'đồng nghiệp', locked: false }
    ],
    removedRelationshipKeys: []
  });
  const savedRel = edited.relationships.find((r) => r.speakerId === 'A' && r.listenerId === 'B');
  assert.equal(savedRel.source, 'user');
  assert.equal(savedRel.locked, false);

  const ch5State = resolvePrePageTimelineState({ seriesMemory: edited, events: [], chapterOrder: 5, pageIndex: 0 });
  const ch5Rel = ch5State.relationships.find((r) => r.speakerId === 'A' && r.listenerId === 'B');
  assert.ok(ch5Rel, 'Unlocked user-edited relationship MUST remain active in timeline state');
  assert.equal(ch5Rel.self, 'newSelf');
  const prompt = buildTranslationPrompt({
    seriesMemory: ch5State,
    chapterContext: { sceneSummary: '', recentLines: [] },
    direction: 'rtl',
    stylePreset: 'auto'
  });
  assert.equal(JSON.stringify(prompt).includes('newSelf'), true, 'Prompt MUST include unlocked user-edited self pronoun');
  assert.equal(JSON.stringify(prompt).includes('newOther'), true, 'Prompt MUST include unlocked user-edited other pronoun');

  // Later verified AI event at Ch 21 evolves UNLOCKED user relationship
  const ch21Event = createRelationEvent({
    seriesId,
    chapterOrder: 21,
    pageIndex: 0,
    bubbleOrder: 1,
    speakerId: 'A',
    listenerId: 'B',
    self: 'anh',
    other: 'em',
    relationship: 'người yêu'
  });
  const ch22Unlocked = resolvePrePageTimelineState({ seriesMemory: edited, events: [ch21Event], chapterOrder: 22, pageIndex: 0 });
  assert.equal(ch22Unlocked.relationships.find((r) => r.speakerId === 'A' && r.listenerId === 'B')?.self, 'anh');

  // When LOCKED, Ch 21 AI event MUST NOT override user setting
  const lockedMem = applyUserGlossaryEdit(edited, {
    updatedRelationships: [
      { speakerId: 'A', listenerId: 'B', self: 'newSelf', other: 'newOther', relationship: 'đồng nghiệp', locked: true }
    ],
    removedRelationshipKeys: []
  });
  const ch22Locked = resolvePrePageTimelineState({ seriesMemory: lockedMem, events: [ch21Event], chapterOrder: 22, pageIndex: 0 });
  assert.equal(ch22Locked.relationships.find((r) => r.speakerId === 'A' && r.listenerId === 'B')?.self, 'newSelf');
});

test('BUG-22: Mid-transaction IndexedDB abort inside commitUserGlossaryEdit rolls back seriesMemory, relation_events, and chapterProgress together', async () => {
  const mockIdb = createMockIndexedDB();
  globalThis.indexedDB = mockIdb;
  resetDBConnection();

  const seriesId = 'site/bug22';
  const initMem = mergeSeriesMemory(
    createEmptySeriesMemory(seriesId),
    {
      characters: [
        { id: 'A', name: 'An', aliases: [] },
        { id: 'B', name: 'Bình', aliases: [] }
      ],
      relationships: [
        { speakerId: 'A', listenerId: 'B', self: 'tớ', other: 'cậu', relationship: 'bạn' }
      ]
    },
    { chapterOrder: 1, pageIndex: 0, bubbleOrder: 1 }
  );
  await saveSeriesMemory(initMem);
  await putRelationEvent(
    createRelationEvent({
      seriesId,
      chapterOrder: 1,
      pageIndex: 0,
      bubbleOrder: 1,
      speakerId: 'A',
      listenerId: 'B',
      self: 'tớ',
      other: 'cậu'
    })
  );
  const ch1 = createEmptyChapterState(seriesId, 'ch-1', 1);
  ch1.snapshotsByPage[0] = { sceneSummary: 'Old valid', recentLines: [], needsReview: false };
  await saveChapterProgress(ch1);

  // Inject failure during chapterProgress write inside commitUserGlossaryEdit transaction
  const origOpen = mockIdb.open.bind(mockIdb);
  mockIdb.open = (...args) => {
    const req = origOpen(...args);
    const origOnSuccess = req.onsuccess;
    Object.defineProperty(req, 'onsuccess', {
      configurable: true,
      get: () => origOnSuccess,
      set: (fn) => {
        const wrapped = (ev) => {
          const db = ev.target.result;
          const origTx = db.transaction.bind(db);
          db.transaction = (stores, mode) => {
            const tx = origTx(stores, mode);
            const origObjStore = tx.objectStore.bind(tx);
            tx.objectStore = (name) => {
              const store = origObjStore(name);
              if (name === 'chapterProgress' && mode === 'readwrite') {
                const origPut = store.put.bind(store);
                store.put = () => {
                  tx.error = new Error('Simulated disk quota failure');
                  tx.abort();
                  return origPut;
                };
              }
              return store;
            };
            return tx;
          };
          return fn?.(ev);
        };
        Object.defineProperty(req, 'onsuccess', { value: wrapped, configurable: true, writable: true });
      }
    });
    return req;
  };
  resetDBConnection();

  await assert.rejects(
    () =>
      commitUserGlossaryEdit(seriesId, {
        updatedRelationships: [
          { speakerId: 'A', listenerId: 'B', self: 'anh', other: 'em', relationship: 'người yêu', locked: true }
        ],
        removedRelationshipKeys: []
      }),
    /aborted|quota/i
  );

  // Verify ALL 3 stores rolled back cleanly to pre-save state!
  mockIdb.open = origOpen;
  resetDBConnection();
  const memAfter = await getSeriesMemory(seriesId);
  assert.equal(memAfter.glossaryVersion, initMem.glossaryVersion, 'seriesMemory glossaryVersion MUST roll back');
  assert.equal(memAfter.relationships[0].self, 'tớ', 'seriesMemory relationship MUST roll back');
  const eventsAfter = await listRelationEventsForSeries(seriesId);
  assert.equal(eventsAfter[0].status, 'verified', 'relation_events MUST roll back to verified');
  const chAfter = await getChapterProgress(seriesId, 'ch-1');
  assert.equal(chAfter.snapshotsByPage[0].needsReview, false, 'chapterProgress snapshot MUST roll back');
  assert.equal(Boolean(chAfter.snapshotsByPage[0].invalidated), false);
});
