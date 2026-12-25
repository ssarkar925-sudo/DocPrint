import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';
import {
  canTransitionJob,
  isValidUpiVpa,
  type JobKind,
  type JobStatus,
  type PresignUploadRequest,
} from '@docprint/shared-public';
import type { AdminRole, AiMode, AiProposalCategory, PaymentSplit } from '@docprint/shared-admin';
import type { AppConfig } from './config.js';
import { generateJobToken, generateSessionToken, sha256Hex, verifyJobToken } from './auth.js';

export interface ObjectStore {
  putObject(key: string, body: Buffer, contentType: string): Promise<void>;
  getObject(key: string): Promise<Buffer | null>;
  deleteKeys(keys: string[]): Promise<void>;
  presignExactPut(key: string, req: PresignUploadRequest): Promise<{ uploadUrl: string; expiresInSec: number }>;
}

export class R2ObjectStore implements ObjectStore {
  constructor(private readonly client: S3Client, private readonly cfg: AppConfig) {}

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.cfg.R2_BUCKET, Key: key, Body: body, ContentType: contentType }),
    );
  }

  async getObject(key: string): Promise<Buffer | null> {
    try {
      const res = await this.client.send(new GetObjectCommand({ Bucket: this.cfg.R2_BUCKET, Key: key }));
      if (!res.Body) return null;
      return Buffer.from(await res.Body.transformToByteArray());
    } catch {
      return null;
    }
  }

  async deleteKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.client.send(
      new DeleteObjectsCommand({
        Bucket: this.cfg.R2_BUCKET,
        Delete: { Objects: keys.map((Key) => ({ Key })) },
      }),
    );
  }

  async presignExactPut(key: string, req: PresignUploadRequest): Promise<{ uploadUrl: string; expiresInSec: number }> {
    if (req.exactByteLength <= 0 || req.exactByteLength > this.cfg.R2_MAX_UPLOAD_BYTES) {
      throw new Error(`UPLOAD_SIZE_OUT_OF_BOUNDS:${this.cfg.R2_MAX_UPLOAD_BYTES}`);
    }
    const expiresInSec = 300;
    const cmd = new PutObjectCommand({
      Bucket: this.cfg.R2_BUCKET,
      Key: key,
      ContentType: req.contentType,
      ContentLength: req.exactByteLength,
    });
    const uploadUrl = await getSignedUrl(this.client, cmd, { expiresIn: expiresInSec });
    return { uploadUrl, expiresInSec };
  }
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  async putObject(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body: Buffer.from(body), contentType });
  }

  async getObject(key: string): Promise<Buffer | null> {
    return this.objects.get(key)?.body ?? null;
  }

  async deleteKeys(keys: string[]): Promise<void> {
    for (const k of keys) this.objects.delete(k);
  }

  async presignExactPut(key: string, req: PresignUploadRequest): Promise<{ uploadUrl: string; expiresInSec: number }> {
    if (req.exactByteLength <= 0) throw new Error('INVALID_UPLOAD_SIZE');
    return { uploadUrl: `memory://put/${key}?bytes=${req.exactByteLength}`, expiresInSec: 300 };
  }
}

export interface JobItemRecord {
  id: string;
  jobId: string;
  shopId: string;
  kind: JobKind;
  storageOrigKey: string | null;
  recipeJson: Record<string, unknown>;
}

export interface ArtifactRecord {
  id: string;
  jobId: string;
  itemId: string;
  shopId: string;
  variant: 'preview' | 'derived' | 'master' | 'export_pdf';
  storageKey: string;
  mimeType: string;
  widthPx: number;
  heightPx: number;
  byteSize: number;
  sha256: string;
  deletedAt: string | null;
}

export interface ExportGrantRecord {
  id: string;
  shopId: string;
  jobId: string;
  artifactId: string;
  mode: 'print_only' | 'download_once';
  tokenHash: string | null;
  grantedBy: string;
  expiresAt: string;
  consumeCount: number;
  consumedAt: string | null;
  revokedAt: string | null;
}

export interface JobRecord {
  id: string;
  shopId: string;
  shopName: string;
  queueCode: string;
  jobTokenHash: string;
  status: JobStatus;
  kind: JobKind;
  consentNoticeVersion: string;
  paymentStatus: 'unpaid' | 'pending_upi' | 'partial' | 'paid';
  paymentSplits: PaymentSplit[];
  estimatedTotalInr: number;
  expiresAt: string;
  wipedAt: string | null;
  createdAt: string;
}

export interface AuditLogEntry {
  id: number;
  shopId: string;
  jobId?: string;
  grantId?: string;
  actorType: 'ai_worker' | 'owner' | 'operator' | 'system' | 'customer';
  actorId?: string;
  action: string;
  payloadSha256: string;
  createdAt: string;
}

export interface AiSettingsRecord {
  shopId: string;
  mode: AiMode;
  paused: boolean;
  dailyBudgetUsd: number;
  dailySpentUsd: number;
  budgetResetDate: string;
}

export interface AiProposalRecord {
  id: string;
  shopId: string;
  jobId: string;
  itemId: string | null;
  category: AiProposalCategory;
  summary: string;
  diffJson: Record<string, unknown>;
  finalDiffJson: Record<string, unknown> | null;
  diffSha256: string;
  activeDiffSha256: string;
  providerModel: string | null;
  confidence: number;
  estimatedCostUsd: number;
  status: 'pending' | 'approved' | 'edited' | 'rejected' | 'expired' | 'applied' | 'cancelled';
  approvedBy: string | null;
  decidedAt: string | null;
  appliedAt: string | null;
  rejectionReason: string | null;
  expiresAt: string;
  createdAt: string;
}

export interface BudgetReservationResult {
  allowed: boolean;
  reason?: 'AI_PAUSED_BY_KILL_SWITCH' | 'AI_MODE_OFF' | 'DAILY_BUDGET_EXCEEDED';
  spentUsd: number;
  budgetUsd: number;
  alertLevel: 'none' | '80pct' | '100pct';
}

export interface ApplyGateResult {
  ok: boolean;
  statusCode: 200 | 403 | 404 | 409;
  error?: string;
  proposal?: AiProposalRecord;
}

function canonicalSha256(value: Record<string, unknown>): string {
  const sorted = Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = value[k];
      return acc;
    }, {});
  return sha256Hex(JSON.stringify(sorted));
}

function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

export interface OpsDailySummary {
  statDate: string;
  totalJobs: number;
  wipedJobs: number;
  pendingAiProposals: number;
  totalRevenueInr: number;
  revenueByMethod: Record<string, number>;
  jobsByKind: Record<string, number>;
  hourlyHistogram: Record<string, number>;
}

export interface ShopUpiSettings {
  upiId: string | null;
  merchantCode: string | null;
}

export interface AdminUserRecord {
  id: string;
  shopId: string;
  email: string;
  passwordHash: string;
  role: AdminRole;
  active: boolean;
}

export interface AdminSessionRecord {
  adminUserId: string;
  shopId: string;
  role: AdminRole;
  expiresAtMs: number;
}

export interface JobStore {
  findAdminUserByEmail(shopSlug: string, email: string): Promise<AdminUserRecord | null>;
  createAdminSession(user: AdminUserRecord): Promise<{ token: string; session: AdminSessionRecord }>;
  revokeAdminSession(tokenPlaintext: string): Promise<void>;
  resolveAdminSession(tokenPlaintext: string): Promise<AdminSessionRecord | null>;
  createJob(input: {
    shopSlug: string;
    kind: JobKind;
    consentNoticeVersion: string;
  }): Promise<{ job: JobRecord; jobToken: string }>;
  getJobAuthorized(jobId: string, jobToken: string): Promise<JobRecord | null>;
  getJobById(shopId: string, jobId: string): Promise<JobRecord | null>;
  listShopJobs(shopId: string): Promise<JobRecord[]>;
  transitionJob(jobId: string, next: JobStatus): Promise<JobRecord>;
  setJobEstimate(jobId: string, totalInr: number): Promise<void>;
  createItemWithOriginal(input: {
    jobId: string;
    shopId: string;
    kind: JobKind;
    storageOrigKey: string;
  }): Promise<JobItemRecord>;
  getItem(jobId: string, itemId: string): Promise<JobItemRecord | null>;
  registerArtifact(input: Omit<ArtifactRecord, 'id' | 'deletedAt'>): Promise<ArtifactRecord>;
  getArtifactById(artifactId: string): Promise<ArtifactRecord | null>;
  getLatestArtifact(jobId: string, variant: ArtifactRecord['variant']): Promise<ArtifactRecord | null>;
  issueExportGrant(input: {
    shopId: string;
    jobId: string;
    artifactId: string;
    mode: 'print_only' | 'download_once';
    grantedBy: string;
    ttlSeconds?: number;
  }): Promise<{ grant: ExportGrantRecord; downloadToken?: string }>;
  redeemDownloadOnce(downloadToken: string, nowMs?: number): Promise<ExportGrantRecord | null>;
  recordPaymentSplits(shopId: string, jobId: string, splits: PaymentSplit[]): Promise<JobRecord | null>;
  wipeJob(shopId: string, jobId: string, actorId: string): Promise<{ deletedKeys: string[]; job: JobRecord } | null>;
  appendAudit(entry: Omit<AuditLogEntry, 'id' | 'createdAt'>): Promise<AuditLogEntry>;
  listAuditLogs(shopId: string): Promise<readonly AuditLogEntry[]>;
  getAiSettings(shopId: string): Promise<AiSettingsRecord>;
  updateAiSettings(
    shopId: string,
    patch: { mode?: AiMode; paused?: boolean; dailyBudgetUsd?: number },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; settings: AiSettingsRecord } | { ok: false; error: 'OWNER_REQUIRED' }>;
  reserveAiBudget(shopId: string, estimatedCostUsd: number, today?: string): Promise<BudgetReservationResult>;
  createProposal(input: {
    shopId: string;
    jobId: string;
    itemId?: string;
    category: AiProposalCategory;
    summary: string;
    diffJson: Record<string, unknown>;
    confidence: number;
    estimatedCostUsd: number;
    providerModel?: string;
    ttlSeconds?: number;
  }): Promise<AiProposalRecord>;
  listProposals(shopId: string, status?: AiProposalRecord['status']): Promise<AiProposalRecord[]>;
  decideProposal(
    shopId: string,
    proposalId: string,
    actorId: string,
    decision: {
      decision: 'approved' | 'edited' | 'rejected';
      diffSha256: string;
      editedDiffJson?: Record<string, unknown>;
      rejectionReason?: string;
    },
  ): Promise<{ ok: true; proposal: AiProposalRecord } | { ok: false; error: string; statusCode: 404 | 409 }>;
  verifyAndMarkProposalApplied(proposalId: string, diffSha256: string, nowMs?: number): Promise<ApplyGateResult>;
  getOpsSummary(shopId: string): Promise<OpsDailySummary>;
  getUpiSettings(shopId: string): Promise<ShopUpiSettings>;
  updateUpiSettings(
    shopId: string,
    patch: { upiId: string; merchantCode?: string | null },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; upi: ShopUpiSettings } | { ok: false; error: 'OWNER_REQUIRED' | 'INVALID_UPI_VPA' }>;
  readonly auditLogs: readonly AuditLogEntry[];
}

// Reference store enforcing every P0/P1 invariant (immutability, RLS shopId scoping,
// atomic single-use grant consume, append-only audit log). Postgres adapter plugs in via same interface.
export class MemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly items = new Map<string, JobItemRecord>();
  private readonly artifacts = new Map<string, ArtifactRecord>();
  private readonly grants = new Map<string, ExportGrantRecord>();
  private readonly adminSessions = new Map<string, AdminSessionRecord>();
  private readonly adminUsers = new Map<string, AdminUserRecord>();
  private readonly aiSettings = new Map<string, AiSettingsRecord>();
  private readonly proposals = new Map<string, AiProposalRecord>();
  private readonly upiSettings = new Map<string, ShopUpiSettings>();
  private readonly _auditLogs: AuditLogEntry[] = [];
  private seq = 1;
  private auditSeq = 1;

  get auditLogs(): readonly AuditLogEntry[] {
    return this._auditLogs;
  }

  seedAdminUser(user: AdminUserRecord): void {
    this.adminUsers.set(`${user.shopId}:${user.email.toLowerCase()}`, user);
  }

  seedAdminSession(tokenPlaintext: string, session: AdminSessionRecord): void {
    this.adminSessions.set(sha256Hex(tokenPlaintext), session);
  }

  async findAdminUserByEmail(shopSlug: string, email: string): Promise<AdminUserRecord | null> {
    const user = this.adminUsers.get(`shop:${shopSlug}:${email.toLowerCase()}`);
    return user && user.active ? user : null;
  }

  async createAdminSession(user: AdminUserRecord): Promise<{ token: string; session: AdminSessionRecord }> {
    const { plaintext, hash } = generateSessionToken();
    const session: AdminSessionRecord = {
      adminUserId: user.id,
      shopId: user.shopId,
      role: user.role,
      expiresAtMs: Date.now() + 8 * 3600_000,
    };
    this.adminSessions.set(hash, session);
    return { token: plaintext, session };
  }

  async revokeAdminSession(tokenPlaintext: string): Promise<void> {
    this.adminSessions.delete(sha256Hex(tokenPlaintext));
  }

  async resolveAdminSession(tokenPlaintext: string): Promise<AdminSessionRecord | null> {
    const sess = this.adminSessions.get(sha256Hex(tokenPlaintext));
    if (!sess || sess.expiresAtMs < Date.now()) return null;
    return sess;
  }

  async createJob(input: {
    shopSlug: string;
    kind: JobKind;
    consentNoticeVersion: string;
  }): Promise<{ job: JobRecord; jobToken: string }> {
    const { plaintext, hash } = generateJobToken();
    const num = String(this.seq++).padStart(3, '0');
    const now = new Date();
    const job: JobRecord = {
      id: randomUUID(),
      shopId: `shop:${input.shopSlug}`,
      shopName: input.shopSlug,
      queueCode: `#${num}`,
      jobTokenHash: hash,
      status: 'draft',
      kind: input.kind,
      consentNoticeVersion: input.consentNoticeVersion,
      paymentStatus: 'unpaid',
      paymentSplits: [],
      estimatedTotalInr: 0,
      expiresAt: new Date(now.getTime() + 24 * 3600_000).toISOString(),
      wipedAt: null,
      createdAt: now.toISOString(),
    };
    this.jobs.set(job.id, job);
    return { job, jobToken: plaintext };
  }

  async getJobAuthorized(jobId: string, jobToken: string): Promise<JobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.wipedAt) return null;
    if (new Date(job.expiresAt).getTime() < Date.now()) return null;
    if (!verifyJobToken(jobToken, job.jobTokenHash)) return null;
    return job;
  }

  async getJobById(shopId: string, jobId: string): Promise<JobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.shopId !== shopId) return null;
    return job;
  }

  async listShopJobs(shopId: string): Promise<JobRecord[]> {
    return [...this.jobs.values()]
      .filter((j) => j.shopId === shopId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async transitionJob(jobId: string, next: JobStatus): Promise<JobRecord> {
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('JOB_NOT_FOUND');
    if (job.status !== next && !canTransitionJob(job.status, next)) {
      throw new Error(`INVALID_TRANSITION:${job.status}->${next}`);
    }
    job.status = next;
    return job;
  }

  async setJobEstimate(jobId: string, totalInr: number): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job) job.estimatedTotalInr = totalInr;
  }

  async createItemWithOriginal(input: {
    jobId: string;
    shopId: string;
    kind: JobKind;
    storageOrigKey: string;
  }): Promise<JobItemRecord> {
    const item: JobItemRecord = {
      id: randomUUID(),
      jobId: input.jobId,
      shopId: input.shopId,
      kind: input.kind,
      storageOrigKey: input.storageOrigKey,
      recipeJson: {},
    };
    this.items.set(item.id, item);
    return item;
  }

  async getItem(jobId: string, itemId: string): Promise<JobItemRecord | null> {
    const item = this.items.get(itemId);
    if (!item || item.jobId !== jobId) return null;
    return item;
  }

  async registerArtifact(input: Omit<ArtifactRecord, 'id' | 'deletedAt'>): Promise<ArtifactRecord> {
    const rec: ArtifactRecord = { ...input, id: randomUUID(), deletedAt: null };
    this.artifacts.set(rec.id, rec);
    return rec;
  }

  async getArtifactById(artifactId: string): Promise<ArtifactRecord | null> {
    const art = this.artifacts.get(artifactId);
    if (!art || art.deletedAt) return null;
    return art;
  }

  async getLatestArtifact(jobId: string, variant: ArtifactRecord['variant']): Promise<ArtifactRecord | null> {
    const list = [...this.artifacts.values()].filter(
      (a) => a.jobId === jobId && a.variant === variant && !a.deletedAt,
    );
    return list.at(-1) ?? null;
  }

  async issueExportGrant(input: {
    shopId: string;
    jobId: string;
    artifactId: string;
    mode: 'print_only' | 'download_once';
    grantedBy: string;
    ttlSeconds?: number;
  }): Promise<{ grant: ExportGrantRecord; downloadToken?: string }> {
    const job = this.jobs.get(input.jobId);
    const art = this.artifacts.get(input.artifactId);
    if (!job || !art || job.shopId !== input.shopId || art.jobId !== input.jobId) {
      throw new Error('GRANT_TARGET_NOT_FOUND');
    }
    const ttl = input.ttlSeconds ?? (input.mode === 'download_once' ? 300 : 900);
    const token = input.mode === 'download_once' ? generateJobToken() : null;
    const grant: ExportGrantRecord = {
      id: randomUUID(),
      shopId: input.shopId,
      jobId: input.jobId,
      artifactId: input.artifactId,
      mode: input.mode,
      tokenHash: token ? token.hash : null,
      grantedBy: input.grantedBy,
      expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
      consumeCount: 0,
      consumedAt: null,
      revokedAt: null,
    };
    this.grants.set(grant.id, grant);
    await this.appendAudit({
      shopId: input.shopId,
      jobId: input.jobId,
      grantId: grant.id,
      actorType: 'operator',
      actorId: input.grantedBy,
      action: input.mode === 'download_once' ? 'download_approved' : 'print_sent',
      payloadSha256: art.sha256,
    });
    return token ? { grant, downloadToken: token.plaintext } : { grant };
  }

  // Atomic single-use consume (mirrors Postgres UPDATE ... WHERE consumed_at IS NULL RETURNING *)
  async redeemDownloadOnce(downloadToken: string, nowMs = Date.now()): Promise<ExportGrantRecord | null> {
    const hash = sha256Hex(downloadToken);
    for (const grant of this.grants.values()) {
      if (grant.mode !== 'download_once' || !grant.tokenHash) continue;
      if (!verifyJobToken(downloadToken, grant.tokenHash)) continue;
      if (grant.revokedAt || grant.consumedAt || new Date(grant.expiresAt).getTime() <= nowMs) {
        return null;
      }
      // Check prevents duplicate consume in same event loop tick
      grant.consumedAt = new Date(nowMs).toISOString();
      grant.consumeCount += 1;
      await this.appendAudit({
        shopId: grant.shopId,
        jobId: grant.jobId,
        grantId: grant.id,
        actorType: 'customer',
        action: 'download_consumed',
        payloadSha256: hash,
      });
      return grant;
    }
    return null;
  }

  async recordPaymentSplits(shopId: string, jobId: string, splits: PaymentSplit[]): Promise<JobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.shopId !== shopId) return null;
    job.paymentSplits = splits;
    const paid = splits.reduce((sum, s) => sum + s.amountInr, 0);
    job.paymentStatus =
      paid <= 0 ? 'unpaid' : paid + 0.01 >= job.estimatedTotalInr ? 'paid' : 'partial';
    return job;
  }

  async wipeJob(shopId: string, jobId: string, actorId: string): Promise<{ deletedKeys: string[]; job: JobRecord } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.shopId !== shopId) return null;
    const deletedKeys: string[] = [];
    for (const item of this.items.values()) {
      if (item.jobId === jobId && item.storageOrigKey) {
        deletedKeys.push(item.storageOrigKey);
        item.storageOrigKey = null; // Mirrors immutable-except-NULL wipe trigger
      }
    }
    for (const art of this.artifacts.values()) {
      if (art.jobId === jobId && !art.deletedAt) {
        deletedKeys.push(art.storageKey);
        art.deletedAt = new Date().toISOString();
      }
    }
    for (const g of this.grants.values()) {
      if (g.jobId === jobId && !g.revokedAt) g.revokedAt = new Date().toISOString();
    }
    job.wipedAt = new Date().toISOString();
    job.status = 'wiped';
    job.jobTokenHash = '0'.repeat(64); // Immediately revoke customer token
    await this.appendAudit({
      shopId,
      jobId,
      actorType: 'operator',
      actorId,
      action: 'job_wiped',
      payloadSha256: sha256Hex(deletedKeys.join('|')),
    });
    return { deletedKeys, job };
  }

  async appendAudit(entry: Omit<AuditLogEntry, 'id' | 'createdAt'>): Promise<AuditLogEntry> {
    const frozen = Object.freeze({
      ...entry,
      id: this.auditSeq++,
      createdAt: new Date().toISOString(),
    });
    this._auditLogs.push(frozen);
    return frozen;
  }

  async listAuditLogs(shopId: string): Promise<readonly AuditLogEntry[]> {
    return this._auditLogs.filter((a) => a.shopId === shopId).slice(-200).reverse();
  }

  private ensureAiSettings(shopId: string, today = todayIsoDate()): AiSettingsRecord {
    let s = this.aiSettings.get(shopId);
    if (!s) {
      s = {
        shopId,
        mode: 'SUGGEST_ONLY',
        paused: false,
        dailyBudgetUsd: 0.5,
        dailySpentUsd: 0,
        budgetResetDate: today,
      };
      this.aiSettings.set(shopId, s);
    }
    if (s.budgetResetDate !== today) {
      s.dailySpentUsd = 0;
      s.budgetResetDate = today;
    }
    return s;
  }

  async getAiSettings(shopId: string): Promise<AiSettingsRecord> {
    return { ...this.ensureAiSettings(shopId) };
  }

  async updateAiSettings(
    shopId: string,
    patch: { mode?: AiMode; paused?: boolean; dailyBudgetUsd?: number },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; settings: AiSettingsRecord } | { ok: false; error: 'OWNER_REQUIRED' }> {
    const needsOwner =
      patch.mode !== undefined || patch.dailyBudgetUsd !== undefined || patch.paused === false;
    if (needsOwner && actorRole !== 'owner') {
      return { ok: false, error: 'OWNER_REQUIRED' };
    }
    const s = this.ensureAiSettings(shopId);
    if (patch.mode !== undefined) s.mode = patch.mode;
    if (patch.dailyBudgetUsd !== undefined) s.dailyBudgetUsd = patch.dailyBudgetUsd;
    if (patch.paused !== undefined && patch.paused !== s.paused) {
      s.paused = patch.paused;
      await this.appendAudit({
        shopId,
        actorType: actorRole,
        actorId,
        action: patch.paused ? 'paused' : 'resumed',
        payloadSha256: sha256Hex(`${shopId}:${patch.paused}`),
      });
    }
    return { ok: true, settings: { ...s } };
  }

  async reserveAiBudget(shopId: string, estimatedCostUsd: number, today = todayIsoDate()): Promise<BudgetReservationResult> {
    const s = this.ensureAiSettings(shopId, today);
    if (s.paused) {
      return { allowed: false, reason: 'AI_PAUSED_BY_KILL_SWITCH', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: 'none' };
    }
    if (s.mode === 'OFF') {
      return { allowed: false, reason: 'AI_MODE_OFF', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: 'none' };
    }
    const next = Math.round((s.dailySpentUsd + estimatedCostUsd) * 100000) / 100000;
    if (next > s.dailyBudgetUsd) {
      await this.appendAudit({
        shopId,
        actorType: 'system',
        action: 'budget_blocked',
        payloadSha256: sha256Hex(`${shopId}:${next}:${s.dailyBudgetUsd}`),
      });
      return { allowed: false, reason: 'DAILY_BUDGET_EXCEEDED', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: '100pct' };
    }
    s.dailySpentUsd = next;
    const ratio = s.dailyBudgetUsd > 0 ? s.dailySpentUsd / s.dailyBudgetUsd : 1;
    const alertLevel = ratio >= 1 ? '100pct' : ratio >= 0.8 ? '80pct' : 'none';
    return { allowed: true, spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel };
  }

  async createProposal(input: {
    shopId: string;
    jobId: string;
    itemId?: string;
    category: AiProposalCategory;
    summary: string;
    diffJson: Record<string, unknown>;
    confidence: number;
    estimatedCostUsd: number;
    providerModel?: string;
    ttlSeconds?: number;
  }): Promise<AiProposalRecord> {
    const diffSha = canonicalSha256(input.diffJson);
    const now = new Date();
    const rec: AiProposalRecord = {
      id: randomUUID(),
      shopId: input.shopId,
      jobId: input.jobId,
      itemId: input.itemId ?? null,
      category: input.category,
      summary: input.summary,
      diffJson: input.diffJson,
      finalDiffJson: null,
      diffSha256: diffSha,
      activeDiffSha256: diffSha,
      providerModel: input.providerModel ?? null,
      confidence: input.confidence,
      estimatedCostUsd: input.estimatedCostUsd,
      status: 'pending',
      approvedBy: null,
      decidedAt: null,
      appliedAt: null,
      rejectionReason: null,
      expiresAt: new Date(now.getTime() + (input.ttlSeconds ?? 3600) * 1000).toISOString(),
      createdAt: now.toISOString(),
    };
    this.proposals.set(rec.id, rec);
    await this.appendAudit({
      shopId: input.shopId,
      jobId: input.jobId,
      actorType: input.estimatedCostUsd > 0 ? 'ai_worker' : 'system',
      action: 'proposed',
      payloadSha256: diffSha,
    });
    return rec;
  }

  async listProposals(shopId: string, status?: AiProposalRecord['status']): Promise<AiProposalRecord[]> {
    return [...this.proposals.values()]
      .filter((p) => p.shopId === shopId && (!status || p.status === status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async decideProposal(
    shopId: string,
    proposalId: string,
    actorId: string,
    decision: {
      decision: 'approved' | 'edited' | 'rejected';
      diffSha256: string;
      editedDiffJson?: Record<string, unknown>;
      rejectionReason?: string;
    },
  ): Promise<{ ok: true; proposal: AiProposalRecord } | { ok: false; error: string; statusCode: 404 | 409 }> {
    const p = this.proposals.get(proposalId);
    if (!p || p.shopId !== shopId) return { ok: false, error: 'PROPOSAL_NOT_FOUND', statusCode: 404 };
    if (p.status !== 'pending') return { ok: false, error: 'PROPOSAL_ALREADY_DECIDED', statusCode: 409 };
    if (p.diffSha256 !== decision.diffSha256) return { ok: false, error: 'DIFF_HASH_MISMATCH', statusCode: 409 };

    p.status = decision.decision;
    p.approvedBy = actorId;
    p.decidedAt = new Date().toISOString();
    if (decision.decision === 'edited' && decision.editedDiffJson) {
      p.finalDiffJson = decision.editedDiffJson;
      p.activeDiffSha256 = canonicalSha256(decision.editedDiffJson);
    }
    if (decision.decision === 'rejected' && decision.rejectionReason) {
      p.rejectionReason = decision.rejectionReason;
    }
    await this.appendAudit({
      shopId,
      jobId: p.jobId,
      actorType: 'operator',
      actorId,
      action: decision.decision,
      payloadSha256: p.activeDiffSha256,
    });
    return { ok: true, proposal: { ...p } };
  }

  async verifyAndMarkProposalApplied(proposalId: string, diffSha256: string, nowMs = Date.now()): Promise<ApplyGateResult> {
    const p = this.proposals.get(proposalId);
    if (!p) return { ok: false, statusCode: 404, error: 'PROPOSAL_NOT_FOUND' };

    const refuse = async (statusCode: 403 | 409, error: string): Promise<ApplyGateResult> => {
      await this.appendAudit({
        shopId: p.shopId,
        jobId: p.jobId,
        actorType: 'ai_worker',
        action: 'refused',
        payloadSha256: diffSha256,
      });
      return { ok: false, statusCode, error };
    };

    const s = this.ensureAiSettings(p.shopId);
    if (s.paused) return refuse(409, 'AI_PAUSED_BY_KILL_SWITCH');
    if (s.mode === 'OFF') return refuse(403, 'AI_MODE_OFF');
    if (p.status !== 'approved' && p.status !== 'edited') return refuse(403, 'HUMAN_APPROVAL_REQUIRED');
    if (!p.approvedBy || !p.decidedAt) return refuse(403, 'HUMAN_APPROVAL_REQUIRED');
    if (new Date(p.expiresAt).getTime() <= nowMs) return refuse(409, 'PROPOSAL_EXPIRED');
    if (p.activeDiffSha256 !== diffSha256) return refuse(409, 'DIFF_HASH_MISMATCH');

    p.status = 'applied';
    p.appliedAt = new Date(nowMs).toISOString();
    await this.appendAudit({
      shopId: p.shopId,
      jobId: p.jobId,
      actorType: 'ai_worker',
      action: 'applied',
      payloadSha256: diffSha256,
    });
    return { ok: true, statusCode: 200, proposal: { ...p } };
  }

  // Zero-PII daily rollup: counters/histograms ONLY (no names, phones, notes, or hashes).
  async getOpsSummary(shopId: string): Promise<OpsDailySummary> {
    const shopJobs = [...this.jobs.values()].filter((j) => j.shopId === shopId);
    const pendingAiProposals = [...this.proposals.values()].filter(
      (p) => p.shopId === shopId && p.status === 'pending',
    ).length;
    const revenueByMethod: Record<string, number> = {};
    const jobsByKind: Record<string, number> = {};
    const hourlyHistogram: Record<string, number> = {};
    let totalRevenueInr = 0;
    let wipedJobs = 0;

    for (const j of shopJobs) {
      if (j.wipedAt) wipedJobs++;
      jobsByKind[j.kind] = (jobsByKind[j.kind] ?? 0) + 1;
      const hour = String(new Date(j.createdAt).getUTCHours()).padStart(2, '0');
      hourlyHistogram[hour] = (hourlyHistogram[hour] ?? 0) + 1;
      for (const s of j.paymentSplits) {
        totalRevenueInr += s.amountInr;
        revenueByMethod[s.method] = Math.round(((revenueByMethod[s.method] ?? 0) + s.amountInr) * 100) / 100;
      }
    }

    return {
      statDate: todayIsoDate(),
      totalJobs: shopJobs.length,
      wipedJobs,
      pendingAiProposals,
      totalRevenueInr: Math.round(totalRevenueInr * 100) / 100,
      revenueByMethod,
      jobsByKind,
      hourlyHistogram,
    };
  }

  async getUpiSettings(shopId: string): Promise<ShopUpiSettings> {
    return { ...(this.upiSettings.get(shopId) ?? { upiId: null, merchantCode: null }) };
  }

  // Restrict VPA edits strictly to owner role + immutable audit trail (blocks operator VPA-swap theft).
  async updateUpiSettings(
    shopId: string,
    patch: { upiId: string; merchantCode?: string | null },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; upi: ShopUpiSettings } | { ok: false; error: 'OWNER_REQUIRED' | 'INVALID_UPI_VPA' }> {
    if (actorRole !== 'owner') return { ok: false, error: 'OWNER_REQUIRED' };
    const cleanVpa = patch.upiId.trim();
    if (!isValidUpiVpa(cleanVpa)) return { ok: false, error: 'INVALID_UPI_VPA' };
    const next: ShopUpiSettings = {
      upiId: cleanVpa,
      merchantCode: patch.merchantCode?.trim() || null,
    };
    this.upiSettings.set(shopId, next);
    await this.appendAudit({
      shopId,
      actorType: 'owner',
      actorId,
      action: 'upi_id_changed',
      payloadSha256: sha256Hex(`${shopId}:${cleanVpa}:${next.merchantCode ?? ''}`),
    });
    return { ok: true, upi: { ...next } };
  }
}
