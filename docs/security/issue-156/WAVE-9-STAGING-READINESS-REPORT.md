# Wave 9 — Staging Readiness & Remediation Report (Issue #156)

**Branch:** `fix/issue-156-wave9-staging-readiness`  
**Integration Target:** `origin/main` (`ce7f004157a356229fd458cbbb9ae175efafc688`)  
**Environment Check Result:** Staging environment variables (`STAGING_DATABASE_URL`, `DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `CRON_SECRET`) are **ABSENT** in this isolated local environment.

---

## 1. Migration `036` Root Cause, Dependencies & Reconciliation Plan

- **SQL Inspection (`036_story_production_runs.sql`, `037`, `038`):**
  - `supabase/migrations/036_story_production_runs.sql` (already present on `origin/main`) creates `newsroom` schema, `newsroom.story_production_runs`, `newsroom.story_production_audit_events`, `newsroom.story_production_outbox`, `newsroom.story_production_outbox_consumptions`, policies, and autopilot RPCs.
  - `037_story_production_runs_auth_hardening.sql` and `038_autopilot_outbox_fencing.sql` **strictly depend on `036`** (revoking `authenticated`/`anon` privileges on `036` tables/functions, dropping permissive `036` policies, and adding `lease_token`/`claim_generation` columns and fenced RPCs to `newsroom.story_production_outbox`).
  - Why staging can collide on `036`: if staging previously applied a different `036_*` migration version or a partial `036` run left an entry in `supabase_migrations.schema_migrations` or pre-existing policies/objects, `supabase db push` collides on version `036` or policy creation.
- **Live Staging Investigation:** **BLOCKED** (`STAGING_DATABASE_URL` absent).
- **Required Staging Reconciliation & Rollback Procedure (execute on disposable staging clone first):**
  1. Query live staging `supabase_migrations.schema_migrations` (`SELECT version, name, statements FROM supabase_migrations.schema_migrations ORDER BY version`) and inspect `information_schema.tables` for `newsroom.story_production_*`.
  2. Never mark `036` applied to bypass missing DDL; reconcile `036` schema cleanly (back up any rows if partial `newsroom.story_production_*` exists, or apply `036` cleanly) so `036`, `037`, and `038` execute in strict sequential order.
  3. **Rollback Plan:** Snapshot staging DB before applying `036`–`038`. If `037`/`038` fails mid-rollout, restore snapshot or drop `newsroom.story_production_outbox` / `newsroom.story_production_audit_events` / `newsroom.story_production_runs` (only if newly created with zero production data) and revert code branch.

---

## 2. Outbox Recovery & Cron Hardening (Completed in Wave 9)

- Hardened [app/api/v2/newsroom/autopilot/outbox/recover/handlers.ts](../../../app/api/v2/newsroom/autopilot/outbox/recover/handlers.ts) (`F-14`): trimmed `CRON_SECRET` and `authorization` headers and replaced `!==` with `crypto.timingSafeEqual` (`constantTimeEqual()`).
- Configured [vercel.json](../../../vercel.json) to schedule `GET /api/v2/newsroom/autopilot/outbox/recover` at `*/5 * * * *`.
- Added trailing-newline and mismatched-length `CRON_SECRET` regression checks to [tests/topic-autopilot.test.ts](../../../tests/topic-autopilot.test.ts).

---

## 3. Staging Validation Status

- **Supabase DB / GoTrue Auth / PostgREST / `EvidenceVaultService` Storage (Phase 3):** **BLOCKED** — `STAGING_DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY` are absent in this offline environment. Verified locally via `EmbeddedPostgres` (`001`–`038` applied sequentially, 116 DB enforcement tests passing).
- **Live Cron Invocation (`/api/v2/newsroom/autopilot/outbox/recover`, Phase 4):** **BLOCKED** — no deployed staging URL or `CRON_SECRET` in environment; verified locally via `handleAutopilotOutboxRecoverGet` unit/integration tests and `autopilot-outbox-fencing.test.ts`.
- **Live External DNS / Internet HTTPS SSRF Validation (Phase 5):** **NOT TESTED** — verified locally via controlled DNS resolvers and local `http`/`https` TLS servers (`wave8-ssrf-security.test.ts`: 73 tests).
- **Full Live Staging Application Smoke Tests (Phase 6):** **BLOCKED** pending staging deployment and credentials; verified locally across `autopilot-runtime-e2e.test.ts`, `canonical-draft-recovery.test.ts`, `autopilot-outbox-fencing.test.ts`, and `topic-autopilot.test.ts`.

---

## 4. Remaining Blockers Before Production Promotion

1. Staging credentials & live Supabase/Storage/GoTrue/PostgREST verification.
2. Staging migration `036` inspection & sequential `036` → `037` → `038` rollout.
3. Live staging execution of `/api/v2/newsroom/autopilot/outbox/recover` via Vercel Cron + `CRON_SECRET`.
4. Live external DNS/HTTPS SSRF smoke test against controlled staging endpoints.
5. External human security & editorial sign-off.
