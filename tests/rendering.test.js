import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  analyzeBubbleBackground,
  buildBubbleRenderPlan,
  fitTextBinarySearch,
  computeRenderedImageRect
} from '../src/core/bubble-style.js';
import { createMockDOM } from './helpers/mock-env.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeRgba(w, h, fillFn) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b] = fillFn(x, y);
      const i = (y * w + x) * 4;
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
  }
  return rgba;
}

function collectByRole(root, role, out = []) {
  if (!root) return out;
  if (root.attributes?.['data-comiclens-role'] === role) out.push(root);
  for (const c of root.children || []) collectByRole(c, role, out);
  return out;
}

function collectByClass(root, cls, out = []) {
  if (!root) return out;
  if (root.className === cls) out.push(root);
  for (const c of root.children || []) collectByClass(c, cls, out);
  return out;
}

function createRendererHarness({
  innerWidth = 1280,
  innerHeight = 900,
  deferredFonts = false,
  objectFit = 'fill',
  objectPosition = '50% 50%'
} = {}) {
  const dom = createMockDOM({ innerWidth, innerHeight, scrollX: 0, scrollY: 0 });
  const resizeCallbacks = [];
  const rafQueue = [];
  let rafSeq = 1;
  let fontsResolve = null;

  if (deferredFonts) {
    dom.document.fonts = {
      ready: new Promise((resolve) => {
        fontsResolve = resolve;
      })
    };
  }

  dom.window.getComputedStyle = () => ({
    paddingLeft: '0px',
    paddingRight: '0px',
    paddingTop: '0px',
    paddingBottom: '0px',
    borderLeftWidth: '0px',
    borderRightWidth: '0px',
    borderTopWidth: '0px',
    borderBottomWidth: '0px',
    objectFit,
    objectPosition
  });

  const windowListeners = new Map();
  dom.window.addEventListener = (type, fn) => {
    const list = windowListeners.get(type) || [];
    list.push(fn);
    windowListeners.set(type, list);
  };
  dom.window.removeEventListener = (type, fn) => {
    const list = windowListeners.get(type) || [];
    windowListeners.set(
      type,
      list.filter((f) => f !== fn)
    );
  };
  dom.window.dispatchEvent = (ev) => {
    const list = windowListeners.get(ev.type) || [];
    for (const fn of [...list]) fn(ev);
  };

  class TrackingResizeObserver {
    constructor(cb) {
      this._cb = cb;
      this.disconnected = false;
      resizeCallbacks.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this._cb([]);
    }
  }

  const sandbox = {
    window: dom.window,
    document: dom.document,
    ResizeObserver: TrackingResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: (cb) => {
      const id = rafSeq++;
      rafQueue.push({ id, cb, cancelled: false });
      return id;
    },
    cancelAnimationFrame: (id) => {
      const item = rafQueue.find((r) => r.id === id);
      if (item) item.cancelled = true;
    },
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap,
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    parseFloat,
    chrome: { runtime: { getURL: (p) => `chrome-extension://test/${p}` } }
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(ROOT_DIR, 'src/content/overlay-renderer.js'), 'utf8');
  vm.runInContext(code, ctx, { filename: 'src/content/overlay-renderer.js' });

  const flushRaf = () => {
    while (rafQueue.length > 0) {
      const item = rafQueue.shift();
      if (!item.cancelled) item.cb(Date.now());
    }
  };

  const makeImg = ({ left = 340, top = 40, width = 600, height = 900, natW = 600, natH = 900, src = 'https://comic.test/p1.jpg' } = {}) => {
    const img = dom.document.createElement('img');
    img.src = src;
    img.currentSrc = src;
    img.complete = true;
    img.naturalWidth = natW;
    img.naturalHeight = natH;
    img._rect = { left, top, width, height, right: left + width, bottom: top + height };
    img.ownerDocument = dom.document;
    dom.document.body.appendChild(img);
    return img;
  };

  return {
    dom,
    OverlayRenderer: dom.window.__COMICLENS_NS__.OverlayRenderer,
    getPaintedImageDocRect: dom.window.__COMICLENS_NS__.getPaintedImageDocRect,
    makeImg,
    flushRaf,
    resizeObservers: resizeCallbacks,
    resolveFonts: () => fontsResolve?.()
  };
}

// --- 1. Mixed Page: Smart Mask (white, colored, dark, smooth gradient) + Per-Bubble Callout Fallback (hair/artwork + overflow) ---

test('Mixed page: flat white, colored, dark & smooth gradient use Smart Mask while textured hair & overflow fall back individually to Callout', async () => {
  const w = 240;
  const h = 240;

  // 1) White flat bubble
  const whiteImg = makeRgba(w, h, () => [252, 252, 250]);
  const whiteStyle = analyzeBubbleBackground({
    rgba: whiteImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [50, 50, 250, 450],
    textBox: [100, 120, 200, 380],
    type: 'speech'
  });
  assert.equal(whiteStyle.canSmartMask, true);
  assert.equal(whiteStyle.renderMode, 'mask');
  assert.equal(whiteStyle.maskFill.kind, 'flat');
  assert.equal(whiteStyle.fallbackReason, null);
  assert.ok(whiteStyle.protectedEdgeScore <= 0.16);
  // Tight maskBox is strictly narrower than wider safeTextBox
  const whiteMaskW = whiteStyle.maskBox[3] - whiteStyle.maskBox[1];
  const whiteSafeW = whiteStyle.safeTextBox[3] - whiteStyle.safeTextBox[1];
  assert.ok(whiteMaskW < whiteSafeW, 'tight maskBox should be narrower than safeTextBox');

  // 2) Flat colored pastel yellow bubble
  const coloredImg = makeRgba(w, h, () => [254, 240, 180]);
  const coloredStyle = analyzeBubbleBackground({
    rgba: coloredImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [50, 500, 250, 920],
    textBox: [100, 560, 200, 860],
    type: 'narration'
  });
  assert.equal(coloredStyle.canSmartMask, true);
  assert.equal(coloredStyle.renderMode, 'mask');
  assert.equal(coloredStyle.maskFill.kind, 'flat');
  assert.deepEqual(coloredStyle.textRgb, [17, 24, 39]);

  // 3) Dark bubble
  const darkImg = makeRgba(w, h, () => [22, 24, 32]);
  const darkStyle = analyzeBubbleBackground({
    rgba: darkImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [300, 50, 500, 450],
    textBox: [350, 120, 450, 380],
    type: 'thought'
  });
  assert.equal(darkStyle.canSmartMask, true);
  assert.equal(darkStyle.renderMode, 'mask');
  assert.deepEqual(darkStyle.textRgb, [248, 250, 252]);

  // 4) Smooth vertical linear gradient bubble (strong sky blue -> warm sunset gold so flat stddev > 22)
  const gradImg = makeRgba(w, h, (_x, y) => {
    const t = y / h;
    return [Math.round(40 + 210 * t), Math.round(110 + 120 * t), Math.round(245 - 155 * t)];
  });
  const gradStyle = analyzeBubbleBackground({
    rgba: gradImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [100, 100, 850, 850],
    textBox: [350, 320, 580, 620],
    type: 'speech'
  });
  assert.equal(gradStyle.canSmartMask, true);
  assert.equal(gradStyle.renderMode, 'mask');
  assert.equal(gradStyle.maskFill.kind, 'linear-gradient');
  assert.ok(gradStyle.maskFill.rmsError <= 12);
  assert.match(gradStyle.maskFill.css, /^linear-gradient\(\d+deg,/);

  // Feature flag rollback: enableEnhancedMask=false disables gradient interpolation cleanly
  const gradDisabled = analyzeBubbleBackground({
    rgba: gradImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [100, 100, 850, 850],
    textBox: [350, 320, 580, 620],
    type: 'speech',
    enableEnhancedMask: false
  });
  assert.equal(gradDisabled.canSmartMask, false);
  assert.equal(gradDisabled.renderMode, 'callout');

  // 5) Textured hair/screentone artwork bubble -> rejected cleanly to Callout
  const hairImg = makeRgba(w, h, (x, y) => {
    const strand = Math.sin(x * 0.7 + y * 0.25) > 0 ? 25 : 225;
    return [strand, strand, strand];
  });
  const hairStyle = analyzeBubbleBackground({
    rgba: hairImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [550, 50, 760, 450],
    textBox: [600, 120, 710, 380],
    type: 'speech'
  });
  assert.equal(hairStyle.canSmartMask, false);
  assert.equal(hairStyle.renderMode, 'callout');
  assert.equal(hairStyle.fallbackReason, 'COMPLEX_BG');
  assert.ok(hairStyle.protectedEdgeScore > 0.16);

  // 6) Overflow bubble (flat white, but long Vietnamese text with diacritics won't fit at >= 12px)
  const overflowStyle = analyzeBubbleBackground({
    rgba: whiteImg,
    imgWidth: w,
    imgHeight: h,
    bubbleBox: [780, 520, 860, 660],
    textBox: [795, 535, 845, 645],
    type: 'speech'
  });
  assert.equal(overflowStyle.canSmartMask, true);
  const overflowPlan = buildBubbleRenderPlan({
    bubbleId: 'b6',
    style: overflowStyle,
    text: 'Đây là một câu thoại tiếng Việt rất dài với đầy đủ dấu thanh nặng huyền sắc hỏi ngã không thể nào nhét vừa khung nhỏ xíu này!',
    safeWidthPx: 65,
    safeHeightPx: 40,
    type: 'speech'
  });
  assert.equal(overflowPlan.renderMode, 'callout');
  assert.equal(overflowPlan.maskFill, null);
  assert.equal(overflowPlan.fallbackReason, 'TEXT_OVERFLOW');

  // Render ALL 6 bubbles on the SAME page in Mode 2 (Smart Mask)
  const harn = createRendererHarness({ innerWidth: 1280, innerHeight: 900 });
  const img = harn.makeImg({ left: 340, top: 20, width: 600, height: 900 });
  const renderer = new harn.OverlayRenderer();
  renderer.setMode('mask');

  const pageResult = Object.freeze({
    model: 'test-vlm',
    bubbles: Object.freeze([
      { order: 1, type: 'speech', bubble_box: [50, 50, 250, 450], text_box: [100, 120, 200, 380], translation: 'Xin chào!', style: whiteStyle },
      { order: 2, type: 'narration', bubble_box: [50, 500, 250, 920], text_box: [100, 560, 200, 860], translation: 'Hôm ấy trời đẹp.', style: coloredStyle },
      { order: 3, type: 'thought', bubble_box: [300, 50, 500, 450], text_box: [350, 120, 450, 380], translation: 'Nguy hiểm quá...', style: darkStyle },
      { order: 4, type: 'speech', bubble_box: [300, 500, 520, 920], text_box: [350, 560, 470, 860], translation: 'Thật tuyệt vời!', style: { ...gradStyle, safeTextBox: [326, 550, 494, 870], maskBox: [345, 555, 475, 865] } },
      { order: 5, type: 'speech', bubble_box: [550, 50, 760, 450], text_box: [600, 120, 710, 380], translation: 'Chữ đè trên tóc!', style: hairStyle },
      { order: 6, type: 'speech', bubble_box: [780, 520, 860, 660], text_box: [795, 535, 845, 645], translation: 'Câu thoại tiếng Việt cực kỳ dài với nhiều dấu ế ệ ổ ữ ậ không vừa 12px nên phải sang Callout!', style: overflowStyle }
    ])
  });

  renderer.setPageResult('p1', img, pageResult);
  await Promise.resolve();

  const masks = collectByRole(harn.dom.document.body, 'mask');
  const maskTexts = collectByRole(harn.dom.document.body, 'mask-text');
  const calloutCards = collectByRole(harn.dom.document.body, 'callout-card');

  // 4 Smart Mask bubbles (white, colored, dark, gradient) + 2 individual Callout fallbacks (hair + overflow)
  assert.equal(masks.length, 4);
  assert.equal(maskTexts.length, 4);
  assert.equal(calloutCards.length, 2);

  // Gradient mask uses CSS linear-gradient
  const gradMask = masks.find((m) => m.attributes['data-comiclens-bubble-order'] === '4');
  assert.equal(gradMask.attributes['data-comiclens-fill-kind'], 'linear-gradient');
  assert.match(gradMask.style.background, /^linear-gradient\(/);

  // Overflow bubble #6 and hair bubble #5 are in Callout, NOT in masks
  const calloutOrders = calloutCards.map((c) => c.attributes['data-comiclens-bubble-order']).sort();
  assert.deepEqual(calloutOrders, ['5', '6']);

  renderer.destroy();
});

// --- 2. Mode 0 (Original): 0 overlays/SVG/masks, Alt peek & blur restore cleanly ---

test('Mode 0 removes all mask/text/SVG/callout elements, never mutates source image, and Alt peek + blur restore cleanly', async () => {
  const harn = createRendererHarness({ innerWidth: 1280, innerHeight: 900 });
  const img = harn.makeImg({ src: 'https://comic.test/orig.jpg' });
  const renderer = new harn.OverlayRenderer();

  const result = {
    model: 'test-vlm',
    bubbles: [
      {
        order: 1,
        type: 'speech',
        bubble_box: [100, 100, 300, 500],
        text_box: [140, 140, 260, 460],
        translation: 'Chào buổi sáng!',
        style: { canSmartMask: true, renderMode: 'mask', bgRgb: [255, 255, 255], textRgb: [17, 24, 39], safeTextBox: [120, 120, 280, 480], maskBox: [135, 135, 265, 465] }
      }
    ]
  };

  renderer.setMode('callout');
  renderer.setPageResult('p1', img, result);
  await Promise.resolve();
  assert.equal(collectByRole(harn.dom.document.body, 'callout-card').length, 1);

  // Switch to Mode 0 (Original)
  renderer.setMode('original');
  assert.equal(collectByRole(harn.dom.document.body, 'mask').length, 0);
  assert.equal(collectByRole(harn.dom.document.body, 'mask-text').length, 0);
  assert.equal(collectByRole(harn.dom.document.body, 'callout-card').length, 0);
  assert.equal(collectByRole(harn.dom.document.body, 'callout-svg').length, 0);
  const entry = renderer.entries.get('p1');
  assert.equal(entry.translationLayer.children.length, 0);
  assert.equal(entry.translationLayer.style.display, 'none');
  // Source image untouched
  assert.equal(img.currentSrc, 'https://comic.test/orig.jpg');

  // Switch back to Smart Mask, then test Alt peek -> release / blur restore
  renderer.setMode('mask');
  await Promise.resolve();
  assert.equal(entry.translationLayer.style.display, 'block');
  assert.equal(entry.badgeBar.style.display, 'flex');

  renderer.setPeekingOriginal(true);
  assert.equal(entry.translationLayer.style.display, 'none');
  assert.equal(entry.badgeBar.style.display, 'none');

  renderer.setPeekingOriginal(false);
  assert.equal(entry.translationLayer.style.display, 'block');
  assert.equal(entry.badgeBar.style.display, 'flex');

  renderer.destroy();
});

// --- 3. 20-cycle rapid mode switch + SFX toggle -> 0 duplicate layers, 0 extra requests ---

test('20-cycle rapid mode switching (Original -> Callout -> Smart Mask -> Original + SFX toggle) creates 0 duplicate DOM layers and 0 extra requests', async () => {
  const harn = createRendererHarness({ innerWidth: 1280, innerHeight: 900 });
  const img = harn.makeImg();
  let apiRequestCount = 0;
  const renderer = new harn.OverlayRenderer({
    onRetranslatePage: () => {
      apiRequestCount++;
    }
  });

  const result = {
    model: 'test-vlm',
    bubbles: [
      {
        order: 1,
        type: 'speech',
        bubble_box: [100, 100, 300, 500],
        text_box: [140, 140, 260, 460],
        translation: 'Xin chào!',
        style: { canSmartMask: true, renderMode: 'mask', bgRgb: [255, 255, 255], textRgb: [17, 24, 39], safeTextBox: [120, 120, 280, 480], maskBox: [135, 135, 265, 465] }
      },
      {
        order: 2,
        type: 'sfx',
        bubble_box: [500, 200, 620, 450],
        text_box: [500, 200, 620, 450],
        translation: 'RẦM!!',
        style: { canSmartMask: false, renderMode: 'sfx' }
      }
    ]
  };

  renderer.setPageResult('p1', img, result);
  await Promise.resolve();

  for (let i = 0; i < 20; i++) {
    renderer.setMode('original');
    assert.equal(collectByClass(harn.dom.document.body, 'comiclens-overlay-root').length, 1);
    assert.equal(renderer.entries.get('p1').translationLayer.children.length, 0);

    renderer.setMode('callout');
    assert.equal(collectByRole(harn.dom.document.body, 'callout-card').length, renderer.showSfx ? 2 : 1);

    renderer.setMode('mask');
    await Promise.resolve();
    assert.equal(collectByRole(harn.dom.document.body, 'mask').length, 1);
    assert.equal(collectByRole(harn.dom.document.body, 'sfx').length, renderer.showSfx ? 1 : 0);

    renderer.setShowSfx(!renderer.showSfx);
    assert.equal(collectByRole(harn.dom.document.body, 'sfx').length, renderer.showSfx ? 1 : 0);

    renderer.setMode('original');
    assert.equal(collectByClass(harn.dom.document.body, 'comiclens-overlay-root').length, 1);
  }

  assert.equal(apiRequestCount, 0);
  renderer.destroy();
  assert.equal(collectByClass(harn.dom.document.body, 'comiclens-overlay-root').length, 0);
});

// --- 4. Desktop 1280px vs narrow 480px Callout layout + zoom 75%/100%/150% + object-fit/object-position ---

test('Desktop 1280px vs narrow 480px Callout layout has zero horizontal overflow, zero vertical collision, and relayouts across zoom 75%/100%/150%', async () => {
  const bubbles = [
    { order: 1, type: 'speech', bubble_box: [100, 100, 200, 400], text_box: [110, 110, 190, 390], translation: 'Lời thoại thứ nhất khá dài để kiểm tra xếp chồng.' },
    { order: 2, type: 'speech', bubble_box: [110, 120, 210, 420], text_box: [120, 130, 200, 410], translation: 'Lời thoại thứ hai rất sát lời thứ nhất.' },
    { order: 3, type: 'speech', bubble_box: [150, 600, 260, 900], text_box: [160, 610, 250, 890], translation: 'Lời thoại bên phải.' }
  ];

  // Desktop 1280px
  const desk = createRendererHarness({ innerWidth: 1280, innerHeight: 900 });
  const deskImg = desk.makeImg({ left: 340, top: 40, width: 600, height: 900 });
  const deskRenderer = new desk.OverlayRenderer();
  deskRenderer.setMode('callout');
  deskRenderer.setPageResult('p1', deskImg, { model: 'test', bubbles });
  await Promise.resolve();

  const cards = collectByRole(desk.dom.document.body, 'callout-card');
  assert.equal(cards.length, 3);
  assert.equal(collectByRole(desk.dom.document.body, 'callout-svg').length, 1);
  assert.equal(collectByRole(desk.dom.document.body, 'callout-list').length, 0);

  // Zero horizontal overflow within 1280px viewport
  for (const c of cards) {
    const vpLeft = 340 + parseFloat(c.style.left);
    const vpRight = vpLeft + parseFloat(c.style.width);
    assert.ok(vpLeft >= 0, `card left ${vpLeft} must be >= 0`);
    assert.ok(vpRight <= 1280, `card right ${vpRight} must be <= 1280`);
  }

  // Zero vertical collision between cards on the same side (orders 1 & 2 are both on left)
  const leftCards = cards
    .filter((c) => ['1', '2'].includes(c.attributes['data-comiclens-bubble-order']))
    .sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top));
  assert.equal(leftCards.length, 2);
  const top1 = parseFloat(leftCards[0].style.top);
  const top2 = parseFloat(leftCards[1].style.top);
  assert.ok(top2 >= top1 + 46, `cards must not overlap vertically (${top1} vs ${top2})`);

  // Zoom 75% / 100% / 150% relayout via ResizeObserver coalesced in rAF
  for (const zoom of [0.75, 1.0, 1.5]) {
    const zw = Math.round(600 * zoom);
    const zh = Math.round(900 * zoom);
    const zLeft = Math.max(0, Math.round((1280 - zw) / 2));
    deskImg._rect = { left: zLeft, top: 40, width: zw, height: zh, right: zLeft + zw, bottom: 40 + zh };
    desk.resizeObservers.forEach((ro) => ro.trigger());
    desk.flushRaf();
    assert.equal(collectByClass(desk.dom.document.body, 'comiclens-overlay-root').length, 1);
    const root = deskRenderer.entries.get('p1').root;
    assert.equal(parseFloat(root.style.width), zw);
    assert.equal(parseFloat(root.style.height), zh);
  }
  deskRenderer.destroy();

  // Narrow 480px viewport -> automatic stacked bottom list with zero horizontal overflow
  const narrow = createRendererHarness({ innerWidth: 480, innerHeight: 800 });
  const narrowImg = narrow.makeImg({ left: 10, top: 20, width: 460, height: 690 });
  const narrowRenderer = new narrow.OverlayRenderer();
  narrowRenderer.setMode('callout');
  narrowRenderer.setPageResult('p1', narrowImg, { model: 'test', bubbles });
  await Promise.resolve();

  const lists = collectByRole(narrow.dom.document.body, 'callout-list');
  assert.equal(lists.length, 1);
  assert.equal(collectByRole(narrow.dom.document.body, 'callout-card').length, 0);
  const listVpLeft = 10 + parseFloat(lists[0].style.left);
  const listVpRight = listVpLeft + parseFloat(lists[0].style.width);
  assert.ok(listVpLeft >= 0, `list left ${listVpLeft} >= 0`);
  assert.ok(listVpRight <= 480, `list right ${listVpRight} <= 480`);
  narrowRenderer.destroy();
});

test('object-fit contain & cover with object-position compute exact painted image rectangles', () => {
  // contain + right bottom
  const containRB = computeRenderedImageRect({
    elementWidth: 1000,
    elementHeight: 500,
    naturalWidth: 400,
    naturalHeight: 800,
    objectFit: 'contain',
    objectPosition: 'right bottom'
  });
  assert.equal(containRB.width, 250);
  assert.equal(containRB.height, 500);
  assert.equal(containRB.left, 750);
  assert.equal(containRB.top, 0);

  // cover + 50% 50%
  const coverCenter = computeRenderedImageRect({
    elementWidth: 400,
    elementHeight: 400,
    naturalWidth: 400,
    naturalHeight: 800,
    objectFit: 'cover',
    objectPosition: '50% 50%'
  });
  assert.equal(coverCenter.width, 400);
  assert.equal(coverCenter.height, 800);
  assert.equal(coverCenter.left, 0);
  assert.equal(coverCenter.top, -200);

  // cover + left top
  const coverLT = computeRenderedImageRect({
    elementWidth: 400,
    elementHeight: 400,
    naturalWidth: 400,
    naturalHeight: 800,
    objectFit: 'cover',
    objectPosition: 'left top'
  });
  assert.equal(coverLT.left, 0);
  assert.equal(coverLT.top, 0);

  // Verify OverlayRenderer's getPaintedImageDocRect matches for object-fit: cover + left top
  const harn = createRendererHarness({ objectFit: 'cover', objectPosition: 'left top' });
  const img = harn.makeImg({ left: 100, top: 50, width: 400, height: 400, natW: 400, natH: 800 });
  const painted = harn.getPaintedImageDocRect(img);
  assert.equal(painted.left, 100);
  assert.equal(painted.top, 50);
  assert.equal(painted.width, 400);
  assert.equal(painted.height, 800);
});

// --- 5. Stale renderGeneration / DOM image currentSrc reuse & mode preservation in content-main.js ---

test('Stale renderGeneration and DOM image currentSrc reuse discard stale async updates cleanly', async () => {
  const harn = createRendererHarness({ deferredFonts: true });
  const img = harn.makeImg({ src: 'https://comic.test/page-A.jpg' });
  const renderer = new harn.OverlayRenderer();
  renderer.setMode('callout');

  // Queue result for page-A while document.fonts.ready is still pending
  renderer.setPageResult(
    'p1',
    img,
    {
      model: 'test',
      bubbles: [{ order: 1, type: 'speech', bubble_box: [100, 100, 300, 400], text_box: [120, 120, 280, 380], translation: 'Bản dịch CŨ của trang A' }]
    },
    { srcSignature: 'https://comic.test/page-A.jpg' }
  );

  // Before fonts resolve, the DOM <img> is reused for page-B!
  img.src = 'https://comic.test/page-B.jpg';
  img.currentSrc = 'https://comic.test/page-B.jpg';

  // Now fonts resolve — stale async callback for page-A MUST be discarded!
  harn.resolveFonts();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(collectByRole(harn.dom.document.body, 'callout-card').length, 0);
  renderer.destroy();
});

test('content-main.js discards stale JOB_UPDATE on currentSrc reuse and NEVER resets user mode or SFX toggle', async () => {
  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const bgListeners = [];
  const sentMessages = [];

  const img = dom.document.createElement('img');
  img.src = 'https://comic.test/ch1-p1.jpg';
  img.currentSrc = 'https://comic.test/ch1-p1.jpg';
  img.complete = true;
  img.naturalWidth = 600;
  img.naturalHeight = 900;
  img._rect = { left: 340, top: 20, width: 600, height: 900, right: 940, bottom: 920 };
  img.ownerDocument = dom.document;
  dom.document.body.appendChild(img);

  const pageRec = {
    pageKey: 'p_1',
    pageIndex: 0,
    el: img,
    srcSignature: 'https://comic.test/ch1-p1.jpg',
    estimatedSlices: 1
  };

  let capturedToolbarOpts = null;
  let toolbarState = { mode: 'callout', showSfx: true, paused: false, statusText: '' };

  dom.window.__COMICLENS_NS__ = {
    PageScanner: class {
      constructor(opts) {
        this.opts = opts;
        this.pages = [pageRec];
        this.visibleRatios = new Map([['p_1', 1]]);
      }
      scanNow() {
        return this.pages;
      }
      getActivePage() {
        return pageRec;
      }
      getPageByKey(k) {
        return k === pageRec.pageKey ? pageRec : null;
      }
      getNextPage() {
        return null;
      }
    },
    FloatingToolbar: class {
      constructor(opts) {
        capturedToolbarOpts = opts;
        this.state = toolbarState;
        this.shell = { classList: { remove() {} } };
      }
      updateState(patch) {
        Object.assign(this.state, patch);
      }
      setHidden() {}
    },
    extractPagePayload: () => ({
      ok: true,
      transferType: 'url',
      imageUrl: img.currentSrc,
      origWidth: 600,
      origHeight: 900
    })
  };

  const sandbox = {
    window: dom.window,
    document: dom.document,
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: dom.requestAnimationFrame,
    cancelAnimationFrame: () => {},
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap,
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    parseFloat,
    chrome: {
      runtime: {
        lastError: null,
        getURL: (p) => `chrome-extension://test/${p}`,
        sendMessage: (payload, cb) => {
          sentMessages.push(payload);
          if (payload.type === 'GET_INIT_STATE') {
            // Resolve asynchronously AFTER user has already chosen mode='mask' & showSfx=false
            setTimeout(() => {
              cb?.({
                ok: true,
                settings: {
                  defaultMode: 'callout',
                  showSfx: true,
                  autoScroll: false,
                  activeLane: 'guest_free',
                  hasActiveCredential: true,
                  consentedLanes: { guest_free: true }
                },
                scope: { seriesId: 's1', chapterId: 'c1', chapterNumber: 1 },
                seriesMemory: { direction: 'rtl', stylePreset: 'auto' },
                metrics: { requests: 0, inputTokens: 0, outputTokens: 0 }
              });
            }, 5);
            return;
          }
          cb?.({ ok: true });
        },
        onMessage: {
          addListener: (fn) => bgListeners.push(fn)
        }
      }
    }
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  for (const rel of ['src/content/overlay-renderer.js', 'src/content/content-main.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'), ctx, { filename: rel });
  }

  // User switches to Smart Mask + SFX OFF BEFORE GET_INIT_STATE resolves
  capturedToolbarOpts.onModeChange('mask');
  capturedToolbarOpts.onToggleSfx(false);

  // Wait for GET_INIT_STATE to resolve -> MUST NOT reset user's chosen mode or showSfx!
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(toolbarState.mode, 'mask');
  assert.equal(toolbarState.showSfx, false);

  // Emit JOB_UPDATE done -> MUST NOT reset mode or showSfx, and renders Smart Mask with SFX hidden
  const emitBg = (msg) => bgListeners.forEach((fn) => fn({ channel: 'COMICLENS_BG_EVENT', ...msg }));
  emitBg({
    type: 'JOB_UPDATE',
    pageKey: 'p_1',
    status: 'done',
    result: {
      model: 'test-vlm',
      bubbles: [
        {
          order: 1,
          type: 'speech',
          bubble_box: [100, 100, 300, 500],
          text_box: [140, 140, 260, 460],
          translation: 'Giữ nguyên chế độ!',
          style: { canSmartMask: true, renderMode: 'mask', bgRgb: [255, 255, 255], textRgb: [17, 24, 39], safeTextBox: [120, 120, 280, 480], maskBox: [135, 135, 265, 465] }
        },
        {
          order: 2,
          type: 'sfx',
          bubble_box: [500, 200, 620, 450],
          text_box: [500, 200, 620, 450],
          translation: 'BÙM!',
          style: { canSmartMask: false, renderMode: 'sfx' }
        }
      ]
    }
  });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(toolbarState.mode, 'mask');
  assert.equal(toolbarState.showSfx, false);
  assert.equal(collectByRole(dom.document.body, 'mask').length, 1);
  assert.equal(collectByRole(dom.document.body, 'sfx').length, 0);

  // Now simulate DOM <img> currentSrc reuse for a different page -> stale JOB_UPDATE clears old overlay & is discarded!
  img.currentSrc = 'https://comic.test/ch1-p2-reused.jpg';
  img.src = 'https://comic.test/ch1-p2-reused.jpg';
  emitBg({
    type: 'JOB_UPDATE',
    pageKey: 'p_1',
    status: 'done',
    result: {
      model: 'test-vlm',
      bubbles: [
        {
          order: 1,
          type: 'speech',
          bubble_box: [100, 100, 300, 500],
          text_box: [140, 140, 260, 460],
          translation: 'Kết quả cũ bị loại bỏ',
          style: { canSmartMask: true, renderMode: 'mask', bgRgb: [255, 255, 255], textRgb: [17, 24, 39], safeTextBox: [120, 120, 280, 480], maskBox: [135, 135, 265, 465] }
        }
      ]
    }
  });
  await Promise.resolve();

  assert.equal(collectByClass(dom.document.body, 'comiclens-overlay-root').length, 0);
  assert.equal(toolbarState.mode, 'mask');
  assert.equal(toolbarState.showSfx, false);
});

test('BUG-04 & BUG-03 UI: OverlayRenderer highlights lockedViolation bubbles in Mode 1 & Mode 2 and content-main blocks auto-prefetch on PARTIAL/NEEDS_REVIEW', async () => {
  // (A) OverlayRenderer visual badges for lockedViolation in BOTH Smart Mask and Callout
  const harn = createRendererHarness({ innerWidth: 1280, innerHeight: 900 });
  const img = harn.makeImg({ left: 340, top: 20, width: 600, height: 900, natW: 600, natH: 900 });
  const renderer = new harn.OverlayRenderer();
  const violatedResult = {
    model: 'test-vlm',
    pageStatus: 'NEEDS_REVIEW',
    hasLockedViolations: true,
    bubbles: [
      {
        order: 1,
        type: 'speech',
        bubble_box: [100, 100, 300, 500],
        text_box: [130, 130, 270, 470],
        original: '君に用がある',
        translation: 'Tôi cần nói chuyện với cô.',
        lockedViolation: { code: 'LOCKED_PRONOUN_VIOLATION', expected: { self: 'anh', other: 'em' }, found: ['tôi', 'cô'] },
        needsReview: true,
        style: {
          canSmartMask: true,
          renderMode: 'mask',
          bgRgb: [255, 255, 255],
          textRgb: [17, 24, 39],
          safeTextBox: [120, 120, 280, 480],
          maskBox: [130, 130, 270, 470]
        }
      }
    ]
  };

  renderer.setMode('mask');
  renderer.setPageResult('p_rev', img, violatedResult, {
    pageStatus: 'NEEDS_REVIEW',
    hasLockedViolations: true,
    partialWarning: 'Có 1 thoại vi phạm khóa xưng hô cần kiểm tra.'
  });
  await Promise.resolve();
  await Promise.resolve();

  const maskText = collectByRole(harn.dom.document.body, 'mask-text');
  assert.equal(maskText.length, 1);
  assert.equal(maskText[0].getAttribute('data-comiclens-needs-review'), 'true');
  assert.equal(collectByRole(harn.dom.document.body, 'review-badge').length, 1);

  renderer.setMode('callout');
  const calloutCards = collectByRole(harn.dom.document.body, 'callout-card');
  assert.equal(calloutCards.length, 1);
  assert.equal(calloutCards[0].getAttribute('data-comiclens-needs-review'), 'true');
  assert.equal(collectByRole(harn.dom.document.body, 'review-badge').length, 1);
  renderer.destroy();

  // (B) content-main.js MUST NOT prefetch next page when pageStatus is PARTIAL or NEEDS_REVIEW
  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 900 });
  const bgListeners = [];
  const sentMessages = [];

  const img0 = dom.document.createElement('img');
  img0.src = 'https://comic.test/ch1-p0.jpg';
  img0.currentSrc = 'https://comic.test/ch1-p0.jpg';
  img0.complete = true;
  img0.naturalWidth = 600;
  img0.naturalHeight = 900;
  img0._rect = { left: 340, top: 20, width: 600, height: 900, right: 940, bottom: 920 };
  img0.ownerDocument = dom.document;
  dom.document.body.appendChild(img0);

  const img1 = dom.document.createElement('img');
  img1.src = 'https://comic.test/ch1-p1.jpg';
  img1.currentSrc = 'https://comic.test/ch1-p1.jpg';
  img1.complete = true;
  img1.naturalWidth = 600;
  img1.naturalHeight = 900;
  img1._rect = { left: 340, top: 960, width: 600, height: 900, right: 940, bottom: 1860 };
  img1.ownerDocument = dom.document;
  dom.document.body.appendChild(img1);

  const rec0 = { pageKey: 'p_0', pageIndex: 0, el: img0, srcSignature: img0.src, estimatedSlices: 1 };
  const rec1 = { pageKey: 'p_1', pageIndex: 1, el: img1, srcSignature: img1.src, estimatedSlices: 1 };
  let toolbarState = { mode: 'mask', showSfx: true, paused: false, statusText: '', isError: false };

  dom.window.__COMICLENS_NS__ = {
    PageScanner: class {
      start() {}
      scanNow() {}
      getPages() {
        return [rec0, rec1];
      }
      getPageByKey(k) {
        return k === 'p_0' ? rec0 : k === 'p_1' ? rec1 : null;
      }
      getMostVisiblePage() {
        return rec0;
      }
      getNextPage(idx) {
        return idx === 0 ? rec1 : null;
      }
    },
    FloatingToolbar: class {
      constructor() {
        this.state = toolbarState;
        this.shell = { classList: { remove() {}, add() {} } };
      }
      updateState(patch) {
        toolbarState = { ...toolbarState, ...patch };
        this.state = toolbarState;
      }
    },
    GlossaryModal: class {
      open() {}
    },
    extractPagePayload: () => ({
      ok: true,
      transferType: 'url',
      imageUrl: img1.currentSrc,
      origWidth: 600,
      origHeight: 900
    })
  };

  const sandbox = {
    window: dom.window,
    document: dom.document,
    ResizeObserver: dom.ResizeObserver,
    IntersectionObserver: dom.IntersectionObserver,
    MutationObserver: dom.MutationObserver,
    requestAnimationFrame: dom.requestAnimationFrame,
    cancelAnimationFrame: () => {},
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Set,
    WeakMap,
    Math,
    Number,
    Array,
    Object,
    String,
    Boolean,
    parseFloat,
    chrome: {
      runtime: {
        lastError: null,
        getURL: (p) => `chrome-extension://test/${p}`,
        sendMessage: (payload, cb) => {
          sentMessages.push(payload);
          if (payload.type === 'GET_INIT_STATE') {
            cb?.({
              ok: true,
              settings: {
                defaultMode: 'mask',
                showSfx: true,
                autoScroll: true,
                activeLane: 'byok',
                activeProvider: 'gemini',
                models: { gemini: 'test-model' },
                hasActiveCredential: true,
                consentedLanes: { byok: true },
                consentAccepted: true
              },
              scope: { seriesId: 's/bug03ui', chapterId: 'ch-1', chapterNumber: 1 },
              seriesMemory: { direction: 'rtl', stylePreset: 'auto' },
              metrics: { requests: 0, inputTokens: 0, outputTokens: 0 }
            });
            return;
          }
          cb?.({ ok: true, jobId: 'job_x' });
        },
        onMessage: { addListener: (fn) => bgListeners.push(fn) }
      }
    }
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const rel of ['src/content/overlay-renderer.js', 'src/content/content-main.js']) {
    vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'), ctx, { filename: rel });
  }
  await Promise.resolve();
  await Promise.resolve();

  const emitBg = (msg) => bgListeners.forEach((fn) => fn({ channel: 'COMICLENS_BG_EVENT', ...msg }));
  const enqueueBefore = sentMessages.filter((m) => m.type === 'ENQUEUE_TRANSLATION').length;

  emitBg({
    type: 'JOB_UPDATE',
    pageKey: 'p_0',
    status: 'done',
    pageStatus: 'PARTIAL',
    unresolvedMissingText: true,
    partialWarning: 'Còn 1 vùng thoại chưa dịch bù được — giữ bản dịch hiện có.',
    result: {
      model: 'test-vlm',
      pageStatus: 'PARTIAL',
      unresolvedMissingText: true,
      bubbles: [
        {
          order: 1,
          type: 'speech',
          bubble_box: [100, 100, 300, 500],
          text_box: [140, 140, 260, 460],
          translation: 'Câu chính',
          style: { canSmartMask: true, renderMode: 'mask', bgRgb: [255, 255, 255], textRgb: [17, 24, 39], safeTextBox: [120, 120, 280, 480], maskBox: [135, 135, 265, 465] }
        }
      ]
    }
  });
  await Promise.resolve();
  await Promise.resolve();

  const enqueueAfter = sentMessages.filter((m) => m.type === 'ENQUEUE_TRANSLATION').length;
  assert.equal(enqueueAfter, enqueueBefore, 'PARTIAL page MUST NOT trigger auto-prefetch of next page');
  assert.equal(toolbarState.isError, true);
  assert.match(toolbarState.statusText, /Dịch một phần/);
});

test('FloatingToolbar clamps height for short viewports and collapses Options when opening Glossary', () => {
  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 540 });
  const sandbox = {
    window: dom.window,
    document: dom.document,
    Node: { ELEMENT_NODE: 1 },
    CSS: { escape: (s) => s },
    structuredClone
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, 'src/content/floating-toolbar.js'), 'utf8'), ctx, {
    filename: 'src/content/floating-toolbar.js'
  });

  const tb = new ctx.window.__COMICLENS_NS__.FloatingToolbar({
    onRequestGlossaryRefresh: () => {}
  });

  const styleText = tb.host.shadowRoot.children.find((c) => c.tagName === 'STYLE')?.textContent || '';
  assert.ok(styleText.includes('max-height: calc(100vh - 24px)'), 'Shell must clamp height inside short viewports');
  assert.ok(styleText.includes('max-height: min(52vh, calc(100vh - 210px))'), 'Glossary drawer must fit above toolbar');

  tb.btnOptions.click();
  assert.equal(tb.optionsPanel.classList.contains('open'), true);
  tb.btnGlossary.click();
  assert.equal(tb.drawer.classList.contains('open'), true);
  assert.equal(tb.optionsPanel.classList.contains('open'), false, 'Opening Glossary must collapse Options so toolbar never clips top edge');

  // BUG-23: toggling Options open or closed always hides Glossary drawer cleanly
  tb.btnOptions.click();
  assert.equal(tb.optionsPanel.classList.contains('open'), true);
  assert.equal(tb.drawer.classList.contains('open'), false);
  tb.btnOptions.click();
  assert.equal(tb.optionsPanel.classList.contains('open'), false);
  assert.equal(tb.drawer.classList.contains('open'), false);

  tb.destroy();
});

test('BUG-19 UI: FloatingToolbar Glossary drawer emits minimal patch payload (updated/removed only)', () => {
  const dom = createMockDOM({ innerWidth: 1280, innerHeight: 800 });
  const savedPayloads = [];
  const sandbox = {
    window: dom.window,
    document: dom.document,
    Node: { ELEMENT_NODE: 1 },
    CSS: { escape: (s) => s },
    structuredClone
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT_DIR, 'src/content/floating-toolbar.js'), 'utf8'), ctx, {
    filename: 'src/content/floating-toolbar.js'
  });

  const tb = new ctx.window.__COMICLENS_NS__.FloatingToolbar({
    onRequestGlossaryRefresh: () => {},
    onSaveGlossary: (p) => savedPayloads.push(p)
  });
  tb.updateState({
    scope: { seriesId: 's/patch', chapterId: 'ch-1' },
    seriesMemory: {
      glossaryVersion: 4,
      characters: [
        { id: 'A', name: 'An', aliases: [], locked: false },
        { id: 'B', name: 'Bình', aliases: [], locked: false }
      ],
      relationships: [
        { speakerId: 'A', listenerId: 'B', self: 'tớ', other: 'cậu', relationship: 'bạn', locked: false }
      ],
      terms: []
    }
  });

  tb.btnGlossary.click();
  // Collect all buttons & checkboxes inside drawer
  const walk = (node, fn) => {
    if (!node) return;
    fn(node);
    for (const ch of node.children || []) walk(ch, fn);
  };
  const lockBoxes = [];
  let saveBtn = null;
  walk(tb.drawer, (el) => {
    if (el.tagName === 'INPUT' && el.type === 'checkbox') lockBoxes.push(el);
    if (el.tagName === 'BUTTON' && (el.textContent || '').includes('Lưu Glossary')) saveBtn = el;
  });
  assert.ok(lockBoxes.length >= 2 && saveBtn);

  // Lock ONLY character A, do NOT touch B or A->B
  lockBoxes[0].checked = true;
  lockBoxes[0].dispatchEvent({ type: 'change' });
  saveBtn.click();

  assert.equal(savedPayloads.length, 1);
  const p = savedPayloads[0];
  assert.equal(p.baseGlossaryVersion, 4);
  assert.deepEqual(JSON.parse(JSON.stringify(p.updatedCharacters)), [{ id: 'A', name: 'An', locked: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(p.removedCharacterIds)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(p.updatedRelationships)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(p.removedRelationshipKeys)), []);
  assert.equal(p.characters, undefined, 'Patch save MUST NOT send full stale characters array');
  assert.equal(p.relationships, undefined, 'Patch save MUST NOT send full stale relationships array');

  tb.destroy();
});
