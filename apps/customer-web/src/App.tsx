import { useEffect, useRef, useState } from 'react';
import {
  CONSENT_NOTICE,
  CONSENT_NOTICE_VERSION,
  EXAM_PRESETS,
  computePrintEstimateInr,
  type JobKind,
  type Locale,
  type ProjectLayoutPreset,
  type SchoolProjectMode,
} from '@docprint/shared-public';
import { CvStudio } from './CvStudio';
import { QuickFlows } from './QuickFlows';

const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? 'http://localhost:4000';

const INTENTS: { kind: JobKind; title: string; subtitle: string; badge: string }[] = [
  { kind: 'plain_pdf', title: 'Quick Print PDF', subtitle: 'B&W, Color, Duplex, N-up', badge: '2 taps' },
  { kind: 'passport', title: 'Passport Photo', subtitle: '35x45mm & visa sizes', badge: 'From ₹40' },
  { kind: 'enhanced_doc', title: 'ID Front + Back', subtitle: 'Paper printout / masked copy', badge: 'CR80' },
  { kind: 'school_project', title: 'School Project Photo', subtitle: 'Camera / scan, Color or B&W', badge: 'NEW' },
  { kind: 'cv', title: 'CV / Bio-Data', subtitle: '120 templates, EN / HI / BN', badge: 'From ₹29' },
  { kind: 'collage', title: 'Photo Collage', subtitle: '2, 4, 6, 9-up grid sheets', badge: '300 DPI' },
];

const SCHOOL_MODES: { id: SchoolProjectMode; label: string }[] = [
  { id: 'original_color', label: 'Original Color' },
  { id: 'enhanced_color', label: 'Enhanced Color' },
  { id: 'natural_grayscale', label: 'Grayscale' },
  { id: 'crisp_bw', label: 'Crisp B&W' },
];

const LAYOUT_OPTIONS: { id: ProjectLayoutPreset; label: string }[] = [
  { id: 'a4_1up', label: 'Full A4' },
  { id: 'a4_2up', label: '2-up' },
  { id: 'a4_4up', label: '4-up' },
  { id: 'a4_6up', label: '6-up' },
  { id: 'a4_9up', label: '9-up' },
  { id: 'a4_12up', label: '12-up' },
  { id: 'custom_6x8cm', label: '6x8 cm' },
  { id: 'custom_8x10cm', label: '8x10 cm' },
];

// Fast native base64 encoding via FileReader (avoids O(n^2) btoa string concat freeze on mobile)
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Could not read file.'));
    reader.readAsDataURL(file);
  });
}

// Client-side deterrence canvas (hard protection is the server-side burned-in <=800px watermark).
function ProtectedPreviewCanvas({ blob }: { blob: Blob }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [obscured, setObscured] = useState(false);

  useEffect(() => {
    const onVis = () => setObscured(document.hidden);
    const onBlur = () => setObscured(true);
    const onFocus = () => setObscured(false);
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    createImageBitmap(blob)
      .then((bmp) => {
        if (cancelled || !canvasRef.current) {
          bmp.close();
          return;
        }
        const canvas = canvasRef.current;
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        const ctx = canvas.getContext('2d');
        ctx?.drawImage(bmp, 0, 0);
        bmp.close();
      })
      .catch(() => {
        // Ignore corrupted/aborted preview bitmap decode
      });
    return () => {
      cancelled = true;
    };
  }, [blob]);

  return (
    <div
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
      className="relative overflow-hidden rounded-lg border border-[var(--color-control-border)] bg-white select-none"
    >
      <canvas
        ref={canvasRef}
        aria-label="Watermarked print preview"
        className={`pointer-events-none block h-auto w-full ${obscured ? 'blur-lg' : ''}`}
      />
      <p className="border-t border-[var(--color-border)] bg-[var(--color-muted)] px-3 py-2 text-xs text-[var(--color-primary)]">
        Preview watermarked so you can check layout free before paying — clean 300 DPI print at counter.
      </p>
    </div>
  );
}

export function App() {
  const [locale, setLocale] = useState<Locale>('en');
  const [consented, setConsented] = useState(false);
  const [selectedKind, setSelectedKind] = useState<JobKind | null>(null);
  const [schoolMode, setSchoolMode] = useState<SchoolProjectMode>('crisp_bw');
  const [layoutPreset, setLayoutPreset] = useState<ProjectLayoutPreset>('a4_4up');
  const [cutGuides, setCutGuides] = useState(true);
  const [caption, setCaption] = useState('');
  const [headerStrip, setHeaderStrip] = useState('');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [jobState, setJobState] = useState<{ jobId: string; queueCode: string; token: string } | null>(null);
  const [cvPriceInr, setCvPriceInr] = useState(29);
  const [cvTemplateId, setCvTemplateId] = useState<string | undefined>(undefined);
  const [submitted, setSubmitted] = useState(false);
  const [helpPinged, setHelpPinged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [lamination, setLamination] = useState(false);
  const [digitalUnlock, setDigitalUnlock] = useState(false);
  const notice = CONSENT_NOTICE[locale];

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  function resetDraft() {
    setPreviewBlob(null);
    setJobState(null);
    setSubmitted(false);
    setStatusMsg('');
    setErrorMsg('');
  }

  function selectIntent(kind: JobKind) {
    if (kind !== selectedKind) {
      resetDraft();
      setSelectedFile(null);
    }
    setSelectedKind(kind);
  }

  const isColor = schoolMode === 'original_color' || schoolMode === 'enhanced_color';
  const estTotal = computePrintEstimateInr({
    bwPages: isColor ? 0 : 1,
    colorPages: isColor ? 1 : 0,
    copies: 1,
    laminationA4: lamination,
    digitalUnlock,
  });

  async function handleGeneratePreview() {
    if (!selectedFile) return;
    setBusy(true);
    setErrorMsg('');
    setStatusMsg('Uploading & rendering watermarked preview...');
    try {
      const createdRes = await fetch(`${API_BASE}/v1/customer/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopSlug: 'pilot',
          locale,
          consentNoticeVersion: CONSENT_NOTICE_VERSION,
          kind: 'school_project',
        }),
      });
      if (!createdRes.ok) throw new Error('API unavailable — start API in dev mode.');
      const created = (await createdRes.json()) as { jobId: string; queueCode: string; jobToken: string };
      const auth = { Authorization: `Bearer ${created.jobToken}`, 'Content-Type': 'application/json' };

      const contentType = selectedFile.type || 'image/jpeg';
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        throw new Error('Please choose a JPEG, PNG, or WebP photo.');
      }
      if (selectedFile.size > 8 * 1024 * 1024) {
        throw new Error('Photo must be under 8 MB for inline dev upload.');
      }

      const presignRes = await fetch(`${API_BASE}/v1/customer/jobs/${created.jobId}/items/presign`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({
          filename: selectedFile.name,
          contentType,
          exactByteLength: selectedFile.size,
          kind: 'school_project',
        }),
      });
      if (!presignRes.ok) throw new Error('Could not reserve upload slot.');
      const { itemId } = (await presignRes.json()) as { itemId: string };

      const contentBase64 = await fileToBase64(selectedFile);
      const upRes = await fetch(`${API_BASE}/v1/customer/jobs/${created.jobId}/items/${itemId}/upload`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ contentBase64, contentType }),
      });
      if (!upRes.ok) throw new Error('Upload failed.');

      const procRes = await fetch(`${API_BASE}/v1/customer/jobs/${created.jobId}/items/${itemId}/process`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ mode: schoolMode, layoutPreset, cutGuides, caption, headerStrip }),
      });
      if (!procRes.ok) throw new Error('Preview render failed.');

      const prevRes = await fetch(`${API_BASE}/v1/customer/jobs/${created.jobId}/preview`, {
        headers: { Authorization: `Bearer ${created.jobToken}` },
      });
      if (!prevRes.ok) throw new Error('Could not load protected preview.');
      setPreviewBlob(await prevRes.blob());
      setJobState({ jobId: created.jobId, queueCode: created.queueCode, token: created.jobToken });
      setStatusMsg(`Preview ready · Token ${created.queueCode}`);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Something went wrong.');
      setStatusMsg('');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitOrder() {
    if (!jobState) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await fetch(`${API_BASE}/v1/customer/jobs/${jobState.jobId}/submit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jobState.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bwPages: isColor ? 0 : 1,
          colorPages: isColor ? 1 : 0,
          copies: 1,
          laminationA4: lamination,
          digitalUnlock,
        }),
      });
      if (!res.ok) throw new Error('Submit failed.');
      const data = (await res.json()) as { queueCode: string; estimatedTotalInr: number };
      setSubmitted(true);
      setStatusMsg(`Submitted! Show Token ${data.queueCode} at counter (₹${data.estimatedTotalInr}).`);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Submit failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col gap-6 px-4 py-6">
      <header className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] pb-4">
        <div className="min-w-0">
          <h1 className="text-xl font-bold tracking-tight text-[var(--color-primary)]">DocPrint</h1>
          <p className="text-sm text-[var(--color-muted-foreground)]">Zero-login · Auto-deleted in 24h</p>
        </div>
        <nav aria-label="Language" className="flex shrink-0 gap-2">
          {(['en', 'hi', 'bn'] as const).map((lang) => (
            <button
              key={lang}
              type="button"
              onClick={() => setLocale(lang)}
              aria-pressed={locale === lang}
              className={`min-h-12 min-w-12 rounded-lg border px-3 text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2 ${
                locale === lang
                  ? 'border-[var(--color-primary)] bg-[var(--color-primary)] text-white'
                  : 'border-[var(--color-control-border)] bg-white text-[var(--color-foreground)]'
              }`}
            >
              {lang === 'en' ? 'EN' : lang === 'hi' ? 'हिं' : 'বাং'}
            </button>
          ))}
        </nav>
      </header>

      {!consented ? (
        <section
          aria-labelledby="consent-title"
          className="rounded-xl border border-[var(--color-control-border)] bg-[var(--color-card)] p-5 shadow-sm"
        >
          <h2 id="consent-title" className="text-base font-bold text-[var(--color-primary)]">
            {notice.title}
          </h2>
          <p className="mt-2 text-sm text-[var(--color-foreground)]">{notice.body}</p>
          <button
            type="button"
            onClick={() => setConsented(true)}
            className="mt-4 min-h-12 w-full rounded-lg bg-[var(--color-accent)] px-4 text-sm font-bold text-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
          >
            {notice.cta}
          </button>
        </section>
      ) : (
        <>
          <section aria-labelledby="intent-title" className="flex flex-col gap-3">
            <h2 id="intent-title" className="text-base font-bold text-[var(--color-foreground)]">
              What do you want to print?
            </h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {INTENTS.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => selectIntent(item.kind)}
                  aria-pressed={selectedKind === item.kind}
                  className={`flex min-h-20 flex-col items-start justify-between rounded-xl border p-4 text-left transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2 ${
                    selectedKind === item.kind
                      ? 'border-[var(--color-secondary)] bg-[var(--color-muted)]'
                      : 'border-[var(--color-control-border)] bg-[var(--color-card)]'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="min-w-0 font-semibold text-[var(--color-primary)]">{item.title}</span>
                    <span className="shrink-0 rounded bg-[var(--color-muted)] px-2 py-0.5 text-xs font-semibold text-[var(--color-primary)]">
                      {item.badge}
                    </span>
                  </div>
                  <span className="mt-1 text-xs text-[var(--color-muted-foreground)]">{item.subtitle}</span>
                </button>
              ))}
            </div>
          </section>

          {selectedKind === 'school_project' && (
            <section className="flex flex-col gap-4 rounded-xl border border-[var(--color-control-border)] bg-[var(--color-card)] p-4">
              <div>
                <h3 className="text-sm font-bold text-[var(--color-primary)]">School Project Photo Maker</h3>
                <p className="mt-1 text-xs text-[var(--color-muted-foreground)]">
                  Capture with camera or pick a scan. Originals stay untouched.
                </p>
              </div>

              <label className="flex min-h-12 cursor-pointer items-center justify-center rounded-lg border-2 border-dashed border-[var(--color-secondary)] bg-[var(--color-muted)] px-4 text-sm font-semibold text-[var(--color-primary)]">
                <span>{selectedFile ? selectedFile.name : 'Capture / Choose Photo'}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  capture="environment"
                  className="sr-only"
                  onChange={(e) => {
                    resetDraft();
                    setSelectedFile(e.target.files?.[0] ?? null);
                  }}
                />
              </label>

              <div>
                <span className="text-xs font-semibold text-[var(--color-foreground)]">Color / B&amp;W Mode</span>
                <div className="mt-2 flex flex-wrap gap-2">
                  {SCHOOL_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setSchoolMode(m.id)}
                      aria-pressed={schoolMode === m.id}
                      className={`min-h-12 rounded-lg border px-3 text-xs font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2 ${
                        schoolMode === m.id
                          ? 'border-[var(--color-primary)] bg-[var(--color-primary)] text-white'
                          : 'border-[var(--color-control-border)] bg-white text-[var(--color-foreground)]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <span className="text-xs font-semibold text-[var(--color-foreground)]">A4 Sheet Layout</span>
                <div className="mt-2 flex flex-wrap gap-2">
                  {LAYOUT_OPTIONS.map((l) => (
                    <button
                      key={l.id}
                      type="button"
                      onClick={() => setLayoutPreset(l.id)}
                      aria-pressed={layoutPreset === l.id}
                      className={`min-h-11 rounded-lg border px-3 text-xs font-semibold ${
                        layoutPreset === l.id
                          ? 'border-[var(--color-secondary)] bg-[var(--color-secondary)] text-white'
                          : 'border-[var(--color-control-border)] bg-white text-[var(--color-foreground)]'
                      }`}
                    >
                      {l.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  maxLength={60}
                  value={caption}
                  onChange={(e) => setCaption(e.target.value)}
                  placeholder="Caption (e.g. Fig 1: Water Cycle)"
                  aria-label="Caption below each photo"
                  className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
                />
                <input
                  type="text"
                  maxLength={80}
                  value={headerStrip}
                  onChange={(e) => setHeaderStrip(e.target.value)}
                  placeholder="Header (Title · Class · Roll)"
                  aria-label="Project sheet header strip"
                  className="min-h-12 rounded-lg border border-[var(--color-control-border)] px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
                />
              </div>

              <div className="flex flex-wrap gap-4 text-xs font-medium">
                <label className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" checked={cutGuides} onChange={(e) => setCutGuides(e.target.checked)} />
                  Scissor cut guides
                </label>
                <label className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" checked={lamination} onChange={(e) => setLamination(e.target.checked)} />
                  A4 Lamination (+₹30)
                </label>
                <label className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" checked={digitalUnlock} onChange={(e) => setDigitalUnlock(e.target.checked)} />
                  Clean PDF copy (+₹20)
                </label>
              </div>

              <button
                type="button"
                disabled={!selectedFile || busy}
                onClick={handleGeneratePreview}
                className="min-h-12 w-full rounded-lg bg-[var(--color-primary)] px-4 text-sm font-bold text-white disabled:opacity-50"
              >
                {busy ? 'Working...' : `Preview Sheet (Est. ₹${estTotal})`}
              </button>

              {errorMsg && (
                <p role="alert" className="rounded-lg border border-[var(--color-destructive)] p-2 text-xs text-[var(--color-destructive)]">
                  {errorMsg}
                </p>
              )}
              {statusMsg && (
                <p role="status" className="text-xs font-semibold text-[var(--color-primary)]">
                  {statusMsg}
                </p>
              )}
              {previewBlob && <ProtectedPreviewCanvas blob={previewBlob} />}
              {jobState && previewBlob && (
                <button
                  type="button"
                  disabled={busy || submitted}
                  onClick={handleSubmitOrder}
                  className="min-h-12 w-full rounded-lg bg-[var(--color-accent)] px-4 text-sm font-bold text-black disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
                >
                  {submitted
                    ? `Sent to Counter · Token ${jobState.queueCode}`
                    : `Send to Counter · Token ${jobState.queueCode} (₹${estTotal})`}
                </button>
              )}
            </section>
          )}

          {selectedKind === 'cv' && (
            <>
              <CvStudio
                apiBase={API_BASE}
                locale={locale}
                onPreviewReady={(blob, queueCode, jobId, token, priceInr, templateId) => {
                  setSubmitted(false);
                  setErrorMsg('');
                  setCvPriceInr(priceInr);
                  setCvTemplateId(templateId);
                  setPreviewBlob(blob);
                  setJobState({ jobId, queueCode, token });
                  setStatusMsg(`CV preview ready · Token ${queueCode} (₹${priceInr} print at counter)`);
                }}
              />
              {errorMsg && (
                <p role="alert" className="rounded-lg border border-[var(--color-destructive)] p-2 text-xs text-[var(--color-destructive)]">
                  {errorMsg}
                </p>
              )}
              {statusMsg && (
                <p role="status" className="text-xs font-semibold text-[var(--color-primary)]">
                  {statusMsg}
                </p>
              )}
              {previewBlob && <ProtectedPreviewCanvas blob={previewBlob} />}
              {jobState && previewBlob && (
                <button
                  type="button"
                  disabled={busy || submitted}
                  onClick={async () => {
                    setBusy(true);
                    setErrorMsg('');
                    try {
                      const res = await fetch(`${API_BASE}/v1/customer/jobs/${jobState.jobId}/submit`, {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${jobState.token}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cvTemplateId, copies: 1, digitalUnlock: false }),
                      });
                      if (!res.ok) throw new Error('Submit failed.');
                      const data = (await res.json()) as { estimatedTotalInr: number };
                      setSubmitted(true);
                      setStatusMsg(`Submitted! Show Token ${jobState.queueCode} at counter (₹${data.estimatedTotalInr}).`);
                    } catch (e) {
                      setErrorMsg(e instanceof Error ? e.message : 'Submit failed.');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-12 w-full rounded-lg bg-[var(--color-accent)] px-4 text-sm font-bold text-black disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
                >
                  {submitted
                    ? `Sent to Counter · Token ${jobState.queueCode}`
                    : `Send CV to Counter · Token ${jobState.queueCode} (₹${cvPriceInr})`}
                </button>
              )}
            </>
          )}

          {(selectedKind === 'plain_pdf' ||
            selectedKind === 'passport' ||
            selectedKind === 'collage' ||
            selectedKind === 'enhanced_doc') && (
            <>
              <QuickFlows
                apiBase={API_BASE}
                locale={locale}
                kind={selectedKind}
                onPreviewReady={(blob, queueCode, jobId, token, priceInr) => {
                  setSubmitted(false);
                  setErrorMsg('');
                  setCvPriceInr(priceInr);
                  setPreviewBlob(blob);
                  setJobState({ jobId, queueCode, token });
                  setStatusMsg(`Preview ready · Token ${queueCode} (Est. ₹${priceInr})`);
                }}
                onSubmitted={(queueCode, priceInr) => {
                  setSubmitted(true);
                  setStatusMsg(`Submitted! Show Token ${queueCode} at counter (Est. ₹${priceInr}).`);
                }}
              />
              {errorMsg && (
                <p role="alert" className="rounded-lg border border-[var(--color-destructive)] p-2 text-xs text-[var(--color-destructive)]">
                  {errorMsg}
                </p>
              )}
              {statusMsg && (
                <p role="status" className="text-xs font-semibold text-[var(--color-primary)]">
                  {statusMsg}
                </p>
              )}
              {previewBlob && <ProtectedPreviewCanvas blob={previewBlob} />}
              {jobState && previewBlob && (
                <button
                  type="button"
                  disabled={busy || submitted}
                  onClick={async () => {
                    setBusy(true);
                    setErrorMsg('');
                    try {
                      const res = await fetch(`${API_BASE}/v1/customer/jobs/${jobState.jobId}/submit`, {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${jobState.token}`, 'Content-Type': 'application/json' },
                        body: JSON.stringify({ bwPages: selectedKind === 'enhanced_doc' ? 1 : 0, colorPages: selectedKind === 'enhanced_doc' ? 0 : 1, copies: 1 }),
                      });
                      if (!res.ok) throw new Error('Submit failed.');
                      setSubmitted(true);
                      setStatusMsg(`Submitted! Show Token ${jobState.queueCode} at counter (₹${cvPriceInr}).`);
                    } catch (e) {
                      setErrorMsg(e instanceof Error ? e.message : 'Submit failed.');
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="min-h-12 w-full rounded-lg bg-[var(--color-accent)] px-4 text-sm font-bold text-black disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
                >
                  {submitted
                    ? `Sent to Counter · Token ${jobState.queueCode}`
                    : `Send to Counter · Token ${jobState.queueCode} (₹${cvPriceInr})`}
                </button>
              )}
            </>
          )}

          <p className="text-xs text-[var(--color-muted-foreground)]">
            {EXAM_PRESETS.length} versioned exam &amp; portal photo presets configured.
          </p>

          <button
            type="button"
            onClick={() => setHelpPinged(true)}
            className="mt-auto min-h-12 w-full rounded-lg border border-[var(--color-control-border)] bg-white px-4 text-sm font-semibold text-[var(--color-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] focus-visible:ring-offset-2"
          >
            {helpPinged ? 'Please show your phone at the counter — staff will help!' : 'Need help? Call Counter'}
          </button>
        </>
      )}
    </main>
  );
}
