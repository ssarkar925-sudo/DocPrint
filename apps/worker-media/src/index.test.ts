import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import {
  analyzeImagePreflight,
  buildInternalCvSvg,
  composeProjectSheet,
  detectImageMime,
  hasUnmaskedAadhaarCandidate,
  pickCvEngine,
  processSchoolProjectImage,
  renderCvMasterAndPreview,
  renderProtectedPreview,
  renderThermalReceiptGsV0,
  verhoeffCheck,
} from './index.js';
import { CV_TEMPLATES } from '@docprint/shared-public';

async function makeShadowedDiagramPng(): Promise<Buffer> {
  const w = 400;
  const h = 300;
  const raw = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 3;
      const isInk = x > 140 && x < 260 && y > 120 && y < 180;
      const bg = Math.round(130 + (x / w) * 90);
      const val = isInk ? 25 : bg;
      raw[idx] = val;
      raw[idx + 1] = Math.min(255, val + (isInk ? 0 : 8));
      raw[idx + 2] = Math.max(0, val - (isInk ? 0 : 10));
    }
  }
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

test('detectImageMime sniffs magic bytes and rejects SVG/text', async () => {
  const png = await makeShadowedDiagramPng();
  assert.equal(detectImageMime(png), 'image/png');
  assert.equal(detectImageMime(Buffer.from('<svg></svg>')), null);
});

test('crisp_bw Sauvola produces strictly binary ink-saver output with pure-white background', async () => {
  const src = await makeShadowedDiagramPng();
  const out = await processSchoolProjectImage(src, { mode: 'crisp_bw' });
  assert.equal(out.mimeType, 'image/png');
  const { data } = await sharp(out.buffer).raw().toBuffer({ resolveWithObject: true });
  let white = 0;
  let black = 0;
  for (const byte of data) {
    assert.ok(byte === 0 || byte === 255, `Expected binary pixel, got ${byte}`);
    if (byte === 255) white++;
    else black++;
  }
  assert.ok(white > black, 'Paper background should be predominantly pure white');
  assert.ok(black > 1000, 'Ink rectangle must be preserved');
});

test('enhanced_color lifts shadows without failing on valid image', async () => {
  const src = await makeShadowedDiagramPng();
  const out = await processSchoolProjectImage(src, { mode: 'enhanced_color' });
  assert.equal(out.mimeType, 'image/jpeg');
  assert.equal(out.width, 400);
});

test('renderProtectedPreview caps <=800px WebP and burns watermark across all quadrants', async () => {
  const clean = await sharp({
    create: { width: 1600, height: 1200, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .png()
    .toBuffer();

  const preview = await renderProtectedPreview(clean, {
    shopName: 'TestShop',
    queueCode: '#042',
    timestampIso: '2026-12-25T10:30:00Z',
  });
  assert.equal(preview.mimeType, 'image/webp');
  assert.ok(preview.width <= 800 && preview.height <= 800);

  const { data, info } = await sharp(preview.buffer).raw().toBuffer({ resolveWithObject: true });
  const ch = info.channels;
  const quadrants = [
    { x0: 0, y0: 0, x1: info.width / 2, y1: info.height / 2 },
    { x0: info.width / 4, y0: info.height / 4, x1: (info.width * 3) / 4, y1: (info.height * 3) / 4 },
    { x0: info.width / 2, y0: info.height / 2, x1: info.width, y1: info.height },
  ];
  for (const q of quadrants) {
    let changed = 0;
    for (let y = Math.floor(q.y0); y < Math.floor(q.y1); y++) {
      for (let x = Math.floor(q.x0); x < Math.floor(q.x1); x++) {
        const lum = data[(y * info.width + x) * ch] ?? 245;
        if (lum < 235) changed++;
      }
    }
    assert.ok(changed > 200, `Expected burned-in watermark pixels in quadrant, saw ${changed}`);
  }
});

test('composeProjectSheet renders A4 4-up grid with scissor cut guides', async () => {
  const src = await makeShadowedDiagramPng();
  const sheet = await composeProjectSheet(src, {
    preset: 'a4_4up',
    paper: 'A4',
    dpi: 100,
    cutGuides: true,
    caption: 'Fig 1: Diagram',
    headerStrip: 'Class 8 Science',
  });
  assert.ok(sheet.width > 800 && sheet.height > 1100);
});

test('Tier 0 preflight flags low DPI, blur, glare, and returns valid dHash without mutating input', async () => {
  const flatBright = await sharp({
    create: { width: 300, height: 200, channels: 3, background: { r: 254, g: 254, b: 254 } },
  })
    .png()
    .toBuffer();
  const before = Buffer.from(flatBright);
  const res = await analyzeImagePreflight(flatBright, { targetWidthMm: 210, targetHeightMm: 297 });
  assert.equal(Buffer.compare(before, flatBright), 0);
  assert.equal(res.dHashHex.length, 16);
  const codes = new Set(res.warnings.map((w) => w.code));
  assert.ok(codes.has('LOW_DPI'));
  assert.ok(codes.has('BLURRY'));
  assert.ok(codes.has('GLARE'));
});

test('Verhoeff check validates Aadhaar checksum format (warn-only)', () => {
  assert.equal(verhoeffCheck('234123412346'), true);
  assert.equal(verhoeffCheck('234123412347'), false);
  assert.equal(hasUnmaskedAadhaarCandidate('ID: 2341 2341 2346'), true);
  assert.equal(hasUnmaskedAadhaarCandidate('Order: 0000 1111 2222'), false);
});

test('CV engine routing sends Bengali, S8, and Marriage Bio-Data to WeasyPrint', () => {
  const s1 = CV_TEMPLATES.find((t) => t.skeletonId === 'S1' && t.category === 'ats_simple')!;
  const s8 = CV_TEMPLATES.find((t) => t.skeletonId === 'S8' && t.category === 'marriage_biodata')!;
  assert.equal(pickCvEngine(s1, 'en'), 'typst_harfrust');
  assert.equal(pickCvEngine(s1, 'hi'), 'typst_harfrust');
  assert.equal(pickCvEngine(s1, 'bn'), 'weasyprint');
  assert.equal(pickCvEngine(s8, 'en'), 'weasyprint');
});

test('CV preview escapes XML injection and emits <=800px watermarked WebP', async () => {
  const spec = CV_TEMPLATES.find((t) => t.category === 'fresher')!;
  const svg = buildInternalCvSvg(
    spec,
    { fullName: '<script>alert(1)</script> Aarav', summary: 'Hardworking student' },
    'en',
  );
  assert.ok(!svg.includes('<script>'));
  assert.ok(svg.includes('&lt;script&gt;'));

  const out = await renderCvMasterAndPreview(
    spec,
    { fullName: 'Aarav Sharma', headline: 'B.Tech Fresher', skills: 'JS, SQL, React' },
    'en',
    { shopName: 'DemoShop', queueCode: '#007', timestampIso: '2026-12-25T11:00:00Z' },
  );
  assert.ok(out.previewWidth <= 800 && out.previewHeight <= 800);
  assert.ok(out.masterBuffer.byteLength > 1000);
  assert.ok(out.previewBuffer.byteLength > 1000);
});

test('thermal receipts encode exact ESC/POS GS v 0 headers for 58mm and 80mm', async () => {
  const r58 = await renderThermalReceiptGsV0({
    shopName: 'প্রিন্ট শপ · Print',
    queueCode: '#042',
    kind: 'school_project',
    totalInr: 80,
    widthMm: 58,
    splits: [{ method: 'upi', amountInr: 50 }, { method: 'cash', amountInr: 30 }],
  });
  assert.equal(r58.widthPx, 384);
  assert.equal(r58.bytesPerRow, 48);
  assert.equal(r58.gsV0Buffer[0], 0x1d);
  assert.equal(r58.gsV0Buffer[1], 0x76);
  assert.equal(r58.gsV0Buffer[2], 0x30);
  assert.equal(r58.gsV0Buffer.byteLength, 8 + 48 * r58.heightPx);

  const r80 = await renderThermalReceiptGsV0({
    shopName: 'DocPrint Shop',
    queueCode: '#108',
    kind: 'cv',
    totalInr: 49,
    widthMm: 80,
  });
  assert.equal(r80.widthPx, 576);
  assert.equal(r80.bytesPerRow, 72);
  assert.equal(r80.gsV0Buffer.byteLength, 8 + 72 * r80.heightPx);
});
