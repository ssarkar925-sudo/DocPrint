import { useCallback, useEffect, useState } from 'react';
import { AI_FORBIDDEN_ACTIONS, type AiMode } from '@docprint/shared-admin';
import { CR80_MM } from '@docprint/shared-public';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:4000';

interface AdminJobRow {
  id: string;
  queueCode: string;
  kind: string;
  status: string;
  paymentStatus: string;
  estimatedTotalInr: number;
  masterArtifactId: string | null;
  wipedAt: string | null;
}

interface AuditLogRow {
  id: number;
  action: string;
  actorType: string;
  createdAt: string;
}

interface ProposalRow {
  id: string;
  jobId: string;
  category: string;
  summary: string;
  diffSha256: string;
  confidence: number;
  estimatedCostUsd: number;
  status: string;
}

interface OpsDailyRow {
  statDate: string;
  totalJobs: number;
  wipedJobs: number;
  totalRevenueInr: number;
  revenueByMethod: Record<string, number>;
  jobsByKind: Record<string, number>;
}

export function App() {
  const [authenticated, setAuthenticated] = useState(false);
  const [role, setRole] = useState<string | null>(null);
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [shopSlug, setShopSlug] = useState('pilot');
  const [authError, setAuthError] = useState('');
  const [aiMode, setAiMode] = useState<AiMode>('SUGGEST_ONLY');
  const [aiPaused, setAiPaused] = useState(false);
  const [spentUsd, setSpentUsd] = useState(0);
  const [budgetUsd, setBudgetUsd] = useState(0.5);
  const [jobs, setJobs] = useState<AdminJobRow[]>([]);
  const [proposals, setProposals] = useState<ProposalRow[]>([]);
  const [ops, setOps] = useState<OpsDailyRow | null>(null);
  const [upiVpa, setUpiVpa] = useState('');
  const [upiMc, setUpiMc] = useState('');
  const [auditLogs, setAuditLogs] = useState<AuditLogRow[]>([]);
  const [actionInfo, setActionInfo] = useState('');
  const [actionError, setActionError] = useState('');
  const [syncNote, setSyncNote] = useState('Sign in to connect');

  const refresh = useCallback(async () => {
    try {
      // Check session status first to avoid 4x 401 console errors on unauthenticated mount
      const stRes = await fetch(`${API_BASE}/v1/admin/session/status`, { credentials: 'include' });
      if (!stRes.ok) {
        setAuthenticated(false);
        setSyncNote('API unavailable');
        return;
      }
      const st = (await stRes.json()) as { authenticated: boolean; role: string | null };
      if (!st.authenticated) {
        setAuthenticated(false);
        setRole(null);
        setSyncNote('Sign in required');
        return;
      }
      setAuthenticated(true);
      setRole(st.role);

      const [sRes, jRes, pRes, oRes] = await Promise.all([
        fetch(`${API_BASE}/v1/admin/ai/settings`, { credentials: 'include' }),
        fetch(`${API_BASE}/v1/admin/jobs`, { credentials: 'include' }),
        fetch(`${API_BASE}/v1/admin/ai/proposals?status=pending`, { credentials: 'include' }),
        fetch(`${API_BASE}/v1/admin/ops/daily`, { credentials: 'include' }),
      ]);
      if (sRes.ok) {
        const s = (await sRes.json()) as {
          mode: AiMode;
          paused: boolean;
          dailySpentUsd: number;
          dailyBudgetUsd: number;
        };
        setAiMode(s.mode);
        setAiPaused(s.paused);
        setSpentUsd(s.dailySpentUsd);
        setBudgetUsd(s.dailyBudgetUsd);
      }
      if (jRes.ok) {
        const jd = (await jRes.json()) as { jobs: AdminJobRow[] };
        setJobs(jd.jobs);
      }
      if (pRes.ok) {
        const pd = (await pRes.json()) as { proposals: ProposalRow[] };
        setProposals(pd.proposals);
      }
      if (oRes.ok) {
        setOps((await oRes.json()) as OpsDailyRow);
      }
      setSyncNote('Live synced');
    } catch {
      setSyncNote('API unreachable');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    try {
      const res = await fetch(`${API_BASE}/v1/admin/auth/login`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopSlug, email: loginEmail, password: loginPassword }),
      });
      if (!res.ok) {
        setAuthError('Invalid shop, email, or password.');
        return;
      }
      const data = (await res.json()) as { role: string };
      setRole(data.role);
      setLoginPassword('');
      setAuthenticated(true);
      void refresh();
    } catch {
      setAuthError('API unreachable.');
    }
  }

  async function handleLogout() {
    await fetch(`${API_BASE}/v1/admin/auth/logout`, { method: 'POST', credentials: 'include' }).catch(() => null);
    setAuthenticated(false);
    setRole(null);
    setJobs([]);
    setProposals([]);
    setOps(null);
  }

  async function patchAi(patch: { mode?: AiMode; paused?: boolean }) {
    setActionError('');
    try {
      const res = await fetch(`${API_BASE}/v1/admin/ai/settings`, {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string };
        setActionError(errBody.error ?? `AI setting update failed (${res.status}).`);
        return;
      }
      void refresh();
    } catch {
      setActionError('API unreachable.');
    }
  }

  async function decide(p: ProposalRow, decision: 'approved' | 'rejected') {
    setActionError('');
    try {
      const res = await fetch(`${API_BASE}/v1/admin/ai/proposals/${p.id}/decide`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, diffSha256: p.diffSha256 }),
      });
      if (!res.ok) {
        setActionError(`Could not ${decision} proposal (${res.status}).`);
        return;
      }
      void refresh();
    } catch {
      setActionError('API unreachable.');
    }
  }

  async function issueGrant(job: AdminJobRow, mode: 'print_only' | 'download_once') {
    if (!job.masterArtifactId) {
      setActionError('No rendered master artifact for this job yet.');
      return;
    }
    setActionError('');
    setActionInfo('');
    const res = await fetch(`${API_BASE}/v1/admin/jobs/${job.id}/grants`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ artifactId: job.masterArtifactId, mode }),
    }).catch(() => null);
    if (!res?.ok) {
      setActionError(`Grant failed (${res?.status ?? 'net'}).`);
      return;
    }
    const data = (await res.json()) as { mode: string; downloadToken?: string };
    setActionInfo(
      data.downloadToken
        ? `1-time download token for ${job.queueCode} (5m TTL): ${data.downloadToken}`
        : `Print-only grant issued for ${job.queueCode}.`,
    );
  }

  async function markPaid(job: AdminJobRow, method: 'upi' | 'cash') {
    const amount = job.estimatedTotalInr > 0 ? job.estimatedTotalInr : 10;
    const res = await fetch(`${API_BASE}/v1/admin/jobs/${job.id}/payments`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ splits: [{ method, amountInr: amount }] }),
    }).catch(() => null);
    if (!res?.ok) {
      setActionError(`Payment update failed (${res?.status ?? 'net'}).`);
      return;
    }
    setActionInfo(`Recorded ₹${amount} (${method.toUpperCase()}) for ${job.queueCode}.`);
    void refresh();
  }

  async function renderReceipt(job: AdminJobRow, width: 58 | 80) {
    const res = await fetch(`${API_BASE}/v1/admin/jobs/${job.id}/receipt?width=${width}`, {
      credentials: 'include',
    }).catch(() => null);
    if (!res?.ok) {
      setActionError(`Receipt failed (${res?.status ?? 'net'}).`);
      return;
    }
    const data = (await res.json()) as { widthPx: number; heightPx: number; bytesPerRow: number };
    setActionInfo(`${width}mm GS v 0 receipt ready for ${job.queueCode} (${data.widthPx}×${data.heightPx}px, ${data.bytesPerRow} B/row).`);
  }

  async function saveUpi(e: React.FormEvent) {
    e.preventDefault();
    setActionError('');
    setActionInfo('');
    const res = await fetch(`${API_BASE}/v1/admin/shop/upi`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ upiId: upiVpa, merchantCode: upiMc || null }),
    }).catch(() => null);
    if (!res?.ok) {
      const b = (await res?.json().catch(() => ({}))) as { error?: string };
      setActionError(b?.error ?? 'Could not save UPI VPA.');
      return;
    }
    setActionInfo('Shop UPI updated & logged in immutable audit trail.');
  }

  async function loadAuditLogs() {
    setActionError('');
    const res = await fetch(`${API_BASE}/v1/admin/audit-logs`, { credentials: 'include' }).catch(() => null);
    if (!res?.ok) {
      setActionError(`Audit logs require owner role (${res?.status ?? 'net'}).`);
      return;
    }
    const data = (await res.json()) as { logs: AuditLogRow[] };
    setAuditLogs(data.logs);
  }

  async function wipe(jobId: string) {
    setActionError('');
    try {
      const res = await fetch(`${API_BASE}/v1/admin/jobs/${jobId}/wipe`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!res.ok) {
        setActionError(`Wipe failed (${res.status}).`);
        return;
      }
      void refresh();
    } catch {
      setActionError('API unreachable.');
    }
  }

  const pct = budgetUsd > 0 ? Math.min(100, Math.round((spentUsd / budgetUsd) * 100)) : 100;

  if (!authenticated) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[var(--color-background)] px-4">
        <form
          onSubmit={(e) => void handleLogin(e)}
          className="flex w-full max-w-sm flex-col gap-3 rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-6 shadow-sm"
        >
          <h1 className="font-mono-metric text-lg font-bold text-[var(--color-primary)]">
            DocPrint Admin Login
          </h1>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            Session cookie auth · {syncNote}
          </p>
          <input
            type="text"
            value={shopSlug}
            onChange={(e) => setShopSlug(e.target.value)}
            placeholder="Shop slug"
            aria-label="Shop slug"
            className="min-h-10 rounded border border-[var(--color-control-border)] px-3 text-sm"
          />
          <input
            type="email"
            required
            value={loginEmail}
            onChange={(e) => setLoginEmail(e.target.value)}
            placeholder="Owner / Operator email"
            aria-label="Email"
            className="min-h-10 rounded border border-[var(--color-control-border)] px-3 text-sm"
          />
          <input
            type="password"
            required
            value={loginPassword}
            onChange={(e) => setLoginPassword(e.target.value)}
            placeholder="Password"
            aria-label="Password"
            className="min-h-10 rounded border border-[var(--color-control-border)] px-3 text-sm"
          />
          {authError && (
            <p role="alert" className="text-xs font-semibold text-[var(--color-destructive)]">
              {authError}
            </p>
          )}
          <button
            type="submit"
            className="min-h-10 rounded bg-[var(--color-primary)] px-4 text-sm font-bold text-white"
          >
            Sign In
          </button>
        </form>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-[var(--color-background)] text-[var(--color-foreground)]">
      <header className="sticky top-0 z-10 flex min-h-16 flex-wrap items-center justify-between gap-3 border-b border-[var(--color-control-border)] bg-[var(--color-card)] px-4 py-2 md:px-6 lg:px-8">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="font-mono-metric text-lg font-bold text-[var(--color-primary)]">
            DocPrint Admin
          </h1>
          <span
            role="status"
            aria-atomic="true"
            className="min-w-0 truncate rounded bg-[var(--color-muted)] px-2.5 py-1 text-xs font-semibold text-[var(--color-foreground)]"
          >
            {proposals.length} pending AI proposals · {aiPaused ? 'AI PAUSED' : aiMode}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(['OFF', 'SUGGEST_ONLY', 'ASK_PER_JOB'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => void patchAi({ mode })}
              aria-pressed={aiMode === mode}
              className={`min-h-9 rounded border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2 ${
                aiMode === mode
                  ? 'border-[var(--color-primary)] bg-[var(--color-primary)] text-white'
                  : 'border-[var(--color-control-border)] bg-white text-[var(--color-foreground)]'
              }`}
            >
              {mode}
            </button>
          ))}
          <button
            type="button"
            onClick={() => void patchAi({ paused: !aiPaused })}
            className={`min-h-9 rounded px-3 text-xs font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2 ${
              aiPaused
                ? 'bg-[var(--color-accent)] text-black'
                : 'bg-[var(--color-destructive)] text-white'
            }`}
          >
            {aiPaused ? 'RESUME AI' : 'PAUSE ALL AI'}
          </button>
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="min-h-9 rounded border border-[var(--color-control-border)] bg-white px-3 text-xs font-semibold text-[var(--color-foreground)]"
          >
            Sign out{role ? ` (${role})` : ''}
          </button>
        </div>
      </header>

      {aiPaused && (
        <div
          role="alert"
          className="border-b border-[var(--color-control-border)] bg-[var(--color-accent)] px-4 py-2 text-sm font-bold text-black md:px-6 lg:px-8"
        >
          AI kill switch active — zero Vision/LLM calls will be dispatched until resumed by owner.
        </div>
      )}

      {actionError && (
        <div
          role="alert"
          className="border-b border-[var(--color-destructive)] bg-white px-4 py-2 text-xs font-semibold text-[var(--color-destructive)] md:px-6 lg:px-8"
        >
          {actionError}
        </div>
      )}

      {actionInfo && (
        <div
          role="status"
          className="font-mono-metric border-b border-[var(--color-control-border)] bg-[var(--color-muted)] px-4 py-2 text-xs font-semibold text-[var(--color-primary)] md:px-6 lg:px-8"
        >
          {actionInfo}
        </div>
      )}

      <main className="mx-auto grid max-w-7xl gap-4 px-4 py-6 md:grid-cols-3 md:px-6 lg:px-8">
        <section className="rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
              Live Token Queue &amp; Wipe Desk
            </h2>
            <span className="text-xs text-[var(--color-muted-foreground)]">{syncNote}</span>
          </div>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-[var(--color-border)] text-xs text-[var(--color-muted-foreground)]">
                <tr>
                  <th className="py-2 pr-3">Token</th>
                  <th className="py-2 pr-3">Kind</th>
                  <th className="py-2 pr-3">Status</th>
                  <th className="py-2 pr-3">Pay</th>
                  <th className="py-2 pr-3">Total</th>
                  <th className="py-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {jobs.length === 0 ? (
                  <tr className="border-b border-[var(--color-border)]">
                    <td className="font-mono-metric py-2 pr-3 font-semibold">#000</td>
                    <td colSpan={5} className="py-2 text-[var(--color-muted-foreground)]">
                      No active jobs in queue.
                    </td>
                  </tr>
                ) : (
                  jobs.map((j) => (
                    <tr key={j.id} className="border-b border-[var(--color-border)]">
                      <td className="font-mono-metric py-2 pr-3 font-semibold">{j.queueCode}</td>
                      <td className="py-2 pr-3">{j.kind}</td>
                      <td className="py-2 pr-3">{j.status}</td>
                      <td className="py-2 pr-3 text-xs">{j.paymentStatus}</td>
                      <td className="font-mono-metric py-2 pr-3">₹{j.estimatedTotalInr}</td>
                      <td className="py-2">
                        {!j.wipedAt && (
                          <div className="flex flex-wrap gap-1">
                            <button type="button" onClick={() => void markPaid(j, 'upi')} className="rounded border border-[var(--color-control-border)] px-2 py-0.5 text-xs font-semibold">UPI</button>
                            <button type="button" onClick={() => void markPaid(j, 'cash')} className="rounded border border-[var(--color-control-border)] px-2 py-0.5 text-xs font-semibold">Cash</button>
                            <button type="button" onClick={() => void issueGrant(j, 'print_only')} className="rounded bg-[var(--color-primary)] px-2 py-0.5 text-xs font-semibold text-white">Print</button>
                            <button type="button" onClick={() => void issueGrant(j, 'download_once')} className="rounded bg-[var(--color-secondary)] px-2 py-0.5 text-xs font-bold text-black">1× PDF</button>
                            <button type="button" onClick={() => void renderReceipt(j, 58)} className="rounded border border-[var(--color-control-border)] px-2 py-0.5 text-xs">58mm</button>
                            <button type="button" onClick={() => void wipe(j.id)} className="rounded border border-[var(--color-destructive)] px-2 py-0.5 text-xs font-semibold text-[var(--color-destructive)]">Wipe</button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <p className="font-mono-metric mt-3 text-xs text-[var(--color-muted-foreground)]">
            CR80 lock: {CR80_MM.width}×{CR80_MM.height} mm · Queue engine: pg-boss · Logs: India 180d
          </p>
        </section>

        <section className="flex flex-col gap-4">
          <div className="rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
              Zero-PII Daily Ops Summary
            </h2>
            {ops ? (
              <dl className="mt-2 grid grid-cols-2 gap-2 text-xs">
                <div>
                  <dt className="text-[var(--color-muted-foreground)]">Jobs Today</dt>
                  <dd className="font-mono-metric text-sm font-bold">{ops.totalJobs}</dd>
                </div>
                <div>
                  <dt className="text-[var(--color-muted-foreground)]">Wiped</dt>
                  <dd className="font-mono-metric text-sm font-bold">{ops.wipedJobs}</dd>
                </div>
                <div className="col-span-2">
                  <dt className="text-[var(--color-muted-foreground)]">Collected Revenue</dt>
                  <dd className="font-mono-metric text-sm font-bold">₹{ops.totalRevenueInr.toFixed(2)}</dd>
                </div>
              </dl>
            ) : (
              <p className="mt-2 text-xs text-[var(--color-muted-foreground)]">
                Counters only — zero customer names, phones, or document text stored.
              </p>
            )}
          </div>

          <div className="rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
              Daily AI Spend Cap
            </h2>
            <p className="font-mono-metric mt-2 text-sm font-semibold">
              ${spentUsd.toFixed(3)} / ${budgetUsd.toFixed(2)} ({pct}%)
            </p>
            <div className="mt-2 h-2 w-full overflow-hidden rounded bg-[var(--color-muted)]">
              <div
                className={`h-full ${pct >= 80 ? 'bg-[var(--color-accent)]' : 'bg-[var(--color-primary)]'}`}
                style={{ width: `${pct}%` }}
              />
            </div>
          </div>

          <div className="rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
              AI Proposal Inbox
            </h2>
            {proposals.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--color-muted-foreground)]">
                No pending proposals. AI never acts without approval.
              </p>
            ) : (
              <ul className="mt-2 flex flex-col gap-2">
                {proposals.map((p) => (
                  <li key={p.id} className="rounded border border-[var(--color-border)] p-2 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono-metric font-bold">{p.category}</span>
                      <span className="font-mono-metric text-[var(--color-muted-foreground)]">
                        {Math.round(p.confidence * 100)}% · ${p.estimatedCostUsd.toFixed(4)}
                      </span>
                    </div>
                    <p className="mt-1">{p.summary}</p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() => void decide(p, 'approved')}
                        className="rounded bg-[var(--color-secondary)] px-2 py-1 font-bold text-black"
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        onClick={() => void decide(p, 'rejected')}
                        className="rounded border border-[var(--color-destructive)] px-2 py-1 font-semibold text-[var(--color-destructive)]"
                      >
                        Reject
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
            <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
              Forbidden Autonomous Actions
            </h2>
              <div className="mt-2 flex flex-wrap gap-1.5">
              {AI_FORBIDDEN_ACTIONS.map((act) => (
                <span
                  key={act}
                  className="font-mono-metric min-w-0 truncate rounded bg-[var(--color-muted)] px-2 py-0.5 text-xs font-medium text-[var(--color-foreground)]"
                >
                  {act}
                </span>
              ))}
            </div>
          </div>

          {role === 'owner' && (
            <form onSubmit={(e) => void saveUpi(e)} className="flex flex-col gap-2 rounded-lg border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
              <h2 className="text-sm font-bold uppercase tracking-wide text-[var(--color-primary)]">
                Owner UPI Settings
              </h2>
              <input type="text" required placeholder="shop@okaxis" aria-label="UPI VPA" value={upiVpa} onChange={(e) => setUpiVpa(e.target.value)} className="min-h-9 rounded border border-[var(--color-control-border)] px-2 text-xs" />
              <input type="text" placeholder="Merchant Code (optional, enables mobile Intent)" aria-label="Merchant Code" value={upiMc} onChange={(e) => setUpiMc(e.target.value)} className="min-h-9 rounded border border-[var(--color-control-border)] px-2 text-xs" />
              <button type="submit" className="min-h-9 rounded bg-[var(--color-primary)] px-3 text-xs font-bold text-white">Save UPI (Audit Logged)</button>
              <button type="button" onClick={() => void loadAuditLogs()} className="min-h-9 rounded border border-[var(--color-control-border)] px-3 text-xs font-semibold">Load Audit Logs</button>
              {auditLogs.length > 0 && (
                <ul className="max-h-36 overflow-y-auto border-t border-[var(--color-border)] pt-2 text-[11px] font-mono-metric">
                  {auditLogs.slice(0, 12).map((l) => (
                    <li key={l.id}>{l.action} · {l.actorType}</li>
                  ))}
                </ul>
              )}
            </form>
          )}
        </section>
      </main>
    </div>
  );
}
