import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CR80_MM,
  CV_CATEGORIES,
  CV_TEMPLATES,
  buildContextualUpiAction,
  canTransitionJob,
  checkExamByteBounds,
  computePrintEstimateInr,
  computeProjectSheetLayout,
  getFeaturedTemplates,
  getTemplatesByCategory,
} from './index.js';

test('CR80 exact physical constants', () => {
  assert.equal(CR80_MM.width, 85.6);
  assert.equal(CR80_MM.height, 53.98);
});

test('job state machine permits undo before printing and blocks invalid jumps', () => {
  assert.equal(canTransitionJob('submitted', 'draft'), true);
  assert.equal(canTransitionJob('submitted', 'printing'), true);
  assert.equal(canTransitionJob('draft', 'printed'), false);
  assert.equal(canTransitionJob('wiped', 'printing'), false);
});

test('mixed Color + B&W + finishing estimate matches INR math', () => {
  const total = computePrintEstimateInr({
    bwPages: 49,
    colorPages: 1,
    copies: 1,
    bwRate: 1,
    colorRate: 8,
    spiralBinding: true,
    spiralBindingRate: 40,
  });
  assert.equal(total, 97);
});

test('exam preset check enforces both minKB floor and maxKB ceiling', () => {
  assert.equal(checkExamByteBounds('ssc_sig_v1', Math.round(9.5 * 1024)).ok, false);
  assert.equal(checkExamByteBounds('ssc_sig_v1', 15 * 1024).ok, true);
  assert.equal(checkExamByteBounds('ssc_sig_v1', 21 * 1024).ok, false);
});

test('school project sheet layout respects A4 physical millimeter bounds', () => {
  const fourUp = computeProjectSheetLayout('a4_4up', 'A4');
  assert.equal(fourUp.cells.length, 4);
  for (const c of fourUp.cells) {
    assert.ok(c.x >= 8 && c.y >= 8);
    assert.ok(c.x + c.width <= 210 - 7.9);
    assert.ok(c.y + c.height <= 297 - 7.9);
  }
  const sixByEight = computeProjectSheetLayout('custom_6x8cm', 'A4');
  assert.equal(sixByEight.cells.length, 9); // 3x3 fits cleanly on A4
  assert.equal(sixByEight.cells[0]?.width, 60);
  assert.equal(sixByEight.cells[0]?.height, 80);
});

test('120-template CV matrix is an exact 8x15 bijection across 10 categories', () => {
  assert.equal(CV_CATEGORIES.length, 10);
  assert.equal(CV_TEMPLATES.length, 120);
  const ids = new Set(CV_TEMPLATES.map((t) => t.id));
  const pairs = new Set(CV_TEMPLATES.map((t) => `${t.skeletonId}:${t.presetId}`));
  assert.equal(ids.size, 120);
  assert.equal(pairs.size, 120);

  for (const cat of CV_CATEGORIES) {
    assert.equal(getTemplatesByCategory(cat.id).length, 12);
    assert.equal(getFeaturedTemplates(cat.id).length, 3);
  }
  const s8Ceremonial = CV_TEMPLATES.find((t) => t.skeletonId === 'S8' && t.triad === 'E');
  const s8Civic = CV_TEMPLATES.find((t) => t.skeletonId === 'S8' && t.triad === 'A');
  assert.equal(s8Ceremonial?.ornamentMode, 'ceremonial_frame');
  assert.equal(s8Civic?.ornamentMode, 'civic_crest');
});

test('contextual UPI routes counter QR, merchant Intent, and P2P pay_at_counter safely', () => {
  const counter = buildContextualUpiAction({
    vpa: 'shop@okaxis',
    merchantName: 'DocPrint Shop',
    amountInr: 49,
    queueCode: '#042',
    surface: 'counter',
  });
  assert.equal(counter.mode, 'counter_qr');
  assert.match(counter.uri, /^upi:\/\/pay\?/);

  const mobileMerchant = buildContextualUpiAction({
    vpa: 'shop@okaxis',
    merchantName: 'DocPrint Shop',
    merchantCode: '5943',
    amountInr: 49,
    queueCode: '#042',
    surface: 'mobile',
  });
  assert.equal(mobileMerchant.mode, 'mobile_intent');
  assert.match(mobileMerchant.uri, /mc=5943/);

  const mobileP2P = buildContextualUpiAction({
    vpa: 'owner@ybl',
    merchantName: 'DocPrint Shop',
    amountInr: 49,
    queueCode: '#042',
    surface: 'mobile',
  });
  assert.equal(mobileP2P.mode, 'pay_at_counter');
  assert.throws(() =>
    buildContextualUpiAction({
      vpa: 'not-a-valid-vpa',
      merchantName: 'X',
      amountInr: 10,
      queueCode: '#1',
      surface: 'counter',
    }),
  );
});
