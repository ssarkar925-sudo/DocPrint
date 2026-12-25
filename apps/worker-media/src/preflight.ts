import { createHash } from 'node:crypto';
import sharp from 'sharp';

export interface PreflightWarning {
  code: 'LOW_DPI' | 'BLURRY' | 'GLARE' | 'DARK_SHADOW' | 'UNMASKED_AADHAAR';
  severity: 'info' | 'warn';
  message: string;
}

export interface PreflightResult {
  width: number;
  height: number;
  sha256: string;
  dHashHex: string;
  blurVariance: number;
  glarePercent: number;
  meanLuminance: number;
  effectiveDpi?: number;
  warnings: PreflightWarning[];
}

// Compute 64-bit difference hash (dHash) on 9x8 grayscale thumbnail for near-duplicate checks
async function computeDHashHex(input: Buffer): Promise<string> {
  const raw = await sharp(input)
    .rotate()
    .grayscale()
    .resize(9, 8, { fit: 'fill' })
    .raw()
    .toBuffer();
  let bits = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = raw[y * 9 + x] ?? 0;
      const right = raw[y * 9 + x + 1] ?? 0;
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

// Discrete Laplacian variance on downscaled grayscale frame (free, <50ms)
function computeLaplacianVariance(gray: Uint8Array, w: number, h: number): number {
  if (w < 3 || h < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const c = gray[y * w + x] ?? 0;
      const lap =
        (gray[(y - 1) * w + x] ?? 0) +
        (gray[(y + 1) * w + x] ?? 0) +
        (gray[y * w + (x - 1)] ?? 0) +
        (gray[y * w + (x + 1)] ?? 0) -
        4 * c;
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = sum / count;
  return Math.max(0, sumSq / count - mean * mean);
}

// Verhoeff checksum (used by UIDAI for 12-digit Aadhaar validation — WARN ONLY, never auto-redact)
const D_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

export function verhoeffCheck(digits: string): boolean {
  if (!/^\d{12}$/.test(digits) || digits.startsWith('0') || digits.startsWith('1')) return false;
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const num = Number(digits[digits.length - 1 - i]);
    c = D_TABLE[c]?.[P_TABLE[i % 8]?.[num] ?? 0] ?? 0;
  }
  return c === 0;
}

export function hasUnmaskedAadhaarCandidate(text: string): boolean {
  const matches = text.match(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g);
  if (!matches) return false;
  return matches.some((m) => verhoeffCheck(m.replace(/\D/g, '')));
}

// Tier 0 deterministic local CV preflight: strictly read-only, zero pixel mutation, $0 cost.
export async function analyzeImagePreflight(
  input: Buffer,
  opts: { targetWidthMm?: number; targetHeightMm?: number } = {},
): Promise<PreflightResult> {
  const sha256 = createHash('sha256').update(input).digest('hex');
  const meta = await sharp(input).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const dHashHex = await computeDHashHex(input);

  const { data: grayBuf, info } = await sharp(input)
    .rotate()
    .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const gray = new Uint8Array(grayBuf.buffer, grayBuf.byteOffset, grayBuf.byteLength);
  const blurVariance = Math.round(computeLaplacianVariance(gray, info.width, info.height));

  let glare = 0;
  let lumSum = 0;
  for (const v of gray) {
    lumSum += v;
    if (v >= 250) glare++;
  }
  const meanLuminance = Math.round((lumSum / Math.max(1, gray.length)) * 10) / 10;
  const glarePercent = Math.round((glare / Math.max(1, gray.length)) * 1000) / 10;

  const warnings: PreflightWarning[] = [];
  let effectiveDpi: number | undefined;
  if (opts.targetWidthMm && opts.targetHeightMm && width > 0 && height > 0) {
    const dpiX = width / (opts.targetWidthMm / 25.4);
    const dpiY = height / (opts.targetHeightMm / 25.4);
    effectiveDpi = Math.round(Math.min(dpiX, dpiY));
    if (effectiveDpi < 200) {
      warnings.push({
        code: 'LOW_DPI',
        severity: 'warn',
        message: `Effective print sharpness is ~${effectiveDpi} DPI (recommended >= 200 DPI).`,
      });
    }
  }
  if (blurVariance < 60) {
    warnings.push({
      code: 'BLURRY',
      severity: 'warn',
      message: `Image may be blurry (sharpness score ${blurVariance}).`,
    });
  }
  if (glarePercent > 15) {
    warnings.push({
      code: 'GLARE',
      severity: 'info',
      message: `High bright/glare area (${glarePercent}%). Consider Enhanced Color or Crisp B&W.`,
    });
  }
  if (meanLuminance < 80) {
    warnings.push({
      code: 'DARK_SHADOW',
      severity: 'info',
      message: 'Photo looks dark/shadowed — Enhanced Color or Crisp B&W can improve readability.',
    });
  }

  return {
    width,
    height,
    sha256,
    dHashHex,
    blurVariance,
    glarePercent,
    meanLuminance,
    effectiveDpi,
    warnings,
  };
}
