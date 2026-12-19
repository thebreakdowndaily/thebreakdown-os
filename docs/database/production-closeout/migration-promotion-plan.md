# Forward Migration Promotion & Recovery Plan (Staging & Production)

**Updated:** 2026-12-18 (Phase 10 Authoritative Remote Reconciliation)  
**Branch / PR:** `fix/production-closeout-20261216` (`97186190db705e04e32028e87a36ba0c163af712`) / PR #194  
**Promotion Verdict:** **BLOCKED FOR STAGING PUBLICATION — schema/trigger conflict (`039` + `037_asymmetric_signing` vs. PR #194 fenced RPCs) and `editorial.*` PostgREST exposure must be resolved before Staging live-publish sign-off.**

## Ordered Pending Migrations (`6` files)

All `6` files pass `scripts/verify-migrations.ts` (`43/43`), `tests/security/database-enforcement.test.ts` (`181/181`), `tests/security/migration-reconciliation.test.ts` (`12/12`), and double-apply PG17 idempotency verification (`7/7`):

| # | Migration File | Bytes | SHA-256 |
|---|---|---|---|
| 1 | `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` | 22,932 | `cf19d3f9684a091c33f93efed6f76a4d847560311046726a82bc0702533d0c6e` |
| 2 | `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` | 13,251 | `9ec71bca9d26a2a381ede8590a12cb3bc0fc52589d997684c3f10b44927ea956` |
| 3 | `20261218090000_gsr_ledger_hardening_and_scheduler_publish.sql` | 29,405 | `6a17ed2ca1388e612593179c4f9d4e569dfd9fb95ca7d45e208254e6c0f1efd0` |
| 4 | `20261218140000_third_pass_publication_fencing_and_gsr_history.sql` | 32,647 | `141313fe4187d170101162f3a9817acc427c3c73fceba01cbcccb313f26b002b` |
| 5 | `20261218180000_fourth_pass_checklist_phase6_chronology.sql` | 19,894 | `9e937c3c6a1c498b5c206a677d6fc4bf5b510ec6b8a9e78cdf220fa0c9708bc3` |
| 6 | `20261218210000_fifth_pass_phase6_lifecycle_provenance.sql` | 13,974 | `aeed84a7e8cd26bebfea559201da7f2e35d541fdac416609f8bea60a451e3736` |

---

## 1. Why `supabase db push` Is Prohibited

`supabase db push` fails closed (`DbPushMissingLocalError`) because Staging records `27` remote-only ledger entries (`038` + `26` hotfixes) and Production records `034`/`035` under `20261213085931`/`20261213090105`/`20261213090153`. Never run `migration repair` or replay `002`–`029` / `034` / `035`. Promote **only** reviewed forward timestamped migrations in exact chronological order.

---

## 2. Pre-Staging Blocker Decisions (Owner Decision Required Before Remote DDL)

1. **Resolve Staging `039` / Asymmetric Signing Compatibility:**
   - **Verified defect:** Applying the `6` forward migrations on Staging succeeds at DDL level, but calling `newsroom.fn_autopilot_publish_story_fenced` or `public.fn_publish_scheduled_story_fenced` raises `ERRCODE 28000` (`trg_stories_b_publication_fence` / `trg_editorial_schedule_publication_fence`) and hits `trg_enforce_publication_authority` + Staging `trg_enforce_story_publication_invariants` (`newsroom.editorial_approvals`).
   - **Owner choice required before enabling Staging publish verification:**
     - **Option A (Converge Staging to Canonical PR #194 Publication Model — Recommended if `039`/`037_signing` were abandoned prototype):** Add an explicit, Staging-only (or conditional existence-checked) forward migration retiring/replacing `trg_stories_b_publication_fence`, `trg_editorial_schedule_publication_fence`, `trg_enforce_publication_authority`, and Staging `enforce_story_publication_invariants` with canonical GSR + `027` invariants, preserving historical audit tables read-only.
     - **Option B (Bridge Fenced RPCs to `039` Executor):** Refactor `fn_autopilot_publish_story_fenced` and `fn_publish_scheduled_story_fenced` to invoke/satisfy `fn_execute_publication` and `publication_security_owner` (requires bringing `039` into canonical repo & Production, which is major scope outside PR #194).
2. **Close Staging `editorial.*` Public Exposure (Immediate Pre-Promotion Security Fix):**
   - Revoke `anon`/`authenticated` privileges and drop `public_read_*` policies on `editorial.*` (and remove `editorial`, `audit` from `authenticator` `pgrst.db_schemas` if unused), or scope policies strictly to staff roles, alongside enabling RLS on Staging `newsroom.signing_keys` and `audit.{activity_log, story_versions}`.

---

## 3. Staging Promotion Sequence (`lvfovvidtowadmnggzzf`) — Execute Only After Owner Authorization & Blocker Resolution

1. **Preflight (Read-Only):** Confirm quota headroom on org `pwfzmsccchpaqwwimoih`, verify PITR/snapshot availability, confirm `DRY_RUN=true`, and record baseline row counts (`public.stories = 344`, `newsroom.story_production_* = 0`).
2. **Security Hygiene & Compatibility Fix (If Option A approved):** Apply reviewed Staging remediation migration removing `editorial.*` public access and reconciling `039`/legacy publish triggers.
3. **Apply PR #194 Migrations (`1` -> `6`) in Exact Timestamp Order:**
   `20261216161710` -> `20261216161804` -> `20261218090000` -> `20261218140000` -> `20261218180000` -> `20261218210000`.
4. **Post-Migration Staging Verification:**
   - Verify all `5` GSR tables, `fn_gsr_submit_review_decision`, `fn_gsr_adjudicate_review_event`, `fn_gsr_backfill_phase6_machine_evidence`, `fn_publish_scheduled_story_fenced`, `fn_autopilot_claim_publish_run`, `fn_autopilot_publish_story_fenced`, and `stories.content_revision`.
   - Confirm `anon` receives `0` rows / `401`/`403` on `editorial.*`, `audit.*`, `newsroom.signing_keys`, `newsroom.gsr_*`, and `newsroom.story_production_*`.
   - Run authenticated GSR quorum, Phase 6 evidence chronology (`awaiting_human_approval` -> `publishing` -> `published`), outbox lease fencing, and **actual Staging publish RPC test** on a dedicated disposable test story (`DRY_RUN=true` on automated scheduler).

---

## 4. Production Promotion Sequence (`mskyhaunnlwtwvsqcmav`) — Execute Only After Clean Staging Verification & Separate Owner Authorization

1. **Mandatory Gate:** All Staging DDL + end-to-end GSR + security advisor + publish RPC checks passed; fresh Production PITR/pg_dump verified; `ENFORCE_AUTHENTICATED_GSR_LEDGER` coordination plan ready.
2. **Preflight:** Snapshot `mskyhaunnlwtwvsqcmav` (`60` rows in `public.stories`, `45` published, `15` draft, `0` test artifacts).
3. **Apply PR #194 Migrations (`1` -> `6`) in Exact Timestamp Order:**
   - Zero `039` conflict on Production (verified: Production lacks `039` and `newsroom.editorial_approvals` invariant check).
   - Hardens `fn_claim_due_schedule_entry` & `fn_publish_story_with_audit` `search_path` (`pg_catalog, public, pg_temp`), installs all `4` Autopilot tables + `8` fenced RPCs + `2` publish fencing RPCs + all `5` GSR tables/triggers/RPCs + `stories.content_revision`.
4. **Post-Migration Production Verification:**
   - Re-verify `get_advisors` (`security`) — confirm zero new `WARN`s beyond existing `current_app_role` and `auth_leaked_password_protection`.
   - Verify `60` existing stories remain untouched (`content_revision = 1`) and `service_role` outbox/GSR read-write works with zero leaked PII or draft exposure.
5. **Rollback Rules:**
   - **Pre-traffic additive rollback only:** Before any live Autopilot runs or GSR review events exist, additive `newsroom.gsr_*` / `newsroom.story_production_*` tables/functions/columns may be dropped only under owner supervision.
   - **Never truncate or drop append-only ledgers** (`gsr_review_events`, `gsr_review_event_actions`, `gsr_phase6_machine_evidence`, `story_production_audit_events`) once production records exist — always fix forward.
