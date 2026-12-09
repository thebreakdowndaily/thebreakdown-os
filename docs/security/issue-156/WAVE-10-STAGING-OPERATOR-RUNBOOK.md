# Wave 10 — Staging Operator Execution Runbook (Issue #156)

**Preconditions:** Operator has authorized staging credentials (PostgreSQL staging URL, Supabase staging URL/keys, staging `CRON_SECRET`, and deployed `STAGING_APP_URL`). **Never use production credentials or commit secrets to Git.**

---

## Step 1 — Set Staging Environment Variables Locally (Session-Only)

In PowerShell or bash (do not save to `.env` if committed, do not echo values):
- Required variables:
  - `STAGING_DATABASE_URL`
  - `NEXT_PUBLIC_SUPABASE_URL`
  - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  - `SUPABASE_SERVICE_ROLE_KEY`
  - `CRON_SECRET`
  - `STAGING_APP_URL`

Confirm presence without printing values (`PRESENT`/`ABSENT` check).

---

## Step 2 — Run Read-Only Migration `036` Diagnostics

Execute the SQL queries in [WAVE-10-MIGRATION-036-DIAGNOSTICS.md](./WAVE-10-MIGRATION-036-DIAGNOSTICS.md) against `$STAGING_DATABASE_URL` (prefer a disposable staging clone first).

- **Expected outcome:** Confirm exact state of `supabase_migrations.schema_migrations` (`036`, `037`, `038`) and `newsroom.story_production_*` tables/grants.
- **If `036` collides or is partial:** Follow the snapshot + reconciliation procedure in `WAVE-10-MIGRATION-036-DIAGNOSTICS.md`. **Never** mark `036` applied without its DDL.

---

## Step 3 — Apply Pending Migrations (`036` → `037` → `038`)

After taking a staging DB snapshot, apply any pending migrations cleanly in sequential order (`036`, then `037`, then `038`), verifying `supabase_migrations.schema_migrations` records all three.

---

## Step 4 — Deploy Staging Preview & Verify Vercel Cron Plan

1. Deploy branch `fix/issue-156-wave9-staging-readiness` to staging/preview (`vercel` preview, **not** `--prod`).
2. Confirm `CRON_SECRET`, `DATA_PROVIDER=supabase`, `AUTOPILOT_STATE_PROVIDER=supabase`, `RESEARCH_STATE_PROVIDER=supabase`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` are configured in Staging environment settings.
3. Confirm Vercel project plan supports `"*/5 * * * *"` cron frequency (`Pro`/`Enterprise`) prior to promoting to Production.

---

## Step 5 — Execute Automated Staging Preflight Harness

```bash
npx tsx scripts/staging-issue-156-preflight.ts
```

- **Expected outcome:** Exit code `0`, confirming DB connectivity, migrations `036`–`038`, `F-03` privilege restrictions, PostgREST anonymous draft isolation, `evidence-vault` privacy + upload/download rejection, API `401` boundaries, and idempotent `CRON_SECRET` outbox recovery. All disposable `tbos-w10-smoke-*` records are automatically removed in `finally`.

---

## Step 6 — Rollback Procedure (If Any Staging Gate Fails)

1. Halt promotion; do not merge into `main` or deploy to production.
2. Re-point staging deployment to previous commit (`origin/main` @ `ce7f0041`).
3. Restore pre-migration staging DB snapshot if DDL reconciliation failed.
