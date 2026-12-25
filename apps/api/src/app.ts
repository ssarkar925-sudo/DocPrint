import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CONSENT_NOTICE,
  CONSENT_NOTICE_VERSION,
  CV_CATEGORIES,
  CV_TEMPLATES,
  CreateJobRequestSchema,
  EXAM_PRESETS,
  PresignUploadRequestSchema,
  ProcessItemRequestSchema,
  RedeemExportRequestSchema,
  RenderCvPreviewRequestSchema,
  SubmitJobRequestSchema,
  UIDAI_PVC_WARNING,
  buildContextualUpiAction,
  computePrintEstimateInr,
  getFeaturedTemplates,
  getTemplatesByCategory,
  type CvCategoryId,
} from '@docprint/shared-public';
import {
  AI_FORBIDDEN_ACTIONS,
  AiProposalDecisionSchema,
  ApplyAiProposalSchema,
  CreateAiProposalSchema,
  IssueExportGrantSchema,
  PaymentSplitSchema,
  UpdateAiSettingsSchema,
} from '@docprint/shared-admin';
import {
  analyzeImagePreflight,
  composeProjectSheet,
  processSchoolProjectImage,
  renderCvMasterAndPreview,
  renderProtectedPreview,
  renderThermalReceiptGsV0,
} from '@docprint/worker-media';
import type { AppConfig } from './config.js';
import {
  buildAdminSessionCookie,
  extractBearerToken,
  extractHostCookie,
  sha256Hex,
  verifyInternalHmac,
} from './auth.js';
import { verifyPassword } from './passwords.js';
import type { JobStore, ObjectStore } from './store.js';

export interface AppDeps {
  jobs?: JobStore;
  objects?: ObjectStore;
}

const UploadInlineSchema = z.object({
  contentBase64: z.string().min(16),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
});

function applySecurityHeaders(app: FastifyInstance, secure: boolean): void {
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Frame-Options', 'DENY');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Cache-Control', 'no-store, private, max-age=0');
    if (secure) {
      reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    }
    return payload;
  });
}

export async function buildPublicApp(cfg: AppConfig, deps: AppDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 12 * 1024 * 1024 });
  applySecurityHeaders(app, cfg.COOKIE_SECURE);

  // Strict per-namespace CORS: echo origin ONLY on exact allowlist match (never on cross-portal origin)
  await app.register(cors, {
    delegator: (req, cb) => {
      const url = req.url ?? '';
      const reqOrigin = req.headers.origin;
      if (url.startsWith('/v1/customer/') && reqOrigin === cfg.CUSTOMER_ORIGIN) {
        cb(null, { origin: cfg.CUSTOMER_ORIGIN, credentials: false });
      } else if (url.startsWith('/v1/admin/') && reqOrigin === cfg.ADMIN_ORIGIN) {
        cb(null, { origin: cfg.ADMIN_ORIGIN, credentials: true });
      } else {
        cb(null, { origin: false });
      }
    },
  });

  app.get('/healthz', async () => ({
    ok: true,
    service: 'docprint-api-public',
    auditLogRegion: cfg.AUDIT_LOG_REGION,
    auditRetentionDays: cfg.AUDIT_LOG_RETENTION_DAYS,
    storesReady: Boolean(deps.jobs && deps.objects),
  }));

  app.get('/v1/customer/bootstrap', async () => ({
    consentNoticeVersion: CONSENT_NOTICE_VERSION,
    consentNotice: CONSENT_NOTICE,
    examPresets: EXAM_PRESETS,
    uidaiPvcWarning: UIDAI_PVC_WARNING,
    maxUploadBytes: cfg.R2_MAX_UPLOAD_BYTES,
    cvTemplateCount: CV_TEMPLATES.length,
  }));

  app.get('/v1/customer/cv/templates', async (req, reply) => {
    const q = req.query as { category?: string } | undefined;
    if (q?.category) {
      const cat = CV_CATEGORIES.find((c) => c.id === q.category);
      if (!cat) return reply.code(400).send({ error: 'UNKNOWN_CATEGORY' });
      return {
        category: cat,
        featured: getFeaturedTemplates(cat.id as CvCategoryId),
        templates: getTemplatesByCategory(cat.id as CvCategoryId),
      };
    }
    return {
      total: CV_TEMPLATES.length,
      categories: CV_CATEGORIES.map((c) => ({
        ...c,
        featured: getFeaturedTemplates(c.id),
      })),
    };
  });

  app.post<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/cv/preview', async (req, reply) => {
    if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'STORAGE_NOT_CONFIGURED' });
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });

    const parsed = RenderCvPreviewRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_CV_PAYLOAD' });
    const spec = CV_TEMPLATES.find((t) => t.id === parsed.data.templateId);
    if (!spec) return reply.code(404).send({ error: 'TEMPLATE_NOT_FOUND' });

    const item = await deps.jobs.createItemWithOriginal({
      jobId: job.id,
      shopId: job.shopId,
      kind: 'cv',
      storageOrigKey: `originals/${job.id}/cv-draft-${randomUUID()}.json`,
    });
    const draftJson = Buffer.from(JSON.stringify(parsed.data), 'utf8');
    await deps.objects.putObject(item.storageOrigKey!, draftJson, 'application/json');

    const rendered = await renderCvMasterAndPreview(spec, parsed.data.sections, parsed.data.locale, {
      shopName: job.shopName,
      queueCode: job.queueCode,
    });
    const masterKey = `masters/${job.id}/${item.id}/${randomUUID()}.jpg`;
    const previewKey = `previews/${job.id}/${item.id}/${randomUUID()}.webp`;
    await deps.objects.putObject(masterKey, rendered.masterBuffer, 'image/jpeg');
    await deps.objects.putObject(previewKey, rendered.previewBuffer, 'image/webp');

    const masterArt = await deps.jobs.registerArtifact({
      jobId: job.id,
      itemId: item.id,
      shopId: job.shopId,
      variant: 'master',
      storageKey: masterKey,
      mimeType: 'image/jpeg',
      widthPx: rendered.masterWidth,
      heightPx: rendered.masterHeight,
      byteSize: rendered.masterBuffer.byteLength,
      sha256: sha256Hex(rendered.masterBuffer),
    });
    const previewArt = await deps.jobs.registerArtifact({
      jobId: job.id,
      itemId: item.id,
      shopId: job.shopId,
      variant: 'preview',
      storageKey: previewKey,
      mimeType: 'image/webp',
      widthPx: rendered.previewWidth,
      heightPx: rendered.previewHeight,
      byteSize: rendered.previewBuffer.byteLength,
      sha256: sha256Hex(rendered.previewBuffer),
    });
    if (job.status === 'draft') {
      await deps.jobs.transitionJob(job.id, 'uploading');
      await deps.jobs.transitionJob(job.id, 'ready_for_review');
    }
    await deps.jobs.appendAudit({
      shopId: job.shopId,
      jobId: job.id,
      actorType: 'system',
      action: 'preview_rendered',
      payloadSha256: previewArt.sha256,
    });

    return {
      engine: rendered.engine,
      templateId: spec.id,
      priceInr: spec.priceInr,
      masterArtifactId: masterArt.id,
      previewUrl: `/v1/customer/jobs/${job.id}/preview`,
      previewWidth: rendered.previewWidth,
      previewHeight: rendered.previewHeight,
      watermarked: true,
    };
  });

  // --- Customer Portal (/v1/customer/*) ---
  app.post('/v1/customer/jobs', async (req, reply) => {
    const parsed = CreateJobRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_REQUEST', issues: parsed.error.issues });
    }
    if (!deps.jobs) return reply.code(503).send({ error: 'DATABASE_NOT_CONFIGURED' });
    try {
      const { job, jobToken } = await deps.jobs.createJob({
        shopSlug: parsed.data.shopSlug,
        kind: parsed.data.kind,
        consentNoticeVersion: parsed.data.consentNoticeVersion,
      });
      return reply.code(201).send({
        jobId: job.id,
        queueCode: job.queueCode,
        status: job.status,
        jobToken, // returned ONCE; never logged or stored in plaintext
        expiresAt: job.expiresAt,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'SHOP_NOT_FOUND') {
        return reply.code(404).send({ error: 'SHOP_NOT_FOUND' });
      }
      throw err;
    }
  });

  app.post<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/items/presign', async (req, reply) => {
    if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'STORAGE_NOT_CONFIGURED' });
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });

    const parsed = PresignUploadRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_UPLOAD_REQUEST' });

    const origKey = `originals/${job.id}/${randomUUID()}`;
    const signed = await deps.objects.presignExactPut(origKey, parsed.data);
    const item = await deps.jobs.createItemWithOriginal({
      jobId: job.id,
      shopId: job.shopId,
      kind: parsed.data.kind,
      storageOrigKey: origKey,
    });
    await deps.jobs.transitionJob(job.id, 'uploading');
    return { itemId: item.id, key: origKey, ...signed };
  });

  // Dev/direct upload helper for small images (<=8 MB decoded); production uses presigned R2 PUT
  app.post<{ Params: { jobId: string; itemId: string } }>(
    '/v1/customer/jobs/:jobId/items/:itemId/upload',
    async (req, reply) => {
      if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'STORAGE_NOT_CONFIGURED' });
      const token = extractBearerToken(req.headers.authorization);
      if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
      const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
      if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
      const item = await deps.jobs.getItem(job.id, req.params.itemId);
      if (!item || !item.storageOrigKey) return reply.code(404).send({ error: 'ITEM_NOT_FOUND' });

      const parsed = UploadInlineSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'INVALID_UPLOAD' });
      const raw = Buffer.from(parsed.data.contentBase64, 'base64');
      if (raw.byteLength > cfg.R2_MAX_UPLOAD_BYTES) return reply.code(413).send({ error: 'FILE_TOO_LARGE' });

      await deps.objects.putObject(item.storageOrigKey, raw, parsed.data.contentType);
      return { ok: true, byteLength: raw.byteLength };
    },
  );

  // Process School Project / Photo item into master + burned-in <=800px watermarked preview.
  // Original file in originals/ stays strictly untouched.
  app.post<{ Params: { jobId: string; itemId: string } }>(
    '/v1/customer/jobs/:jobId/items/:itemId/process',
    async (req, reply) => {
      if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'STORAGE_NOT_CONFIGURED' });
      const token = extractBearerToken(req.headers.authorization);
      if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
      const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
      if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
      const item = await deps.jobs.getItem(job.id, req.params.itemId);
      if (!item || !item.storageOrigKey) return reply.code(404).send({ error: 'ITEM_NOT_FOUND' });

      const parsed = ProcessItemRequestSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: 'INVALID_PROCESS_OPTIONS' });

      const original = await deps.objects.getObject(item.storageOrigKey);
      if (!original) return reply.code(404).send({ error: 'ORIGINAL_OBJECT_MISSING' });

      // Tier 0 deterministic local preflight (read-only, $0, zero pixel mutation)
      const preflight = await analyzeImagePreflight(original, {
        targetWidthMm: 210,
        targetHeightMm: 297,
      });
      if (preflight.warnings.length > 0) {
        await deps.jobs.createProposal({
          shopId: job.shopId,
          jobId: job.id,
          itemId: item.id,
          category: 'preflight',
          summary: preflight.warnings.map((w) => w.code).join(', '),
          diffJson: { warnings: preflight.warnings, dHashHex: preflight.dHashHex },
          confidence: 1,
          estimatedCostUsd: 0,
        });
      }

      await deps.jobs.transitionJob(job.id, 'processing');

      const edited = await processSchoolProjectImage(original, {
        mode: parsed.data.mode,
        rotateDeg: Number(parsed.data.rotateDeg) as 0 | 90 | 180 | 270,
      });
      const sheet = await composeProjectSheet(edited.buffer, {
        preset: parsed.data.layoutPreset,
        paper: 'A4',
        dpi: 150,
        cutGuides: parsed.data.cutGuides,
        caption: parsed.data.caption,
        headerStrip: parsed.data.headerStrip,
      });
      const preview = await renderProtectedPreview(sheet.buffer, {
        shopName: job.shopName,
        queueCode: job.queueCode,
      });

      const masterKey = `masters/${job.id}/${item.id}/${randomUUID()}.jpg`;
      const previewKey = `previews/${job.id}/${item.id}/${randomUUID()}.webp`;
      await deps.objects.putObject(masterKey, sheet.buffer, 'image/jpeg');
      await deps.objects.putObject(previewKey, preview.buffer, 'image/webp');

      const masterArt = await deps.jobs.registerArtifact({
        jobId: job.id,
        itemId: item.id,
        shopId: job.shopId,
        variant: 'master',
        storageKey: masterKey,
        mimeType: 'image/jpeg',
        widthPx: sheet.width,
        heightPx: sheet.height,
        byteSize: sheet.buffer.byteLength,
        sha256: sha256Hex(sheet.buffer),
      });
      const previewArt = await deps.jobs.registerArtifact({
        jobId: job.id,
        itemId: item.id,
        shopId: job.shopId,
        variant: 'preview',
        storageKey: previewKey,
        mimeType: 'image/webp',
        widthPx: preview.width,
        heightPx: preview.height,
        byteSize: preview.buffer.byteLength,
        sha256: sha256Hex(preview.buffer),
      });
      await deps.jobs.transitionJob(job.id, 'ready_for_review');
      await deps.jobs.appendAudit({
        shopId: job.shopId,
        jobId: job.id,
        actorType: 'system',
        action: 'preview_rendered',
        payloadSha256: previewArt.sha256,
      });

      return {
        status: 'ready_for_review',
        previewWidth: preview.width,
        previewHeight: preview.height,
        previewUrl: `/v1/customer/jobs/${job.id}/preview`,
        masterArtifactId: masterArt.id,
        watermarked: true,
        preflightWarnings: preflight.warnings,
      };
    },
  );

  app.get<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/preview', async (req, reply) => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'PREVIEW_STORE_NOT_CONFIGURED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
    const art = await deps.jobs.getLatestArtifact(job.id, 'preview');
    if (!art) return reply.code(404).send({ error: 'PREVIEW_NOT_READY' });
    const body = await deps.objects.getObject(art.storageKey);
    if (!body) return reply.code(404).send({ error: 'PREVIEW_OBJECT_MISSING' });
    reply.header('Content-Type', 'image/webp');
    reply.header('Content-Disposition', 'inline');
    return reply.send(body);
  });

  app.post<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/submit', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'DATABASE_NOT_CONFIGURED' });
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
    const parsed = SubmitJobRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_SUBMIT_PAYLOAD' });

    // Server-authoritative CV tier pricing (never trust client-supplied price)
    const cvSpec = parsed.data.cvTemplateId
      ? CV_TEMPLATES.find((t) => t.id === parsed.data.cvTemplateId)
      : undefined;
    const estimate = cvSpec
      ? cvSpec.priceInr * parsed.data.copies +
        (parsed.data.laminationA4 ? 30 : 0) +
        (parsed.data.spiralBinding ? 40 : 0) +
        (parsed.data.digitalUnlock ? 20 : 0)
      : computePrintEstimateInr(parsed.data);
    await deps.jobs.setJobEstimate(job.id, estimate);
    try {
      const updated = await deps.jobs.transitionJob(job.id, 'submitted');
      return { queueCode: updated.queueCode, status: updated.status, estimatedTotalInr: estimate };
    } catch {
      return reply.code(409).send({ error: 'INVALID_STATE_TRANSITION' });
    }
  });

  app.post<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/undo', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'DATABASE_NOT_CONFIGURED' });
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
    try {
      const updated = await deps.jobs.transitionJob(job.id, 'draft');
      return { status: updated.status };
    } catch {
      return reply.code(409).send({ error: 'CANNOT_UNDO_AFTER_PRINT_START' });
    }
  });

  // Atomic single-use download_once grant redemption
  app.post('/v1/customer/exports/redeem', async (req, reply) => {
    if (!deps.jobs || !deps.objects) return reply.code(503).send({ error: 'EXPORT_STORE_NOT_CONFIGURED' });
    const parsed = RedeemExportRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_GRANT_TOKEN' });
    const grant = await deps.jobs.redeemDownloadOnce(parsed.data.downloadToken);
    if (!grant) return reply.code(410).send({ error: 'GRANT_EXPIRED_OR_CONSUMED' });
    const art = await deps.jobs.getArtifactById(grant.artifactId);
    if (!art || art.jobId !== grant.jobId) return reply.code(404).send({ error: 'ARTIFACT_MISSING' });
    const body = await deps.objects.getObject(art.storageKey);
    if (!body) return reply.code(404).send({ error: 'OBJECT_MISSING' });
    const ext = art.mimeType === 'application/pdf' ? 'pdf' : art.mimeType === 'image/png' ? 'png' : 'jpg';
    reply.header('Content-Type', art.mimeType);
    reply.header('Content-Disposition', `attachment; filename="docprint-${grant.jobId.slice(0, 8)}.${ext}"`);
    return reply.send(body);
  });

  // Never serve clean exports directly to customer
  app.get('/v1/customer/jobs/:jobId/clean', async (_req, reply) => {
    return reply.code(403).send({ error: 'ADMIN_APPROVAL_REQUIRED' });
  });

  // Contextual mobile UPI action: 1-tap Intent ONLY when verified Merchant Code (mc) is configured.
  app.get<{ Params: { jobId: string } }>('/v1/customer/jobs/:jobId/payment-action', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'STORE_UNAVAILABLE' });
    const token = extractBearerToken(req.headers.authorization);
    if (!token) return reply.code(401).send({ error: 'JOB_TOKEN_REQUIRED' });
    const job = await deps.jobs.getJobAuthorized(req.params.jobId, token);
    if (!job) return reply.code(403).send({ error: 'FORBIDDEN' });
    const upi = await deps.jobs.getUpiSettings(job.shopId);
    if (!upi.upiId) {
      return {
        mode: 'pay_at_counter',
        amountInr: job.estimatedTotalInr,
        label: `Pay ₹${job.estimatedTotalInr.toFixed(2)} at counter`,
      };
    }
    return buildContextualUpiAction({
      vpa: upi.upiId,
      merchantName: job.shopName,
      merchantCode: upi.merchantCode,
      amountInr: job.estimatedTotalInr,
      queueCode: job.queueCode,
      surface: 'mobile',
    });
  });

  // --- Admin Portal (/v1/admin/*) ---
  app.addHook('preHandler', async (req, reply) => {
    const pathname = req.url.split('?')[0] ?? '';
    if (!pathname.startsWith('/v1/admin/')) return;
    if (
      pathname === '/v1/admin/session/status' ||
      pathname === '/v1/admin/auth/login' ||
      pathname === '/v1/admin/auth/logout'
    ) {
      return;
    }
    const sessToken = extractHostCookie(req.headers.cookie);
    if (!sessToken) return reply.code(401).send({ error: 'ADMIN_SESSION_REQUIRED' });
    if (!deps.jobs) return reply.code(503).send({ error: 'AUTH_STORE_UNAVAILABLE' });
    const session = await deps.jobs.resolveAdminSession(sessToken);
    if (!session) return reply.code(401).send({ error: 'INVALID_OR_EXPIRED_SESSION' });
    (req as { adminSession?: typeof session }).adminSession = session;
  });

  app.post('/v1/admin/auth/login', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'AUTH_STORE_UNAVAILABLE' });
    const parsed = z
      .object({
        shopSlug: z.string().regex(/^[a-z0-9-]{2,64}$/).default('pilot'),
        email: z.string().email(),
        password: z.string().min(6).max(200),
      })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_CREDENTIALS_PAYLOAD' });
    const user = await deps.jobs.findAdminUserByEmail(parsed.data.shopSlug, parsed.data.email);
    if (!user || !(await verifyPassword(parsed.data.password, user.passwordHash))) {
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS' });
    }
    const { token, session } = await deps.jobs.createAdminSession(user);
    reply.header('Set-Cookie', buildAdminSessionCookie(token, cfg.COOKIE_SECURE));
    return { authenticated: true, role: session.role, email: user.email };
  });

  app.post('/v1/admin/auth/logout', async (req, reply) => {
    const sessToken = extractHostCookie(req.headers.cookie);
    if (sessToken && deps.jobs) {
      await deps.jobs.revokeAdminSession(sessToken);
    }
    reply.header('Set-Cookie', buildAdminSessionCookie('', cfg.COOKIE_SECURE, 0));
    return { ok: true };
  });

  app.get('/v1/admin/session/status', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'AUTH_STORE_UNAVAILABLE' });
    const sessToken = extractHostCookie(req.headers.cookie);
    const session = sessToken ? await deps.jobs.resolveAdminSession(sessToken) : null;
    return { authenticated: Boolean(session), role: session?.role ?? null };
  });

  app.get('/v1/admin/ai/policy', async () => ({
    defaultMode: 'SUGGEST_ONLY',
    forbiddenAutonomousActions: AI_FORBIDDEN_ACTIONS,
  }));

  app.get('/v1/admin/ai/settings', async (req) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    return deps.jobs!.getAiSettings(sess.shopId);
  });

  app.patch('/v1/admin/ai/settings', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string; adminUserId: string; role: 'owner' | 'operator' } })
      .adminSession!;
    const parsed = UpdateAiSettingsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_AI_SETTINGS' });
    const res = await deps.jobs!.updateAiSettings(sess.shopId, parsed.data, sess.adminUserId, sess.role);
    if (!res.ok) return reply.code(403).send({ error: res.error });
    return res.settings;
  });

  app.get('/v1/admin/ai/proposals', async (req) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    const q = req.query as { status?: string } | undefined;
    const status = q?.status as 'pending' | 'approved' | 'edited' | 'rejected' | 'applied' | undefined;
    const proposals = await deps.jobs!.listProposals(sess.shopId, status);
    return { proposals };
  });

  app.post<{ Params: { proposalId: string } }>('/v1/admin/ai/proposals/:proposalId/decide', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string; adminUserId: string } }).adminSession!;
    const parsed = AiProposalDecisionSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_DECISION' });
    const res = await deps.jobs!.decideProposal(sess.shopId, req.params.proposalId, sess.adminUserId, parsed.data);
    if (!res.ok) return reply.code(res.statusCode).send({ error: res.error });
    return res.proposal;
  });

  app.get('/v1/admin/audit-logs', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string; role: 'owner' | 'operator' } }).adminSession!;
    if (sess.role !== 'owner') return reply.code(403).send({ error: 'OWNER_REQUIRED' });
    const logs = await deps.jobs!.listAuditLogs(sess.shopId);
    return { logs };
  });

  app.get('/v1/admin/ops/daily', async (req) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    return deps.jobs!.getOpsSummary(sess.shopId);
  });

  app.patch('/v1/admin/shop/upi', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string; adminUserId: string; role: 'owner' | 'operator' } })
      .adminSession!;
    const parsed = z
      .object({ upiId: z.string().min(5).max(100), merchantCode: z.string().max(16).nullable().optional() })
      .safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_UPI_PAYLOAD' });
    const res = await deps.jobs!.updateUpiSettings(sess.shopId, parsed.data, sess.adminUserId, sess.role);
    if (!res.ok) return reply.code(res.error === 'OWNER_REQUIRED' ? 403 : 400).send({ error: res.error });
    return res.upi;
  });

  app.get<{ Params: { jobId: string } }>('/v1/admin/jobs/:jobId/receipt', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    const job = await deps.jobs!.getJobById(sess.shopId, req.params.jobId);
    if (!job) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    const q = req.query as { width?: string } | undefined;
    const widthMm: 58 | 80 = q?.width === '80' ? 80 : 58;
    try {
      const raster = await renderThermalReceiptGsV0({
        shopName: job.shopName || 'DocPrint Shop',
        queueCode: job.queueCode,
        kind: job.kind,
        totalInr: job.estimatedTotalInr,
        widthMm,
        splits: job.paymentSplits.map((s) => ({ method: s.method, amountInr: s.amountInr })),
        createdAtIso: job.createdAt,
      });
      return {
        widthMm: raster.widthMm,
        widthPx: raster.widthPx,
        heightPx: raster.heightPx,
        bytesPerRow: raster.bytesPerRow,
        gsV0Base64: raster.gsV0Buffer.toString('base64'),
      };
    } catch {
      return reply.code(500).send({ error: 'RECEIPT_RENDER_FAILED' });
    }
  });

  app.get('/v1/admin/jobs', async (req) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    const rows = await deps.jobs!.listShopJobs(sess.shopId);
    const jobs = await Promise.all(
      rows.map(async (j) => {
        const master = await deps.jobs!.getLatestArtifact(j.id, 'master');
        return {
          id: j.id,
          queueCode: j.queueCode,
          kind: j.kind,
          status: j.status,
          paymentStatus: j.paymentStatus,
          paymentSplits: j.paymentSplits,
          estimatedTotalInr: j.estimatedTotalInr,
          masterArtifactId: master?.id ?? null,
          wipedAt: j.wipedAt,
        };
      }),
    );
    return { jobs };
  });

  app.post('/v1/admin/jobs/:jobId/grants', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string; adminUserId: string } }).adminSession!;
    const parsed = IssueExportGrantSchema.safeParse({
      ...(req.body as Record<string, unknown> | undefined),
      jobId: (req.params as { jobId: string }).jobId,
    });
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_GRANT_REQUEST' });
    try {
      const result = await deps.jobs!.issueExportGrant({
        shopId: sess.shopId,
        jobId: parsed.data.jobId,
        artifactId: parsed.data.artifactId,
        mode: parsed.data.mode,
        grantedBy: sess.adminUserId,
      });
      return reply.code(201).send({
        grantId: result.grant.id,
        mode: result.grant.mode,
        expiresAt: result.grant.expiresAt,
        downloadToken: result.downloadToken, // present ONLY for download_once
      });
    } catch {
      return reply.code(404).send({ error: 'GRANT_TARGET_NOT_FOUND' });
    }
  });

  app.post<{ Params: { jobId: string } }>('/v1/admin/jobs/:jobId/payments', async (req, reply) => {
    const sess = (req as { adminSession?: { shopId: string } }).adminSession!;
    const parsed = z.object({ splits: z.array(PaymentSplitSchema).min(1) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_PAYMENT_SPLITS' });
    const updated = await deps.jobs!.recordPaymentSplits(sess.shopId, req.params.jobId, parsed.data.splits);
    if (!updated) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    return { paymentStatus: updated.paymentStatus, paymentSplits: updated.paymentSplits };
  });

  app.post<{ Params: { jobId: string } }>('/v1/admin/jobs/:jobId/wipe', async (req, reply) => {
    if (!deps.objects) return reply.code(503).send({ error: 'STORAGE_NOT_CONFIGURED' });
    const sess = (req as { adminSession?: { shopId: string; adminUserId: string } }).adminSession!;
    const wiped = await deps.jobs!.wipeJob(sess.shopId, req.params.jobId, sess.adminUserId);
    if (!wiped) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    await deps.objects.deleteKeys(wiped.deletedKeys);
    return { ok: true, wipedAt: wiped.job.wipedAt, deletedObjectCount: wiped.deletedKeys.length };
  });

  // Public listener MUST never expose /v1/internal/*
  app.all('/v1/internal/*', async (_req, reply) => reply.code(404).send({ error: 'NOT_FOUND' }));

  return app;
}

export async function buildInternalApp(cfg: AppConfig, deps: AppDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  applySecurityHeaders(app, false);

  app.addHook('preHandler', async (req, reply) => {
    if (req.headers.origin) {
      return reply.code(403).send({ error: 'BROWSER_ORIGIN_FORBIDDEN' });
    }
    const ts = req.headers['x-internal-ts'] as string | undefined;
    const sig = req.headers['x-internal-sig'] as string | undefined;
    const rawBody = req.body ? JSON.stringify(req.body) : '';
    if (!verifyInternalHmac(cfg.INTERNAL_HMAC_SECRET, ts, sig, rawBody)) {
      return reply.code(401).send({ error: 'INVALID_INTERNAL_SIGNATURE' });
    }
  });

  // AI worker may ONLY insert pending proposals, and only after atomic budget reservation.
  app.post('/v1/internal/ai/proposals', async (req, reply) => {
    if (!deps.jobs) return reply.code(503).send({ error: 'STORE_UNAVAILABLE' });
    const parsed = CreateAiProposalSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_PROPOSAL' });
    if (parsed.data.estimatedCostUsd > 0) {
      const budget = await deps.jobs.reserveAiBudget(parsed.data.shopId, parsed.data.estimatedCostUsd);
      if (!budget.allowed) {
        const code = budget.reason === 'DAILY_BUDGET_EXCEEDED' ? 429 : 409;
        return reply.code(code).send({ error: budget.reason, spentUsd: budget.spentUsd, budgetUsd: budget.budgetUsd });
      }
    } else {
      const settings = await deps.jobs.getAiSettings(parsed.data.shopId);
      if (settings.paused) return reply.code(409).send({ error: 'AI_PAUSED_BY_KILL_SWITCH' });
      if (settings.mode === 'OFF') return reply.code(403).send({ error: 'AI_MODE_OFF' });
    }
    const proposal = await deps.jobs.createProposal(parsed.data);
    return reply.code(201).send(proposal);
  });

  app.post('/v1/internal/ai/apply', async (req, reply) => {
    if (!deps.jobs) {
      const body = req.body as { proposalStatus?: string; approvedBy?: string; paused?: boolean } | undefined;
      if (body?.paused) return reply.code(409).send({ error: 'AI_PAUSED_BY_KILL_SWITCH' });
      if (!body?.approvedBy || (body.proposalStatus !== 'approved' && body.proposalStatus !== 'edited')) {
        return reply.code(403).send({ error: 'HUMAN_APPROVAL_REQUIRED' });
      }
      return reply.code(503).send({ error: 'DB_VERIFICATION_REQUIRED_P2' });
    }
    const parsed = ApplyAiProposalSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_APPLY_REQUEST' });
    const res = await deps.jobs.verifyAndMarkProposalApplied(parsed.data.proposalId, parsed.data.diffSha256);
    if (!res.ok) return reply.code(res.statusCode).send({ error: res.error });
    return { ok: true, proposal: res.proposal };
  });

  return app;
}
