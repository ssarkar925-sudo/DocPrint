import { useState } from 'react';
import {
  CONSENT_NOTICE_VERSION,
  UIDAI_PVC_WARNING,
  computePrintEstimateInr,
  type JobKind,
  type Locale,
  type ProjectLayoutPreset,
} from '@docprint/shared-public';

interface QuickFlowProps {
  apiBase: string;
  locale: Locale;
  kind: 'plain_pdf' | 'passport' | 'enhanced_doc' | 'collage';
  onPreviewReady: (blob: Blob, queueCode: string, jobId: string, token: string, priceInr: number) => void;
  onSubmitted: (queueCode: string, priceInr: number) => void;
}

const VISA_SIZES = [
  { id: 'in', label: 'India 35×45 mm', packPrice: 40 },
  { id: 'us', label: 'US 2×2" (No glasses)', packPrice: 60 },
  { id: 'uk', label: 'UK / Schengen 35×45 mm', packPrice: 50 },
  { id: 'ca', label: 'Canada 50×70 mm', packPrice: 60 },
  { id: 'ae', label: 'UAE 43×55 mm', packPrice: 50 },
];

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

export function QuickFlows({ apiBase, locale, kind, onPreviewReady, onSubmitted }: QuickFlowProps) {
  const [bwPages, setBwPages] = useState(1);
  const [colorPages, setColorPages] = useState(0);
  const [copies, setCopies] = useState(1);
  const [nup, setNup] = useState<'1' | '2' | '4' | '6'>('1');
  const [duplex, setDuplex] = useState(false);
  const [lamination, setLamination] = useState(false);
  const [spiral, setSpiral] = useState(false);
  const [visaId, setVisaId] = useState('in');
  const [packCount, setPackCount] = useState<4 | 8 | 16>(4);
  const [grid, setGrid] = useState<ProjectLayoutPreset>('a4_4up');
  const [maskedCopy, setMaskedCopy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const totalPdf = computePrintEstimateInr({
    bwPages,
    colorPages,
    copies,
    laminationA4: lamination,
    spiralBinding: spiral,
  });

  const activeVisa = VISA_SIZES.find((v) => v.id === visaId) ?? VISA_SIZES[0]!;
  const passportPrice = activeVisa.packPrice * (packCount === 16 ? 3 : packCount === 8 ? 2 : 1);

  async function submitPlainPdf() {
    setBusy(true);
    setErr('');
    try {
      const createdRes = await fetch(`${apiBase}/v1/customer/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopSlug: 'pilot', locale, consentNoticeVersion: CONSENT_NOTICE_VERSION, kind: 'plain_pdf' }),
      });
      if (!createdRes.ok) throw new Error('API unavailable.');
      const created = (await createdRes.json()) as { jobId: string; queueCode: string; jobToken: string };
      const subRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/submit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${created.jobToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bwPages,
          colorPages,
          copies,
          laminationA4: lamination,
          spiralBinding: spiral,
          customerNote: `N-up:${nup} Duplex:${duplex ? 'yes' : 'no'}`,
        }),
      });
      if (!subRes.ok) throw new Error('Submit failed.');
      const data = (await subRes.json()) as { queueCode: string; estimatedTotalInr: number };
      onSubmitted(data.queueCode, data.estimatedTotalInr);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed.');
    } finally {
      setBusy(false);
    }
  }

  async function renderImageFlow(targetKind: JobKind, layoutPreset: ProjectLayoutPreset, priceInr: number, caption?: string) {
    if (!file) return;
    setBusy(true);
    setErr('');
    try {
      const contentType = file.type || 'image/jpeg';
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        throw new Error('Choose a JPEG, PNG, or WebP photo.');
      }
      if (file.size > 8 * 1024 * 1024) {
        throw new Error('Photo must be under 8 MB for inline dev upload.');
      }
      const createdRes = await fetch(`${apiBase}/v1/customer/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shopSlug: 'pilot', locale, consentNoticeVersion: CONSENT_NOTICE_VERSION, kind: targetKind }),
      });
      if (!createdRes.ok) throw new Error('API unavailable.');
      const created = (await createdRes.json()) as { jobId: string; queueCode: string; jobToken: string };
      const auth = { Authorization: `Bearer ${created.jobToken}`, 'Content-Type': 'application/json' };

      const presignRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/items/presign`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ filename: file.name, contentType, exactByteLength: file.size, kind: targetKind }),
      });
      if (!presignRes.ok) throw new Error('Could not reserve upload slot.');
      const { itemId } = (await presignRes.json()) as { itemId: string };

      const contentBase64 = await fileToBase64(file);
      const upRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/items/${itemId}/upload`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ contentBase64, contentType }),
      });
      if (!upRes.ok) throw new Error('Upload failed.');

      const mode = targetKind === 'enhanced_doc' ? 'crisp_bw' : 'enhanced_color';
      const procRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/items/${itemId}/process`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ mode, layoutPreset, cutGuides: true, caption }),
      });
      if (!procRes.ok) throw new Error('Preview render failed.');

      const prevRes = await fetch(`${apiBase}/v1/customer/jobs/${created.jobId}/preview`, {
        headers: { Authorization: `Bearer ${created.jobToken}` },
      });
      if (!prevRes.ok) throw new Error('Could not fetch preview.');
      onPreviewReady(await prevRes.blob(), created.queueCode, created.jobId, created.jobToken, priceInr);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Preview failed.');
    } finally {
      setBusy(false);
    }
  }

  if (kind === 'plain_pdf') {
    return (
      <section className="flex flex-col gap-3 rounded-xl border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
        <h3 className="text-sm font-bold text-[var(--color-primary)]">Quick Print PDF (Mixed Pages &amp; Finishing)</h3>
        <div className="grid grid-cols-3 gap-2 text-xs">
          <label className="flex flex-col gap-1">
            B&amp;W pages
            <input type="number" min={0} value={bwPages} onChange={(e) => setBwPages(Math.max(0, Number(e.target.value)))} className="min-h-11 rounded border border-[var(--color-control-border)] px-2 text-sm" />
          </label>
          <label className="flex flex-col gap-1">
            Color pages
            <input type="number" min={0} value={colorPages} onChange={(e) => setColorPages(Math.max(0, Number(e.target.value)))} className="min-h-11 rounded border border-[var(--color-control-border)] px-2 text-sm" />
          </label>
          <label className="flex flex-col gap-1">
            Copies
            <input type="number" min={1} max={500} value={copies} onChange={(e) => setCopies(Math.max(1, Number(e.target.value)))} className="min-h-11 rounded border border-[var(--color-control-border)] px-2 text-sm" />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          {(['1', '2', '4', '6'] as const).map((n) => (
            <button key={n} type="button" onClick={() => setNup(n)} aria-pressed={nup === n} className={`min-h-10 rounded border px-3 text-xs font-semibold ${nup === n ? 'bg-[var(--color-primary)] text-white' : 'border-[var(--color-control-border)] bg-white'}`}>
              {n}-up
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-4 text-xs">
          <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={duplex} onChange={(e) => setDuplex(e.target.checked)} /> Duplex (both sides)</label>
          <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={lamination} onChange={(e) => setLamination(e.target.checked)} /> Lamination (+₹30)</label>
          <label className="flex min-h-10 items-center gap-2"><input type="checkbox" checked={spiral} onChange={(e) => setSpiral(e.target.checked)} /> Spiral Binding (+₹40)</label>
        </div>
        {err && <p role="alert" className="text-xs text-[var(--color-destructive)]">{err}</p>}
        <button type="button" disabled={busy || bwPages + colorPages === 0} onClick={() => void submitPlainPdf()} className="min-h-12 w-full rounded-lg bg-[var(--color-accent)] px-4 text-sm font-bold text-black disabled:opacity-50">
          {busy ? 'Sending...' : `Get Token · Est. ₹${totalPdf}`}
        </button>
      </section>
    );
  }

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
      <h3 className="text-sm font-bold text-[var(--color-primary)]">
        {kind === 'passport' ? 'Passport & Visa Photo Sheet' : kind === 'enhanced_doc' ? 'ID Front + Back (CR80 Paper Sheet)' : 'Photo Collage Grid'}
      </h3>

      {kind === 'enhanced_doc' && (
        <p role="note" className="rounded-lg border border-[var(--color-destructive)] bg-white p-2 text-xs text-[var(--color-destructive)]">
          {UIDAI_PVC_WARNING}
        </p>
      )}

      {kind === 'passport' && (
        <>
          <div className="flex flex-wrap gap-2">
            {VISA_SIZES.map((v) => (
              <button key={v.id} type="button" onClick={() => setVisaId(v.id)} aria-pressed={visaId === v.id} className={`min-h-10 rounded border px-2.5 text-xs font-semibold ${visaId === v.id ? 'bg-[var(--color-primary)] text-white' : 'border-[var(--color-control-border)] bg-white'}`}>
                {v.label}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            {([4, 8, 16] as const).map((cnt) => (
              <button key={cnt} type="button" onClick={() => setPackCount(cnt)} aria-pressed={packCount === cnt} className={`min-h-10 flex-1 rounded border text-xs font-semibold ${packCount === cnt ? 'bg-[var(--color-secondary)] text-white' : 'border-[var(--color-control-border)] bg-white'}`}>
                {cnt}-pack
              </button>
            ))}
          </div>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            AI suit/attire overlays are disabled by default — strict biometric visas (US/UK/Canada) may reject edited photos.
          </p>
        </>
      )}

      {kind === 'collage' && (
        <div className="flex flex-wrap gap-2">
          {(['a4_2up', 'a4_4up', 'a4_6up', 'a4_9up'] as const).map((g) => (
            <button key={g} type="button" onClick={() => setGrid(g)} aria-pressed={grid === g} className={`min-h-10 rounded border px-3 text-xs font-semibold ${grid === g ? 'bg-[var(--color-primary)] text-white' : 'border-[var(--color-control-border)] bg-white'}`}>
              {g.replace('a4_', '').toUpperCase()}
            </button>
          ))}
        </div>
      )}

      {kind === 'enhanced_doc' && (
        <label className="flex min-h-10 items-center gap-2 text-xs">
          <input type="checkbox" checked={maskedCopy} onChange={(e) => setMaskedCopy(e.target.checked)} />
          Request operator-assisted Masked Copy (XXXX-XXXX-1234 — never auto-redacted)
        </label>
      )}

      <label className="flex min-h-12 cursor-pointer items-center justify-center rounded-lg border-2 border-dashed border-[var(--color-secondary)] bg-[var(--color-muted)] px-4 text-sm font-semibold text-[var(--color-primary)]">
        <span>{file ? file.name : 'Capture / Choose Photo'}</span>
        <input type="file" accept="image/jpeg,image/png,image/webp" capture="environment" className="sr-only" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>

      {err && <p role="alert" className="text-xs text-[var(--color-destructive)]">{err}</p>}
      <button
        type="button"
        disabled={!file || busy}
        onClick={() => {
          if (kind === 'passport') void renderImageFlow('passport', packCount === 4 ? 'a4_4up' : packCount === 8 ? 'a4_9up' : 'a4_12up', passportPrice, activeVisa.label);
          else if (kind === 'enhanced_doc') void renderImageFlow('enhanced_doc', 'a4_2up', 10, maskedCopy ? 'Masked Copy Requested' : 'CR80 Paper Printout');
          else void renderImageFlow('collage', grid, 20, 'Collage Sheet');
        }}
        className="min-h-12 w-full rounded-lg bg-[var(--color-primary)] px-4 text-sm font-bold text-white disabled:opacity-50"
      >
        {busy ? 'Rendering watermarked preview...' : `Preview Watermarked Sheet`}
      </button>
    </section>
  );
}
