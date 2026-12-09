# Wave 11 — Staging Deployment & Activation Report (Issue #156)

## 1. Vercel Account & Project Identification

- **Auth Status:** **BLOCKED** — `VERCEL_TOKEN` present in environment failed validation (`Error: The token provided via --token argument is not valid.`), `.vercel/project.json` absent locally.
- **Project Identity, Plan, Remote Env Vars & Staging Deployment:** **BLOCKED / NOT EXECUTED** — per safety boundaries, no remote Vercel modifications or deployments were attempted without verified project identity and valid credentials.

---

## 2. Hardened Staging Preflight Safety (`scripts/staging-issue-156-preflight.ts`)

- Enforces explicit `STAGING_SUPABASE_PROJECT_REF` matching `NEXT_PUBLIC_SUPABASE_URL` host.
- Rejects `PRODUCTION_SUPABASE_PROJECT_REF` and production hostnames (`thebreakdown.in`, `www.thebreakdown.in`).
- Requires `ALLOW_STAGING_PREFLIGHT_MUTATIONS=true` after read-only schema/privilege checks.
- Checks `newsroom.story_production_outbox` for pending/claimed rows before invoking authorized `CRON_SECRET` recovery unless `ALLOW_CRON_RECOVERY_WITH_PENDING=true` is explicitly set.
- Cleans up all disposable `tbos-w10-smoke-*` DB rows and `evidence-vault` Storage objects in `finally`.

---

## 3. Staging-Only Schedule Isolation & Rollback Procedure

1. Link project cleanly (`vercel link`) with a valid `VERCEL_TOKEN` and confirm team/plan (`Hobby` vs `Pro`) + Preview env vars (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`, `STAGING_APP_URL`, `STAGING_DATABASE_URL`).
2. Run Migration `036` read-only diagnostics (`WAVE-10-MIGRATION-036-DIAGNOSTICS.md`) and apply `036 -> 037 -> 038` sequentially after snapshot.
3. Deploy `fix/issue-156-wave11-vercel-schedules` to **Preview/Staging only** (`vercel deploy` without `--prod`).
4. Run `npx tsx scripts/staging-issue-156-preflight.ts`.
5. Manually enable & trigger only the **Preview/Staging** `autopilot-outbox-recover` schedule, inspect execution history & logs, then disable until continuous staging operation is approved.
6. **Rollback:** Disable staging schedule, re-point staging alias to `origin/main`, and restore pre-migration DB snapshot if needed. Production schedules and deployments remain untouched.
