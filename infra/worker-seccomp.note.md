# Worker Media Hardening Notes (Lean v1)

- **No Redis / BullMQ** for shops 1-500: use `pg-boss` on Postgres 16 + `LISTEN/NOTIFY` (with 1s kill-switch cache).
- **No Playwright / Chromium** in runtime rendering: use **Typst (`harfrust`)** for Latin/ATS/Devanagari and **WeasyPrint** (Pango/HarfBuzz, ~30-80 MB RAM) for ornate `S8` / Marriage Bio-Data and any Bengali conjuncts failing Typst golden tests.
- **PDF Parsing Security:** Run patched Poppler/MuPDF inside `worker-media` with `read_only: true`, `no-new-privileges: true`, `cap_drop: [ALL]`, non-root user, zero outbound network, strict memory/CPU/timeout limits. **Never** run Ghostscript `-dSAFER` on untrusted uploads (`CVE-2026-125396`).
- **R2 TTL Backstop:** Cloudflare R2 Lifecycle minimum granularity is **1 day (`86400s`)**. Delete `temp/` and printed `exports/` explicitly via the app sweeper querying Postgres keys (never `ListObjects` polling loops).
- **Thermal Receipts:** Render Hindi/Bengali receipts as **1-bit `GS v 0` monochrome bitmaps** (384 px for 58mm, 576 px for 80mm) — never raw UTF-8 Indic text.
