import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROMPT_VERSION,
  PIPELINE_VERSION,
  buildTranslationPrompt,
  buildQualityDetectPrompt,
  buildQualityTranslatePrompt
} from '../src/core/prompt-builder.js';
import {
  extractJsonText,
  parseTranslationResponse,
  sortReadingOrder
} from '../src/core/response-parser.js';
import {
  validateImageLimits,
  planSlices,
  mapBoxToOriginalPixels,
  mergeSliceBubbles,
  computeRowEnergies
} from '../src/core/slicer.js';
import {
  analyzeBubbleBackground,
  fitTextBinarySearch,
  computeRenderedImageRect
} from '../src/core/bubble-style.js';
import {
  refineSingleBubbleBox,
  refineBubblesWithPixels
} from '../src/core/box-refiner.js';
import {
  deriveScopeIds,
  createEmptySeriesMemory,
  createEmptyChapterState,
  mergeSeriesMemory,
  applyUserGlossaryEdit,
  resolvePrePageContext,
  buildPostPageSnapshot,
  commitPageSnapshotToChapter,
  hashPrePageContext,
  buildCacheKey
} from '../src/core/context-memory.js';
import {
  validateEndpointUrl,
  canFallbackProvider,
  classifyApiError,
  RateLimiter
} from '../src/core/rate-limiter.js';

// --- 1. Response Parser & Reading Order ---

test('parseTranslationResponse rejects truncated JSON and never treats it as empty page', () => {
  const truncated = '{"bubbles": [{"order": 1, "text_box": [10,10,50,50], "translation": "Xin ch';
  const res = parseTranslationResponse(truncated);
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'INVALID_JSON');
});

test('parseTranslationResponse strips outer markdown fence without altering dialogue text', () => {
  const raw = [
    '```json',
    JSON.stringify({
      bubbles: [
        {
          order: 1,
          bubble_box: [100, 200, 300, 400],
          text_box: [130, 230, 270, 370],
          type: 'speech',
          emotion: 'shocked',
          speakerId: 'c01',
          listenerId: 'c02',
          confidence: 0.94,
          original: '```code``` 何言ってんだよ…!',
          translation: 'Cậu nói ```gì``` thế hả…!'
        }
      ],
      memory_update: {
        scene_summary: 'Kindaichi bất ngờ.',
        characters: [
          { id: 'c01', name: 'Kindaichi', aliases: ['Hajime'] },
          { id: 'c02', name: 'Senge', aliases: [] }
        ],
        relationships: [
          { speakerId: 'c01', listenerId: 'c02', self: 'tớ', other: 'cậu', relationship: 'bạn cũ' }
        ]
      }
    }),
    '```'
  ].join('\n');

  const res = parseTranslationResponse(raw, { direction: 'rtl' });
  assert.equal(res.ok, true);
  assert.equal(res.bubbles.length, 1);
  assert.equal(res.bubbles[0].translation, 'Cậu nói ```gì``` thế hả…!');
  assert.equal(res.bubbles[0].forceCallout, false);
  assert.equal(extractJsonText('plain text'), 'plain text');
});

test('parseTranslationResponse accepts valid empty page with bubbles: []', () => {
  const raw = JSON.stringify({
    bubbles: [],
    memory_update: { scene_summary: '', characters: [], relationships: [] }
  });
  const res = parseTranslationResponse(raw);
  assert.equal(res.ok, true);
  assert.deepEqual(res.bubbles, []);
});

test('parseTranslationResponse rejects invalid boxes and forces Callout when only one box is valid', () => {
  const raw = JSON.stringify({
    bubbles: [
      {
        order: 1,
        bubble_box: null,
        text_box: [50, 50, 120, 200],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'unknown',
        listenerId: 'unknown',
        confidence: 0.9,
        original: 'おっ',
        translation: 'Ồ!'
      },
      {
        order: 2,
        bubble_box: [200, 200, 100, 100], // inverted invalid box
        text_box: [500, 500, 500, 500], // zero area invalid box
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'unknown',
        listenerId: 'unknown',
        confidence: 0.9,
        original: 'bad',
        translation: 'Lỗi box'
      },
      {
        order: 3,
        bubble_box: [300, 300, 450, 500],
        text_box: [10, 10, 10, 10], // invalid text_box, valid bubble_box -> Callout
        type: 'narration',
        emotion: 'neutral',
        speakerId: 'unknown',
        listenerId: 'unknown',
        confidence: 0.85,
        original: '翌日',
        translation: 'Ngày hôm sau'
      }
    ],
    memory_update: { scene_summary: '', characters: [], relationships: [] }
  });

  const res = parseTranslationResponse(raw);
  assert.equal(res.ok, true);
  assert.equal(res.bubbles.length, 2);
  assert.equal(res.bubbles[0].forceCallout, true);
  assert.equal(res.bubbles[1].forceCallout, true);
  assert.ok(res.issues.some((i) => i.code === 'INVALID_BOX'));
});

test('sortReadingOrder orders bubbles properly for RTL (Manga) vs LTR (Webtoon)', () => {
  const items = [
    { id: 'left-top', text_box: [100, 100, 220, 300] },
    { id: 'right-top', text_box: [110, 650, 230, 850] },
    { id: 'left-bottom', text_box: [500, 120, 620, 320] },
    { id: 'right-bottom', text_box: [510, 640, 630, 840] }
  ];

  const rtl = sortReadingOrder(items, 'rtl').map((b) => b.id);
  assert.deepEqual(rtl, ['right-top', 'left-top', 'right-bottom', 'left-bottom']);

  const ltr = sortReadingOrder(items, 'ltr').map((b) => b.id);
  assert.deepEqual(ltr, ['left-top', 'right-top', 'left-bottom', 'right-bottom']);
});

// --- 2. Webtoon Slicing, Short Last Slice, Coordinate Mapping & Seam Merging ---

test('validateImageLimits enforces 20 MiB and 32M pixel guardrails', () => {
  assert.equal(validateImageLimits({ width: 1200, height: 1800, byteLength: 500_000 }).ok, true);
  assert.equal(validateImageLimits({ width: 8000, height: 5000, byteLength: 1_000_000 }).ok, false);
  assert.equal(validateImageLimits({ width: 1000, height: 1000, byteLength: 21 * 1024 * 1024 }).ok, false);
});

test('planSlices cuts at low-energy whitespace gap and maps coordinates accurately on short last slice', () => {
  // Original image 1600x5000 scaled to width 800 (scale = 0.5 -> scaledHeight = 2500)
  const scaledHeight = 2500;
  const energies = new Float32Array(scaledHeight).fill(20);
  // Carve a clean whitespace band around y = 1520
  for (let y = 1510; y <= 1530; y++) energies[y] = 0.1;

  const plan = planSlices({
    origWidth: 1600,
    origHeight: 5000,
    maxWidth: 800,
    rowEnergies: energies,
    targetSliceHeight: 1600,
    baseOverlap: 200
  });

  assert.equal(plan.isLongStrip, true);
  assert.equal(plan.scale, 0.5);
  assert.equal(plan.slices.length, 2);
  // First cut snapped to whitespace band ~1520
  assert.ok(plan.slices[0].sliceHeight >= 1510 && plan.slices[0].sliceHeight <= 1530);
  // Last slice uses its ACTUAL shorter height
  const lastSlice = plan.slices[1];
  assert.equal(lastSlice.offsetY + lastSlice.sliceHeight, scaledHeight);

  // Verify exact formula yGoc = (offsetY + y/1000 * sliceHeight) / scale
  const mapped = mapBoxToOriginalPixels([500, 250, 1000, 750], lastSlice);
  const expectedY1 = (lastSlice.offsetY + 0.5 * lastSlice.sliceHeight) / 0.5;
  assert.ok(Math.abs(mapped[0] - expectedY1) < 0.01);
  assert.ok(Math.abs(mapped[2] - 5000) < 0.01);
  assert.ok(Math.abs(mapped[1] - 400) < 0.01);
  assert.ok(Math.abs(mapped[3] - 1200) < 0.01);
});

test('mergeSliceBubbles merges overlap duplicates, keeps identical lines at distinct locations, and flags clipped tall bubbles', () => {
  const plan = planSlices({
    origWidth: 1000,
    origHeight: 3400,
    maxWidth: 1000,
    targetSliceHeight: 1600,
    baseOverlap: 200
  });
  // Slice 0: 0..1600, Slice 1: 1400..3000 (overlap 1400..1600), Slice 2: 2800..3400
  assert.equal(plan.slices.length, 3);

  const sliceResults = [
    {
      bubbles: [
        // Distinct line 1 at top of slice 0: "Gì cơ?!"
        {
          order: 1,
          text_box: [100, 200, 180, 400], // y: 160..288
          bubble_box: [80, 180, 200, 420],
          type: 'speech',
          original: 'なんだって?!',
          translation: 'Gì cơ?!'
        },
        // Duplicate in overlap band (y: 1440..1560), closer to bottom seam in slice 0
        {
          order: 2,
          text_box: [900, 300, 975, 550], // y: 1440..1560 (dist from bottom = 40px)
          bubble_box: [890, 280, 985, 570],
          type: 'speech',
          original: '待ってくれ',
          translation: 'Đợi đã!'
        }
      ]
    },
    {
      bubbles: [
        // Same overlap bubble in slice 1 (offsetY=1400, h=1600 -> y: 1440..1560 => 25..100 in 0..1000)
        // Wait: top dist = 40px too, make it fuller and slightly further from edge
        {
          order: 1,
          text_box: [28, 295, 108, 560], // y: 1444.8..1572.8
          bubble_box: [20, 275, 118, 580],
          type: 'speech',
          original: '待ってくれ!',
          translation: 'Đợi tôi với!'
        },
        // Identical text "なんだって?!" at a COMPLETELY different location (y: 2200) -> MUST NOT merge!
        {
          order: 2,
          text_box: [500, 200, 580, 400], // y: 2200..2328
          bubble_box: [480, 180, 600, 420],
          type: 'speech',
          original: 'なんだって?!',
          translation: 'Gì cơ?!'
        },
        // Tall bubble clipped right at the bottom seam of slice 1 (y: 2780..2995)
        {
          order: 3,
          text_box: [860, 600, 995, 820],
          bubble_box: [850, 580, 998, 840],
          type: 'speech',
          original: '長いセリフの前半',
          translation: 'Nửa đầu câu thoại rất dài'
        }
      ]
    },
    {
      bubbles: [
        // Bottom half of the tall bubble right at top seam of slice 2 (offsetY=2800, h=600)
        // Does NOT overlap enough by IoU with top half -> triggers seamRetryRegions!
        {
          order: 1,
          text_box: [5, 600, 320, 820], // y: 2803..2992 (different original text half)
          bubble_box: [0, 580, 340, 840],
          type: 'speech',
          original: '後半のまったく別の部分',
          translation: 'Nửa sau bị cắt riêng'
        }
      ]
    }
  ];

  const merged = mergeSliceBubbles(sliceResults, plan.slices, { direction: 'ltr' });
  // Identical text at y=160 and y=2200 MUST BOTH remain!
  const sameLines = merged.bubbles.filter((b) => b.original === 'なんだって?!');
  assert.equal(sameLines.length, 2);

  // Overlap duplicate "待ってくれ" MUST be merged down to 1!
  const overlapLines = merged.bubbles.filter((b) => b.original.startsWith('待ってくれ'));
  assert.equal(overlapLines.length, 1);

  // Clipped tall bubble right on seam between slice 1 & 2 MUST emit seamRetryRegions!
  assert.ok(merged.seamRetryRegions.length >= 1);
  assert.deepEqual(merged.seamRetryRegions[0].betweenSlices, [1, 2]);
});

test('computeRowEnergies detects flat whitespace vs noisy row', () => {
  const w = 100;
  const h = 4;
  const rgba = new Uint8ClampedArray(w * h * 4).fill(255);
  // Row 2 has alternating black/white stripes (high energy)
  for (let x = 0; x < w; x++) {
    const val = x % 2 === 0 ? 0 : 255;
    const idx = (2 * w + x) * 4;
    rgba[idx] = val;
    rgba[idx + 1] = val;
    rgba[idx + 2] = val;
  }
  const energies = computeRowEnergies(rgba, w, h);
  assert.equal(energies[0], 0);
  assert.ok(energies[2] > 100);
});

// --- 3. Smart Mask Background Analysis, Binary Font Fit & object-fit ---

function makeSolidImage(w, h, rgb) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

test('analyzeBubbleBackground approves uniform white & dark bubbles with proper contrast, rejects complex art & SFX', () => {
  // White bubble
  const whiteImg = makeSolidImage(200, 200, [252, 252, 250]);
  const whiteRes = analyzeBubbleBackground({
    rgba: whiteImg,
    imgWidth: 200,
    imgHeight: 200,
    bubbleBox: [100, 100, 500, 500],
    textBox: [200, 200, 400, 400],
    type: 'speech'
  });
  assert.equal(whiteRes.canSmartMask, true);
  assert.deepEqual(whiteRes.textRgb, [17, 24, 39]); // dark ink

  // Dark/inverted monologue bubble
  const darkImg = makeSolidImage(200, 200, [18, 20, 24]);
  const darkRes = analyzeBubbleBackground({
    rgba: darkImg,
    imgWidth: 200,
    imgHeight: 200,
    bubbleBox: [100, 100, 500, 500],
    textBox: [200, 200, 400, 400],
    type: 'thought'
  });
  assert.equal(darkRes.canSmartMask, true);
  assert.deepEqual(darkRes.textRgb, [248, 250, 252]); // crisp white ink

  // Complex textured artwork (checkerboard noise in ring)
  const noisy = makeSolidImage(200, 200, [255, 255, 255]);
  for (let y = 0; y < 200; y++) {
    for (let x = 0; x < 200; x++) {
      const idx = (y * 200 + x) * 4;
      const v = (x + y) % 2 === 0 ? 30 : 230;
      noisy[idx] = v;
      noisy[idx + 1] = v;
      noisy[idx + 2] = v;
    }
  }
  const complexRes = analyzeBubbleBackground({
    rgba: noisy,
    imgWidth: 200,
    imgHeight: 200,
    bubbleBox: [100, 100, 500, 500],
    textBox: [200, 200, 400, 400],
    type: 'speech'
  });
  assert.equal(complexRes.canSmartMask, false);
  assert.equal(complexRes.reason, 'COMPLEX_BG');

  // SFX always stays non-masked
  const sfxRes = analyzeBubbleBackground({
    rgba: whiteImg,
    imgWidth: 200,
    imgHeight: 200,
    bubbleBox: null,
    textBox: [200, 200, 400, 400],
    type: 'sfx'
  });
  assert.equal(sfxRes.canSmartMask, false);
  assert.equal(sfxRes.reason, 'SFX_OUTLINE');
});

test('fitTextBinarySearch fits normal Vietnamese text and falls back to Callout when unable to fit at >= 12px', () => {
  const shortFit = fitTextBinarySearch({
    text: 'Cậu đang nói gì vậy?!',
    boxWidth: 160,
    boxHeight: 120
  });
  assert.equal(shortFit.fits, true);
  assert.equal(shortFit.fallbackToCallout, false);
  assert.ok(shortFit.fontSize >= 12);

  const longVietnameseOverflow = fitTextBinarySearch({
    text: 'Xin lỗi vì đã không thể đến thăm cậu thường xuyên hơn trong suốt quãng thời gian dài vừa qua nhé, nhưng dù thế nào thì cậu vẫn luôn là người bạn duy nhất đáng tin cậy nhất của tớ đấy!',
    boxWidth: 75,
    boxHeight: 55
  });
  assert.equal(longVietnameseOverflow.fits, false);
  assert.equal(longVietnameseOverflow.fallbackToCallout, true);
});

test('computeRenderedImageRect accurately computes object-fit contain and object-position', () => {
  // 1000x500 element displaying 400x800 portrait manga image with object-fit: contain
  const rect = computeRenderedImageRect({
    elementWidth: 1000,
    elementHeight: 500,
    naturalWidth: 400,
    naturalHeight: 800,
    objectFit: 'contain',
    objectPosition: '50% 50%'
  });
  assert.equal(rect.width, 250);
  assert.equal(rect.height, 500);
  assert.equal(rect.left, 375);
  assert.equal(rect.top, 0);
});

// --- 4. Context Memory, Directed Relationships, Locks & Cache Key ---

test('mergeSeriesMemory keeps A->B independent from B->A, ignores unknown, and protects user locks', () => {
  let series = createEmptySeriesMemory('site/kindaichi');
  series = applyUserGlossaryEdit(series, {
    characters: [
      { id: 'c01', name: 'Kindaichi', aliases: [], locked: true },
      { id: 'c02', name: 'Senge', aliases: [], locked: false }
    ],
    relationships: [
      {
        speakerId: 'c01',
        listenerId: 'c02',
        self: 'tớ',
        other: 'cậu',
        relationship: 'bạn thân cấp 3',
        locked: true
      },
      {
        speakerId: 'c02',
        listenerId: 'c01',
        self: 'tao',
        other: 'mày',
        relationship: 'bạn cũ',
        locked: false
      }
    ]
  });

  // Model tries to overwrite locked character, overwrite locked A->B, set locked=true, and add unknown relationship
  const merged = mergeSeriesMemory(series, {
    characters: [
      { id: 'c01', name: 'Kim Điền Nhất', aliases: ['Wrong'], locked: false },
      { id: 'c03', name: 'Miyuki', aliases: [], locked: true } // model attempts to set locked
    ],
    relationships: [
      { speakerId: 'c01', listenerId: 'c02', self: 'tôi', other: 'anh', relationship: 'người lạ' },
      { speakerId: 'c02', listenerId: 'c01', self: 'mình', other: 'cậu', relationship: 'bạn cũ thân' },
      { speakerId: 'unknown', listenerId: 'c01', self: 'tôi', other: 'cậu', relationship: 'lạ' }
    ]
  });

  // c01 name stayed locked!
  const c01 = merged.characters.find((c) => c.id === 'c01');
  assert.equal(c01.name, 'Kindaichi');
  assert.equal(c01.locked, true);

  // c03 added by model NEVER gets locked: true
  const c03 = merged.characters.find((c) => c.id === 'c03');
  assert.equal(c03.name, 'Miyuki');
  assert.equal(c03.locked, false);

  // c01 -> c02 stayed locked as tớ / cậu, while c02 -> c01 updated independently to mình / cậu!
  const ab = merged.relationships.find((r) => r.speakerId === 'c01' && r.listenerId === 'c02');
  const ba = merged.relationships.find((r) => r.speakerId === 'c02' && r.listenerId === 'c01');
  assert.equal(ab.self, 'tớ');
  assert.equal(ab.other, 'cậu');
  assert.equal(ba.self, 'mình');
  assert.equal(ba.other, 'cậu');

  // unknown speaker NEVER stored in long-term relationships
  assert.equal(
    merged.relationships.some((r) => r.speakerId === 'unknown' || r.listenerId === 'unknown'),
    false
  );
});

test('chapter context handles out-of-order jump, retranslate invalidation, partial capture, and consecutive chapters', async () => {
  const series = createEmptySeriesMemory('site/manga');
  const prevCh = createEmptyChapterState('site/manga', 'chapter-1', 1);
  prevCh.snapshotsByPage[0] = {
    preContextHash: 'h0',
    postContextHash: 'h1',
    sceneSummary: 'Kết thúc chương 1 đầy kịch tính.',
    recentLines: [{ speakerId: 'c01', listenerId: 'c02', translation: 'Hẹn gặp lại!' }],
    missingContext: false,
    needsReview: false
  };
  prevCh.lastMainPageIndex = 0;

  let ch2 = createEmptyChapterState('site/manga', 'chapter-2', 2);

  // Page 0 chains summary from consecutive chapter 1
  const pre0 = resolvePrePageContext({ chapterState: ch2, pageIndex: 0, prevChapterState: prevCh });
  assert.equal(pre0.missingContext, false);
  assert.match(pre0.sceneSummary, /Kết thúc chương 1/);
  assert.equal(pre0.recentLines.length, 0);

  const post0 = buildPostPageSnapshot(pre0, {
    bubbles: [{ type: 'speech', speakerId: 'c01', listenerId: 'c02', translation: 'Chào cậu!' }],
    memoryUpdate: { scene_summary: 'Mở đầu chương 2.' }
  });
  const pre0Hash = await hashPrePageContext(pre0, series);
  const post0Hash = await hashPrePageContext(post0, series);
  ch2 = commitPageSnapshotToChapter(ch2, {
    pageIndex: 0,
    preContextHash: pre0Hash,
    postContextHash: post0Hash,
    postSnapshot: post0
  });

  // Partial capture MUST NOT mutate memory
  const partialSnap = buildPostPageSnapshot(post0, {
    bubbles: [{ type: 'speech', speakerId: 'c01', listenerId: 'c02', translation: 'Cắt tạm' }],
    memoryUpdate: { scene_summary: 'KHÔNG ĐƯỢC GHI' },
    isPartialCapture: true
  });
  assert.equal(partialSnap.sceneSummary, post0.sceneSummary);

  // Jump to page 5 without page 4 -> missingContext = true, does NOT overwrite lastMainPageIndex
  const pre5 = resolvePrePageContext({ chapterState: ch2, pageIndex: 5 });
  assert.equal(pre5.missingContext, true);
  const post5 = buildPostPageSnapshot(pre5, {
    bubbles: [{ type: 'speech', speakerId: 'c01', listenerId: 'c02', translation: 'Trang 5' }],
    memoryUpdate: { scene_summary: 'Cảnh trang 5' }
  });
  ch2 = commitPageSnapshotToChapter(ch2, {
    pageIndex: 5,
    preContextHash: await hashPrePageContext(pre5, series),
    postContextHash: await hashPrePageContext(post5, series),
    postSnapshot: post5
  });
  assert.equal(ch2.lastMainPageIndex, 0); // main progress untouched!

  // Re-translating page 0 with different summary marks page 5 as needsReview
  const post0Edited = buildPostPageSnapshot(pre0, {
    bubbles: [{ type: 'speech', speakerId: 'c01', listenerId: 'c02', translation: 'Chào anh ạ!' }],
    memoryUpdate: { scene_summary: 'Xưng hô đổi sang trang trọng.' }
  });
  ch2 = commitPageSnapshotToChapter(ch2, {
    pageIndex: 0,
    preContextHash: pre0Hash,
    postContextHash: await hashPrePageContext(post0Edited, series),
    postSnapshot: post0Edited
  });
  assert.equal(ch2.snapshotsByPage[5].needsReview, true);

  // Cache key changes when contextHash or glossaryVersion changes
  const k1 = await buildCacheKey({
    imageHash: 'img1',
    seriesId: 's',
    chapterId: 'c',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 1,
    contextHash: pre0Hash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    quality: 'balanced'
  });
  const k2 = await buildCacheKey({
    imageHash: 'img1',
    seriesId: 's',
    chapterId: 'c',
    pageIndex: 0,
    direction: 'rtl',
    stylePreset: 'auto',
    glossaryVersion: 2,
    contextHash: pre0Hash,
    promptVersion: PROMPT_VERSION,
    pipelineVersion: PIPELINE_VERSION,
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    quality: 'balanced'
  });
  assert.notEqual(k1, k2);
});

test('deriveScopeIds extracts series/chapter or safely isolates ambiguous URLs to document scope', () => {
  const known = deriveScopeIds('https://klmanga.archi/manga-raw/kindaichi/chapter-39/');
  assert.equal(known.seriesId, 'klmanga.archi/manga-raw/kindaichi');
  assert.equal(known.chapterId, 'chapter-39');
  assert.equal(known.chapterNumber, 39);
  assert.equal(known.isScopedToDocument, false);

  const ambiguous = deriveScopeIds('https://example.com/viewer?id=999');
  assert.equal(ambiguous.isScopedToDocument, true);
  assert.ok(ambiguous.seriesId.startsWith('doc:'));
});

// --- 5. Rate Limiter, Retry Policy & Endpoint Security ---

test('validateEndpointUrl & canFallbackProvider strictly enforce HTTPS and local-only boundaries', () => {
  assert.equal(validateEndpointUrl('https://openrouter.ai/api/v1/chat/completions').ok, true);
  assert.equal(validateEndpointUrl('http://127.0.0.1:11434/v1/chat/completions').ok, true);
  assert.equal(validateEndpointUrl('http://localhost:1234/v1/chat/completions').ok, true);
  // Plain HTTP non-loopback rejected
  assert.equal(validateEndpointUrl('http://evil.example.com/v1/chat/completions').ok, false);
  // Local-only mode blocks cloud endpoints
  assert.equal(
    validateEndpointUrl('https://generativelanguage.googleapis.com/v1beta', { localOnly: true }).ok,
    false
  );
  assert.equal(
    validateEndpointUrl('http://127.0.0.1:11434/v1/chat/completions', { localOnly: true }).ok,
    true
  );

  // Fallback disabled by default; local-only never falls back to cloud
  assert.equal(
    canFallbackProvider({
      localOnly: false,
      allowProviderFallback: false,
      fallbackConfig: { endpoint: 'https://openrouter.ai/api/v1/chat/completions' }
    }).allowed,
    false
  );
  assert.equal(
    canFallbackProvider({
      localOnly: true,
      allowProviderFallback: true,
      fallbackConfig: { endpoint: 'https://openrouter.ai/api/v1/chat/completions' }
    }).allowed,
    false
  );
});

test('classifyApiError and RateLimiter enforce max 2 retries, Retry-After, daily quota pause, and chapter budget', () => {
  const err401 = classifyApiError({ status: 401, attempt: 0 });
  assert.equal(err401.retryable, false);
  assert.equal(err401.kind, 'config_or_permission');

  const err429Retry = classifyApiError({ status: 429, retryAfterHeader: '5', attempt: 0 });
  assert.equal(err429Retry.retryable, true);
  assert.equal(err429Retry.delayMs, 5000);

  const err429Exhausted = classifyApiError({ status: 429, attempt: 2, maxRetries: 2 });
  assert.equal(err429Exhausted.retryable, false);
  assert.equal(err429Exhausted.pauseQueue, true);

  const errDaily = classifyApiError({ status: 429, bodyText: 'Quota exceeded per day (RPD)', attempt: 0 });
  assert.equal(errDaily.retryable, false);
  assert.equal(errDaily.pauseQueue, true);

  const err503 = classifyApiError({ status: 503, attempt: 1, maxRetries: 2, rng: () => 0 });
  assert.equal(err503.retryable, true);

  const limiter = new RateLimiter({ rpm: 2, rpd: 5, chapterRequestBudget: 2 });
  const t0 = 1_700_000_000_000;
  assert.equal(limiter.checkAllowance({ chapterKey: 'ch1', now: t0 }).allowed, true);
  limiter.recordRequest({ chapterKey: 'ch1', now: t0 });
  limiter.recordRequest({ chapterKey: 'ch1', now: t0 + 100 });
  const overChapter = limiter.checkAllowance({ chapterKey: 'ch1', now: t0 + 200 });
  assert.equal(overChapter.allowed, false);
  assert.equal(overChapter.reason, 'CHAPTER_BUDGET_EXCEEDED');
  assert.equal(overChapter.pauseQueue, true);

  // Another chapter still blocked by RPM=2 within 60s
  const overRpm = limiter.checkAllowance({ chapterKey: 'ch2', now: t0 + 200 });
  assert.equal(overRpm.allowed, false);
  assert.equal(overRpm.reason, 'RPM_WAIT');
});

test('prompt builders include prompt-injection guard and locked glossary tags', () => {
  const prompt = buildTranslationPrompt({
    direction: 'rtl',
    stylePreset: 'wuxia',
    seriesMemory: {
      characters: [{ id: 'c01', name: 'Lâm Phàm', aliases: [], locked: true }],
      relationships: [
        { speakerId: 'c01', listenerId: 'c02', self: 'ta', other: 'ngươi', relationship: 'địch thủ', locked: true }
      ]
    },
    chapterContext: {
      sceneSummary: 'Đang giao đấu trên đỉnh núi.',
      recentLines: [{ speakerId: 'c01', listenerId: 'c02', translation: 'Đỡ chiêu đi!' }]
    }
  });
  assert.match(prompt.systemInstruction, /DỮ LIỆU cần dịch/);
  assert.match(prompt.userText, /\[KHÓA/);
  assert.match(prompt.userText, /c01 -> c02/);

  const detectP = buildQualityDetectPrompt({ direction: 'rtl' });
  assert.match(detectP.systemInstruction, /OCR/);
  const transP = buildQualityTranslatePrompt({
    detectedBubbles: [{ order: 1, original: '何?!' }],
    sceneHint: 'Bất ngờ'
  });
  assert.match(transP.userText, /何\?!/);
});

// --- 6. Mock Provider Error Isolation & Cache Hit Non-Duplication ---

test('mock provider error never mutates series or chapter memory, and cache hit never duplicates recentLines', async () => {
  const series = createEmptySeriesMemory('site/mock');
  const ch = createEmptyChapterState('site/mock', 'ch-1', 1);

  // Simulate mock provider returning truncated JSON error on page 0 -> memory must stay untouched
  const badRes = parseTranslationResponse('{"bubbles": [');
  assert.equal(badRes.ok, false);
  assert.equal(series.characters.length, 0);
  assert.equal(Object.keys(ch.snapshotsByPage).length, 0);

  // Now page 0 succeeds with 2 lines
  const pre0 = resolvePrePageContext({ chapterState: ch, pageIndex: 0 });
  const bubbles0 = [
    { type: 'speech', speakerId: 'c01', listenerId: 'c02', translation: 'Câu 1' },
    { type: 'speech', speakerId: 'c02', listenerId: 'c01', translation: 'Câu 2' }
  ];
  const postFirstRun = buildPostPageSnapshot(pre0, {
    bubbles: bubbles0,
    memoryUpdate: { scene_summary: 'Mở màn.' }
  });
  // Simulate cache hit restoring post-page state from pre0 + cached bubbles0 (must NOT duplicate!)
  const postCacheHit = buildPostPageSnapshot(pre0, {
    bubbles: bubbles0,
    memoryUpdate: { scene_summary: 'Mở màn.' }
  });
  assert.deepEqual(postCacheHit.recentLines, postFirstRun.recentLines);
  assert.equal(postCacheHit.recentLines.length, 2);
});

test('parseTranslationResponse computes post-sort retryCandidates indices for LOW_CONFIDENCE and null index + template for EMPTY_TRANSLATION', () => {
  const raw = JSON.stringify({
    bubbles: [
      {
        order: 3,
        bubble_box: [500, 100, 620, 300],
        text_box: [520, 120, 600, 280],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'c01',
        listenerId: 'unknown',
        confidence: 0.98,
        original: '後で話そう',
        translation: 'Để sau nói chuyện nhé.'
      },
      {
        order: 1,
        bubble_box: [100, 650, 220, 880],
        text_box: [120, 670, 200, 860],
        type: 'speech',
        emotion: 'shocked',
        speakerId: 'c01',
        listenerId: 'unknown',
        confidence: 0.35,
        original: 'なんだって?!',
        translation: 'Gì thế?!'
      },
      {
        order: 2,
        bubble_box: [280, 320, 400, 520],
        text_box: [300, 340, 380, 500],
        type: 'thought',
        emotion: 'tense',
        speakerId: 'c01',
        listenerId: 'unknown',
        confidence: 0.9,
        original: 'まずいな…',
        translation: '   ' // empty translation -> omitted from bubbles, queued with index: null + template
      }
    ],
    memory_update: {
      scene_summary: '',
      characters: [{ id: 'c01', name: 'Hero', aliases: [] }],
      relationships: []
    }
  });

  const res = parseTranslationResponse(raw, { direction: 'rtl', requireTranslation: true });
  assert.equal(res.ok, true);
  // Two valid bubbles sorted by explicit order: order 1 ("Gì thế?!") -> idx 0, order 3 ("Để sau...") -> idx 1
  assert.equal(res.bubbles.length, 2);
  assert.equal(res.bubbles[0].translation, 'Gì thế?!');
  assert.equal(res.bubbles[1].translation, 'Để sau nói chuyện nhé.');

  // First retry candidate is EMPTY_TRANSLATION with index: null and preserved slice-space template
  const emptyCand = res.retryCandidates.find((c) => c.reason === 'EMPTY_TRANSLATION');
  assert.ok(emptyCand);
  assert.equal(emptyCand.index, null);
  assert.deepEqual(emptyCand.template.text_box, [300, 340, 380, 500]);
  assert.equal(emptyCand.template.original, 'まずいな…');

  // LOW_CONFIDENCE candidate MUST point to post-sort index 0 ("Gì thế?!"), NEVER pre-sort index 1!
  const lowCand = res.retryCandidates.find((c) => c.reason === 'LOW_CONFIDENCE');
  assert.ok(lowCand);
  assert.equal(lowCand.index, 0);
  assert.equal(res.bubbles[lowCand.index].translation, 'Gì thế?!');
});

test('parseTranslationResponse returns ALL_BUBBLES_INVALID when bubbles exist but none are valid', () => {
  const allZeroBoxes = JSON.stringify({
    bubbles: [
      {
        order: 1,
        bubble_box: [0, 0, 0, 0],
        text_box: [0, 0, 0, 0],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'unknown',
        listenerId: 'unknown',
        confidence: 0.9,
        original: 'おはよう',
        translation: 'Chào buổi sáng'
      },
      {
        order: 2,
        bubble_box: [0, 0, 0, 0],
        text_box: [0, 0, 0, 0],
        type: 'speech',
        emotion: 'neutral',
        speakerId: 'unknown',
        listenerId: 'unknown',
        confidence: 0.8,
        original: '元気？',
        translation: 'Khỏe không?'
      }
    ],
    memory_update: { scene_summary: '', characters: [], relationships: [] }
  });

  const res = parseTranslationResponse(allZeroBoxes, { direction: 'rtl' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'ALL_BUBBLES_INVALID');
  assert.equal(res.issues.length, 2);

  // Genuine empty page must still succeed
  const emptyPage = parseTranslationResponse(
    JSON.stringify({ bubbles: [], memory_update: { scene_summary: '', characters: [], relationships: [] } })
  );
  assert.equal(emptyPage.ok, true);
  assert.deepEqual(emptyPage.bubbles, []);
});

// --- 8. Pixel-level Smart Mask Box Refiner ---

test('refineSingleBubbleBox recovers exact bubble & tight text bounds (white, dark, glyph-hole) and safely skips open/SFX', () => {
  const W = 400;
  const H = 400;
  const fillRect = (buf, x1, y1, x2, y2, rgb) => {
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        const idx = (y * W + x) * 4;
        buf[idx] = rgb[0];
        buf[idx + 1] = rgb[1];
        buf[idx + 2] = rgb[2];
        buf[idx + 3] = 255;
      }
    }
  };

  // 1) White speech bubble with black border + enclosed glyph hole (like `回`) directly at center
  const img1 = makeSolidImage(W, H, [180, 180, 180]); // gray panel background
  fillRect(img1, 60, 60, 260, 220, [0, 0, 0]);       // black bubble outline
  fillRect(img1, 64, 64, 256, 216, [255, 255, 255]); // pure white bubble interior (norm [160,160,540,640])
  // Vertical CJK ink stripe at x=145..175, y=90..190 with an enclosed white hole right at (160,140)
  fillRect(img1, 145, 90, 175, 190, [15, 15, 15]);
  fillRect(img1, 153, 132, 167, 148, [255, 255, 255]); // enclosed white hole right at center (160,140)!

  // Loose/over-wide AI prediction (typical Gemma CJK behavior)
  const rawJa = {
    order: 1,
    type: 'speech',
    bubble_box: [175, 180, 520, 610],
    text_box: [200, 280, 500, 520], // way too wide vs actual ink x=362..438
    original: 'おい、待てよ！',
    translation: 'Này, đợi đã!'
  };
  const r1 = refineSingleBubbleBox({ rgba: img1, imgWidth: W, imgHeight: H, bubble: rawJa });
  assert.equal(r1.refined, true);
  assert.equal(r1.reason, 'OK');
  assert.equal(r1.bubble.boxRefined, true);
  // Recovered exact bubble interior ~ [160, 160, 540, 640] (not trapped in the 14x16 center glyph hole!)
  assert.ok(Math.abs(r1.bubble.bubble_box[0] - 160) <= 5);
  assert.ok(Math.abs(r1.bubble.bubble_box[1] - 160) <= 5);
  assert.ok(Math.abs(r1.bubble.bubble_box[2] - 540) <= 5);
  assert.ok(Math.abs(r1.bubble.bubble_box[3] - 640) <= 5);
  // Tight text_box snapped close to ink x=362..438, y=225..475
  assert.ok(r1.bubble.text_box[1] >= 340 && r1.bubble.text_box[1] <= 375);
  assert.ok(r1.bubble.text_box[3] >= 425 && r1.bubble.text_box[3] <= 460);

  // 2) Dark/inverted monologue bubble with light text ink
  const img2 = makeSolidImage(W, H, [230, 230, 230]);
  fillRect(img2, 80, 100, 320, 260, [255, 255, 255]);
  fillRect(img2, 84, 104, 316, 256, [20, 22, 26]);   // dark interior
  fillRect(img2, 130, 160, 270, 200, [245, 245, 245]); // white text ink
  const r2 = refineSingleBubbleBox({
    rgba: img2,
    imgWidth: W,
    imgHeight: H,
    bubble: { type: 'thought', bubble_box: [270, 230, 630, 770], text_box: [340, 260, 560, 740] }
  });
  assert.equal(r2.refined, true);
  assert.ok(Math.abs(r2.bubble.bubble_box[1] - 210) <= 6);
  assert.ok(Math.abs(r2.bubble.text_box[1] - 325) <= 15);

  // 3) Open/unenclosed background (leaks across search window) must NOT corrupt original boxes
  const openImg = makeSolidImage(W, H, [250, 250, 250]);
  fillRect(openImg, 180, 180, 220, 220, [20, 20, 20]);
  const openBubble = { type: 'speech', bubble_box: [400, 400, 600, 600], text_box: [450, 450, 550, 550] };
  const r3 = refineSingleBubbleBox({ rgba: openImg, imgWidth: W, imgHeight: H, bubble: openBubble });
  assert.equal(r3.refined, false);
  assert.deepEqual(r3.bubble.text_box, openBubble.text_box);

  // 4) SFX bubbles are always skipped untouched
  const batch = refineBubblesWithPixels({
    bubbles: [{ type: 'sfx', bubble_box: null, text_box: [100, 100, 200, 200] }],
    rgba: img1,
    imgWidth: W,
    imgHeight: H
  });
  assert.deepEqual(batch[0].text_box, [100, 100, 200, 200]);
  assert.equal(batch[0].boxRefined, undefined);
});



