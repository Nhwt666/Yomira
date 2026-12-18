// Self-check for the probe scorer: node tools/cf-vision-probe/score.selftest.mjs
import assert from 'node:assert/strict';
import { iou, textSim, score, extract } from './run-probe.mjs';

assert.equal(iou([0, 0, 10, 10], [0, 0, 10, 10]), 1);
assert.equal(iou([0, 0, 10, 10], [20, 20, 30, 30]), 0);
assert.equal(textSim('おい、待てよ！', 'おい待てよ'), 1);
const gt = [
  { text: 'A one', text_box: [0, 0, 100, 100], bubble_box: [0, 0, 120, 120] },
  { text: 'B two', text_box: [500, 500, 600, 600], bubble_box: [480, 480, 620, 620] }
];
const s = score(gt, [
  { original: 'B two', translation: 'Hai đó', text_box: [505, 505, 595, 595] },
  { original: 'A one', translation: 'Một nhé', text_box: [0, 0, 100, 100] }
]);
assert.equal(s.detectRecall, 1);
assert.equal(s.boxIoU50, 1);
assert.equal(s.orderAccuracy, 0); // swapped order
assert.equal(s.vietnameseOk, true);
// Right text in the wrong place: detected (text) but box metrics must fail, not be paired by location.
const swapped = score(gt, [
  { original: 'A one', translation: 'Một', text_box: [500, 500, 600, 600] },
  { original: 'B two', translation: 'Hai', text_box: [0, 0, 100, 100] }
]);
assert.equal(swapped.detectRecall, 1);
assert.equal(swapped.boxIoU50, 0);
assert.equal(swapped.boxCenterHit, 0);
assert.equal(score(gt, []).detectRecall, 0);
assert.equal(extract({ response: { bubbles: [] }, usage: { prompt_tokens: 1 } }).text, '{"bubbles":[]}');
assert.equal(extract({ choices: [{ message: { content: '{}' } }] }).text, '{}');
console.log('score selftest ok');
