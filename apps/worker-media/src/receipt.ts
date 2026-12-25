import sharp from 'sharp';

export interface ThermalReceiptInput {
  shopName: string;
  queueCode: string;
  kind: string;
  totalInr: number;
  widthMm: 58 | 80;
  footer?: string;
  splits?: { method: string; amountInr: number }[];
  createdAtIso?: string;
}

export interface ThermalReceiptRaster {
  widthMm: 58 | 80;
  widthPx: 384 | 576;
  heightPx: number;
  bytesPerRow: 48 | 72;
  gsV0Buffer: Buffer;
}

function esc(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// Pack 1-channel grayscale pixels into ESC/POS GS v 0 raster bitmap (1D 76 30 00 xL xH yL yH ...).
// Black ink pixel = 1 bit (lum < 160), white paper = 0 bit. Ensures EN/HI/BN/₹ print cleanly.
export function encodeEscPosGsV0(gray: Uint8Array, widthPx: number, heightPx: number): Buffer {
  if (widthPx % 8 !== 0) {
    throw new Error('THERMAL_WIDTH_MUST_BE_MULTIPLE_OF_8');
  }
  const bytesPerRow = widthPx / 8;
  const header = Buffer.from([
    0x1d,
    0x76,
    0x30,
    0x00,
    bytesPerRow & 0xff,
    (bytesPerRow >> 8) & 0xff,
    heightPx & 0xff,
    (heightPx >> 8) & 0xff,
  ]);
  const raster = Buffer.alloc(bytesPerRow * heightPx);
  for (let y = 0; y < heightPx; y++) {
    for (let xByte = 0; xByte < bytesPerRow; xByte++) {
      let packed = 0;
      for (let bit = 0; bit < 8; bit++) {
        const lum = gray[y * widthPx + xByte * 8 + bit] ?? 255;
        if (lum < 160) {
          packed |= 1 << (7 - bit);
        }
      }
      raster[y * bytesPerRow + xByte] = packed;
    }
  }
  return Buffer.concat([header, raster]);
}

export async function renderThermalReceiptGsV0(input: ThermalReceiptInput): Promise<ThermalReceiptRaster> {
  const widthPx: 384 | 576 = input.widthMm === 80 ? 576 : 384;
  const bytesPerRow: 48 | 72 = input.widthMm === 80 ? 72 : 48;
  const pad = input.widthMm === 80 ? 28 : 18;
  const stamp = (input.createdAtIso ?? new Date().toISOString()).slice(0, 16).replace('T', ' ');
  const footer = input.footer ?? 'Files auto-deleted within 24h';
  const splits = input.splits ?? [];
  const heightPx = 280 + splits.length * 28;

  const lines: string[] = [
    `<rect width="${widthPx}" height="${heightPx}" fill="#FFFFFF" />`,
    `<text x="${widthPx / 2}" y="42" font-family="Noto Sans, sans-serif" font-size="24" font-weight="700" text-anchor="middle" fill="#000000">${esc(input.shopName.slice(0, 32))}</text>`,
    `<line x1="${pad}" y1="58" x2="${widthPx - pad}" y2="58" stroke="#000000" stroke-width="2" />`,
    `<text x="${widthPx / 2}" y="114" font-family="monospace" font-size="44" font-weight="700" text-anchor="middle" fill="#000000">${esc(input.queueCode)}</text>`,
    `<text x="${pad}" y="154" font-family="Noto Sans, sans-serif" font-size="18" fill="#000000">Job: ${esc(input.kind)}</text>`,
    `<text x="${pad}" y="182" font-family="Noto Sans, sans-serif" font-size="16" fill="#000000">Time: ${esc(stamp)}</text>`,
    `<text x="${pad}" y="216" font-family="Noto Sans, sans-serif" font-size="22" font-weight="700" fill="#000000">Total: ₹${input.totalInr.toFixed(2)}</text>`,
  ];

  let y = 244;
  for (const s of splits) {
    lines.push(
      `<text x="${pad}" y="${y}" font-family="Noto Sans, sans-serif" font-size="15" fill="#000000">Paid (${esc(s.method.toUpperCase())}): ₹${s.amountInr.toFixed(2)}</text>`,
    );
    y += 28;
  }

  lines.push(`<line x1="${pad}" y1="${y}" x2="${widthPx - pad}" y2="${y}" stroke="#000000" stroke-width="1" stroke-dasharray="6,4" />`);
  lines.push(`<text x="${widthPx / 2}" y="${y + 24}" font-family="Noto Sans, sans-serif" font-size="13" text-anchor="middle" fill="#000000">${esc(footer.slice(0, 44))}</text>`);

  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${widthPx}" height="${heightPx}">${lines.join('')}</svg>`);
  const raw = await sharp(svg, { density: 96 })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .grayscale()
    .resize(widthPx, heightPx, { fit: 'fill' })
    .raw()
    .toBuffer();

  const gsV0Buffer = encodeEscPosGsV0(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), widthPx, heightPx);
  return { widthMm: input.widthMm, widthPx, heightPx, bytesPerRow, gsV0Buffer };
}
