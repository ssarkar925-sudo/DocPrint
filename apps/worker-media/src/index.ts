import sharp, { type OverlayOptions } from 'sharp';
import {
  PREVIEW_MAX_EDGE_PX,
  computeProjectSheetLayout,
  type PaperSize,
  type ProjectLayoutPreset,
  type SchoolProjectMode,
} from '@docprint/shared-public';

// Flat memory footprint inside constrained worker containers
sharp.cache(false);
sharp.concurrency(1);

const MAX_WORKING_PX = 2200;
const MM_TO_PX_300DPI = 300 / 25.4;

export function detectImageMime(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// Integral-image Sauvola adaptive threshold: T(x,y) = mean * (1 + k * (std / R - 1))
// Pushes uneven shadowed notebook/textbook paper to pure white while keeping ink razor-sharp.
export function applySauvolaBw(gray: Uint8Array, width: number, height: number, k = 0.22): Uint8Array {
  const half = Math.max(7, Math.min(25, Math.floor(Math.min(width, height) / 28)));
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));
  const sumSq = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSq = 0;
    const gOff = y * width;
    const iOff = (y + 1) * stride;
    const pOff = y * stride;
    for (let x = 0; x < width; x++) {
      const v = gray[gOff + x] ?? 0;
      rowSum += v;
      rowSq += v * v;
      sum[iOff + x + 1] = (sum[pOff + x + 1] ?? 0) + rowSum;
      sumSq[iOff + x + 1] = (sumSq[pOff + x + 1] ?? 0) + rowSq;
    }
  }

  const out = new Uint8Array(width * height);
  const R = 128;
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - half);
    const y1 = Math.min(height, y + half + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - half);
      const x1 = Math.min(width, x + half + 1);
      const area = (x1 - x0) * (y1 - y0);
      const s =
        (sum[y1 * stride + x1] ?? 0) -
        (sum[y0 * stride + x1] ?? 0) -
        (sum[y1 * stride + x0] ?? 0) +
        (sum[y0 * stride + x0] ?? 0);
      const sq =
        (sumSq[y1 * stride + x1] ?? 0) -
        (sumSq[y0 * stride + x1] ?? 0) -
        (sumSq[y1 * stride + x0] ?? 0) +
        (sumSq[y0 * stride + x0] ?? 0);
      const mean = s / area;
      const variance = Math.max(0, sq / area - mean * mean);
      const std = Math.sqrt(variance);
      const threshold = mean * (1 + k * (std / R - 1));
      out[y * width + x] = (gray[y * width + x] ?? 0) >= threshold ? 255 : 0;
    }
  }
  return out;
}

export async function processSchoolProjectImage(
  input: Buffer,
  options: { mode: SchoolProjectMode; rotateDeg?: 0 | 90 | 180 | 270 },
): Promise<{ buffer: Buffer; width: number; height: number; mimeType: 'image/png' | 'image/jpeg' }> {
  const mime = detectImageMime(input);
  if (!mime) throw new Error('UNSUPPORTED_IMAGE_MAGIC_BYTES');

  let pipe = sharp(input, { limitInputPixels: 64_000_000 }).rotate();
  if (options.rotateDeg) {
    pipe = pipe.rotate(options.rotateDeg);
  }
  pipe = pipe.resize({
    width: MAX_WORKING_PX,
    height: MAX_WORKING_PX,
    fit: 'inside',
    withoutEnlargement: true,
  });

  if (options.mode === 'original_color') {
    const { data, info } = await pipe.jpeg({ quality: 92 }).toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height, mimeType: 'image/jpeg' };
  }

  if (options.mode === 'enhanced_color') {
    const { data, info } = await pipe
      .normalize({ lower: 1, upper: 99 })
      .gamma(1.12)
      .modulate({ saturation: 1.08 })
      .sharpen({ sigma: 0.9 })
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height, mimeType: 'image/jpeg' };
  }

  if (options.mode === 'natural_grayscale') {
    const { data, info } = await pipe
      .grayscale()
      .normalize({ lower: 1, upper: 99 })
      .linear(1.06, -4)
      .jpeg({ quality: 92 })
      .toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height, mimeType: 'image/jpeg' };
  }

  // crisp_bw: adaptive Sauvola threshold -> crisp binary PNG (zero JPEG ringing on diagrams/text)
  const { data: grayBuf, info } = await pipe
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const binary = applySauvolaBw(new Uint8Array(grayBuf.buffer, grayBuf.byteOffset, grayBuf.byteLength), info.width, info.height);
  const out = await sharp(binary, {
    raw: { width: info.width, height: info.height, channels: 1 },
  })
    .png({ compressionLevel: 9 })
    .toBuffer();
  return { buffer: out, width: info.width, height: info.height, mimeType: 'image/png' };
}

export interface ComposeSheetOptions {
  preset: ProjectLayoutPreset;
  paper?: PaperSize;
  dpi?: number;
  cutGuides?: boolean;
  caption?: string;
  headerStrip?: string;
}

export async function composeProjectSheet(
  itemImage: Buffer,
  opts: ComposeSheetOptions,
): Promise<{ buffer: Buffer; width: number; height: number }> {
  const paper = opts.paper ?? 'A4';
  const dpi = opts.dpi ?? 150; // shortcut: default 150dpi for fast CPU tests, pass 300 in prod print master
  const scale = dpi / 25.4;
  const layout = computeProjectSheetLayout(opts.preset, paper);
  const canvasW = Math.round(layout.paperWidthMm * scale);
  const canvasH = Math.round(layout.paperHeightMm * scale);

  const composites: OverlayOptions[] = [];
  const guideShapes: string[] = [];

  if (opts.headerStrip && opts.headerStrip.trim()) {
    const safeHeader = escapeXml(opts.headerStrip.trim().slice(0, 80));
    guideShapes.push(
      `<text x="${Math.round(canvasW / 2)}" y="${Math.round(layout.marginMm * scale * 0.72)}" font-family="Noto Sans, sans-serif" font-size="${Math.max(12, Math.round(3.2 * scale))}" font-weight="700" text-anchor="middle" fill="#111827">${safeHeader}</text>`,
    );
  }

  for (const cell of layout.cells) {
    const cx = Math.round(cell.x * scale);
    const cy = Math.round(cell.y * scale);
    const cw = Math.max(8, Math.round(cell.width * scale));
    const ch = Math.max(8, Math.round(cell.height * scale));
    const captionReserve = opts.caption?.trim() ? Math.round(6 * scale) : 0;
    const innerH = Math.max(8, ch - captionReserve);

    const tile = await sharp(itemImage)
      .resize({ width: cw - 2, height: innerH - 2, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
      .toBuffer();

    composites.push({ input: tile, left: cx + 1, top: cy + 1 });

    if (opts.cutGuides !== false) {
      guideShapes.push(
        `<rect x="${cx}" y="${cy}" width="${cw}" height="${ch}" fill="none" stroke="#64748B" stroke-width="${Math.max(1, Math.round(0.25 * (dpi / 72)))}" stroke-dasharray="6,4" />`,
      );
    }
    if (opts.caption?.trim()) {
      const safeCap = escapeXml(opts.caption.trim().slice(0, 60));
      guideShapes.push(
        `<text x="${Math.round(cx + cw / 2)}" y="${Math.round(cy + innerH + captionReserve * 0.7)}" font-family="Noto Sans, sans-serif" font-size="${Math.max(10, Math.round(2.6 * scale))}" text-anchor="middle" fill="#1F2937">${safeCap}</text>`,
      );
    }
  }

  if (guideShapes.length > 0) {
    const overlaySvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}">${guideShapes.join('')}</svg>`,
    );
    composites.push({ input: overlaySvg, left: 0, top: 0 });
  }

  const out = await sharp({
    create: { width: canvasW, height: canvasH, channels: 3, background: { r: 255, g: 255, b: 255 } },
  })
    .composite(composites)
    .jpeg({ quality: 92 })
    .toBuffer();

  return { buffer: out, width: canvasW, height: canvasH };
}

export interface WatermarkOptions {
  shopName: string;
  queueCode: string;
  timestampIso?: string;
}

// Irreversible pixel-level burned-in repeating diagonal watermark (<=800px WebP, metadata stripped).
export async function renderProtectedPreview(
  sourceBuffer: Buffer,
  wm: WatermarkOptions,
): Promise<{ buffer: Buffer; width: number; height: number; mimeType: 'image/webp' }> {
  const { data: base, info } = await sharp(sourceBuffer)
    .rotate()
    .resize({
      width: PREVIEW_MAX_EDGE_PX,
      height: PREVIEW_MAX_EDGE_PX,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .toColorspace('srgb')
    .toBuffer({ resolveWithObject: true });

  const w = info.width;
  const h = info.height;
  const stamp = (wm.timestampIso ?? new Date().toISOString()).slice(0, 16).replace('T', ' ');
  const label = escapeXml(`PREVIEW ONLY · ${wm.shopName} · ${wm.queueCode} · ${stamp}`);
  const fontSize = Math.max(12, Math.round(Math.min(w, h) * 0.036));
  const stepX = Math.max(200, Math.round(label.length * fontSize * 0.56));
  const stepY = Math.max(90, Math.round(fontSize * 5.2));

  // Dual-tone alternating dark/light translucent text resists threshold/color-key removal
  const lines: string[] = [];
  for (let y = -h; y < h * 2; y += stepY) {
    const rowShift = ((Math.floor(y / stepY) % 2) * Math.round(stepX / 2));
    for (let x = -w; x < w * 2; x += stepX) {
      lines.push(
        `<text x="${x + rowShift}" y="${y}" font-family="sans-serif" font-size="${fontSize}" font-weight="700" fill="rgba(15,23,42,0.28)" stroke="rgba(255,255,255,0.32)" stroke-width="1">${label}</text>`,
      );
    }
  }

  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><g transform="rotate(-30 ${Math.round(w / 2)} ${Math.round(h / 2)})">${lines.join('')}</g></svg>`,
  );

  // Sharp omits EXIF/ICC by default (no .withMetadata() call)
  const webp = await sharp(base)
    .composite([{ input: svg, left: 0, top: 0 }])
    .webp({ quality: 72 })
    .toBuffer();

  return { buffer: webp, width: w, height: h, mimeType: 'image/webp' };
}

export function mmToPx300(mm: number): number {
  return Math.round(mm * MM_TO_PX_300DPI);
}

export {
  analyzeImagePreflight,
  hasUnmaskedAadhaarCandidate,
  verhoeffCheck,
  type PreflightResult,
  type PreflightWarning,
} from './preflight.js';

export {
  buildInternalCvSvg,
  pickCvEngine,
  renderCvMasterAndPreview,
  type CvRenderEngine,
} from './cv.js';

export {
  encodeEscPosGsV0,
  renderThermalReceiptGsV0,
  type ThermalReceiptInput,
  type ThermalReceiptRaster,
} from './receipt.js';
