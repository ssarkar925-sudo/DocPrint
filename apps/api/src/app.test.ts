import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { buildInternalApp, buildPublicApp } from './app.js';
import { buildAdminSessionCookie, generateJobToken, verifyJobToken } from './auth.js';
import { loadConfig } from './config.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { createExactPresignedPut } from './r2.js';
import { MemoryJobStore, MemoryObjectStore } from './store.js';
import type { S3Client } from '@aws-sdk/client-s3';

const cfg = loadConfig({
  CUSTOMER_ORIGIN: 'https://order.example.com',
  ADMIN_ORIGIN: 'https://admin.example.com',
  INTERNAL_HMAC_SECRET: '0123456789abcdef0123456789abcdef',
  COOKIE_SECURE: 'true',
});

test('public API isolates CORS and returns 404 for /v1/internal/*', async () => {
  const app = await buildPublicApp(cfg);
  try {
    const cust = await app.inject({
      method: 'GET',
      url: '/v1/customer/bootstrap',
      headers: { origin: 'https://order.example.com' },
    });
    assert.equal(cust.statusCode, 200);
    assert.equal(cust.headers['access-control-allow-origin'], 'https://order.example.com');
    assert.equal(cust.headers['x-frame-options'], 'DENY');
    assert.match(String(cust.headers['cache-control']), /no-store/);

    const cross = await app.inject({
      method: 'GET',
      url: '/v1/admin/ai/policy',
      headers: { origin: 'https://order.example.com' },
    });
    assert.equal(cross.statusCode, 401);
    assert.equal(cross.headers['access-control-allow-origin'], undefined);

    const internalLeak = await app.inject({ method: 'POST', url: '/v1/internal/ai/apply' });
    assert.equal(internalLeak.statusCode, 404);

    const cleanBlock = await app.inject({ method: 'GET', url: '/v1/customer/jobs/j1/clean' });
    assert.equal(cleanBlock.statusCode, 403);
    assert.equal(cleanBlock.json().error, 'ADMIN_APPROVAL_REQUIRED');
  } finally {
    await app.close();
  }
});

test('internal API rejects browser Origin and enforces human approval on AI apply', async () => {
  const app = await buildInternalApp(cfg);
  try {
    const browserAttempt = await app.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: { origin: 'https://order.example.com' },
      payload: { proposalStatus: 'pending' },
    });
    assert.equal(browserAttempt.statusCode, 403);

    const payload = { proposalStatus: 'pending' };
    const ts = String(Date.now());
    const sig = createHmac('sha256', cfg.INTERNAL_HMAC_SECRET)
      .update(`${ts}.${JSON.stringify(payload)}`)
      .digest('hex');
    const unapproved = await app.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: { 'x-internal-ts': ts, 'x-internal-sig': sig },
      payload,
    });
    assert.equal(unapproved.statusCode, 403);
    assert.equal(unapproved.json().error, 'HUMAN_APPROVAL_REQUIRED');
  } finally {
    await app.close();
  }
});

test('job_token hashing and __Host- cookie flags are strict', () => {
  const { plaintext, hash } = generateJobToken();
  assert.equal(verifyJobToken(plaintext, hash), true);
  assert.equal(verifyJobToken('wrong-token-value-123456', hash), false);
  const cookie = buildAdminSessionCookie('abc', true);
  assert.match(cookie, /^__Host-dp_sess=/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Secure/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('R2 presigned PUT rejects sizes over cap before signing', async () => {
  const dummyClient = {} as S3Client;
  await assert.rejects(
    () =>
      createExactPresignedPut(dummyClient, cfg, 'job-1', {
        filename: 'big.pdf',
        contentType: 'application/pdf',
        exactByteLength: cfg.R2_MAX_UPLOAD_BYTES + 1,
        kind: 'plain_pdf',
      }),
    /UPLOAD_SIZE_OUT_OF_BOUNDS/,
  );
});

test('P1 end-to-end: upload -> School Project crisp_bw -> watermarked preview -> 403 clean -> atomic 1-use grant -> wipe', async () => {
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const adminToken = 'admin-session-secret-token-value';
  jobs.seedAdminSession(adminToken, {
    adminUserId: 'op-1',
    shopId: 'shop:pilot',
    role: 'operator',
    expiresAtMs: Date.now() + 3600_000,
  });

  const app = await buildPublicApp(cfg, { jobs, objects });
  try {
    // 1. Customer creates job w/ DPDP consent
    const created = await app.inject({
      method: 'POST',
      url: '/v1/customer/jobs',
      payload: { shopSlug: 'pilot', locale: 'en', consentNoticeVersion: 'dpdp-r3-v1', kind: 'school_project' },
    });
    assert.equal(created.statusCode, 201);
    const { jobId, jobToken } = created.json();
    const custAuth = { authorization: `Bearer ${jobToken}` };

    // 2. Presign + upload original image
    const samplePng = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 220, g: 220, b: 220 } },
    })
      .png()
      .toBuffer();

    const presign = await app.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/items/presign`,
      headers: custAuth,
      payload: {
        filename: 'diagram.png',
        contentType: 'image/png',
        exactByteLength: samplePng.byteLength,
        kind: 'school_project',
      },
    });
    assert.equal(presign.statusCode, 200);
    const { itemId } = presign.json();

    const up = await app.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/items/${itemId}/upload`,
      headers: custAuth,
      payload: { contentBase64: samplePng.toString('base64'), contentType: 'image/png' },
    });
    assert.equal(up.statusCode, 200);

    // 3. Process as crisp B&W 4-up School Project Sheet
    const proc = await app.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/items/${itemId}/process`,
      headers: custAuth,
      payload: { mode: 'crisp_bw', layoutPreset: 'a4_4up', cutGuides: true, caption: 'Fig 1' },
    });
    assert.equal(proc.statusCode, 200);
    const { masterArtifactId, previewWidth, previewHeight } = proc.json();
    assert.ok(previewWidth <= 800 && previewHeight <= 800);

    // 4. Preview streams watermarked WebP; direct clean route is 403
    const prev = await app.inject({
      method: 'GET',
      url: `/v1/customer/jobs/${jobId}/preview`,
      headers: custAuth,
    });
    assert.equal(prev.statusCode, 200);
    assert.equal(prev.headers['content-type'], 'image/webp');
    assert.equal((await app.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/clean` })).statusCode, 403);

    // 5. Submit + undo before printing + resubmit
    const sub1 = await app.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/submit`,
      headers: custAuth,
      payload: { bwPages: 1, colorPages: 0, copies: 2, digitalUnlock: true },
    });
    assert.equal(sub1.statusCode, 200);
    assert.equal(sub1.json().estimatedTotalInr, 24);
    assert.equal(
      (await app.inject({ method: 'POST', url: `/v1/customer/jobs/${jobId}/undo`, headers: custAuth })).statusCode,
      200,
    );
    assert.equal(
      (await app.inject({ method: 'POST', url: `/v1/customer/jobs/${jobId}/submit`, headers: custAuth, payload: { bwPages: 1 } }))
        .statusCode,
      200,
    );

    // 6. Admin records split-tender payment & issues single-use download_once grant
    const adminCookie = { cookie: `__Host-dp_sess=${adminToken}` };
    const pay = await app.inject({
      method: 'POST',
      url: `/v1/admin/jobs/${jobId}/payments`,
      headers: adminCookie,
      payload: { splits: [{ method: 'upi', amountInr: 1 }, { method: 'cash', amountInr: 1 }] },
    });
    assert.equal(pay.statusCode, 200);
    assert.equal(pay.json().paymentStatus, 'paid');

    const grantRes = await app.inject({
      method: 'POST',
      url: `/v1/admin/jobs/${jobId}/grants`,
      headers: adminCookie,
      payload: { artifactId: masterArtifactId, mode: 'download_once' },
    });
    assert.equal(grantRes.statusCode, 201);
    const { downloadToken } = grantRes.json();

    // 7. Concurrent redeem race: EXACTLY 1 succeeds, 1 returns 410!
    const [r1, r2] = await Promise.all([
      app.inject({ method: 'POST', url: '/v1/customer/exports/redeem', payload: { downloadToken } }),
      app.inject({ method: 'POST', url: '/v1/customer/exports/redeem', payload: { downloadToken } }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepEqual(codes, [200, 410]);

    // 8. Admin wipes job -> objects removed, token immediately revoked, audit logged
    const wipe = await app.inject({
      method: 'POST',
      url: `/v1/admin/jobs/${jobId}/wipe`,
      headers: adminCookie,
    });
    assert.equal(wipe.statusCode, 200);
    assert.equal(wipe.json().deletedObjectCount, 3);
    assert.equal(objects.objects.size, 0);
    assert.equal(
      (await app.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/preview`, headers: custAuth })).statusCode,
      403,
    );
    assert.ok(jobs.auditLogs.some((a) => a.action === 'job_wiped'));
  } finally {
    await app.close();
  }
});

function signInternal(payload: unknown): Record<string, string> {
  const ts = String(Date.now());
  const sig = createHmac('sha256', cfg.INTERNAL_HMAC_SECRET)
    .update(`${ts}.${JSON.stringify(payload)}`)
    .digest('hex');
  return { 'x-internal-ts': ts, 'x-internal-sig': sig };
}

test('P2 AI Gate: enforces all negative checks, kill switch, RBAC & daily spend cap', async () => {
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const ownerTok = 'owner-session-token-123456';
  const opTok = 'operator-session-token-123456';
  jobs.seedAdminSession(ownerTok, { adminUserId: 'owner-1', shopId: 'shop:pilot', role: 'owner', expiresAtMs: Date.now() + 3600_000 });
  jobs.seedAdminSession(opTok, { adminUserId: 'op-1', shopId: 'shop:pilot', role: 'operator', expiresAtMs: Date.now() + 3600_000 });

  const { job } = await jobs.createJob({ shopSlug: 'pilot', kind: 'school_project', consentNoticeVersion: 'dpdp-r3-v1' });
  const pub = await buildPublicApp(cfg, { jobs, objects });
  const intl = await buildInternalApp(cfg, { jobs, objects });
  try {
    // 1. Operator CANNOT change budget or mode (owner-only), CAN hit emergency PAUSE
    const opBudget = await pub.inject({
      method: 'PATCH',
      url: '/v1/admin/ai/settings',
      headers: { cookie: `__Host-dp_sess=${opTok}` },
      payload: { dailyBudgetUsd: 50 },
    });
    assert.equal(opBudget.statusCode, 403);
    assert.equal(opBudget.json().error, 'OWNER_REQUIRED');

    // 2. Owner sets tight daily cap $0.05
    const setCap = await pub.inject({
      method: 'PATCH',
      url: '/v1/admin/ai/settings',
      headers: { cookie: `__Host-dp_sess=${ownerTok}` },
      payload: { dailyBudgetUsd: 0.05, mode: 'ASK_PER_JOB' },
    });
    assert.equal(setCap.statusCode, 200);

    // 3. Internal worker proposes $0.04 (allowed -> hits 80% threshold)
    const propPayload = {
      shopId: 'shop:pilot',
      jobId: job.id,
      category: 'enhance',
      summary: 'Lift shadows',
      diffJson: { gamma: 1.12 },
      confidence: 0.91,
      estimatedCostUsd: 0.04,
    };
    const p1 = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/proposals',
      headers: signInternal(propPayload),
      payload: propPayload,
    });
    assert.equal(p1.statusCode, 201);
    const { id: propId, diffSha256 } = p1.json();

    // 4. Overspend proposal ($0.02 -> $0.06 > $0.05) blocked with 429
    const overPayload = { ...propPayload, estimatedCostUsd: 0.02 };
    const pOver = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/proposals',
      headers: signInternal(overPayload),
      payload: overPayload,
    });
    assert.equal(pOver.statusCode, 429);
    assert.equal(pOver.json().error, 'DAILY_BUDGET_EXCEEDED');

    // 5. Negative gate: apply while PENDING -> 403 HUMAN_APPROVAL_REQUIRED
    const applyPending = { proposalId: propId, diffSha256 };
    const rPending = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: signInternal(applyPending),
      payload: applyPending,
    });
    assert.equal(rPending.statusCode, 403);

    // 6. Operator approves proposal
    const approve = await pub.inject({
      method: 'POST',
      url: `/v1/admin/ai/proposals/${propId}/decide`,
      headers: { cookie: `__Host-dp_sess=${opTok}` },
      payload: { decision: 'approved', diffSha256 },
    });
    assert.equal(approve.statusCode, 200);

    // 7. Negative gate: tampered diffSha256 -> 409 DIFF_HASH_MISMATCH
    const tampered = { proposalId: propId, diffSha256: 'a'.repeat(64) };
    const rTamper = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: signInternal(tampered),
      payload: tampered,
    });
    assert.equal(rTamper.statusCode, 409);
    assert.equal(rTamper.json().error, 'DIFF_HASH_MISMATCH');

    // 8. Negative gate: Operator hits PAUSE ALL AI -> apply blocked 409, operator CANNOT resume
    assert.equal(
      (await pub.inject({ method: 'PATCH', url: '/v1/admin/ai/settings', headers: { cookie: `__Host-dp_sess=${opTok}` }, payload: { paused: true } })).statusCode,
      200,
    );
    const rPaused = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: signInternal(applyPending),
      payload: applyPending,
    });
    assert.equal(rPaused.statusCode, 409);
    assert.equal(rPaused.json().error, 'AI_PAUSED_BY_KILL_SWITCH');
    assert.equal(
      (await pub.inject({ method: 'PATCH', url: '/v1/admin/ai/settings', headers: { cookie: `__Host-dp_sess=${opTok}` }, payload: { paused: false } })).statusCode,
      403,
    );

    // 9. Owner resumes -> valid approved proposal applies cleanly -> immutable audit log
    assert.equal(
      (await pub.inject({ method: 'PATCH', url: '/v1/admin/ai/settings', headers: { cookie: `__Host-dp_sess=${ownerTok}` }, payload: { paused: false } })).statusCode,
      200,
    );
    const rOk = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/apply',
      headers: signInternal(applyPending),
      payload: applyPending,
    });
    assert.equal(rOk.statusCode, 200);
    assert.equal(rOk.json().proposal.status, 'applied');

    // 10. Operator cannot read full audit logs; Owner can
    assert.equal(
      (await pub.inject({ method: 'GET', url: '/v1/admin/audit-logs', headers: { cookie: `__Host-dp_sess=${opTok}` } })).statusCode,
      403,
    );
    const logs = await pub.inject({
      method: 'GET',
      url: '/v1/admin/audit-logs',
      headers: { cookie: `__Host-dp_sess=${ownerTok}` },
    });
    assert.equal(logs.statusCode, 200);
    const actions = new Set((logs.json().logs as { action: string }[]).map((l) => l.action));
    assert.ok(actions.has('proposed'));
    assert.ok(actions.has('budget_blocked'));
    assert.ok(actions.has('refused'));
    assert.ok(actions.has('approved'));
    assert.ok(actions.has('paused'));
    assert.ok(actions.has('resumed'));
    assert.ok(actions.has('applied'));

    // 11. Reject case & OFF mode
    const offRes = await pub.inject({
      method: 'PATCH',
      url: '/v1/admin/ai/settings',
      headers: { cookie: `__Host-dp_sess=${ownerTok}` },
      payload: { mode: 'OFF' },
    });
    assert.equal(offRes.statusCode, 200);
    const offProp = await intl.inject({
      method: 'POST',
      url: '/v1/internal/ai/proposals',
      headers: signInternal(propPayload),
      payload: propPayload,
    });
    assert.equal(offProp.statusCode, 409);
    assert.equal(offProp.json().error, 'AI_MODE_OFF');
  } finally {
    await pub.close();
    await intl.close();
  }
});

test('P3 CV Studio: 120 templates, Bengali -> weasyprint, watermarked preview & 403 clean block', async () => {
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const pub = await buildPublicApp(cfg, { jobs, objects });
  try {
    const catRes = await pub.inject({ method: 'GET', url: '/v1/customer/cv/templates' });
    assert.equal(catRes.statusCode, 200);
    assert.equal(catRes.json().total, 120);
    assert.equal(catRes.json().categories.length, 10);

    const created = await pub.inject({
      method: 'POST',
      url: '/v1/customer/jobs',
      payload: { shopSlug: 'pilot', locale: 'bn', consentNoticeVersion: 'dpdp-r3-v1', kind: 'cv' },
    });
    const { jobId, jobToken } = created.json();
    const auth = { authorization: `Bearer ${jobToken}` };

    const cvPrev = await pub.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/cv/preview`,
      headers: auth,
      payload: {
        templateId: 'tpl_S1_P01',
        locale: 'bn',
        sections: { fullName: 'Ananya Roy', headline: 'Software Engineer', skills: 'TS, SQL' },
      },
    });
    assert.equal(cvPrev.statusCode, 200);
    assert.equal(cvPrev.json().engine, 'weasyprint');
    assert.equal(cvPrev.json().watermarked, true);
    assert.ok(cvPrev.json().previewWidth <= 800);

    const img = await pub.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/preview`, headers: auth });
    assert.equal(img.statusCode, 200);
    assert.equal(img.headers['content-type'], 'image/webp');
    assert.equal((await pub.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/clean` })).statusCode, 403);

    const sub = await pub.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/submit`,
      headers: auth,
      payload: { cvTemplateId: 'tpl_S1_P01', copies: 1 },
    });
    assert.equal(sub.statusCode, 200);
    assert.equal(sub.json().estimatedTotalInr, 29);
  } finally {
    await pub.close();
  }
});

test('P4 Ops: owner-only UPI lock + audit, contextual mobile UPI, GS v 0 receipt & zero-PII daily summary', async () => {
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const ownerTok = 'owner-p4-session-token-1234';
  const opTok = 'operator-p4-session-token-12';
  jobs.seedAdminSession(ownerTok, { adminUserId: 'owner-1', shopId: 'shop:pilot', role: 'owner', expiresAtMs: Date.now() + 3600_000 });
  jobs.seedAdminSession(opTok, { adminUserId: 'op-1', shopId: 'shop:pilot', role: 'operator', expiresAtMs: Date.now() + 3600_000 });

  const pub = await buildPublicApp(cfg, { jobs, objects });
  try {
    const created = await pub.inject({
      method: 'POST',
      url: '/v1/customer/jobs',
      payload: { shopSlug: 'pilot', locale: 'hi', consentNoticeVersion: 'dpdp-r3-v1', kind: 'school_project' },
    });
    const { jobId, jobToken } = created.json();
    const custAuth = { authorization: `Bearer ${jobToken}` };

    await pub.inject({
      method: 'POST',
      url: `/v1/customer/jobs/${jobId}/submit`,
      headers: custAuth,
      payload: { bwPages: 2, colorPages: 1, laminationA4: true },
    });

    // Operator cannot swap shop VPA (prevents theft)
    const opUpi = await pub.inject({
      method: 'PATCH',
      url: '/v1/admin/shop/upi',
      headers: { cookie: `__Host-dp_sess=${opTok}` },
      payload: { upiId: 'thief@ybl' },
    });
    assert.equal(opUpi.statusCode, 403);

    // Owner sets personal P2P VPA (no mc) -> customer phone gets pay_at_counter
    assert.equal(
      (await pub.inject({
        method: 'PATCH',
        url: '/v1/admin/shop/upi',
        headers: { cookie: `__Host-dp_sess=${ownerTok}` },
        payload: { upiId: 'shopowner@okaxis' },
      })).statusCode,
      200,
    );
    const p2pAction = await pub.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/payment-action`, headers: custAuth });
    assert.equal(p2pAction.statusCode, 200);
    assert.equal(p2pAction.json().mode, 'pay_at_counter');

    // Owner adds verified merchant code -> customer phone gets 1-tap mobile_intent
    assert.equal(
      (await pub.inject({
        method: 'PATCH',
        url: '/v1/admin/shop/upi',
        headers: { cookie: `__Host-dp_sess=${ownerTok}` },
        payload: { upiId: 'shopmerchant@okaxis', merchantCode: '5943' },
      })).statusCode,
      200,
    );
    const merchAction = await pub.inject({ method: 'GET', url: `/v1/customer/jobs/${jobId}/payment-action`, headers: custAuth });
    assert.equal(merchAction.json().mode, 'mobile_intent');

    // Record split payment & fetch 58mm GS v 0 thermal receipt bitmap
    await pub.inject({
      method: 'POST',
      url: `/v1/admin/jobs/${jobId}/payments`,
      headers: { cookie: `__Host-dp_sess=${opTok}` },
      payload: { splits: [{ method: 'upi', amountInr: 24 }, { method: 'cash', amountInr: 20 }] },
    });
    const receipt = await pub.inject({
      method: 'GET',
      url: `/v1/admin/jobs/${jobId}/receipt?width=58`,
      headers: { cookie: `__Host-dp_sess=${opTok}` },
    });
    assert.equal(receipt.statusCode, 200);
    assert.equal(receipt.json().widthPx, 384);
    assert.equal(receipt.json().bytesPerRow, 48);
    const buf = Buffer.from(receipt.json().gsV0Base64, 'base64');
    assert.equal(buf[0], 0x1d);

    // Zero-PII daily ops summary
    const ops = await pub.inject({
      method: 'GET',
      url: '/v1/admin/ops/daily',
      headers: { cookie: `__Host-dp_sess=${opTok}` },
    });
    assert.equal(ops.statusCode, 200);
    assert.equal(ops.json().totalJobs, 1);
    assert.equal(ops.json().totalRevenueInr, 44);
    assert.equal(ops.json().jobsByKind.school_project, 1);
    assert.ok(jobs.auditLogs.some((a) => a.action === 'upi_id_changed'));
  } finally {
    await pub.close();
  }
});

test('Admin Auth: salted scrypt login, __Host- cookie, protected route & logout revocation', async () => {
  const hash = await hashPassword('StrongCounterPass#2026');
  assert.equal(await verifyPassword('StrongCounterPass#2026', hash), true);
  assert.equal(await verifyPassword('wrong-password', hash), false);

  const jobs = new MemoryJobStore();
  jobs.seedAdminUser({
    id: 'owner-login-1',
    shopId: 'shop:pilot',
    email: 'owner@pilot.local',
    passwordHash: hash,
    role: 'owner',
    active: true,
  });

  const app = await buildPublicApp(cfg, { jobs, objects: new MemoryObjectStore() });
  try {
    const bad = await app.inject({
      method: 'POST',
      url: '/v1/admin/auth/login',
      payload: { shopSlug: 'pilot', email: 'owner@pilot.local', password: 'wrong-password' },
    });
    assert.equal(bad.statusCode, 401);

    const ok = await app.inject({
      method: 'POST',
      url: '/v1/admin/auth/login',
      payload: { shopSlug: 'pilot', email: 'owner@pilot.local', password: 'StrongCounterPass#2026' },
    });
    assert.equal(ok.statusCode, 200);
    const setCookie = String(ok.headers['set-cookie']);
    assert.match(setCookie, /^__Host-dp_sess=/);
    const cookiePair = setCookie.split(';')[0]!;

    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/jobs', headers: { cookie: cookiePair } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'POST', url: '/v1/admin/auth/logout', headers: { cookie: cookiePair } })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/v1/admin/jobs', headers: { cookie: cookiePair } })).statusCode, 401);
  } finally {
    await app.close();
  }
});

test('Dev HTTP cookie uses dp_sess (no invalid __Host- without Secure); query string does not bypass admin auth', async () => {
  const devCfg = loadConfig({ ...process.env, COOKIE_SECURE: 'false' });
  const hash = await hashPassword('LocalDevPass#2026');
  const jobs = new MemoryJobStore();
  jobs.seedAdminUser({
    id: 'owner-dev',
    shopId: 'shop:pilot',
    email: 'owner@pilot.local',
    passwordHash: hash,
    role: 'owner',
    active: true,
  });
  const app = await buildPublicApp(devCfg, { jobs, objects: new MemoryObjectStore() });
  try {
    const login = await app.inject({
      method: 'POST',
      url: '/v1/admin/auth/login',
      payload: { shopSlug: 'pilot', email: 'owner@pilot.local', password: 'LocalDevPass#2026' },
    });
    assert.equal(login.statusCode, 200);
    assert.match(String(login.headers['set-cookie']), /^dp_sess=/);
    assert.doesNotMatch(String(login.headers['set-cookie']), /__Host-/);

    const bypass = await app.inject({ method: 'GET', url: '/v1/admin/jobs?foo=bar' });
    assert.equal(bypass.statusCode, 401);
  } finally {
    await app.close();
  }
});
