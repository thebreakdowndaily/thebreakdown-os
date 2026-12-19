# Migration Drift & Reconciliation Report (`mskyhaunnlwtwvsqcmav` vs `lvfovvidtowadmnggzzf` vs Repo PR #194)

**Inspected:** 2026-12-18  
**Branch:** `fix/production-closeout-20261216` (`97186190db705e04e32028e87a36ba0c163af712`)  
**PR:** #194 (`OPEN`, `reviewDecision: REVIEW_REQUIRED`)  
**Local Migration Files:** `43` files (`001`–`037` sequential + `6` forward timestamped files `20261216161710`–`20261218210000`)

---

## 1. Remote Ledger vs. Repository Ledger Drift

Neither remote project has applied **any** of the `6` PR #194 forward migrations:
1. `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (`22,932` bytes)
2. `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` (`13,251` bytes)
3. `20261218090000_gsr_ledger_hardening_and_scheduler_publish.sql` (`29,405` bytes)
4. `20261218140000_third_pass_publication_fencing_and_gsr_history.sql` (`32,647` bytes)
5. `20261218180000_fourth_pass_checklist_phase6_chronology.sql` (`19,894` bytes)
6. `20261218210000_fifth_pass_phase6_lifecycle_provenance.sql` (`13,974` bytes)

Both remotes record `36` entries in `supabase_migrations.schema_migrations`, with materially divergent histories:

| Area | Repository (`001`–`037` + 6 forward) | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) |
|---|---|---|---|
| `001`–`029` | Full sequential migrations | `001`–`029` in ledger (`024` has SQL; others `NULL`) | Only `001` recorded; `002`–`029` absent |
| `030`–`033` | Publisher worker & accessibility/GSR fields | `030`–`032` SQL matches; `033` header only | Comment/empty stubs + `20261030*` hotfixes |
| `034` / `035` | `SEC-003`, `SEC-004`/`SEC-006` | Recorded at `20261213085931` & `20261213090105` (exact SHA-256 match) | Stubs at `034`/`035` + partial `20261205122623` search_path patch |
| `036` | `036_story_production_runs.sql` | **Missing** | Applied cleanly (`22,424` bytes) |
| `037` | `037_gsr_authenticated_reviewer_ledger.sql` | **Missing** | **Version collision:** `037_story_production_runs_auth_hardening` |
| `038` | Included in `20261216161710` | **Missing** | Remote-only `038_autopilot_outbox_fencing` + `038_authoritative_claim_audit_ledger` |
| `039` / Signing | Not in `main` or PR #194 | **Absent** | Remote-only `037_asymmetric_editorial_signing` + `039_reconstruct_publication_trust_boundary` |

---

## 2. Newly Discovered Schema & Runtime Conflicts

### Finding A (CRITICAL — Staging Blocker): `039` / `037` Signing Triggers Block PR #194 Fenced Publication RPCs on Staging
Verified on isolated PG17 (`pg17_phase10_reconcile.ts`, `7/7` checks passed):
- All `6` PR #194 forward migrations apply **without DDL errors** and are **idempotent** when re-applied over a Staging-like database containing `039` trust-boundary columns and triggers (`trg_stories_b_publication_fence` and `trg_stories_content_revision_bump` coexist).
- **However**, both new `SECURITY DEFINER` publication RPCs introduced in `20261218090000` / `20261218140000` — `public.fn_publish_scheduled_story_fenced(...)` and `newsroom.fn_autopilot_publish_story_fenced(...)` — are owned by `postgres` and execute direct `UPDATE public.stories SET status = 'published'::public.story_status` (and `UPDATE public.editorial_schedule SET status = 'published'`).
- On Staging (`lvfovvidtowadmnggzzf`), transitioning `public.stories.status` to `'published'` fires **3 blocking triggers** not satisfied by those RPCs, and transitioning `editorial_schedule.status` to `'published'` fires a 4th:
  1. `trg_stories_b_publication_fence` (`039`, verified live in PG17): raises `ERRCODE 28000` (`Publication Authorization Violation: role postgres may not set story ... to published. Publication must execute through public.fn_execute_publication.`), plus requires `consumed_release_authorizations` and `authorized_candidate_sha256`.
  2. `trg_enforce_publication_authority`: requires `editorial.reviews = 'approved'`, `editorial.fact_checks = 'passed'`, `> 0` `editorial.story_claims`, and `0` unverified `editorial.claim_verifications`.
  3. `trg_enforce_story_publication_invariants` (Staging `20261030*` variant): requires a consumed row in `newsroom.editorial_approvals` (`used_at IS NOT NULL AND consumed_by_publication_id IS NOT NULL`). **Contrast Production:** Production's `enforce_story_publication_invariants()` only checks `published_at IS NOT NULL` and `claims[*].archiveId`.
  4. `trg_editorial_schedule_publication_fence` (`039`): rejects `editorial_schedule` transition from `in_progress` -> `published` by `postgres` (requires `publication_security_owner`, `OLD.status = 'validated'`, and matching `publication_authorization_id`).
- **Result:** Promoting PR #194 as-is makes Staging migration DDL succeed cleanly, **but any end-to-end runtime publication test via `fn_autopilot_publish_story_fenced` or `fn_publish_scheduled_story_fenced` on Staging will fail closed** until an explicit Staging reconciliation migration (`039` retirement vs. GSR/trust-boundary bridge) is decided by the release owner.

### Finding B (HIGH — Staging Data API Exposure): `editorial.*` Public Read/Write Surface
- Staging `pgrst.db_schemas` exposes `editorial` and `audit`; `anon` and `authenticated` have `USAGE` + `SELECT,INSERT,UPDATE,DELETE` privileges on all `9` `editorial.*` tables, and `public_read_*` RLS policies (`{public} SELECT qual=true`) expose `83` unpublished-story claims, `80` unlinked claims, `45` unpublished-story sources, and `53` unpublished-story evidence items via PostgREST. Application code has `0` `.schema('editorial')` / `editorial.` consumers.

### Finding C (MEDIUM — Both Remotes): Permissive `authenticated` Policies
- Both Production and Staging have `qual=true` / `with_check=true` authenticated write policies on `public.geo_evidence_assessments` and `5` `public.radar_*` tables (carried forward from pre-PR-#194 migrations).

### Finding D (LOW — Manifest Staleness Corrected): `migration-provenance-manifest.json`
- Previously listed only `20261216161710` and `20261216161804`; updated on 2026-12-18 to include all `6` forward migrations (`20261216161710`–`20261218210000`) with exact verified SHA-256 digests and byte lengths.

---

## 3. Production Compatibility Assessment

Production (`mskyhaunnlwtwvsqcmav`) does **not** have `039`, `publication_security_owner`, `newsroom.editorial_approvals`, or `enforce_story_publication_authority`. Its `enforce_story_publication_invariants()` checks only `published_at IS NOT NULL` and `claims[*].archiveId`. Local PG17 testing (`181/181` tests in `database-enforcement.test.ts` + `12/12` in `migration-reconciliation.test.ts` + `Prod idempotent double-apply`) confirms all `6` PR #194 migrations and fenced publication RPCs are structurally compatible with Production's live schema — **subject to passing Staging first**.
