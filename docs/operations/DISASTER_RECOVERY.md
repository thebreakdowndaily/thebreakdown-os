# Disaster Recovery Plan — The Breakdown OS (Supabase Free Tier)

**Last Verified:** 2026-12-17  
**Tier Constraints:** Supabase Free Plan (`tier_free`) — automated Point-in-Time Recovery (PITR) and managed daily snapshots are **NOT** included.

---

## 1. Honest Backup Inventory & Capabilities

- **Database Schema & Code Migrations:** Canonical source-controlled in Git (`supabase/migrations/`, `39` files verified against local PG via `npm run test:migration` + `tests/security/migration-reconciliation.test.ts`).
- **Database Data Backup Capability (Available on Free Tier):** Logical `pg_dump` exports via Supabase CLI (`supabase db dump --linked --schema-only` / `--data-only`) or authenticated PostgreSQL dump prior to every schema change and on a scheduled offline operator cadence.
- **Static & Media Assets:** Committed in Git under `public/images/` and validated on CI via `npm run check:images`.
- **Application & Worker Configuration:** Versioned in Git (`next.config.js`, `vercel.json`, `workers/scheduled-publish/wrangler.toml`, `.github/workflows/`). Platform secrets (`SUPABASE_*`, `CRON_SECRET`, `GEMINI_API_KEY`, `CLOUDFLARE_*`) live in Vercel, Cloudflare Workers secrets, and GitHub Actions Secrets.

## 2. Recovery Procedures

### A. Schema / Migration Recovery
1. Never rewrite or delete applied entries in `supabase_migrations.schema_migrations`.
2. Diagnose drift on an isolated disposable Postgres instance (`npm run test:migration` / `tests/security/migration-reconciliation.test.ts`).
3. Author and test an additive forward-only compensating migration via `supabase migration new <name>`, back up current DB via `supabase db dump`, apply to Staging first, then Production upon authorization.

### B. Data Restoration (Isolated Staging Recovery Test & Prod)
1. Never test destructive restores on Production (`mskyhaunnlwtwvsqcmav`).
2. Verify logical backup integrity on an isolated Postgres container or Staging (`lvfovvidtowadmnggzzf`):
   - Export schema & data dumps cleanly (`supabase db dump`).
   - Restore into a clean local PostgreSQL instance and run `npm run test:migration` + `tests/security/migration-reconciliation.test.ts` (`6/6` simulation assertions) to prove full recoverability without live schema mutations.

### C. Vercel / Cloudflare Worker Recovery
- **Vercel:** Promote/rollback immediately to last known `● Ready` deployment in `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`).
- **Cloudflare Worker (`thebreakdown-scheduled-publish`):** Rebuild cleanly via `npm run build:scheduled-worker` (`workers/scheduled-publish/dist/index.js`) and deploy with `npx wrangler deploy` (preserving `DRY_RUN = "true"` and re-binding `CRON_SECRET` via `wrangler secret put CRON_SECRET`).

## 3. Recovery Objectives (Free-Tier Realistic Targets)

- **Application / Worker RTO:** < 15 minutes via Git rollback + Vercel/Wrangler redeploy.
- **Database RPO (Free Plan Limitation):** Equal to time since last manual `supabase db dump` snapshot (PITR requires Supabase Pro + PITR add-on, prohibited under strict Free-plan mandate).
