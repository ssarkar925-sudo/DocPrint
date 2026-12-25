import { useState } from 'react';
import {
  CONSENT_NOTICE_VERSION,
  CV_CATEGORIES,
  getFeaturedTemplates,
  getTemplatesByCategory,
  type CvCategoryId,
  type CvDraftSections,
  type Locale,
} from '@docprint/shared-public';

interface CvStudioProps {
  apiBase: string;
  locale: Locale;
  onPreviewReady: (
    blob: Blob,
    queueCode: string,
    jobId: string,
    token: string,
    priceInr: number,
    templateId: string,
  ) => void;
}

export function CvStudio({ apiBase, locale, onPreviewReady }: CvStudioProps) {
  const [category, setCategory] = useState<CvCategoryId>('fresher');
  const [showAll, setShowAll] = useState(false);
  const featured = getFeaturedTemplates(category);
  const list = showAll ? getTemplatesByCategory(category) : featured;
  const [templateId, setTemplateId] = useState(featured[0]?.id ?? 'tpl_S1_P05');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [sections, setSections] = useState<CvDraftSections>({
    fullName: '',
    headline: '',
    phone: '',
    email: '',
    summary: '',
    experience: '',
    education: '',
    skills: '',
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const activeCat = CV_CATEGORIES.find((c) => c.id === category)!;

  function selectCategory(id: CvCategoryId) {
    setCategory(id);
    setShowAll(false);
    const first = getFeaturedTemplates(id)[0];
    if (first) setTemplateId(first.id);
  }

  async function renderPreview() {
    if (!sections.fullName.trim()) {
      setErr('Please enter your full name in Step 1.');
      setStep(1);
      return;
    }
    setBusy(true);
    setErr('');
    try {
      const createdRes = await fetch(`${apiBase}/v1/customer/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopSlug: 'pilot',
          locale,
          consentNoticeVersion: CONSENT_NOTICE_VERSION,
          kind: 'cv',
        }),
      });
      if (!createdRes.ok) throw new Error('API unavailable — start API in dev mode.');
      const created = (await createdRes.json()) as { jobId: string; queueCode: string; jobToken: string };

      const prevRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/cv/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.jobToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId, locale, sections }),
      });
      if (!prevRes.ok) throw new Error('Could not render CV preview.');
      const meta = (await prevRes.json()) as { priceInr: number };

      const imgRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/preview`, {
        headers: { Authorization: `Bearer ${created.jobToken}` },
      });
      if (!imgRes.ok) throw new Error('Could not fetch watermarked preview.');
      onPreviewReady(await imgRes.blob(), created.queueCode, created.jobId, created.jobToken, meta.priceInr, templateId);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Preview failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-4 rounded-xl border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-[var(--color-primary)]">CV / Bio-Data Studio (120 Templates)</h3>
        <span className="rounded bg-[var(--color-muted)] px-2 py-0.5 text-xs font-bold text-[var(--color-primary)]">
          Print ₹{activeCat.defaultPriceInr} · PDF +₹20
        </span>
      </div>

      <p className="text-xs text-[var(--color-muted-foreground)]">
        Preview is watermarked so you can check spelling &amp; layout FREE before paying at the counter.
      </p>

      <div className="flex flex-wrap gap-2">
        {CV_CATEGORIES.map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => selectCategory(c.id)}
            aria-pressed={category === c.id}
            className={`min-h-10 rounded-lg border px-2.5 text-xs font-semibold ${
              category === c.id
                ? 'border-[var(--color-primary)] bg-[var(--color-primary)] text-white'
                : 'border-[var(--color-control-border)] bg-white text-[var(--color-foreground)]'
            }`}
          >
            {c.label}
          </button>
        ))}
      </div>

      <div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {list.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTemplateId(t.id)}
              aria-pressed={templateId === t.id}
              className={`flex min-h-16 flex-col items-start rounded-lg border p-2.5 text-left text-xs ${
                templateId === t.id
                  ? 'border-[var(--color-secondary)] bg-[var(--color-muted)]'
                  : 'border-[var(--color-control-border)] bg-white'
              }`}
            >
              <span className="mb-1 inline-block h-2 w-8 rounded" style={{ backgroundColor: t.primaryHex }} />
              <span className="font-semibold text-[var(--color-foreground)]">{t.name}</span>
              <span className="text-[var(--color-muted-foreground)]">
                {t.isAtsSafe ? 'ATS safe' : t.inkSaver ? 'Ink-saver' : `₹${t.priceInr}`}
              </span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => setShowAll((s) => !s)}
          className="mt-2 min-h-10 text-xs font-semibold text-[var(--color-secondary)] underline"
        >
          {showAll ? 'Show top 3 picks' : 'See all 12 in this category'}
        </button>
      </div>

      <div className="flex gap-2">
        {([1, 2, 3] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setStep(s)}
            className={`min-h-10 flex-1 rounded-lg border text-xs font-semibold ${
              step === s
                ? 'border-[var(--color-primary)] bg-[var(--color-muted)] text-[var(--color-primary)]'
                : 'border-[var(--color-border)] bg-white text-[var(--color-muted-foreground)]'
            }`}
          >
            {s === 1 ? '1. Contact' : s === 2 ? '2. Experience' : '3. Education'}
          </button>
        ))}
      </div>

      {step === 1 && (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            type="text"
            placeholder="Full Name *"
            value={sections.fullName}
            onChange={(e) => setSections({ ...sections, fullName: e.target.value })}
            className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm"
          />
          <input
            type="text"
            placeholder="Title / Headline"
            value={sections.headline ?? ''}
            onChange={(e) => setSections({ ...sections, headline: e.target.value })}
            className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm"
          />
          <input
            type="tel"
            inputMode="tel"
            placeholder="Phone (optional)"
            value={sections.phone ?? ''}
            onChange={(e) => setSections({ ...sections, phone: e.target.value })}
            className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm"
          />
          <input
            type="email"
            placeholder="Email (optional)"
            value={sections.email ?? ''}
            onChange={(e) => setSections({ ...sections, email: e.target.value })}
            className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm"
          />
        </div>
      )}

      {step === 2 && (
        <div className="flex flex-col gap-2">
          <textarea
            rows={2}
            placeholder="Short summary"
            value={sections.summary ?? ''}
            onChange={(e) => setSections({ ...sections, summary: e.target.value })}
            className="rounded-lg border border-[var(--color-control-border)] px-3 py-2 text-sm"
          />
          <textarea
            rows={3}
            placeholder="Experience / Projects"
            value={sections.experience ?? ''}
            onChange={(e) => setSections({ ...sections, experience: e.target.value })}
            className="rounded-lg border border-[var(--color-control-border)] px-3 py-2 text-sm"
          />
        </div>
      )}

      {step === 3 && (
        <div className="flex flex-col gap-2">
          <textarea
            rows={3}
            placeholder="Education (Degree, College, Year)"
            value={sections.education ?? ''}
            onChange={(e) => setSections({ ...sections, education: e.target.value })}
            className="rounded-lg border border-[var(--color-control-border)] px-3 py-2 text-sm"
          />
          <input
            type="text"
            placeholder="Skills (comma-separated)"
            value={sections.skills ?? ''}
            onChange={(e) => setSections({ ...sections, skills: e.target.value })}
            className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm"
          />
        </div>
      )}

      {err && (
        <p role="alert" className="rounded-lg border border-[var(--color-destructive)] p-2 text-xs text-[var(--color-destructive)]">
          {err}
        </p>
      )}

      <button
        type="button"
        disabled={busy}
        onClick={() => void renderPreview()}
        className="min-h-12 w-full rounded-lg bg-[var(--color-primary)] px-4 text-sm font-bold text-white disabled:opacity-50"
      >
        {busy ? 'Rendering protected preview...' : `Preview A4 CV (₹${activeCat.defaultPriceInr} at counter)`}
      </button>
    </section>
  );
}
