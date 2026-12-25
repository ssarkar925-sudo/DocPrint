import { z } from 'zod';

// Admin-ONLY schemas: CI leak gate forbids importing this package from apps/customer-web.
export const AdminRoleSchema = z.enum(['owner', 'operator']);
export type AdminRole = z.infer<typeof AdminRoleSchema>;

export const AiModeSchema = z.enum(['OFF', 'SUGGEST_ONLY', 'ASK_PER_JOB']);
export type AiMode = z.infer<typeof AiModeSchema>;

// Hard architectural blocklist: AI workers may NEVER execute these without human approval.
export const AI_FORBIDDEN_ACTIONS = [
  'crop',
  'rotate',
  'warp',
  'bg_replace',
  'attire',
  'enhance',
  'redact_auto',
  'preset_change',
  'price_change',
  'print_release',
  'export_grant_issue',
  'job_wipe',
] as const;

export const AiProposalCategorySchema = z.enum([
  'crop',
  'rotate',
  'warp',
  'bg_replace',
  'attire',
  'enhance',
  'redact_warn',
  'preset',
  'price_bundle',
  'cv_rewrite',
  'preflight',
]);
export type AiProposalCategory = z.infer<typeof AiProposalCategorySchema>;

export const UpdateAiSettingsSchema = z.object({
  mode: AiModeSchema.optional(),
  paused: z.boolean().optional(),
  dailyBudgetUsd: z.number().min(0).max(500).optional(),
});

export const CreateAiProposalSchema = z.object({
  shopId: z.string().min(1),
  jobId: z.string().uuid(),
  itemId: z.string().uuid().optional(),
  category: AiProposalCategorySchema,
  summary: z.string().min(1).max(240),
  diffJson: z.record(z.string(), z.unknown()),
  confidence: z.number().min(0).max(1),
  estimatedCostUsd: z.number().min(0).max(50).default(0),
  providerModel: z.string().max(80).optional(),
});

export const ApplyAiProposalSchema = z.object({
  proposalId: z.string().uuid(),
  diffSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

export const AiProposalStatusSchema = z.enum([
  'pending',
  'approved',
  'edited',
  'rejected',
  'expired',
  'applied',
  'cancelled',
]);

export const AiProposalDecisionSchema = z.object({
  decision: z.enum(['approved', 'edited', 'rejected']),
  diffSha256: z.string().regex(/^[a-f0-9]{64}$/),
  editedDiffJson: z.record(z.string(), z.unknown()).optional(),
  rejectionReason: z.string().max(240).optional(),
});

export const ExportGrantModeSchema = z.enum(['print_only', 'download_once']);

export const IssueExportGrantSchema = z.object({
  jobId: z.string().uuid(),
  artifactId: z.string().uuid(),
  mode: ExportGrantModeSchema.default('print_only'),
  printerId: z.string().uuid().optional(),
});

export const PaymentSplitSchema = z.object({
  method: z.enum(['cash', 'upi', 'card', 'khata']),
  amountInr: z.number().positive(),
  reference: z.string().max(64).optional(),
});
export type PaymentSplit = z.infer<typeof PaymentSplitSchema>;

export const AuditActionSchema = z.enum([
  'proposed',
  'approved',
  'edited',
  'rejected',
  'applied',
  'refused',
  'paused',
  'resumed',
  'budget_blocked',
  'preview_rendered',
  'print_sent',
  'download_approved',
  'download_consumed',
  'export_denied',
  'job_wiped',
  'upi_id_changed',
]);
