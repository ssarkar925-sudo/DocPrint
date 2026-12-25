import sharp from 'sharp';
import type { CvDraftSections, CvTemplateSpec, Locale } from '@docprint/shared-public';
import { renderProtectedPreview, type WatermarkOptions } from './index.js';

export type CvRenderEngine = 'typst_harfrust' | 'weasyprint';

// Route Bengali (Typst #5023 Noto Serif Bengali conjunct bug), S8 ornate frames,
// and Marriage Bio-Data to WeasyPrint (Pango/HarfBuzz); Latin/ATS/Devanagari to Typst.
export function pickCvEngine(spec: CvTemplateSpec, locale: Locale): CvRenderEngine {
  if (locale === 'bn' || spec.skeletonId === 'S8' || spec.category === 'marriage_biodata') {
    return 'weasyprint';
  }
  return 'typst_harfrust';
}

const HEADERS: Record<Locale, { summary: string; education: string; experience: string; skills: string; photo: string }> = {
  en: { summary: 'Summary', education: 'Education', experience: 'Experience', skills: 'Skills', photo: '35x45mm Photo' },
  hi: { summary: 'परिचय', education: 'शिक्षा', experience: 'अनुभव', skills: 'कौशल', photo: '35x45mm फ़ोटो' },
  bn: { summary: 'পরিচিতি', education: 'শিক্ষা', experience: 'অভিজ্ঞতা', skills: 'দক্ষতা', photo: '35x45mm ছবি' },
};

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function wrapLines(text: string | undefined, maxChars: number, maxLines: number): string[] {
  if (!text) return [];
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const word of words) {
    if ((cur + ' ' + word).trim().length > maxChars) {
      if (cur) lines.push(cur);
      cur = word.slice(0, maxChars);
      if (lines.length >= maxLines) break;
    } else {
      cur = cur ? `${cur} ${word}` : word;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

// Internal-only A4 vector composition (794x1123 preview grid). NEVER sent raw to customers.
export function buildInternalCvSvg(spec: CvTemplateSpec, sections: CvDraftSections, locale: Locale): string {
  const h = HEADERS[locale];
  const W = 794;
  const H = 1123;
  const primary = spec.inkSaver ? '#000000' : spec.primaryHex;
  const accent = spec.inkSaver ? '#000000' : spec.accentHex;
  const isSidebarLeft = spec.skeletonId === 'S2';
  const isSidebarRight = spec.skeletonId === 'S3';
  const isBanner = spec.skeletonId === 'S4';
  const isFramed = spec.skeletonId === 'S8';
  const isRuled = spec.skeletonId === 'S7';
  const lineH = locale === 'en' ? 22 : 26; // Extra Indic matra clearance

  const parts: string[] = [
    `<rect width="${W}" height="${H}" fill="#FFFFFF" />`,
  ];

  if (isFramed && !spec.inkSaver) {
    parts.push(`<rect x="20" y="20" width="${W - 40}" height="${H - 40}" fill="none" stroke="${primary}" stroke-width="5" />`);
    parts.push(`<rect x="30" y="30" width="${W - 60}" height="${H - 60}" fill="none" stroke="${accent}" stroke-width="1.5" />`);
  }
  if (isSidebarLeft && !spec.inkSaver) {
    parts.push(`<rect x="0" y="0" width="238" height="${H}" fill="${primary}" />`);
  }
  if (isSidebarRight && !spec.inkSaver) {
    parts.push(`<rect x="${W - 238}" y="0" width="238" height="${H}" fill="${primary}" />`);
  }
  if (isBanner && !spec.inkSaver) {
    parts.push(`<rect x="0" y="0" width="${W}" height="156" fill="${primary}" />`);
  }

  const mainX = isSidebarLeft ? 268 : 54;
  const mainW = isSidebarLeft || isSidebarRight ? 472 : W - 108;
  const headerTextColor = isBanner && !spec.inkSaver ? '#FFFFFF' : primary;
  const subTextColor = isBanner && !spec.inkSaver ? '#E2E8F0' : '#334155';

  parts.push(`<text x="${mainX}" y="76" font-family="Noto Sans, sans-serif" font-size="30" font-weight="700" fill="${headerTextColor}">${esc(sections.fullName)}</text>`);
  if (sections.headline) {
    parts.push(`<text x="${mainX}" y="106" font-family="Noto Sans, sans-serif" font-size="16" font-weight="600" fill="${isBanner && !spec.inkSaver ? '#FDE68A' : accent}">${esc(sections.headline)}</text>`);
  }
  const contactLine = [sections.phone, sections.email, sections.address].filter(Boolean).join(' · ');
  if (contactLine) {
    parts.push(`<text x="${mainX}" y="132" font-family="Noto Sans, sans-serif" font-size="12" fill="${subTextColor}">${esc(contactLine.slice(0, 95))}</text>`);
  }

  if (spec.supportsPhoto) {
    const px = isSidebarLeft ? 54 : isSidebarRight ? W - 180 : W - 166;
    const py = isSidebarLeft || isSidebarRight ? 48 : 44;
    parts.push(`<rect x="${px}" y="${py}" width="110" height="140" fill="#F1F5F9" stroke="${isSidebarLeft && !spec.inkSaver ? '#FFFFFF' : accent}" stroke-width="2" />`);
    parts.push(`<text x="${px + 55}" y="${py + 74}" font-family="Noto Sans, sans-serif" font-size="11" text-anchor="middle" fill="#475569">${esc(h.photo)}</text>`);
  }

  let curY = isBanner ? 210 : 210;
  const blocks: { title: string; body?: string; maxLines: number }[] = [
    { title: h.summary, body: sections.summary, maxLines: 5 },
    { title: h.experience, body: sections.experience, maxLines: 8 },
    { title: h.education, body: sections.education, maxLines: 6 },
    { title: h.skills, body: sections.skills, maxLines: 4 },
  ];

  for (const b of blocks) {
    const lines = wrapLines(b.body, Math.max(36, Math.floor(mainW / 8)), b.maxLines);
    if (lines.length === 0) continue;
    parts.push(`<text x="${mainX}" y="${curY}" font-family="Noto Sans, sans-serif" font-size="14" font-weight="700" fill="${primary}">${esc(b.title.toUpperCase())}</text>`);
    parts.push(`<line x1="${mainX}" y1="${curY + 8}" x2="${mainX + mainW}" y2="${curY + 8}" stroke="${isRuled ? '#111827' : accent}" stroke-width="${isRuled ? 1 : 2}" />`);
    curY += 32;
    for (const line of lines) {
      parts.push(`<text x="${mainX}" y="${curY}" font-family="Noto Sans, sans-serif" font-size="13" fill="#0F172A">${esc(line)}</text>`);
      curY += lineH;
    }
    curY += 20;
  }

  if (spec.inkSaver) {
    parts.push(`<text x="54" y="${H - 36}" font-family="Noto Sans, sans-serif" font-size="10" fill="#475569">Ink-Saver Draft (0% background fill)</text>`);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${parts.join('')}</svg>`;
}

export async function renderCvMasterAndPreview(
  spec: CvTemplateSpec,
  sections: CvDraftSections,
  locale: Locale,
  wm: WatermarkOptions,
): Promise<{
  engine: CvRenderEngine;
  masterBuffer: Buffer;
  masterWidth: number;
  masterHeight: number;
  previewBuffer: Buffer;
  previewWidth: number;
  previewHeight: number;
}> {
  const engine = pickCvEngine(spec, locale);
  const svg = Buffer.from(buildInternalCvSvg(spec, sections, locale));
  // Render crisp raster master (admin/print_only or redeemed download_once)
  const { data: masterBuffer, info } = await sharp(svg, { density: 150 })
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .jpeg({ quality: 92 })
    .toBuffer({ resolveWithObject: true });
  // Immediately create burned-in <=800px watermarked preview for customer portal
  const preview = await renderProtectedPreview(masterBuffer, wm);
  return {
    engine,
    masterBuffer,
    masterWidth: info.width,
    masterHeight: info.height,
    previewBuffer: preview.buffer,
    previewWidth: preview.width,
    previewHeight: preview.height,
  };
}
