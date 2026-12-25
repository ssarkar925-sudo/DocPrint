# DocPrint Studio v2 (P0 Foundation)

Lean greenfield dual-portal monorepo implementing the approved `DOCPRINT_MASTER_BLUEPRINT.md` with the research-verified v1 stack (`pg-boss`, Postgres 16 RLS, R2 exact `Content-Length` + 1-day lifecycle backstop, Typst/WeasyPrint, zero Redis, zero runtime Playwright).

## Layout
- `packages/shared-public` — Zod contracts, CR80 constants, job state machine, `school_project` modes, versioned exam presets, DPDP Rule 3 EN/HI/BN notice, UIDAI PVC warning, print estimate math
- `packages/shared-admin` — Admin-only DTOs (`AI_FORBIDDEN_ACTIONS`, `AiProposalDecisionSchema`, `ExportGrant`, `PaymentSplit`) — **blocked from `customer-web`**
- `apps/api` — Fastify public (`/v1/customer/*`, `/v1/admin/*`) + separate private internal listener (`/v1/internal/*`) + exact-length R2 presigner
- `apps/customer-web` — Isolated Vite SPA (`order.<domain>`) with verified `ui-ux-pro-max` Minimalism & Swiss tokens
- `apps/admin-web` — Isolated Vite SPA (`admin.<domain>`) with verified `ui-ux-pro-max` Data-Dense Dashboard tokens & `PAUSE ALL AI` kill switch
- `migrations/0001_init.sql` — Postgres 16 RLS schema, immutable `storage_orig_key` trigger, append-only `ai_audit_logs`
- `infra/r2-lifecycle.json` — Cloudflare R2 1-day backstop lifecycle rules
- `scripts/check-customer-leak.mjs` — CI bundle leak gate

## Commands
```bash
npm install
npm run ci          # typecheck -> build -> check:leaks -> test
npm -w @docprint/customer-web run dev   # http://localhost:5173
npm -w @docprint/admin-web run dev      # http://localhost:5174
npm -w @docprint/api run start          # http://localhost:4000 (+ internal 127.0.0.1:4001)
```
