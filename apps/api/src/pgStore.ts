import type pg from 'pg';
import { canTransitionJob, isValidUpiVpa, type JobKind, type JobStatus } from '@docprint/shared-public';
import type { AdminRole, AiMode, AiProposalCategory, PaymentSplit } from '@docprint/shared-admin';
import { generateJobToken, generateSessionToken, sha256Hex } from './auth.js';
import { withTenantTx } from './pg.js';
import type {
  AdminSessionRecord,
  AdminUserRecord,
  AiProposalRecord,
  AiSettingsRecord,
  ApplyGateResult,
  ArtifactRecord,
  AuditLogEntry,
  BudgetReservationResult,
  ExportGrantRecord,
  JobItemRecord,
  JobRecord,
  JobStore,
  OpsDailySummary,
  ShopUpiSettings,
} from './store.js';

function canonicalSha256(value: Record<string, unknown>): string {
  const sorted = Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = value[k];
      return acc;
    }, {});
  return sha256Hex(JSON.stringify(sorted));
}

// Production PostgreSQL 16 RLS JobStore implementing the full JobStore contract.
// All tenant-scoped queries run inside withTenantTx (SET LOCAL app.shop_id) for FORCE RLS.
export class PostgresJobStore implements JobStore {
  readonly auditLogs: readonly AuditLogEntry[] = [];

  constructor(private readonly pool: pg.Pool) {}

  async findAdminUserByEmail(shopSlug: string, email: string): Promise<AdminUserRecord | null> {
    const shop = await this.pool.query<{ id: string }>('SELECT id FROM shops WHERE slug = $1', [shopSlug]);
    const shopId = shop.rows[0]?.id;
    if (!shopId) return null;
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        shop_id: string;
        email: string;
        password_hash: string;
        role: AdminRole;
        active: boolean;
      }>(
        'SELECT id, shop_id, email, password_hash, role, active FROM admin_users WHERE shop_id = $1 AND lower(email) = lower($2) LIMIT 1',
        [shopId, email],
      );
      const r = rows[0];
      if (!r || !r.active) return null;
      return {
        id: r.id,
        shopId: r.shop_id,
        email: r.email,
        passwordHash: r.password_hash,
        role: r.role,
        active: r.active,
      };
    });
  }

  async createAdminSession(user: AdminUserRecord): Promise<{ token: string; session: AdminSessionRecord }> {
    const { plaintext, hash } = generateSessionToken();
    const now = Date.now();
    const idleMs = 30 * 60_000;
    const ttlMs = 8 * 3600_000;
    await withTenantTx(this.pool, user.shopId, async (client) => {
      await client.query(
        `INSERT INTO admin_sessions (shop_id, admin_user_id, token_hash, mfa_verified, idle_expires_at, expires_at)
         VALUES ($1, $2, $3, false, $4, $5)`,
        [user.shopId, user.id, hash, new Date(now + idleMs).toISOString(), new Date(now + ttlMs).toISOString()],
      );
    });
    return {
      token: plaintext,
      session: { adminUserId: user.id, shopId: user.shopId, role: user.role, expiresAtMs: now + ttlMs },
    };
  }

  async revokeAdminSession(tokenPlaintext: string): Promise<void> {
    await this.pool.query('UPDATE admin_sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [
      sha256Hex(tokenPlaintext),
    ]);
  }

  async resolveAdminSession(tokenPlaintext: string): Promise<AdminSessionRecord | null> {
    const { rows } = await this.pool.query<{
      admin_user_id: string;
      shop_id: string;
      role: AdminRole;
      expires_at: string;
    }>(
      `SELECT s.admin_user_id, s.shop_id, u.role, s.expires_at
       FROM admin_sessions s
       JOIN admin_users u ON u.id = s.admin_user_id
       WHERE s.token_hash = $1
         AND s.revoked_at IS NULL
         AND s.expires_at > now()
         AND s.idle_expires_at > now()
         AND u.active = true
       LIMIT 1`,
      [sha256Hex(tokenPlaintext)],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      adminUserId: r.admin_user_id,
      shopId: r.shop_id,
      role: r.role,
      expiresAtMs: new Date(r.expires_at).getTime(),
    };
  }

  async createJob(input: {
    shopSlug: string;
    kind: JobKind;
    consentNoticeVersion: string;
  }): Promise<{ job: JobRecord; jobToken: string }> {
    const shopRes = await this.pool.query<{ id: string; display_name: string; retention_hours: number }>(
      'SELECT id, display_name, retention_hours FROM shops WHERE slug = $1',
      [input.shopSlug],
    );
    const shop = shopRes.rows[0];
    if (!shop) throw new Error('SHOP_NOT_FOUND');

    const { plaintext, hash } = generateJobToken();
    const expiresAt = new Date(Date.now() + shop.retention_hours * 3600_000).toISOString();

    const job = await withTenantTx(this.pool, shop.id, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${shop.id}:token`]);
      const seqRes = await client.query<{ next: string }>(
        `SELECT COUNT(*) + 1 AS next FROM jobs WHERE shop_id = $1 AND created_at::date = CURRENT_DATE`,
        [shop.id],
      );
      const tokenNum = Number(seqRes.rows[0]?.next ?? 1);
      const queueCode = `#${String(tokenNum).padStart(3, '0')}`;
      const inserted = await client.query<{ id: string; created_at: string }>(
        `INSERT INTO jobs (shop_id, queue_code, job_token_hash, status, consent_notice_version, expires_at)
         VALUES ($1, $2, $3, 'draft', $4, $5)
         RETURNING id, created_at`,
        [shop.id, queueCode, hash, input.consentNoticeVersion, expiresAt],
      );
      const row = inserted.rows[0]!;
      return {
        id: row.id,
        shopId: shop.id,
        shopName: shop.display_name,
        queueCode,
        jobTokenHash: hash,
        status: 'draft' as JobStatus,
        kind: input.kind,
        consentNoticeVersion: input.consentNoticeVersion,
        paymentStatus: 'unpaid' as const,
        paymentSplits: [],
        estimatedTotalInr: 0,
        expiresAt,
        wipedAt: null,
        createdAt: row.created_at,
      };
    });
    return { job, jobToken: plaintext };
  }

  // NOTE: Cross-tenant bootstrap lookup (runs under privileged connection or SECURITY DEFINER RPC
  // because app.shop_id is unknown until token hash resolves).
  async getJobAuthorized(jobId: string, jobToken: string): Promise<JobRecord | null> {
    const tokenHash = sha256Hex(jobToken);
    const { rows } = await this.pool.query<{
      id: string;
      shop_id: string;
      display_name: string;
      queue_code: string;
      job_token_hash: string;
      status: JobStatus;
      kind: JobKind;
      consent_notice_version: string;
      payment_status: JobRecord['paymentStatus'];
      payment_splits_json: PaymentSplit[] | null;
      expires_at: string;
      wiped_at: string | null;
      created_at: string;
      estimated_total: string | null;
    }>(
      `SELECT j.id, j.shop_id, s.display_name, j.queue_code, j.job_token_hash, j.status,
              COALESCE((SELECT ji.kind FROM job_items ji WHERE ji.job_id = j.id ORDER BY ji.sort_order, ji.created_at LIMIT 1), 'plain_pdf') AS kind,
              j.consent_notice_version, j.payment_status, po.payment_splits_json, j.expires_at, j.wiped_at, j.created_at,
              po.estimated_total
       FROM jobs j
       JOIN shops s ON s.id = j.shop_id
       LEFT JOIN print_orders po ON po.job_id = j.id
       WHERE j.id = $1 AND j.job_token_hash = $2 AND j.wiped_at IS NULL AND j.expires_at > now()
       LIMIT 1`,
      [jobId, tokenHash],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      shopId: r.shop_id,
      shopName: r.display_name,
      queueCode: r.queue_code,
      jobTokenHash: r.job_token_hash,
      status: r.status,
      kind: r.kind,
      consentNoticeVersion: r.consent_notice_version,
      paymentStatus: r.payment_status,
      paymentSplits: r.payment_splits_json ?? [],
      estimatedTotalInr: Number(r.estimated_total ?? 0),
      expiresAt: r.expires_at,
      wipedAt: r.wiped_at,
      createdAt: r.created_at,
    };
  }

  async getJobById(shopId: string, jobId: string): Promise<JobRecord | null> {
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        shop_id: string;
        display_name: string;
        queue_code: string;
        status: JobStatus;
        kind: JobKind;
        consent_notice_version: string;
        payment_status: JobRecord['paymentStatus'];
        expires_at: string;
        wiped_at: string | null;
        created_at: string;
        estimated_total: string | null;
        payment_splits_json: PaymentSplit[] | null;
      }>(
        `SELECT j.id, j.shop_id, s.display_name, j.queue_code, j.status,
                COALESCE((SELECT ji.kind FROM job_items ji WHERE ji.job_id = j.id ORDER BY ji.sort_order, ji.created_at LIMIT 1), 'plain_pdf') AS kind,
                j.consent_notice_version, j.payment_status, j.expires_at, j.wiped_at, j.created_at,
                po.estimated_total, po.payment_splits_json
         FROM jobs j
         JOIN shops s ON s.id = j.shop_id
         LEFT JOIN print_orders po ON po.job_id = j.id
         WHERE j.shop_id = $1 AND j.id = $2 LIMIT 1`,
        [shopId, jobId],
      );
      const r = rows[0];
      if (!r) return null;
      return {
        id: r.id,
        shopId: r.shop_id,
        shopName: r.display_name,
        queueCode: r.queue_code,
        jobTokenHash: '',
        status: r.status,
        kind: r.kind,
        consentNoticeVersion: r.consent_notice_version,
        paymentStatus: r.payment_status,
        paymentSplits: r.payment_splits_json ?? [],
        estimatedTotalInr: Number(r.estimated_total ?? 0),
        expiresAt: r.expires_at,
        wipedAt: r.wiped_at,
        createdAt: r.created_at,
      };
    });
  }

  async listShopJobs(shopId: string): Promise<JobRecord[]> {
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        shop_id: string;
        display_name: string;
        queue_code: string;
        status: JobStatus;
        kind: JobKind;
        consent_notice_version: string;
        payment_status: JobRecord['paymentStatus'];
        expires_at: string;
        wiped_at: string | null;
        created_at: string;
        estimated_total: string | null;
        payment_splits_json: PaymentSplit[] | null;
      }>(
        `SELECT j.id, j.shop_id, s.display_name, j.queue_code, j.status,
                COALESCE((SELECT ji.kind FROM job_items ji WHERE ji.job_id = j.id ORDER BY ji.sort_order, ji.created_at LIMIT 1), 'plain_pdf') AS kind,
                j.consent_notice_version, j.payment_status, j.expires_at, j.wiped_at, j.created_at,
                po.estimated_total, po.payment_splits_json
         FROM jobs j
         JOIN shops s ON s.id = j.shop_id
         LEFT JOIN print_orders po ON po.job_id = j.id
         WHERE j.shop_id = $1
         ORDER BY j.created_at DESC
         LIMIT 100`,
        [shopId],
      );
      return rows.map((r) => ({
        id: r.id,
        shopId: r.shop_id,
        shopName: r.display_name,
        queueCode: r.queue_code,
        jobTokenHash: '',
        status: r.status,
        kind: r.kind,
        consentNoticeVersion: r.consent_notice_version,
        paymentStatus: r.payment_status,
        paymentSplits: r.payment_splits_json ?? [],
        estimatedTotalInr: Number(r.estimated_total ?? 0),
        expiresAt: r.expires_at,
        wipedAt: r.wiped_at,
        createdAt: r.created_at,
      }));
    });
  }

  async transitionJob(jobId: string, next: JobStatus): Promise<JobRecord> {
    const res = await this.pool.query<{ shop_id: string; status: JobStatus }>(
      'SELECT shop_id, status FROM jobs WHERE id = $1',
      [jobId],
    );
    const cur = res.rows[0];
    if (!cur) throw new Error('JOB_NOT_FOUND');
    if (cur.status !== next && !canTransitionJob(cur.status, next)) {
      throw new Error(`INVALID_TRANSITION:${cur.status}->${next}`);
    }
    await withTenantTx(this.pool, cur.shop_id, async (client) => {
      await client.query('UPDATE jobs SET status = $2 WHERE id = $1', [jobId, next]);
    });
    const list = await this.listShopJobs(cur.shop_id);
    return list.find((j) => j.id === jobId)!;
  }

  async setJobEstimate(jobId: string, totalInr: number): Promise<void> {
    const res = await this.pool.query<{ shop_id: string; queue_code: string }>(
      'SELECT shop_id, queue_code FROM jobs WHERE id = $1',
      [jobId],
    );
    const row = res.rows[0];
    if (!row) return;
    const tokenNum = Number(row.queue_code.replace(/\D/g, '')) || 1;
    await withTenantTx(this.pool, row.shop_id, async (client) => {
      await client.query(
        `INSERT INTO print_orders (shop_id, job_id, order_date, token_number, estimated_total)
         VALUES ($1, $2, CURRENT_DATE, $3, $4)
         ON CONFLICT (job_id) DO UPDATE SET estimated_total = EXCLUDED.estimated_total`,
        [row.shop_id, jobId, tokenNum, totalInr],
      );
    });
  }

  async createItemWithOriginal(input: {
    jobId: string;
    shopId: string;
    kind: JobKind;
    storageOrigKey: string;
  }): Promise<JobItemRecord> {
    return withTenantTx(this.pool, input.shopId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO job_items (shop_id, job_id, kind, storage_orig_key)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [input.shopId, input.jobId, input.kind, input.storageOrigKey],
      );
      return {
        id: rows[0]!.id,
        jobId: input.jobId,
        shopId: input.shopId,
        kind: input.kind,
        storageOrigKey: input.storageOrigKey,
        recipeJson: {},
      };
    });
  }

  async getItem(jobId: string, itemId: string): Promise<JobItemRecord | null> {
    const { rows } = await this.pool.query<{
      id: string;
      job_id: string;
      shop_id: string;
      kind: JobKind;
      storage_orig_key: string | null;
      recipe_json: Record<string, unknown>;
    }>('SELECT id, job_id, shop_id, kind, storage_orig_key, recipe_json FROM job_items WHERE id = $1 AND job_id = $2', [
      itemId,
      jobId,
    ]);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      jobId: r.job_id,
      shopId: r.shop_id,
      kind: r.kind,
      storageOrigKey: r.storage_orig_key,
      recipeJson: r.recipe_json,
    };
  }

  async registerArtifact(input: Omit<ArtifactRecord, 'id' | 'deletedAt'>): Promise<ArtifactRecord> {
    return withTenantTx(this.pool, input.shopId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO job_artifacts (shop_id, job_id, item_id, variant, storage_key, mime_type, width_px, height_px, byte_size, sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          input.shopId,
          input.jobId,
          input.itemId,
          input.variant,
          input.storageKey,
          input.mimeType,
          input.widthPx,
          input.heightPx,
          input.byteSize,
          input.sha256,
        ],
      );
      return { ...input, id: rows[0]!.id, deletedAt: null };
    });
  }

  async getArtifactById(artifactId: string): Promise<ArtifactRecord | null> {
    const { rows } = await this.pool.query<{
      id: string;
      job_id: string;
      item_id: string;
      shop_id: string;
      variant: ArtifactRecord['variant'];
      storage_key: string;
      mime_type: string;
      width_px: number | null;
      height_px: number | null;
      byte_size: string;
      sha256: string;
    }>(
      `SELECT id, job_id, item_id, shop_id, variant, storage_key, mime_type, width_px, height_px, byte_size, sha256
       FROM job_artifacts WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [artifactId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      jobId: r.job_id,
      itemId: r.item_id,
      shopId: r.shop_id,
      variant: r.variant,
      storageKey: r.storage_key,
      mimeType: r.mime_type,
      widthPx: r.width_px ?? 0,
      heightPx: r.height_px ?? 0,
      byteSize: Number(r.byte_size),
      sha256: r.sha256,
      deletedAt: null,
    };
  }

  async getLatestArtifact(jobId: string, variant: ArtifactRecord['variant']): Promise<ArtifactRecord | null> {
    const { rows } = await this.pool.query<{
      id: string;
      job_id: string;
      item_id: string;
      shop_id: string;
      variant: ArtifactRecord['variant'];
      storage_key: string;
      mime_type: string;
      width_px: number | null;
      height_px: number | null;
      byte_size: string;
      sha256: string;
    }>(
      `SELECT id, job_id, item_id, shop_id, variant, storage_key, mime_type, width_px, height_px, byte_size, sha256
       FROM job_artifacts WHERE job_id = $1 AND variant = $2 AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [jobId, variant],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      jobId: r.job_id,
      itemId: r.item_id,
      shopId: r.shop_id,
      variant: r.variant,
      storageKey: r.storage_key,
      mimeType: r.mime_type,
      widthPx: r.width_px ?? 0,
      heightPx: r.height_px ?? 0,
      byteSize: Number(r.byte_size),
      sha256: r.sha256,
      deletedAt: null,
    };
  }

  async issueExportGrant(input: {
    shopId: string;
    jobId: string;
    artifactId: string;
    mode: 'print_only' | 'download_once';
    grantedBy: string;
    ttlSeconds?: number;
  }): Promise<{ grant: ExportGrantRecord; downloadToken?: string }> {
    const ttl = input.ttlSeconds ?? (input.mode === 'download_once' ? 300 : 900);
    const token = input.mode === 'download_once' ? generateJobToken() : null;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const grant = await withTenantTx(this.pool, input.shopId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO export_grants (shop_id, job_id, artifact_id, mode, token_hash, granted_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [input.shopId, input.jobId, input.artifactId, input.mode, token?.hash ?? null, input.grantedBy, expiresAt],
      );
      return {
        id: rows[0]!.id,
        shopId: input.shopId,
        jobId: input.jobId,
        artifactId: input.artifactId,
        mode: input.mode,
        tokenHash: token?.hash ?? null,
        grantedBy: input.grantedBy,
        expiresAt,
        consumeCount: 0,
        consumedAt: null,
        revokedAt: null,
      };
    });
    await this.appendAudit({
      shopId: input.shopId,
      jobId: input.jobId,
      grantId: grant.id,
      actorType: 'operator',
      actorId: input.grantedBy,
      action: input.mode === 'download_once' ? 'download_approved' : 'print_sent',
      payloadSha256: token?.hash ?? sha256Hex(grant.id),
    });
    return token ? { grant, downloadToken: token.plaintext } : { grant };
  }

  async redeemDownloadOnce(downloadToken: string): Promise<ExportGrantRecord | null> {
    const tokenHash = sha256Hex(downloadToken);
    const { rows } = await this.pool.query<{
      id: string;
      shop_id: string;
      job_id: string;
      artifact_id: string;
      granted_by: string;
      expires_at: string;
      consume_count: number;
      consumed_at: string;
    }>(
      `UPDATE export_grants
       SET consumed_at = now(), consume_count = consume_count + 1
       WHERE token_hash = $1 AND mode = 'download_once'
         AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > now()
       RETURNING id, shop_id, job_id, artifact_id, granted_by, expires_at, consume_count, consumed_at`,
      [tokenHash],
    );
    const r = rows[0];
    if (!r) return null;
    await this.appendAudit({
      shopId: r.shop_id,
      jobId: r.job_id,
      grantId: r.id,
      actorType: 'customer',
      action: 'download_consumed',
      payloadSha256: tokenHash,
    });
    return {
      id: r.id,
      shopId: r.shop_id,
      jobId: r.job_id,
      artifactId: r.artifact_id,
      mode: 'download_once',
      tokenHash,
      grantedBy: r.granted_by,
      expiresAt: r.expires_at,
      consumeCount: r.consume_count,
      consumedAt: r.consumed_at,
      revokedAt: null,
    };
  }

  async recordPaymentSplits(shopId: string, jobId: string, splits: PaymentSplit[]): Promise<JobRecord | null> {
    const found = await withTenantTx(this.pool, shopId, async (client) => {
      const ord = await client.query<{ estimated_total: string }>(
        'UPDATE print_orders SET payment_splits_json = $3::jsonb WHERE shop_id = $1 AND job_id = $2 RETURNING estimated_total',
        [shopId, jobId, JSON.stringify(splits)],
      );
      if (ord.rowCount === 0) return false;
      const total = Number(ord.rows[0]?.estimated_total ?? 0);
      const paid = splits.reduce((sum, s) => sum + s.amountInr, 0);
      const status = paid <= 0 ? 'unpaid' : paid + 0.01 >= total ? 'paid' : 'partial';
      await client.query('UPDATE jobs SET payment_status = $3 WHERE shop_id = $1 AND id = $2', [shopId, jobId, status]);
      return true;
    });
    if (!found) return null;
    return this.getJobById(shopId, jobId);
  }

  async wipeJob(shopId: string, jobId: string, actorId: string): Promise<{ deletedKeys: string[]; job: JobRecord } | null> {
    const deletedKeys = await withTenantTx(this.pool, shopId, async (client) => {
      const items = await client.query<{ storage_orig_key: string }>(
        'UPDATE job_items SET storage_orig_key = NULL WHERE shop_id = $1 AND job_id = $2 AND storage_orig_key IS NOT NULL RETURNING storage_orig_key',
        [shopId, jobId],
      );
      const arts = await client.query<{ storage_key: string }>(
        'UPDATE job_artifacts SET deleted_at = now() WHERE shop_id = $1 AND job_id = $2 AND deleted_at IS NULL RETURNING storage_key',
        [shopId, jobId],
      );
      await client.query(
        'UPDATE export_grants SET revoked_at = now() WHERE shop_id = $1 AND job_id = $2 AND revoked_at IS NULL',
        [shopId, jobId],
      );
      await client.query(
        `UPDATE jobs SET wiped_at = now(), status = 'wiped', job_token_hash = repeat('0', 64) WHERE shop_id = $1 AND id = $2`,
        [shopId, jobId],
      );
      return [
        ...items.rows.map((r) => r.storage_orig_key),
        ...arts.rows.map((r) => r.storage_key),
      ];
    });
    await this.appendAudit({
      shopId,
      jobId,
      actorType: 'operator',
      actorId,
      action: 'job_wiped',
      payloadSha256: sha256Hex(deletedKeys.join('|')),
    });
    const list = await this.listShopJobs(shopId);
    const job = list.find((j) => j.id === jobId);
    if (!job) return null;
    return { deletedKeys, job };
  }

  async appendAudit(entry: Omit<AuditLogEntry, 'id' | 'createdAt'>): Promise<AuditLogEntry> {
    return withTenantTx(this.pool, entry.shopId, async (client) => {
      const { rows } = await client.query<{ id: string; created_at: string }>(
        `INSERT INTO ai_audit_logs (shop_id, job_id, grant_id, actor_type, actor_id, action, payload_sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`,
        [
          entry.shopId,
          entry.jobId ?? null,
          entry.grantId ?? null,
          entry.actorType,
          entry.actorId ?? null,
          entry.action,
          entry.payloadSha256,
        ],
      );
      return Object.freeze({
        ...entry,
        id: Number(rows[0]!.id),
        createdAt: rows[0]!.created_at,
      });
    });
  }

  async listAuditLogs(shopId: string): Promise<readonly AuditLogEntry[]> {
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        shop_id: string;
        job_id: string | null;
        grant_id: string | null;
        actor_type: AuditLogEntry['actorType'];
        actor_id: string | null;
        action: string;
        payload_sha256: string;
        created_at: string;
      }>(
        `SELECT id, shop_id, job_id, grant_id, actor_type, actor_id, action, payload_sha256, created_at
         FROM ai_audit_logs WHERE shop_id = $1 ORDER BY created_at DESC LIMIT 200`,
        [shopId],
      );
      return rows.map((r) => ({
        id: Number(r.id),
        shopId: r.shop_id,
        jobId: r.job_id ?? undefined,
        grantId: r.grant_id ?? undefined,
        actorType: r.actor_type,
        actorId: r.actor_id ?? undefined,
        action: r.action,
        payloadSha256: r.payload_sha256,
        createdAt: r.created_at,
      }));
    });
  }

  async getAiSettings(shopId: string): Promise<AiSettingsRecord> {
    return withTenantTx(this.pool, shopId, async (client) => {
      await client.query(
        'INSERT INTO shop_ai_settings (shop_id) VALUES ($1) ON CONFLICT (shop_id) DO NOTHING',
        [shopId],
      );
      const { rows } = await client.query<{
        mode: AiMode;
        paused: boolean;
        daily_budget_usd: string;
        daily_spent_usd: string;
        budget_reset_date: string;
      }>('SELECT mode, paused, daily_budget_usd, daily_spent_usd, budget_reset_date FROM shop_ai_settings WHERE shop_id = $1', [
        shopId,
      ]);
      const r = rows[0]!;
      return {
        shopId,
        mode: r.mode,
        paused: r.paused,
        dailyBudgetUsd: Number(r.daily_budget_usd),
        dailySpentUsd: Number(r.daily_spent_usd),
        budgetResetDate: String(r.budget_reset_date),
      };
    });
  }

  async updateAiSettings(
    shopId: string,
    patch: { mode?: AiMode; paused?: boolean; dailyBudgetUsd?: number },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; settings: AiSettingsRecord } | { ok: false; error: 'OWNER_REQUIRED' }> {
    const needsOwner =
      patch.mode !== undefined || patch.dailyBudgetUsd !== undefined || patch.paused === false;
    if (needsOwner && actorRole !== 'owner') return { ok: false, error: 'OWNER_REQUIRED' };
    await withTenantTx(this.pool, shopId, async (client) => {
      await client.query(
        'INSERT INTO shop_ai_settings (shop_id) VALUES ($1) ON CONFLICT (shop_id) DO NOTHING',
        [shopId],
      );
      await client.query(
        `UPDATE shop_ai_settings
         SET mode = COALESCE($2, mode),
             paused = COALESCE($3, paused),
             daily_budget_usd = COALESCE($4, daily_budget_usd),
             updated_by = $5,
             updated_at = now()
         WHERE shop_id = $1`,
        [shopId, patch.mode ?? null, patch.paused ?? null, patch.dailyBudgetUsd ?? null, actorId],
      );
    });
    if (patch.paused !== undefined) {
      await this.appendAudit({
        shopId,
        actorType: actorRole,
        actorId,
        action: patch.paused ? 'paused' : 'resumed',
        payloadSha256: sha256Hex(`${shopId}:${patch.paused}`),
      });
    }
    return { ok: true, settings: await this.getAiSettings(shopId) };
  }

  async reserveAiBudget(shopId: string, estimatedCostUsd: number): Promise<BudgetReservationResult> {
    const s = await this.getAiSettings(shopId);
    if (s.paused) {
      return { allowed: false, reason: 'AI_PAUSED_BY_KILL_SWITCH', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: 'none' };
    }
    if (s.mode === 'OFF') {
      return { allowed: false, reason: 'AI_MODE_OFF', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: 'none' };
    }
    const res = await withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{ daily_spent_usd: string; daily_budget_usd: string }>(
        `UPDATE shop_ai_settings
         SET daily_spent_usd = CASE WHEN budget_reset_date = CURRENT_DATE THEN daily_spent_usd ELSE 0 END + $2,
             budget_reset_date = CURRENT_DATE,
             updated_at = now()
         WHERE shop_id = $1 AND NOT paused AND mode <> 'OFF'
           AND (CASE WHEN budget_reset_date = CURRENT_DATE THEN daily_spent_usd ELSE 0 END) + $2 <= daily_budget_usd
         RETURNING daily_spent_usd, daily_budget_usd`,
        [shopId, estimatedCostUsd],
      );
      if (rows.length === 0) return null;
      return { spent: Number(rows[0]!.daily_spent_usd), budget: Number(rows[0]!.daily_budget_usd) };
    });
    if (!res) {
      await this.appendAudit({
        shopId,
        actorType: 'system',
        action: 'budget_blocked',
        payloadSha256: sha256Hex(`${shopId}:${estimatedCostUsd}:${s.dailyBudgetUsd}`),
      });
      return { allowed: false, reason: 'DAILY_BUDGET_EXCEEDED', spentUsd: s.dailySpentUsd, budgetUsd: s.dailyBudgetUsd, alertLevel: '100pct' };
    }
    const ratio = res.budget > 0 ? res.spent / res.budget : 1;
    return {
      allowed: true,
      spentUsd: res.spent,
      budgetUsd: res.budget,
      alertLevel: ratio >= 1 ? '100pct' : ratio >= 0.8 ? '80pct' : 'none',
    };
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
    const expiresAt = new Date(Date.now() + (input.ttlSeconds ?? 3600) * 1000).toISOString();
    const rec = await withTenantTx(this.pool, input.shopId, async (client) => {
      const { rows } = await client.query<{ id: string; created_at: string }>(
        `INSERT INTO ai_proposals (shop_id, job_id, item_id, category, summary, diff_json, diff_sha256, provider_model, confidence, estimated_cost_usd, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11) RETURNING id, created_at`,
        [
          input.shopId,
          input.jobId,
          input.itemId ?? null,
          input.category,
          input.summary,
          JSON.stringify(input.diffJson),
          diffSha,
          input.providerModel ?? null,
          input.confidence,
          input.estimatedCostUsd,
          expiresAt,
        ],
      );
      return {
        id: rows[0]!.id,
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
        status: 'pending' as const,
        approvedBy: null,
        decidedAt: null,
        appliedAt: null,
        rejectionReason: null,
        expiresAt,
        createdAt: rows[0]!.created_at,
      };
    });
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
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        job_id: string;
        item_id: string | null;
        category: AiProposalCategory;
        summary: string;
        diff_json: Record<string, unknown>;
        final_diff_json: Record<string, unknown> | null;
        diff_sha256: string;
        provider_model: string | null;
        confidence: string;
        estimated_cost_usd: string;
        status: AiProposalRecord['status'];
        approved_by: string | null;
        decided_at: string | null;
        applied_at: string | null;
        rejection_reason: string | null;
        expires_at: string;
        created_at: string;
      }>(
        `SELECT * FROM ai_proposals WHERE shop_id = $1 AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC LIMIT 100`,
        [shopId, status ?? null],
      );
      return rows.map((r) => ({
        id: r.id,
        shopId,
        jobId: r.job_id,
        itemId: r.item_id,
        category: r.category,
        summary: r.summary,
        diffJson: r.diff_json,
        finalDiffJson: r.final_diff_json,
        diffSha256: r.diff_sha256,
        activeDiffSha256: r.final_diff_json ? canonicalSha256(r.final_diff_json) : r.diff_sha256,
        providerModel: r.provider_model,
        confidence: Number(r.confidence),
        estimatedCostUsd: Number(r.estimated_cost_usd),
        status: r.status,
        approvedBy: r.approved_by,
        decidedAt: r.decided_at,
        appliedAt: r.applied_at,
        rejectionReason: r.rejection_reason,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
      }));
    });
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
    const res = await withTenantTx(this.pool, shopId, async (client) => {
      const upd = await client.query(
        `UPDATE ai_proposals
         SET status = $3,
             approved_by = $4,
             decided_at = now(),
             final_diff_json = $5::jsonb,
             rejection_reason = $6
         WHERE shop_id = $1 AND id = $2 AND status = 'pending' AND diff_sha256 = $7
         RETURNING id`,
        [
          shopId,
          proposalId,
          decision.decision,
          actorId,
          decision.editedDiffJson ? JSON.stringify(decision.editedDiffJson) : null,
          decision.rejectionReason ?? null,
          decision.diffSha256,
        ],
      );
      return upd.rowCount ?? 0;
    });
    if (res === 0) {
      const exists = await this.listProposals(shopId);
      if (!exists.some((p) => p.id === proposalId)) {
        return { ok: false, error: 'PROPOSAL_NOT_FOUND', statusCode: 404 };
      }
      return { ok: false, error: 'PROPOSAL_ALREADY_DECIDED_OR_HASH_MISMATCH', statusCode: 409 };
    }
    const list = await this.listProposals(shopId);
    const proposal = list.find((p) => p.id === proposalId)!;
    await this.appendAudit({
      shopId,
      jobId: proposal.jobId,
      actorType: 'operator',
      actorId,
      action: decision.decision,
      payloadSha256: proposal.activeDiffSha256,
    });
    return { ok: true, proposal };
  }

  async verifyAndMarkProposalApplied(proposalId: string, diffSha256: string): Promise<ApplyGateResult> {
    const lookup = await this.pool.query<{ shop_id: string }>('SELECT shop_id FROM ai_proposals WHERE id = $1', [
      proposalId,
    ]);
    const shopId = lookup.rows[0]?.shop_id;
    if (!shopId) return { ok: false, statusCode: 404, error: 'PROPOSAL_NOT_FOUND' };
    const refuse = async (statusCode: 403 | 409, error: string, jobId?: string): Promise<ApplyGateResult> => {
      await this.appendAudit({
        shopId,
        jobId,
        actorType: 'ai_worker',
        action: 'refused',
        payloadSha256: diffSha256,
      });
      return { ok: false, statusCode, error };
    };
    const s = await this.getAiSettings(shopId);
    if (s.paused) return refuse(409, 'AI_PAUSED_BY_KILL_SWITCH');
    if (s.mode === 'OFF') return refuse(403, 'AI_MODE_OFF');
    const list = await this.listProposals(shopId);
    const p = list.find((x) => x.id === proposalId);
    if (!p) return { ok: false, statusCode: 404, error: 'PROPOSAL_NOT_FOUND' };
    if ((p.status !== 'approved' && p.status !== 'edited') || !p.approvedBy || !p.decidedAt) {
      return refuse(403, 'HUMAN_APPROVAL_REQUIRED', p.jobId);
    }
    if (new Date(p.expiresAt).getTime() <= Date.now()) {
      return refuse(409, 'PROPOSAL_EXPIRED', p.jobId);
    }
    if (p.activeDiffSha256 !== diffSha256) {
      return refuse(409, 'DIFF_HASH_MISMATCH', p.jobId);
    }
    await withTenantTx(this.pool, shopId, async (client) => {
      await client.query(`UPDATE ai_proposals SET status = 'applied', applied_at = now() WHERE id = $1`, [proposalId]);
    });
    await this.appendAudit({
      shopId,
      jobId: p.jobId,
      actorType: 'ai_worker',
      action: 'applied',
      payloadSha256: diffSha256,
    });
    return { ok: true, statusCode: 200, proposal: { ...p, status: 'applied' } };
  }

  async getOpsSummary(shopId: string): Promise<OpsDailySummary> {
    return withTenantTx(this.pool, shopId, async (client) => {
      const jobs = await client.query<{ total: string; wiped: string }>(
        'SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE wiped_at IS NOT NULL) AS wiped FROM jobs WHERE shop_id = $1 AND created_at::date = CURRENT_DATE',
        [shopId],
      );
      const pend = await client.query<{ c: string }>(
        `SELECT COUNT(*) AS c FROM ai_proposals WHERE shop_id = $1 AND status = 'pending'`,
        [shopId],
      );
      const kindRows = await client.query<{ kind: string; c: string }>(
        `SELECT COALESCE((SELECT ji.kind FROM job_items ji WHERE ji.job_id = j.id ORDER BY ji.sort_order, ji.created_at LIMIT 1), 'plain_pdf') AS kind,
                COUNT(*) AS c
         FROM jobs j WHERE j.shop_id = $1 AND j.created_at::date = CURRENT_DATE
         GROUP BY 1`,
        [shopId],
      );
      const revRows = await client.query<{ method: string; total: string }>(
        `SELECT elem->>'method' AS method, SUM((elem->>'amountInr')::numeric) AS total
         FROM print_orders po, jsonb_array_elements(po.payment_splits_json) AS elem
         WHERE po.shop_id = $1 AND po.order_date = CURRENT_DATE
         GROUP BY 1`,
        [shopId],
      );
      const hourRows = await client.query<{ hr: string; c: string }>(
        `SELECT to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'HH24') AS hr, COUNT(*) AS c
         FROM jobs WHERE shop_id = $1 AND created_at::date = CURRENT_DATE
         GROUP BY 1`,
        [shopId],
      );
      const revenueByMethod: Record<string, number> = {};
      let totalRevenueInr = 0;
      for (const r of revRows.rows) {
        const val = Math.round(Number(r.total) * 100) / 100;
        revenueByMethod[r.method] = val;
        totalRevenueInr += val;
      }
      const jobsByKind: Record<string, number> = {};
      for (const r of kindRows.rows) jobsByKind[r.kind] = Number(r.c);
      const hourlyHistogram: Record<string, number> = {};
      for (const r of hourRows.rows) hourlyHistogram[r.hr] = Number(r.c);

      return {
        statDate: new Date().toISOString().slice(0, 10),
        totalJobs: Number(jobs.rows[0]?.total ?? 0),
        wipedJobs: Number(jobs.rows[0]?.wiped ?? 0),
        pendingAiProposals: Number(pend.rows[0]?.c ?? 0),
        totalRevenueInr: Math.round(totalRevenueInr * 100) / 100,
        revenueByMethod,
        jobsByKind,
        hourlyHistogram,
      };
    });
  }

  async getUpiSettings(shopId: string): Promise<ShopUpiSettings> {
    return withTenantTx(this.pool, shopId, async (client) => {
      const { rows } = await client.query<{ upi_id: string | null; upi_merchant_code: string | null }>(
        'SELECT upi_id, upi_merchant_code FROM shop_settings WHERE shop_id = $1',
        [shopId],
      );
      return {
        upiId: rows[0]?.upi_id ?? null,
        merchantCode: rows[0]?.upi_merchant_code ?? null,
      };
    });
  }

  async updateUpiSettings(
    shopId: string,
    patch: { upiId: string; merchantCode?: string | null },
    actorId: string,
    actorRole: AdminRole,
  ): Promise<{ ok: true; upi: ShopUpiSettings } | { ok: false; error: 'OWNER_REQUIRED' | 'INVALID_UPI_VPA' }> {
    if (actorRole !== 'owner') return { ok: false, error: 'OWNER_REQUIRED' };
    const cleanVpa = patch.upiId.trim();
    if (!isValidUpiVpa(cleanVpa)) return { ok: false, error: 'INVALID_UPI_VPA' };
    const mc = patch.merchantCode?.trim() || null;
    await withTenantTx(this.pool, shopId, async (client) => {
      await client.query(
        `INSERT INTO shop_settings (shop_id, upi_id, upi_merchant_code)
         VALUES ($1, $2, $3)
         ON CONFLICT (shop_id) DO UPDATE SET upi_id = EXCLUDED.upi_id, upi_merchant_code = EXCLUDED.upi_merchant_code, updated_at = now()`,
        [shopId, cleanVpa, mc],
      );
    });
    await this.appendAudit({
      shopId,
      actorType: 'owner',
      actorId,
      action: 'upi_id_changed',
      payloadSha256: sha256Hex(`${shopId}:${cleanVpa}:${mc ?? ''}`),
    });
    return { ok: true, upi: { upiId: cleanVpa, merchantCode: mc } };
  }
}
