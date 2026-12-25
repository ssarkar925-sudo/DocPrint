import { z } from 'zod';
import type { Locale } from './index.js';

export type SkeletonId = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8';
export type PresetId =
  | 'P01' | 'P02' | 'P03' | 'P04' | 'P05'
  | 'P06' | 'P07' | 'P08' | 'P09' | 'P10'
  | 'P11' | 'P12' | 'P13' | 'P14' | 'P15';

export type CvCategoryId =
  | 'fresher'
  | 'ats_simple'
  | 'corporate'
  | 'it_tech'
  | 'govt_biodata'
  | 'healthcare'
  | 'teaching'
  | 'trades_retail'
  | 'creative'
  | 'marriage_biodata';

export type TriadId = 'A' | 'B' | 'C' | 'D' | 'E';

export interface CvSkeleton {
  id: SkeletonId;
  label: string;
  photoSlot: 'none' | 'optional_badge' | 'mandatory_left' | 'optional_right' | 'header_badge' | 'top_right' | 'ceremonial_portrait';
}

export interface CvPreset {
  id: PresetId;
  triad: TriadId;
  label: string;
  primaryHex: string;
  accentHex: string;
  inkSaver: boolean;
}

export interface CvCategory {
  id: CvCategoryId;
  label: string;
  defaultPriceInr: number;
  priceTier: 'basic' | 'standard' | 'premium';
  photoHint: string;
}

export interface CvTemplateSpec {
  id: string;
  name: string;
  category: CvCategoryId;
  skeletonId: SkeletonId;
  presetId: PresetId;
  triad: TriadId;
  primaryHex: string;
  accentHex: string;
  inkSaver: boolean;
  isAtsSafe: boolean;
  supportsPhoto: boolean;
  ornamentMode?: 'civic_crest' | 'ceremonial_frame';
  priceInr: number;
  priceTier: 'basic' | 'standard' | 'premium';
  locales: readonly Locale[];
}

export const CV_SKELETONS: Record<SkeletonId, CvSkeleton> = {
  S1: { id: 'S1', label: 'Classic Single-Column', photoSlot: 'optional_badge' },
  S2: { id: 'S2', label: 'Left-Sidebar Split', photoSlot: 'mandatory_left' },
  S3: { id: 'S3', label: 'Right-Sidebar Executive', photoSlot: 'optional_right' },
  S4: { id: 'S4', label: 'Top-Banner Dual-Grid', photoSlot: 'header_badge' },
  S5: { id: 'S5', label: 'Compact Dense 1-Pager', photoSlot: 'optional_badge' },
  S6: { id: 'S6', label: 'Timeline Narrative', photoSlot: 'header_badge' },
  S7: { id: 'S7', label: 'Official Bio-Data Form', photoSlot: 'top_right' },
  S8: { id: 'S8', label: 'Framed Card / Ceremonial', photoSlot: 'ceremonial_portrait' },
};

export const CV_PRESETS: Record<PresetId, CvPreset> = {
  // Triad A — Mono / ATS
  P01: { id: 'P01', triad: 'A', label: 'Pure Mono Ink', primaryHex: '#111827', accentHex: '#374151', inkSaver: false },
  P02: { id: 'P02', triad: 'A', label: 'Crisp Slate', primaryHex: '#1E293B', accentHex: '#475569', inkSaver: false },
  P15: { id: 'P15', triad: 'A', label: 'Ink-Saver Draft', primaryHex: '#000000', accentHex: '#000000', inkSaver: true },
  // Triad B — Formal
  P03: { id: 'P03', triad: 'B', label: 'Navy Executive', primaryHex: '#0F2A4A', accentHex: '#C8A24B', inkSaver: false },
  P08: { id: 'P08', triad: 'B', label: 'Burgundy Heritage', primaryHex: '#5B1221', accentHex: '#9F1239', inkSaver: false },
  P14: { id: 'P14', triad: 'B', label: 'Forest Classic', primaryHex: '#14532D', accentHex: '#15803D', inkSaver: false },
  // Triad C — Tech / Civic
  P04: { id: 'P04', triad: 'C', label: 'Indigo Tech', primaryHex: '#312E81', accentHex: '#4F46E5', inkSaver: false },
  P12: { id: 'P12', triad: 'C', label: 'Charcoal Modern', primaryHex: '#18181B', accentHex: '#52525B', inkSaver: false },
  P11: { id: 'P11', triad: 'C', label: 'Peacock Civic', primaryHex: '#164E63', accentHex: '#0E7490', inkSaver: false },
  // Triad D — Fresh / Care
  P05: { id: 'P05', triad: 'D', label: 'Teal Clinical', primaryHex: '#0F4C5C', accentHex: '#0D9488', inkSaver: false },
  P06: { id: 'P06', triad: 'D', label: 'Emerald Fresh', primaryHex: '#065F46', accentHex: '#10B981', inkSaver: false },
  P07: { id: 'P07', triad: 'D', label: 'Amber Warm', primaryHex: '#78350F', accentHex: '#B45309', inkSaver: false },
  // Triad E — Ceremonial
  P09: { id: 'P09', triad: 'E', label: 'Royal Saffron', primaryHex: '#7C2D12', accentHex: '#EA580C', inkSaver: false },
  P10: { id: 'P10', triad: 'E', label: 'Marigold Gold', primaryHex: '#713F12', accentHex: '#CA8A04', inkSaver: false },
  P13: { id: 'P13', triad: 'E', label: 'Rose Editorial', primaryHex: '#831843', accentHex: '#BE185D', inkSaver: false },
};

const TRIADS: Record<TriadId, readonly PresetId[]> = {
  A: ['P01', 'P02', 'P15'],
  B: ['P03', 'P08', 'P14'],
  C: ['P04', 'P12', 'P11'],
  D: ['P05', 'P06', 'P07'],
  E: ['P09', 'P10', 'P13'],
};

export const CV_CATEGORIES: readonly CvCategory[] = [
  { id: 'fresher', label: 'Fresher', defaultPriceInr: 29, priceTier: 'basic', photoHint: 'Optional / 35x45' },
  { id: 'ats_simple', label: 'ATS Simple', defaultPriceInr: 29, priceTier: 'basic', photoHint: 'Off by default' },
  { id: 'corporate', label: 'Corporate', defaultPriceInr: 49, priceTier: 'standard', photoHint: 'Recommended' },
  { id: 'it_tech', label: 'IT / Tech', defaultPriceInr: 49, priceTier: 'standard', photoHint: 'Optional badge' },
  { id: 'govt_biodata', label: 'Govt / Bio-Data', defaultPriceInr: 39, priceTier: 'basic', photoHint: '35x45 mandatory' },
  { id: 'healthcare', label: 'Healthcare', defaultPriceInr: 49, priceTier: 'standard', photoHint: 'Recommended' },
  { id: 'teaching', label: 'Teaching / Academic', defaultPriceInr: 49, priceTier: 'standard', photoHint: 'Recommended' },
  { id: 'trades_retail', label: 'Trades / Retail', defaultPriceInr: 29, priceTier: 'basic', photoHint: 'Optional / 35x45' },
  { id: 'creative', label: 'Creative', defaultPriceInr: 69, priceTier: 'premium', photoHint: 'Recommended' },
  { id: 'marriage_biodata', label: 'Marriage Bio-Data', defaultPriceInr: 79, priceTier: 'premium', photoHint: 'Portrait / Family' },
];

// Exact bijection from DOCPRINT_MASTER_BLUEPRINT.md §6.2 (20 unique 6-template blocks = 120 templates)
const BLOCK_ASSIGNMENTS: readonly { category: CvCategoryId; skeletons: readonly [SkeletonId, SkeletonId]; triad: TriadId }[] = [
  { category: 'fresher', skeletons: ['S1', 'S5'], triad: 'D' },
  { category: 'fresher', skeletons: ['S2', 'S4'], triad: 'A' },
  { category: 'ats_simple', skeletons: ['S1', 'S5'], triad: 'A' },
  { category: 'ats_simple', skeletons: ['S1', 'S5'], triad: 'C' },
  { category: 'corporate', skeletons: ['S2', 'S4'], triad: 'B' },
  { category: 'corporate', skeletons: ['S3', 'S6'], triad: 'A' },
  { category: 'it_tech', skeletons: ['S2', 'S4'], triad: 'C' },
  { category: 'it_tech', skeletons: ['S3', 'S6'], triad: 'C' },
  { category: 'govt_biodata', skeletons: ['S7', 'S8'], triad: 'A' },
  { category: 'govt_biodata', skeletons: ['S7', 'S8'], triad: 'B' },
  { category: 'healthcare', skeletons: ['S2', 'S4'], triad: 'D' },
  { category: 'healthcare', skeletons: ['S3', 'S6'], triad: 'D' },
  { category: 'teaching', skeletons: ['S1', 'S5'], triad: 'B' },
  { category: 'teaching', skeletons: ['S3', 'S6'], triad: 'B' },
  { category: 'trades_retail', skeletons: ['S7', 'S8'], triad: 'C' },
  { category: 'trades_retail', skeletons: ['S7', 'S8'], triad: 'D' },
  { category: 'creative', skeletons: ['S1', 'S5'], triad: 'E' },
  { category: 'creative', skeletons: ['S2', 'S4'], triad: 'E' },
  { category: 'marriage_biodata', skeletons: ['S3', 'S6'], triad: 'E' },
  { category: 'marriage_biodata', skeletons: ['S7', 'S8'], triad: 'E' },
];

export const CV_TEMPLATES: readonly CvTemplateSpec[] = BLOCK_ASSIGNMENTS.flatMap((block) => {
  const cat = CV_CATEGORIES.find((c) => c.id === block.category)!;
  return block.skeletons.flatMap((skId) =>
    TRIADS[block.triad].map((pId) => {
      const sk = CV_SKELETONS[skId];
      const pr = CV_PRESETS[pId];
      const spec: CvTemplateSpec = {
        id: `tpl_${skId}_${pId}`,
        name: `${sk.label} · ${pr.label}`,
        category: block.category,
        skeletonId: skId,
        presetId: pId,
        triad: block.triad,
        primaryHex: pr.primaryHex,
        accentHex: pr.accentHex,
        inkSaver: pr.inkSaver,
        isAtsSafe: block.category === 'ats_simple' || skId === 'S1',
        supportsPhoto: block.category !== 'ats_simple',
        priceInr: cat.defaultPriceInr,
        priceTier: cat.priceTier,
        locales: ['en', 'hi', 'bn'],
      };
      if (skId === 'S8') {
        spec.ornamentMode = block.triad === 'E' ? 'ceremonial_frame' : 'civic_crest';
      }
      return spec;
    }),
  );
});

export function getTemplatesByCategory(category: CvCategoryId): readonly CvTemplateSpec[] {
  return CV_TEMPLATES.filter((t) => t.category === category);
}

// Show only 3 curated picks per category on mobile to avoid choice overload (rest behind "See all 12")
export function getFeaturedTemplates(category: CvCategoryId): readonly CvTemplateSpec[] {
  const all = getTemplatesByCategory(category);
  const picks = [all[0], all[3], all[8]].filter((t): t is CvTemplateSpec => Boolean(t));
  return picks;
}

export const CvDraftSectionsSchema = z.object({
  fullName: z.string().min(1).max(80),
  headline: z.string().max(100).optional(),
  phone: z.string().max(30).optional(),
  email: z.string().max(100).optional(),
  address: z.string().max(140).optional(),
  summary: z.string().max(500).optional(),
  education: z.string().max(500).optional(),
  experience: z.string().max(800).optional(),
  skills: z.string().max(300).optional(),
});
export type CvDraftSections = z.infer<typeof CvDraftSectionsSchema>;

export const RenderCvPreviewRequestSchema = z.object({
  templateId: z.string().regex(/^tpl_S[1-8]_P(0[1-9]|1[0-5])$/),
  locale: z.enum(['en', 'hi', 'bn']).default('en'),
  sections: CvDraftSectionsSchema,
});
export type RenderCvPreviewRequest = z.infer<typeof RenderCvPreviewRequestSchema>;
