import { z } from 'zod';

// Physical print & security constants (single source of truth)
export const CR80_MM = { width: 85.6, height: 53.98 } as const;
export const PREVIEW_MAX_EDGE_PX = 800;
export const DEFAULT_RETENTION_HOURS = 24;
export const MAX_UPLOAD_BYTES_DEFAULT = 25 * 1024 * 1024; // 25 MiB (enforced via exact Content-Length)

export const LocaleSchema = z.enum(['en', 'hi', 'bn']);
export type Locale = z.infer<typeof LocaleSchema>;

export const JobKindSchema = z.enum([
  'cv',
  'collage',
  'passport',
  'enhanced_doc',
  'school_project',
  'plain_pdf',
]);
export type JobKind = z.infer<typeof JobKindSchema>;

export const SchoolProjectModeSchema = z.enum([
  'original_color',
  'enhanced_color',
  'natural_grayscale',
  'crisp_bw',
]);
export type SchoolProjectMode = z.infer<typeof SchoolProjectModeSchema>;

export const JobStatusSchema = z.enum([
  'draft',
  'uploading',
  'processing',
  'ready_for_review',
  'submitted',
  'printing',
  'printed',
  'wiped',
  'expired',
  'failed',
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

const ALLOWED_TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  draft: ['uploading', 'submitted', 'expired', 'wiped'],
  uploading: ['processing', 'ready_for_review', 'failed', 'expired', 'wiped'],
  processing: ['ready_for_review', 'failed', 'expired', 'wiped'],
  ready_for_review: ['uploading', 'submitted', 'expired', 'wiped'],
  // Allow self-serve undo/edit before printing begins
  submitted: ['draft', 'printing', 'expired', 'wiped'],
  printing: ['printed', 'failed', 'wiped'],
  printed: ['wiped', 'expired'],
  wiped: [],
  expired: ['wiped'],
  failed: ['draft', 'uploading', 'wiped', 'expired'],
};

export function canTransitionJob(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

// DPDP Act 2023 Rule 3 — standalone plain-language upload consent notice (EN/HI/BN)
export const CONSENT_NOTICE_VERSION = 'dpdp-r3-v1';
export const CONSENT_NOTICE: Record<Locale, { title: string; body: string; cta: string }> = {
  en: {
    title: 'Privacy Notice (DPDP Act 2023)',
    body: 'Your files are used only to create this print order. No account is created, no ads or profiling run, and all files are automatically deleted within 24 hours (or earlier after collection).',
    cta: 'I agree & continue',
  },
  hi: {
    title: 'गोपनीयता सूचना (DPDP अधिनियम 2023)',
    body: 'आपकी फ़ाइलें केवल इस प्रिंट ऑर्डर के लिए उपयोग की जाती हैं। कोई खाता नहीं बनाया जाता, कोई विज्ञापन या प्रोफ़ाइलिंग नहीं होती, और सभी फ़ाइलें 24 घंटे के भीतर स्वतः हटा दी जाती हैं।',
    cta: 'मैं सहमत हूँ, आगे बढ़ें',
  },
  bn: {
    title: 'গোপনীয়তা বিজ্ঞপ্তি (DPDP আইন ২০২৩)',
    body: 'আপনার ফাইলগুলি শুধুমাত্র এই প্রিন্ট অর্ডারের জন্য ব্যবহৃত হয়। কোনো অ্যাকাউন্ট তৈরি করা হয় না, কোনো বিজ্ঞাপন বা প্রোফাইলিং চলে না এবং সব ফাইল ২৪ ঘণ্টার মধ্যে স্বয়ংক্রিয়ভাবে মুছে ফেলা হয়।',
    cta: 'আমি সম্মত, এগিয়ে যান',
  },
};

export const UIDAI_PVC_WARNING =
  'Private PVC Aadhaar smart cards are discouraged and invalid per UIDAI. Use official myaadhaar.uidai.gov.in for PVC cards; paper printouts & masked copies remain valid.';

// Versioned Indian exam/portal presets — always check effectiveDate against live notices
export interface ExamPreset {
  id: string;
  label: string;
  effectiveDate: string;
  widthPx?: number;
  heightPx?: number;
  dpi?: number;
  minKb: number;
  maxKb: number;
  format: 'jpg';
  note?: string;
}

export const EXAM_PRESETS: readonly ExamPreset[] = [
  {
    id: 'ssc_sig_v1',
    label: 'SSC Signature',
    effectiveDate: '2026-01-01',
    minKb: 10,
    maxKb: 20,
    format: 'jpg',
    note: 'Photo uses live webcam capture on SSC portal. Verify latest notice.',
  },
  {
    id: 'upsc_sig_triple_v1',
    label: 'UPSC Triple Signature',
    effectiveDate: '2026-01-01',
    widthPx: 350,
    heightPx: 350,
    minKb: 20,
    maxKb: 100,
    format: 'jpg',
    note: '3 black-ink signatures stacked vertically (350-500px). Verify latest notice.',
  },
  {
    id: 'ibps_photo_v1',
    label: 'IBPS Photo',
    effectiveDate: '2026-01-01',
    widthPx: 200,
    heightPx: 230,
    minKb: 20,
    maxKb: 50,
    format: 'jpg',
  },
  {
    id: 'ibps_sig_v1',
    label: 'IBPS Signature',
    effectiveDate: '2026-01-01',
    widthPx: 140,
    heightPx: 60,
    minKb: 10,
    maxKb: 20,
    format: 'jpg',
    note: 'Do not sign in ALL CAPS.',
  },
  {
    id: 'ibps_lti_v1',
    label: 'IBPS Left Thumb (LTI)',
    effectiveDate: '2026-01-01',
    widthPx: 240,
    heightPx: 240,
    minKb: 20,
    maxKb: 50,
    format: 'jpg',
  },
  {
    id: 'ibps_decl_v1',
    label: 'IBPS Handwritten Declaration',
    effectiveDate: '2026-01-01',
    widthPx: 800,
    heightPx: 400,
    minKb: 50,
    maxKb: 100,
    format: 'jpg',
  },
  {
    id: 'neet_postcard_v1',
    label: 'NEET 4x6 Postcard Photo',
    effectiveDate: '2026-01-01',
    widthPx: 1200,
    heightPx: 1800,
    minKb: 10,
    maxKb: 200,
    format: 'jpg',
  },
  {
    id: 'pan_nsdl_photo_v1',
    label: 'PAN (Protean/NSDL) Photo',
    effectiveDate: '2026-01-01',
    dpi: 200,
    minKb: 1,
    maxKb: 50,
    format: 'jpg',
    note: '3.5x2.5 cm at 200 DPI.',
  },
  {
    id: 'pan_uti_photo_v1',
    label: 'PAN (UTIITSL) Photo',
    effectiveDate: '2026-01-01',
    widthPx: 213,
    heightPx: 213,
    dpi: 300,
    minKb: 1,
    maxKb: 30,
    format: 'jpg',
  },
  {
    id: 'pan_uti_sig_v1',
    label: 'PAN (UTIITSL) Signature',
    effectiveDate: '2026-01-01',
    widthPx: 400,
    heightPx: 200,
    dpi: 600,
    minKb: 1,
    maxKb: 60,
    format: 'jpg',
    note: 'B&W 600 DPI.',
  },
];

export const PresignUploadRequestSchema = z.object({
  filename: z.string().min(1).max(160),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']),
  exactByteLength: z.number().int().positive().max(MAX_UPLOAD_BYTES_DEFAULT),
  kind: JobKindSchema,
});
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>;

export const CreateJobRequestSchema = z.object({
  shopSlug: z.string().regex(/^[a-z0-9-]{2,64}$/),
  locale: LocaleSchema.default('en'),
  consentNoticeVersion: z.literal(CONSENT_NOTICE_VERSION),
  kind: JobKindSchema,
});

// Hybrid finishing + mixed-page print pricing helper (INR, shop-overridable)
export const PrintEstimateInputSchema = z.object({
  bwPages: z.number().int().min(0).default(0),
  colorPages: z.number().int().min(0).default(0),
  copies: z.number().int().min(1).max(500).default(1),
  bwRate: z.number().min(0).default(2),
  colorRate: z.number().min(0).default(10),
  laminationA4: z.boolean().default(false),
  laminationA4Rate: z.number().min(0).default(30),
  spiralBinding: z.boolean().default(false),
  spiralBindingRate: z.number().min(0).default(40),
  digitalUnlock: z.boolean().default(false),
  digitalUnlockRate: z.number().min(0).default(20),
});

export function computePrintEstimateInr(input: z.input<typeof PrintEstimateInputSchema>): number {
  const p = PrintEstimateInputSchema.parse(input);
  const pageTotal = (p.bwPages * p.bwRate + p.colorPages * p.colorRate) * p.copies;
  const finish = (p.laminationA4 ? p.laminationA4Rate : 0) + (p.spiralBinding ? p.spiralBindingRate : 0);
  const digital = p.digitalUnlock ? p.digitalUnlockRate : 0;
  return Math.round((pageTotal + finish + digital) * 100) / 100;
}

export const ExamSizeCheckSchema = z.object({
  presetId: z.string(),
  byteSize: z.number().int().nonnegative(),
});

export function checkExamByteBounds(presetId: string, byteSize: number): { ok: boolean; reason?: string } {
  const preset = EXAM_PRESETS.find((p) => p.id === presetId);
  if (!preset) return { ok: false, reason: 'UNKNOWN_PRESET' };
  const kb = byteSize / 1024;
  if (kb < preset.minKb) return { ok: false, reason: `BELOW_MIN_KB (${kb.toFixed(1)} < ${preset.minKb})` };
  if (kb > preset.maxKb) return { ok: false, reason: `ABOVE_MAX_KB (${kb.toFixed(1)} > ${preset.maxKb})` };
  return { ok: true };
}

// School Project & Print Sheet exact millimeter layout math (shared client <-> worker)
export const PAPER_MM = {
  A4: { width: 210, height: 297 },
  '4x6': { width: 101.6, height: 152.4 },
} as const;
export type PaperSize = keyof typeof PAPER_MM;

export const ProjectLayoutPresetSchema = z.enum([
  'a4_1up',
  'a4_2up',
  'a4_4up',
  'a4_6up',
  'a4_9up',
  'a4_12up',
  'custom_6x8cm',
  'custom_8x10cm',
  'custom_10x15cm',
]);
export type ProjectLayoutPreset = z.infer<typeof ProjectLayoutPresetSchema>;

export interface SheetCellMm {
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SheetLayoutMm {
  paper: PaperSize;
  paperWidthMm: number;
  paperHeightMm: number;
  cells: SheetCellMm[];
  marginMm: number;
  gapMm: number;
}

export function computeProjectSheetLayout(preset: ProjectLayoutPreset, paper: PaperSize = 'A4'): SheetLayoutMm {
  const { width: pw, height: ph } = PAPER_MM[paper];
  const marginMm = 8;
  const gapMm = 4;

  const customSizes: Record<string, { w: number; h: number }> = {
    custom_6x8cm: { w: 60, h: 80 },
    custom_8x10cm: { w: 80, h: 100 },
    custom_10x15cm: { w: 100, h: 150 },
  };
  const custom = customSizes[preset];
  if (custom) {
    const cols = Math.max(1, Math.floor((pw - marginMm * 2 + gapMm) / (custom.w + gapMm)));
    const rows = Math.max(1, Math.floor((ph - marginMm * 2 + gapMm) / (custom.h + gapMm)));
    const cells: SheetCellMm[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        cells.push({
          index: r * cols + c,
          x: marginMm + c * (custom.w + gapMm),
          y: marginMm + r * (custom.h + gapMm),
          width: custom.w,
          height: custom.h,
        });
      }
    }
    return { paper, paperWidthMm: pw, paperHeightMm: ph, cells, marginMm, gapMm };
  }

  const gridMap: Record<string, { cols: number; rows: number }> = {
    a4_1up: { cols: 1, rows: 1 },
    a4_2up: { cols: 1, rows: 2 },
    a4_4up: { cols: 2, rows: 2 },
    a4_6up: { cols: 2, rows: 3 },
    a4_9up: { cols: 3, rows: 3 },
    a4_12up: { cols: 3, rows: 4 },
  };
  const { cols, rows } = gridMap[preset] ?? { cols: 1, rows: 1 };
  const cellW = (pw - marginMm * 2 - gapMm * (cols - 1)) / cols;
  const cellH = (ph - marginMm * 2 - gapMm * (rows - 1)) / rows;
  const cells: SheetCellMm[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      cells.push({
        index: r * cols + c,
        x: Math.round((marginMm + c * (cellW + gapMm)) * 100) / 100,
        y: Math.round((marginMm + r * (cellH + gapMm)) * 100) / 100,
        width: Math.round(cellW * 100) / 100,
        height: Math.round(cellH * 100) / 100,
      });
    }
  }
  return { paper, paperWidthMm: pw, paperHeightMm: ph, cells, marginMm, gapMm };
}

export const ProcessItemRequestSchema = z.object({
  mode: SchoolProjectModeSchema.default('original_color'),
  layoutPreset: ProjectLayoutPresetSchema.default('a4_4up'),
  cutGuides: z.boolean().default(true),
  caption: z.string().max(60).optional(),
  headerStrip: z.string().max(80).optional(),
  rotateDeg: z.enum(['0', '90', '180', '270']).default('0'),
});
export type ProcessItemRequest = z.infer<typeof ProcessItemRequestSchema>;

export const SubmitJobRequestSchema = z.object({
  bwPages: z.number().int().min(0).default(0),
  colorPages: z.number().int().min(0).default(0),
  copies: z.number().int().min(1).max(500).default(1),
  laminationA4: z.boolean().default(false),
  spiralBinding: z.boolean().default(false),
  digitalUnlock: z.boolean().default(false),
  cvTemplateId: z.string().regex(/^tpl_S[1-8]_P(0[1-9]|1[0-5])$/).optional(),
  customerNote: z.string().max(240).optional(),
});
export type SubmitJobRequest = z.infer<typeof SubmitJobRequestSchema>;

export const RedeemExportRequestSchema = z.object({
  downloadToken: z.string().min(20).max(128),
});

export {
  CV_CATEGORIES,
  CV_PRESETS,
  CV_SKELETONS,
  CV_TEMPLATES,
  CvDraftSectionsSchema,
  RenderCvPreviewRequestSchema,
  getFeaturedTemplates,
  getTemplatesByCategory,
  type CvCategory,
  type CvCategoryId,
  type CvDraftSections,
  type CvPreset,
  type CvSkeleton,
  type CvTemplateSpec,
  type PresetId,
  type RenderCvPreviewRequest,
  type SkeletonId,
  type TriadId,
} from './templates.js';

export {
  buildContextualUpiAction,
  isValidUpiVpa,
  type ContextualUpiInput,
  type ContextualUpiResult,
  type UpiSurface,
} from './upi.js';

