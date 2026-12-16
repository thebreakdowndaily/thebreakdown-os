# Migration Drift & Reconciliation Report (`mskyhaunnlwtwvsqcmav` vs `lvfovvidtowadmnggzzf` vs Repo `main`)

**Date:** 2026-12-16  
**Baseline Commit:** `f8c5f218f8a75dda0872523ba0e04968e95d02b9` (`origin/main` after PR #192 & #193)  

---

## 1. Root Causes of Drift

1. **Same version numbers hold completely different migrations:**
   - **Version `034`**: Repo & Prod (`20261213085931`) contain `034_sec003_rpc_authorization_hardening` (11,912 bytes). Staging `034` is a 59-byte stub `034_database_publication_authorization`.
   - **Version `035`**: Repo & Prod (`20261213090105`) contain `035_sec004_sec006_search_path_and_identity_rls` (2,783 bytes). Staging `035` is a 64-byte stub `035_publication_assurance_hardening`.
   - **Version `037` (COLLISION):** Repo `037_gsr_authenticated_reviewer_ledger.sql` (`13,164` bytes, merged in PR #192) vs Staging `037_story_production_runs_auth_hardening` (`3,400` bytes).
   - **Version `038` (STAGING AHEAD OF MAIN):** Staging `038_autopilot_outbox_fencing` (`9,862` bytes) exists on Staging DB and in `origin/archive/staging-applied-sql-20261210` (`sequential-038_autopilot_outbox_fencing.sql`), but was **never promoted to `main`** (`services/editorial/topic-autopilot.ts` still called unfenced 2-arg/3-arg RPCs!).

2. **Timestamped Production Hotfix Applied Outside Repo Migration Ledger:**
   - Production recorded SEC-003 (`034`) and SEC-004/006 (`035`) under timestamps `20261213085931` and `20261213090105` (with byte-for-byte identical SQL) plus `20261213090153` (`20261213_move_btree_gist_to_extensions`), leaving `034` and `035` showing `local only` in `supabase migration list --remote=mskyhaunnlwtwvsqcmav`.
   - Replaying `034_sec003_rpc_authorization_hardening.sql` on Production would fail closed because those 57 allowlisted policies are already scoped `TO authenticated`.

3. **Unapplied Canonical Features on Production:**
   - Production lacks both Autopilot (`036` + auth hardening + `038` outbox fencing) and GSR (`037_gsr_authenticated_reviewer_ledger`).

4. **Missing GSR Ledger on Staging:**
   - Staging already has hardened + fenced Autopilot (`036` + `037_auth_hardening` + `038_outbox_fencing`), so Staging lacks ONLY the GSR ledger (`gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`, triggers, RLS, grants).

---

## 2. Authoritative Target Schema Design

To bring both Production and Staging to the identical intended Autopilot + GSR schema **without**:
- renaming or deleting applied migrations `001`–`037`,
- overwriting staging's `037_story_production_runs_auth_hardening` / `038_autopilot_outbox_fencing` work,
- blindly replaying conflicting migrations (`002`–`029` on staging, `034`/`035` on prod), or
- dropping any existing data/tables/signing infrastructure:

We create two **idempotent, forward-only timestamped migrations** via `supabase migration new`:

1. **`20261216162000_reconcile_autopilot_ledger_and_outbox_fencing.sql`** (timestamp from `supabase migration new`):
   - `CREATE TABLE IF NOT EXISTS` for `story_production_runs`, `story_production_audit_events`, `story_production_outbox` (with `lease_token uuid`, `claim_generation integer NOT NULL DEFAULT 0`), `story_production_outbox_consumptions`.
   - `ALTER TABLE newsroom.story_production_outbox ADD COLUMN IF NOT EXISTS lease_token uuid, ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;`
   - Hardens RLS to SELECT-only for `authenticated` (`REVOKE INSERT, UPDATE ON runs/audit_events FROM authenticated`, dropping legacy `staff_insert_own_runs`, `staff_update_own_or_editor_runs`, `staff_insert_audit_events` if present).
   - Installs/updates all 8 fenced `newsroom.fn_autopilot_*` functions (`DROPPING` only legacy unfenced 2-arg `complete` and 3-arg `fail` signatures if present) and grants `EXECUTE` strictly to `service_role`.
   - **On Production:** Installs full hardened + fenced autopilot schema cleanly from zero.
   - **On Staging:** Preserves all existing tables/rows and fencing semantics idempotently without regression.

2. **`20261216162100_reconcile_gsr_authenticated_reviewer_ledger.sql`** (timestamp from `supabase migration new`):
   - Creates `newsroom.gsr_reviewer_profiles`, `newsroom.gsr_review_assignments`, `newsroom.gsr_review_events` (`IF NOT EXISTS`), composite foreign keys (`gsr_assignments_profile_user_fk`, `gsr_events_assignment_binding_fk`, `gsr_events_profile_identity_fk`), and indexes.
   - Adds DB-layer self-approval defense-in-depth on `newsroom.gsr_reviewer_profiles` (constraint + RLS `WITH CHECK` ensuring an active reviewer profile cannot be self-approved by `approved_by_user_id = user_id` or `user_id = auth.uid()`).
   - Creates `fn_gsr_events_immutable()` and `fn_gsr_bind_review_event()` triggers (`CREATE OR REPLACE`), RLS policies, and least-privilege grants (`REVOKE ALL FROM PUBLIC, anon`).
   - Hardens `search_path` (`pg_catalog, public, pg_temp`) on `public.fn_claim_due_schedule_entry()` and `public.fn_publish_story_with_audit(uuid)` if present, without altering grants or signing infrastructure (`037_asymmetric_editorial_signing` on staging remains untouched).
   - **On Production & Staging:** Identical non-destructive convergence on the full GSR ledger.

3. **Application & Verifier Parity:**
   - Update `services/editorial/topic-autopilot.ts` (`completeOutboxEffect`, `failOutboxEffect`, `AutopilotOutboxEntry`, `dispatchDurableOutboxEffects`, `recoverPendingAutopilotOutbox`) to send `p_lease_token`, `p_expected_attempts`, and `p_expected_generation` matching the fenced database contract.
   - Update `scripts/verify-migrations.ts` to validate sequential `001`–`037` followed by monotonic `YYYYMMDDHHMMSS_<name>.sql` forward migrations, preserve destructive-DDL and RLS enforcement, and update `tests/security/database-enforcement.test.ts` + `docs/database/migration-provenance-manifest.json`.
