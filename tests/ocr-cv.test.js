import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  detectorPointToOrigPx,
  origPxToDetectorPoint,
  detectorBoxToOrigPx,
  sliceNormBoxToOrigPx,
  origPxBoxToFullNorm
} from '../src/core/pipeline-contract.js';
import {
  computeDetectorDimensions,
  rgbaToDetectorTensor,
  postprocessDbNetProbMap,
  PPOCR_DET_CONFIG
} from '../src/ocr/ppocr-postprocess.js';
import {
  mapDetectionsToOrigPx,
  suppressFuriganaLines,
  hasBubbleBarrierBetween,
  groupLinesIntoTextRegions,
  deduplicateOverlapRegions,
  sortRegionsPanelAware,
  reconcileVisionWithRegions,
  isLikelyBackgroundTexture
} from '../src/core/text-regions.js';
import { refineSingleBubbleBox, refineBubblesWithPixels } from '../src/core/box-refiner.js';
import {
  createDetectorSliceTransform,
  samplePreSlicedBubblesBackground,
  samplePreSlicedRegionRgba
} from '../src/background/image-pipeline.js';
import {
  createDetectorClient,
  validateDetectorMessage,
  OFFSCREEN_DOCUMENT_PATH
} from '../src/background/detector-client.js';
import { planSlices } from '../src/core/slicer.js';

function makeCanvasRgba(w, h, bg = [40, 40, 40, 255]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = bg[0];
    rgba[i * 4 + 1] = bg[1];
    rgba[i * 4 + 2] = bg[2];
    rgba[i * 4 + 3] = bg[3];
  }
  return rgba;
}

function fillRectRgba(rgba, w, h, x1, y1, x2, y2, color) {
  const sx1 = Math.max(0, Math.floor(x1));
  const sy1 = Math.max(0, Math.floor(y1));
  const sx2 = Math.min(w, Math.ceil(x2));
  const sy2 = Math.min(h, Math.ceil(y2));
  for (let y = sy1; y < sy2; y++) {
    for (let x = sx1; x < sx2; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = color[0];
      rgba[i + 1] = color[1];
      rgba[i + 2] = color[2];
      rgba[i + 3] = color[3] ?? 255;
    }
  }
}

function drawBorderedBubble(rgba, w, h, x1, y1, x2, y2, fill = [255, 255, 255, 255], border = [10, 10, 10, 255], thickness = 4) {
  fillRectRgba(rgba, w, h, x1, y1, x2, y2, border);
  fillRectRgba(rgba, w, h, x1 + thickness, y1 + thickness, x2 - thickness, y2 - thickness, fill);
}

test('SliceTransform two-way round-trip stays within <= 1px error on scaled, padded, and short last slices', () => {
  const plan = planSlices({ origWidth: 1600, origHeight: 10000, maxWidth: 1280 });
  assert.ok(plan.slices.length >= 4);

  for (const slice of plan.slices) {
    const transform = createDetectorSliceTransform({
      imageHash: 'hash_webtoon_10k',
      slice,
      captureRegion: { left: 0, top: 0, width: 1600, height: 10000 }
    });

    assert.equal(transform.paddedWidth % PPOCR_DET_CONFIG.stride, 0);
    assert.equal(transform.paddedHeight % PPOCR_DET_CONFIG.stride, 0);
    assert.equal(transform.imageHash, 'hash_webtoon_10k');

    // Test multiple interior points across the slice
    const samplePts = [
      [transform.cropX + 10, transform.cropY + 10],
      [transform.cropX + transform.cropWidth * 0.5, transform.cropY + transform.cropHeight * 0.5],
      [transform.cropX + transform.cropWidth - 15, transform.cropY + transform.cropHeight - 15]
    ];

    for (const [ox, oy] of samplePts) {
      const [dx, dy] = origPxToDetectorPoint(ox, oy, transform);
      const [rx, ry] = detectorPointToOrigPx(dx, dy, transform);
      assert.ok(Math.abs(rx - ox) <= 1.0, `X round-trip error ${Math.abs(rx - ox)} > 1px`);
      assert.ok(Math.abs(ry - oy) <= 1.0, `Y round-trip error ${Math.abs(ry - oy)} > 1px`);
    }
  }

  // Verify spec example: y=200 on 1000px slice starting at y=4000 -> y=4200 -> 420/1000 of 10000px image
  const specSlice = { index: 2, offsetY: 4000, sliceHeight: 1000, scale: 1, origWidth: 800, origHeight: 10000 };
  const t = createDetectorSliceTransform({ imageHash: 'spec', slice: specSlice });
  const pxBox = sliceNormBoxToOrigPx([200, 100, 300, 500], t);
  assert.ok(Math.abs(pxBox[0] - 4200) <= 0.001);
  const fullNorm = origPxBoxToFullNorm(pxBox, 800, 10000);
  assert.equal(fullNorm[0], 420);
});

test('ppocr-postprocess normalizes BGR NCHW tensor and extracts unclipped DBNet contours while filtering noise', () => {
  const dims = computeDetectorDimensions(1200, 1600);
  assert.equal(dims.scaledHeight, 960);
  assert.equal(dims.scaledWidth, 720);
  assert.equal(dims.paddedWidth % 32, 0);
  assert.equal(dims.paddedHeight % 32, 0);

  // Check BGR channel order & zero padding in rgbaToDetectorTensor
  const rgba = new Uint8ClampedArray([255, 0, 0, 255]); // pure red pixel (R=255, G=0, B=0)
  const tensor = rgbaToDetectorTensor(rgba, 1, 1, 2, 2);
  const plane = 4;
  // Channel 0 is B (0), Channel 2 is R (1.0)
  assert.ok(tensor[0] < 0, 'B=0 normalized should be negative');
  assert.ok(tensor[2 * plane] > 2.0, 'R=255 normalized should be strongly positive');
  // Padded pixel (index 1) must be 0
  assert.equal(tensor[1], 0);
  assert.equal(tensor[plane + 1], 0);

  // Synthetic DBNet probability map (128 x 128) with:
  // 1) strong horizontal text line at x=[10..90], y=[20..34] (prob=0.92)
  // 2) strong vertical text line at x=[100..112], y=[40..115] (prob=0.88)
  // 3) weak low-score blob at x=[10..30], y=[90..100] (prob=0.40 < boxThresh 0.6)
  // 4) tiny 2x2 speckle at x=[5..6], y=[5..6] (prob=0.95, below minArea/minSide)
  const W = 128;
  const H = 128;
  const prob = new Float32Array(W * H);
  const fillProb = (x1, y1, x2, y2, val) => {
    for (let y = y1; y < y2; y++) {
      for (let x = x1; x < x2; x++) {
        prob[y * W + x] = val;
      }
    }
  };
  fillProb(10, 20, 90, 34, 0.92);
  fillProb(100, 40, 112, 115, 0.88);
  fillProb(10, 90, 30, 100, 0.40);
  fillProb(5, 5, 7, 7, 0.95);

  const dets = postprocessDbNetProbMap(prob, W, H);
  assert.equal(dets.length, 2, 'Should keep 2 strong text lines and drop weak/tiny noise');
  const horiz = dets.find((d) => d.orientation === 'horizontal');
  const vert = dets.find((d) => d.orientation === 'vertical');
  assert.ok(horiz && vert);
  // Unclip should expand slightly beyond raw [20, 10, 34, 90]
  assert.ok(horiz.box[0] < 20 && horiz.box[2] > 34);
  assert.ok(horiz.polygon.length >= 4);
  assert.ok(vert.score >= 0.85);
});

test('text-regions suppresses furigana, groups JA vertical & KO/EN horizontal lines, and splits adjacent bubbles by pixel barrier', () => {
  // 1. Furigana suppression: main JA vertical column + narrow furigana strip right next to it
  const jaLines = [
    { box: [100, 300, 320, 336], score: 0.92, orientation: 'vertical', sliceId: 's0', sliceIndex: 0 }, // main col 1 (w=36)
    { box: [110, 342, 260, 354], score: 0.85, orientation: 'vertical', sliceId: 's0', sliceIndex: 0 }, // furigana (w=12 <= 0.56*36)
    { box: [105, 254, 315, 288], score: 0.91, orientation: 'vertical', sliceId: 's0', sliceIndex: 0 }  // main col 2 (w=34)
  ];
  const { mainLines, furiganaLines } = suppressFuriganaLines(jaLines);
  assert.equal(mainLines.length, 2);
  assert.equal(furiganaLines.length, 1);

  const groupedJa = groupLinesIntoTextRegions(jaLines, { sliceId: 's0', origWidth: 800, origHeight: 1000 });
  assert.equal(groupedJa.regions.length, 1, 'Two main JA vertical columns in same bubble should group into 1 TextRegion');
  assert.equal(groupedJa.furiganaLines.length, 1);
  assert.equal(groupedJa.regions[0].orientation, 'vertical');

  // 2. Adjacent-bubble separation: two close vertical lines separated by a dark bubble border in RGBA
  const W = 400;
  const H = 300;
  const rgba = makeCanvasRgba(W, H, [20, 20, 20, 255]);
  drawBorderedBubble(rgba, W, H, 40, 40, 185, 260, [255, 255, 255, 255], [10, 10, 10, 255], 5);
  drawBorderedBubble(rgba, W, H, 195, 40, 350, 260, [255, 255, 255, 255], [10, 10, 10, 255], 5);

  const leftLine = { box: [70, 145, 220, 175], score: 0.9, orientation: 'vertical', sliceId: 's0', sliceIndex: 0 };
  const rightLine = { box: [70, 205, 220, 235], score: 0.9, orientation: 'vertical', sliceId: 's0', sliceIndex: 0 };

  assert.equal(
    hasBubbleBarrierBetween(leftLine.box, rightLine.box, { rgba, imgWidth: W, imgHeight: H, origWidth: W, origHeight: H }),
    true,
    'Dark border between adjacent bubbles must be detected as barrier'
  );

  const splitRes = groupLinesIntoTextRegions([leftLine, rightLine], {
    sliceId: 's0',
    rgba,
    imgWidth: W,
    imgHeight: H,
    origWidth: W,
    origHeight: H
  });
  assert.equal(splitRes.regions.length, 2, 'Adjacent bubbles separated by border must NOT merge');

  // 3. Horizontal KO/EN lines inside a single uniform bubble merge cleanly
  const koLines = [
    { box: [80, 60, 104, 170], score: 0.93, orientation: 'horizontal', sliceId: 's0', sliceIndex: 0 },
    { box: [112, 65, 136, 165], score: 0.91, orientation: 'horizontal', sliceId: 's0', sliceIndex: 0 }
  ];
  const groupedKo = groupLinesIntoTextRegions(koLines, {
    sliceId: 's0',
    rgba,
    imgWidth: W,
    imgHeight: H,
    origWidth: W,
    origHeight: H
  });
  assert.equal(groupedKo.regions.length, 1);
  assert.equal(groupedKo.regions[0].orientation, 'horizontal');
});

test('text-regions panel-aware reading order, overlap ownerSlice dedup, and Vision<->Detector reconciliation', () => {
  // Panel-aware reading order: RTL manga top-right -> top-left -> bottom-right
  const mangaItems = [
    { id: 'botRight', box: [500, 600, 650, 750], order: 3 },
    { id: 'topLeft', box: [80, 100, 220, 260], order: 2 },
    { id: 'topRight', box: [90, 620, 230, 760], order: 1 }
  ];
  const rtlSorted = sortRegionsPanelAware(mangaItems, { direction: 'rtl', isLongStrip: false });
  assert.deepEqual(rtlSorted.map((x) => x.id), ['topRight', 'topLeft', 'botRight']);

  // Ambiguous heavily overlapping pair preserves Vision order
  const ambig = [
    { id: 'second', box: [100, 100, 220, 220], order: 2 },
    { id: 'first', box: [110, 110, 230, 230], order: 1 }
  ];
  const preserved = sortRegionsPanelAware(ambig, { direction: 'rtl', isLongStrip: false });
  assert.deepEqual(preserved.map((x) => x.id), ['first', 'second']);

  // Overlap ownerSlice dedup: slice 0 [0..1600], slice 1 [1400..3000], overlap [1400..1600]
  const slices = [
    { index: 0, offsetY: 0, sliceHeight: 1600, scale: 1, overlapTop: 0, overlapBottom: 200 },
    { index: 1, offsetY: 1400, sliceHeight: 1600, scale: 1, overlapTop: 200, overlapBottom: 0 }
  ];
  const r0 = [
    { regionId: 's0_top', box: [200, 100, 350, 300], detectorScore: 0.9 },
    // Near bottom seam of slice 0 (clearance = 10px)
    { regionId: 's0_seam', box: [1490, 100, 1590, 300], detectorScore: 0.88 }
  ];
  const r1 = [
    // Same region in slice 1, further from top seam (clearance = 90px) -> slice 1 must win ownerSlice!
    { regionId: 's1_seam', box: [1490, 100, 1592, 302], detectorScore: 0.91 },
    { regionId: 's1_bot', box: [2200, 100, 2350, 300], detectorScore: 0.9 }
  ];
  const deduped = deduplicateOverlapRegions([r0, r1], slices);
  assert.equal(deduped.length, 3);
  const seamWinner = deduped.find((r) => r.regionId === 's1_seam');
  assert.ok(seamWinner, 'Slice 1 with better edge clearance must win overlap dedup');
  assert.equal(seamWinner.ownerSlice, 1);

  // Vision <-> Detector 1-to-1 reconciliation + missing-region filtering
  const visionBubbles = [
    { id: 'v1', text_box: [100, 100, 200, 300], bubble_box: [80, 80, 220, 320], type: 'dialogue' },
    { id: 'v2_vision_only', text_box: [700, 100, 800, 300], type: 'dialogue' },
    { id: 'v3_sfx', text_box: [400, 500, 500, 700], type: 'sfx' }
  ];
  const regions = [
    { regionId: 'reg_match_v1', box: [105, 105, 195, 295], detectorScore: 0.93, isSfxLike: false, isFurigana: false },
    { regionId: 'reg_true_missing', box: [300, 100, 380, 260], detectorScore: 0.91, isSfxLike: false, isFurigana: false },
    { regionId: 'reg_sfx_overlap', box: [410, 510, 490, 690], detectorScore: 0.90, isSfxLike: false, isFurigana: false },
    { regionId: 'reg_sfx_giant', box: [50, 500, 500, 950], detectorScore: 0.89, isSfxLike: true, isFurigana: false },
    { regionId: 'reg_low_score', box: [550, 550, 620, 680], detectorScore: 0.55, isSfxLike: false, isFurigana: false },
    { regionId: 'reg_tiny_noise', box: [600, 800, 608, 810], detectorScore: 0.92, isSfxLike: false, isFurigana: false }
  ];
  const rec = reconcileVisionWithRegions({
    visionBubbles,
    regions,
    origWidth: 1000,
    origHeight: 1000
  });
  assert.equal(rec.bubbles.length, 3, 'All Vision bubbles must be preserved');
  assert.equal(rec.bubbles[0].matchStatus, 'matched');
  assert.deepEqual(rec.bubbles[0].regionIds, ['reg_match_v1']);
  assert.equal(rec.bubbles[1].matchStatus, 'vision_only');
  assert.equal(rec.missingCandidates.length, 1, 'Only true high-confidence dialogue region should be missing candidate');
  assert.equal(rec.missingCandidates[0].regionId, 'reg_true_missing');
});

test('box-refiner rejects refined boxes colliding into another bubble and integrates detected TextRegion', () => {
  const W = 400;
  const H = 300;
  const rgba = makeCanvasRgba(W, H, [20, 20, 20, 255]);
  // One wide white shared connected speech bubble containing TWO separate dialogue boxes close enough to collide
  drawBorderedBubble(rgba, W, H, 30, 40, 310, 240, [255, 255, 255, 255], [10, 10, 10, 255], 5);
  // Ink on left side
  fillRectRgba(rgba, W, H, 55, 90, 130, 180, [15, 15, 15, 255]);
  // Ink on right side (inside flood-fill expansion window of leftBubble)
  fillRectRgba(rgba, W, H, 190, 90, 275, 180, [15, 15, 15, 255]);

  const leftBubble = {
    text_box: [300, 137, 600, 325],
    bubble_box: [200, 100, 750, 400],
    type: 'dialogue'
  };
  const rightBubble = {
    text_box: [300, 475, 600, 687],
    bubble_box: [200, 440, 750, 740],
    type: 'dialogue'
  };

  // Flood-fill from leftBubble would cover the entire shared interior [30..370] and swallow rightBubble's center!
  const res = refineSingleBubbleBox({
    rgba,
    imgWidth: W,
    imgHeight: H,
    bubble: leftBubble,
    otherBubbles: [rightBubble]
  });
  assert.equal(res.refined, false);
  assert.equal(res.reason, 'COLLIDES_OTHER_BUBBLE');
  assert.deepEqual(res.bubble.bubble_box, leftBubble.bubble_box);

  // Separate bubble with detectedTextBoxNorm refines cleanly
  const rgba2 = makeCanvasRgba(W, H, [20, 20, 20, 255]);
  drawBorderedBubble(rgba2, W, H, 50, 50, 210, 230, [255, 255, 255, 255], [10, 10, 10, 255], 5);
  fillRectRgba(rgba2, W, H, 90, 95, 170, 185, [15, 15, 15, 255]);
  const refined = refineBubblesWithPixels({
    bubbles: [{ text_box: [320, 230, 610, 420], detectedTextBoxNorm: [315, 225, 615, 425], type: 'dialogue' }],
    rgba: rgba2,
    imgWidth: W,
    imgHeight: H
  });
  assert.equal(refined[0].boxRefined, true);
  assert.equal(refined[0].forceCallout, false);
});

test('detector-client serializes offscreen creation, falls back WebGPU -> WASM -> null, and validates sender/jobId/imageVersion', async () => {
  // Sender & credential validation
  assert.equal(
    validateDetectorMessage({
      sender: { id: 'evil-ext' },
      extensionId: 'my-ext',
      message: { ok: true }
    }).code,
    'UNAUTHORIZED_SENDER'
  );
  assert.equal(
    validateDetectorMessage({
      sender: { id: 'my-ext', tab: { id: 1 } },
      extensionId: 'my-ext',
      message: { ok: true }
    }).code,
    'UNTRUSTED_TAB_SENDER'
  );
  assert.equal(
    validateDetectorMessage({
      sender: { id: 'my-ext' },
      extensionId: 'my-ext',
      message: { apiKey: 'secret' }
    }).code,
    'FORBIDDEN_CREDENTIALS'
  );
  assert.equal(
    validateDetectorMessage({
      message: { jobId: 'job_old', imageVersion: 'v1' },
      expectedJobId: 'job_new',
      expectedImageVersion: 'v1'
    }).code,
    'STALE_JOB_ID'
  );
  assert.equal(
    validateDetectorMessage({
      message: { jobId: 'job_1', imageVersion: 'v1' },
      expectedJobId: 'job_1',
      expectedImageVersion: 'v2'
    }).code,
    'STALE_IMAGE_VERSION'
  );

  // Mock Chrome offscreen + messaging: concurrent creation & WebGPU -> WASM fallback
  let docExists = false;
  let createCalls = 0;
  let initCalls = [];
  let closedCount = 0;
  const mockChrome = {
    runtime: {
      id: 'comiclens-test',
      getURL: (p) => `chrome-extension://comiclens-test/${p}`,
      getContexts: async () => (docExists ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
      sendMessage: async (msg) => {
        // Verify credentials are never leaked
        assert.equal('apiKey' in msg, false);
        assert.equal('token' in msg, false);
        if (msg.action === 'INIT') {
          initCalls.push(msg.preferWebGpu);
          if (msg.preferWebGpu) {
            return { ok: false, code: 'WEBGPU_ADAPTER_MISSING' };
          }
          return { ok: true, backend: 'wasm' };
        }
        if (msg.action === 'DETECT') {
          return {
            ok: true,
            backend: 'wasm',
            jobId: msg.jobId,
            imageVersion: msg.imageVersion,
            sliceId: msg.sliceId,
            detections: [{ box: [10, 10, 40, 80], score: 0.91, orientation: 'horizontal' }],
            latencyMs: 12
          };
        }
        return { ok: true };
      }
    },
    offscreen: {
      createDocument: async (opts) => {
        assert.equal(opts.url, OFFSCREEN_DOCUMENT_PATH);
        assert.deepEqual(opts.reasons, ['WORKERS']);
        createCalls++;
        await new Promise((r) => setTimeout(r, 15));
        docExists = true;
      },
      closeDocument: async () => {
        docExists = false;
        closedCount++;
      }
    }
  };

  const client = createDetectorClient({ chromeApi: mockChrome, idleDisposeMs: 0 });
  // Fire 3 concurrent ensureOffscreenDocument calls -> must create exactly ONCE
  const ensured = await Promise.all([
    client.ensureOffscreenDocument(),
    client.ensureOffscreenDocument(),
    client.ensureOffscreenDocument()
  ]);
  assert.ok(ensured.every((r) => r.ok));
  assert.equal(createCalls, 1, 'Concurrent offscreen creation must be serialized to 1 call');

  // Detect triggers WebGPU -> single fallback to WASM CPU
  const detRes = await client.detectSlice({
    jobId: 'job_42',
    imageVersion: 'hash_abc',
    sliceId: 's0',
    jpegBase64: Buffer.from('fakejpeg').toString('base64')
  });
  assert.ok(detRes && detRes.ok);
  assert.equal(detRes.backend, 'wasm');
  assert.deepEqual(initCalls, [true, false], 'Must attempt WebGPU first, then fall back once to WASM');
  assert.equal(detRes.detections.length, 1);

  await client.dispose();
  assert.equal(closedCount, 1);

  // Graceful null fallback when both WebGPU and WASM fail
  const brokenChrome = {
    runtime: {
      id: 'comiclens-test',
      getURL: (p) => p,
      getContexts: async () => [],
      sendMessage: async () => ({ ok: false, code: 'WASM_OOM' })
    },
    offscreen: {
      createDocument: async () => {
        throw new Error('offscreen blocked');
      }
    }
  };
  const brokenClient = createDetectorClient({ chromeApi: brokenChrome, idleDisposeMs: 0 });
  const fallbackRes = await brokenClient.detectSlice({
    jobId: 'job_99',
    imageVersion: 'hash_xyz',
    sliceId: 's0',
    jpegBase64: Buffer.from('fakejpeg').toString('base64')
  });
  assert.equal(fallbackRes, null, 'Must gracefully return null so pipeline falls back to Vision + box-refiner');
});

test('image-pipeline preSliced per-slice pixel sampling decodes one slice at a time and eliminates blind PRESLICED_CALLOUT', async () => {
  const sliceW = 400;
  const sliceH = 500;
  const origWidth = 400;
  const origHeight = 1000;

  // Slice 0: y=[0..500], contains a clean uniform white speech bubble with dark text ink
  const rgba0 = makeCanvasRgba(sliceW, sliceH, [30, 30, 30, 255]);
  drawBorderedBubble(rgba0, sliceW, sliceH, 60, 100, 320, 300, [255, 255, 255, 255], [10, 10, 10, 255], 5);
  fillRectRgba(rgba0, sliceW, sliceH, 110, 150, 270, 250, [15, 15, 15, 255]);

  // Slice 1: y=[500..1000], contains a clean uniform dark narration bubble with white text ink
  const rgba1 = makeCanvasRgba(sliceW, sliceH, [200, 200, 200, 255]);
  drawBorderedBubble(rgba1, sliceW, sliceH, 70, 120, 330, 320, [20, 20, 25, 255], [240, 240, 240, 255], 5);
  fillRectRgba(rgba1, sliceW, sliceH, 120, 170, 280, 270, [245, 245, 245, 255]);

  const preSlicedDescriptors = [
    { index: 0, offsetY: 0, sliceHeight: 500, scale: 1, origWidth, origHeight, base64: 'slice0' },
    { index: 1, offsetY: 500, sliceHeight: 500, scale: 1, origWidth, origHeight, base64: 'slice1' }
  ];

  let activeDecoded = 0;
  let maxConcurrentDecoded = 0;
  let totalDisposed = 0;
  const decodeSliceRgba = async (desc) => {
    activeDecoded++;
    if (activeDecoded > maxConcurrentDecoded) maxConcurrentDecoded = activeDecoded;
    return {
      rgba: desc.index === 0 ? rgba0 : rgba1,
      width: sliceW,
      height: sliceH,
      dispose: () => {
        activeDecoded--;
        totalDisposed++;
      }
    };
  };

  const bubbles = [
    // Bubble in slice 0 (y=120..280 of 1000 => norm 120..280)
    { id: 'b0', sliceIndex: 0, text_box: [150, 275, 250, 675], bubble_box: [115, 165, 290, 785], type: 'dialogue' },
    // Bubble in slice 1 (y=640..800 of 1000 => norm 640..800)
    { id: 'b1', sliceIndex: 1, text_box: [670, 300, 770, 700], bubble_box: [630, 190, 810, 810], type: 'narration' },
    // Seam-spanning bubble (y=460..540) with no single slice covering >=85% -> must fall back to Callout ONLY for itself
    { id: 'b_seam', text_box: [460, 200, 540, 600], bubble_box: [450, 180, 550, 620], type: 'dialogue' }
  ];

  const sampled = await samplePreSlicedBubblesBackground({
    bubbles,
    preSlicedDescriptors,
    origWidth,
    origHeight,
    decodeSliceRgba
  });

  assert.equal(maxConcurrentDecoded, 1, 'Must decode at most ONE source slice at a time');
  assert.equal(activeDecoded, 0, 'Every decoded slice bitmap must be released immediately');
  assert.equal(totalDisposed, 2);

  // Slice 0 & Slice 1 bubbles must be refined & maskable (NOT PRESLICED_CALLOUT!)
  assert.equal(sampled[0].boxRefined, true);
  assert.equal(sampled[0].style.canSmartMask, true);
  assert.equal(sampled[1].boxRefined, true);
  assert.equal(sampled[1].style.canSmartMask, true);

  // Seam-spanning bubble falls back to Callout safely
  assert.equal(sampled[2].style.canSmartMask, false);
});

test('assets/ocr/MANIFEST.json checksums, sizes, and licenses match vendored files on disk', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const manifestPath = path.join(root, 'assets', 'ocr', 'MANIFEST.json');
  const noticePath = path.join(root, 'assets', 'ocr', 'NOTICE.txt');
  const licensePath = path.join(root, 'assets', 'ocr', 'LICENSE.txt');

  assert.ok(fs.existsSync(manifestPath), 'MANIFEST.json must exist');
  assert.ok(fs.existsSync(noticePath), 'NOTICE.txt must exist');
  assert.ok(fs.existsSync(licensePath), 'LICENSE.txt must exist');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(Array.isArray(manifest.files) && manifest.files.length >= 3);

  let totalBytes = 0;
  for (const entry of manifest.files) {
    const abs = path.join(root, entry.path);
    assert.ok(fs.existsSync(abs), `Vendored asset missing: ${entry.path}`);
    const buf = fs.readFileSync(abs);
    assert.equal(buf.byteLength, entry.bytes, `Byte size mismatch for ${entry.path}`);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    assert.equal(sha, entry.sha256, `SHA-256 mismatch for ${entry.path}`);
    totalBytes += buf.byteLength;
  }
  assert.equal(totalBytes, manifest.totalBytes);

  // Regression (#72 P0): ocr-worker.js must set wasmPaths as { wasm: ... } object (never a directory string)
  const workerSrc = fs.readFileSync(path.join(root, 'src', 'ocr', 'ocr-worker.js'), 'utf8');
  assert.match(workerSrc, /ort\.env\.wasm\.wasmPaths\s*=\s*\{\s*wasm\s*:/);
  assert.match(workerSrc, /ort-wasm-simd-threaded\.asyncify\.wasm/);
});

test('BUG-09: isLikelyBackgroundTexture rejects periodic hatching, curved wavy hair, and halftone screentone while preserving real dialogue text', () => {
  const w = 240;
  const h = 160;
  const boxPx = [30, 40, 120, 200];

  // 1) Curved wavy hair / cross-hatched stripes (matching real manga hatching & E2E Panel 2)
  const wavy = makeCanvasRgba(w, h, [30, 41, 59, 255]);
  for (let y = 0; y < h; y++) {
    const phaseShift = Math.sin(y / 25) * 14;
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const stripe = Math.floor((x + phaseShift) / 5);
      const isBand = (x + Math.round(phaseShift)) % 5 <= 1;
      if (isBand) {
        if (stripe % 2 === 0) {
          wavy[idx] = 248; wavy[idx + 1] = 250; wavy[idx + 2] = 252;
        } else {
          wavy[idx] = 56; wavy[idx + 1] = 189; wavy[idx + 2] = 248;
        }
      }
      if (y % 14 === 0) {
        wavy[idx] = 15; wavy[idx + 1] = 23; wavy[idx + 2] = 42;
      }
    }
  }
  const wavyRes = isLikelyBackgroundTexture({ rgba: wavy, imgWidth: w, imgHeight: h, boxPx });
  assert.equal(wavyRes.isTexture, true, `Wavy hair/hatching must be rejected (${JSON.stringify(wavyRes)})`);

  // 2) Parallel speedlines / vertical stripes
  const stripes = makeCanvasRgba(w, h, [255, 255, 255, 255]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x % 6 < 2) {
        const idx = (y * w + x) * 4;
        stripes[idx] = 15; stripes[idx + 1] = 15; stripes[idx + 2] = 15;
      }
    }
  }
  const stripesRes = isLikelyBackgroundTexture({ rgba: stripes, imgWidth: w, imgHeight: h, boxPx });
  assert.equal(stripesRes.isTexture, true, `Parallel stripes must be rejected (${JSON.stringify(stripesRes)})`);

  // 3) Halftone screentone dot pattern
  const screen = makeCanvasRgba(w, h, [240, 240, 240, 255]);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x % 4 < 2 && y % 4 < 2) {
        const idx = (y * w + x) * 4;
        screen[idx] = 35; screen[idx + 1] = 35; screen[idx + 2] = 35;
      }
    }
  }
  const screenRes = isLikelyBackgroundTexture({ rgba: screen, imgWidth: w, imgHeight: h, boxPx });
  assert.equal(screenRes.isTexture, true, `Halftone screentone must be rejected (${JSON.stringify(screenRes)})`);

  // 4) Real dialogue text inside a white speech bubble (non-periodic glyph strokes + clean outer bubble margin)
  const whiteBubble = makeCanvasRgba(w, h, [255, 255, 255, 255]);
  // Draw irregular multi-glyph strokes inside boxPx (leaving clean white outer ring)
  const glyphSpecs = [
    [48, 52, 62, 74], [68, 50, 84, 72], [92, 54, 110, 74], [122, 50, 148, 72], [156, 52, 184, 74],
    [54, 86, 76, 108], [84, 88, 106, 106], [116, 86, 144, 108], [152, 88, 178, 106]
  ];
  for (const [gx1, gy1, gx2, gy2] of glyphSpecs) {
    // Draw varied L/T/H glyph shapes instead of solid blocks
    fillRectRgba(whiteBubble, w, h, gx1, gy1, gx1 + 3, gy2, [18, 18, 18, 255]);
    fillRectRgba(whiteBubble, w, h, gx1, gy1, gx2, gy1 + 3, [18, 18, 18, 255]);
    fillRectRgba(whiteBubble, w, h, gx2 - 3, Math.round((gy1 + gy2) / 2), gx2, gy2, [18, 18, 18, 255]);
  }
  const whiteTextRes = isLikelyBackgroundTexture({ rgba: whiteBubble, imgWidth: w, imgHeight: h, boxPx });
  assert.equal(whiteTextRes.isTexture, false, `Real dialogue text in white bubble must pass (${JSON.stringify(whiteTextRes)})`);

  // 5) Real white dialogue text inside a dark bubble
  const darkBubble = makeCanvasRgba(w, h, [22, 24, 30, 255]);
  for (const [gx1, gy1, gx2, gy2] of glyphSpecs) {
    fillRectRgba(darkBubble, w, h, gx1, gy1, gx1 + 3, gy2, [245, 245, 245, 255]);
    fillRectRgba(darkBubble, w, h, gx1, gy2 - 3, gx2, gy2, [245, 245, 245, 255]);
  }
  const darkTextRes = isLikelyBackgroundTexture({ rgba: darkBubble, imgWidth: w, imgHeight: h, boxPx });
  assert.equal(darkTextRes.isTexture, false, `Real white text in dark bubble must pass (${JSON.stringify(darkTextRes)})`);

  // 6) Uniform blank mock buffer must never be falsely rejected
  const blank = makeCanvasRgba(w, h, [255, 255, 255, 255]);
  assert.equal(isLikelyBackgroundTexture({ rgba: blank, imgWidth: w, imgHeight: h, boxPx }).isTexture, false);
});

test('BUG-13: samplePreSlicedRegionRgba decodes intersecting slice(s) one at a time and enables seam + single-slice texture filtering', async () => {
  const sliceW = 240;
  const sliceH = 200;
  const origWidth = 240;
  const origHeight = 400;

  // Slice 0 (y=0..200): continuous vertical stripes spanning down across seam
  const rgba0 = makeCanvasRgba(sliceW, sliceH, [245, 245, 245, 255]);
  for (let y = 0; y < sliceH; y++) {
    for (let x = 0; x < sliceW; x++) {
      if (x % 6 < 2) {
        const i = (y * sliceW + x) * 4;
        rgba0[i] = 18; rgba0[i + 1] = 18; rgba0[i + 2] = 18;
      }
    }
  }
  // Slice 1 (y=200..400): top 60px continues the exact stripes across the seam, bottom part has a clean white text box
  const rgba1 = makeCanvasRgba(sliceW, sliceH, [255, 255, 255, 255]);
  for (let y = 0; y < 70; y++) {
    for (let x = 0; x < sliceW; x++) {
      if (x % 6 < 2) {
        const i = (y * sliceW + x) * 4;
        rgba1[i] = 18; rgba1[i + 1] = 18; rgba1[i + 2] = 18;
      }
    }
  }
  for (const [gx1, gy1, gx2, gy2] of [
    [52, 105, 68, 128], [76, 103, 96, 126], [104, 106, 124, 128], [134, 104, 160, 126]
  ]) {
    fillRectRgba(rgba1, sliceW, sliceH, gx1, gy1, gx1 + 3, gy2, [15, 15, 15, 255]);
    fillRectRgba(rgba1, sliceW, sliceH, gx1, gy1, gx2, gy1 + 3, [15, 15, 15, 255]);
  }

  const descriptors = [
    { index: 0, offsetY: 0, sliceHeight: 200, scale: 1, origWidth, origHeight, base64: 's0' },
    { index: 1, offsetY: 200, sliceHeight: 200, scale: 1, origWidth, origHeight, base64: 's1' }
  ];

  let activeDecoded = 0;
  let maxConcurrent = 0;
  let decodeCalls = 0;
  const decodeSliceRgba = async (desc) => {
    decodeCalls++;
    activeDecoded++;
    if (activeDecoded > maxConcurrent) maxConcurrent = activeDecoded;
    return {
      rgba: desc.index === 0 ? rgba0 : rgba1,
      width: sliceW,
      height: sliceH,
      dispose: () => {
        activeDecoded--;
      }
    };
  };

  // 1) Seam-spanning striped texture region (y=165..240) -> decodes 2 slices sequentially & detects periodicity!
  const seamCrop = await samplePreSlicedRegionRgba({
    origBoxPx: [165, 40, 240, 200],
    padPx: 14,
    preSlicedDescriptors: descriptors,
    origWidth,
    origHeight,
    decodeSliceRgba
  });
  assert.ok(seamCrop);
  assert.equal(maxConcurrent, 1);
  assert.equal(activeDecoded, 0);
  assert.equal(decodeCalls, 2);
  const seamCheck = isLikelyBackgroundTexture({
    rgba: seamCrop.rgba,
    imgWidth: seamCrop.width,
    imgHeight: seamCrop.height,
    boxPx: seamCrop.localBoxPx
  });
  assert.equal(seamCheck.isTexture, true, `Seam-spanning stripes must be filtered (${JSON.stringify(seamCheck)})`);

  // 2) Single-slice real dialogue region (y=300..340 inside Slice 1) -> decodes ONLY Slice 1 (1 call) & passes!
  decodeCalls = 0;
  const textCrop = await samplePreSlicedRegionRgba({
    origBoxPx: [300, 44, 340, 176],
    padPx: 16,
    preSlicedDescriptors: descriptors,
    origWidth,
    origHeight,
    decodeSliceRgba
  });
  assert.ok(textCrop);
  assert.equal(decodeCalls, 1, 'Single-slice region MUST decode only 1 slice');
  assert.equal(activeDecoded, 0);
  const textCheck = isLikelyBackgroundTexture({
    rgba: textCrop.rgba,
    imgWidth: textCrop.width,
    imgHeight: textCrop.height,
    boxPx: textCrop.localBoxPx
  });
  assert.equal(textCheck.isTexture, false, `Real dialogue inside preSliced strip must pass (${JSON.stringify(textCheck)})`);
});
