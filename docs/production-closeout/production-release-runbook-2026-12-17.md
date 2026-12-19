# Staging-to-Production Release Execution Runbook (Phase 8)

**Date:** 2026-12-17  
**Target Environments:** Staging (`lvfovvidtowadmnggzzf`) -> Production (`mskyhaunnlwtwvsqcmav`, `https://thebreakdown.in`)  
**Safety Policy:** Supabase Free Plan Only (`tier_free`) | `DRY_RUN=true` preserved throughout release.

---

## Step 1 — Owner Infrastructure Preconditions (External)

1. **Decommission Legacy Render Poller (`74.220.49.18`):**
   - Stop/delete the external Render worker polling `/rest/v1/stories` (`publish_at`) and `/storage/v1/bucket` on Staging (`lvfovvidtowadmnggzzf`).
   - Confirm in Supabase Staging `edge_logs` that hits from `74.220.49.18` cease for >= 15 minutes.
2. **Confirm Supabase Free-Plan Quota Reset (`pwfzmsccchpaqwwimoih`):**
   - Inspect `Supabase Dashboard -> Organization (pwfzmsccchpaqwwimoih) -> Billing -> Usage`.
   - Record the monthly reset timestamp (optionally set `SUPABASE_QUOTA_RESET_AT` ISO-8601 UTC in Vercel if preemptively tracking window recovery).
   - Verify `GET https://mskyhaunnlwtwvsqcmav.supabase.co/rest/v1/` and `GET https://lvfovvidtowadmnggzzf.supabase.co/rest/v1/` return `HTTP 200` (never `402`).
3. **Verify Staging & Production Auth Security Settings (Optional Hardening):**
   - Review `auth_leaked_password_protection` in Dashboard Auth settings (if supported on Free tier) and audit staging `newsroom.signing_keys` RLS status.

---

## Step 2 — Independent PR #194 Approval (Pre-Production Merge Gate)

1. Confirm all CI checks pass on the latest PR #194 head commit (`fix/production-closeout-20261216`).
2. Obtain independent human `APPROVED` review on `https://github.com/thebreakdowndaily/thebreakdown-os/pull/194` (or execute authorized solo-maintainer branch protection procedure). Do **not** merge until Step 3 passes on Staging.

---

## Step 3 — Authorized Staging Database Promotion & Live Verification

1. **Manual Pre-Migration Backup (Mandatory on Free Tier):**
   ```bash
   npx supabase link --project-ref lvfovvidtowadmnggzzf
   npx supabase db dump --linked --schema-only -f backup-staging-schema-pre-20261217.sql
   npx supabase db dump --linked --data-only -f backup-staging-data-pre-20261217.sql
   ```
2. **Apply Pending Forward Migrations ONLY (`20261216161710` & `20261216161804`):**
   - **NEVER replay `034`, `035`, `036`, or `037` on Staging; never truncate `supabase_migrations.schema_migrations`.**
   - Execute verified SQL from `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` and `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` via authorized Supabase CLI / SQL editor (`supabase migration list --remote=lvfovvidtowadmnggzzf` then confirmed synced for both timestamps).
3. **Live Staging Verification (with `DRY_RUN=true`):**
   - Confirm Preview `/api/health` returns **`HTTP 200` (`healthy`)**.
   - Execute isolated authenticated test on `newsroom.gsr_*` (self-approval rejection, reviewer quorum validation, fingerprint binding) using disposable test fixtures, then delete ONLY disposable test rows.

---

## Step 4 — Merge PR #194 & Authorized Production Database Promotion

1. **Manual Production Pre-Migration Backup (Mandatory on Free Tier):**
   ```bash
   npx supabase link --project-ref mskyhaunnlwtwvsqcmav
   npx supabase db dump --linked --schema-only -f backup-prod-schema-pre-20261217.sql
   npx supabase db dump --linked --data-only -f backup-prod-data-pre-20261217.sql
   ```
2. **Apply `20261216161710` & `20261216161804` on Production (`mskyhaunnlwtwvsqcmav`):**
   - Verify pre-flight `60` stories preserved intact and new `newsroom.story_production_*` + `newsroom.gsr_*` tables + fenced RPCs exist with RLS enabled.
   - Verify `SELECT count(*) FROM public.stories` remains unchanged (`60`).
3. **Merge PR #194 into `main` & Monitor Vercel Production Deployment:**
   - Merge PR #194 -> confirm Vercel deploys `main` cleanly (`● Ready`, replacing `dpl_HXHpc4wrALPU4vuoF76jccGhV8AH` commit `9a2e36ac`).

---

## Step 5 — Post-Deploy Production Smoke Verification (`DRY_RUN=true` Preserved)

Verify immediately after Vercel Production aliases `https://thebreakdown.in` to the new release:
- `GET https://thebreakdown.in/api/health?type=liveness` -> `HTTP 200`, `commitSha` matches merged `main`.
- `GET https://thebreakdown.in/api/health` -> `HTTP 200` (`status: healthy`).
- `GET https://thebreakdown.in/api/stories` (anon) -> `HTTP 200` (`Cache-Control: public, s-maxage=3600...`).
- `GET https://thebreakdown.in/api/stories` (`Authorization: Bearer test`) -> `HTTP 200` (`Cache-Control: private, no-cache, no-store, must-revalidate`, `Vary: Cookie, Authorization, x-api-key`).
- `GET https://thebreakdown.in/` & `https://thebreakdown.in/story/mgnrega-reform` -> `HTTP 200`.
- Monitor Production `edge_logs` for 24h to measure post-deploy egress reduction under Free-tier budget while keeping `RADAR_ALERT_DRY_RUN=true` until explicitly changed by editorial/owner sign-off.
