# Staging Migration Promotion & Functional Validation Plan (2026-12-17)

**Environment:** Staging Supabase (`lvfovvidtowadmnggzzf`, `ap-northeast-2`)  
**Current Execution Status:** **BLOCKED AT AUTHORIZATION & QUOTA BOUNDARY** — zero remote DDL executed.

---

## 1. Prerequisites Gate Checklist

| # | Prerequisite | Current State (`2026-12-17`) | Met? |
|---|---|---|---|
| 1 | Supabase REST access restored (`!= 402`) | Org `pwfzmsccchpaqwwimoih` actively returns HTTP `402` | **NO** |
| 2 | Current Staging schema inventory refreshed | Read-only SQL inventory captured (`036`, `037_auth_hardening`, `038_outbox_fencing`, 26 timestamped, 0 `gsr_*`) | **YES** |
| 3 | Backup / PITR recovery point verified | Requires Supabase Dashboard owner verification prior to DDL | **PENDING OWNER** |
| 4 | Migration SHA-256 checksums verified | Confirmed `cf19d3f9...` (`20261216161710`) & `9ec71bca...` (`20261216161804`) match disk & manifests | **YES** |
| 5 | Local dual-path PostgreSQL reconciliation passed | `npm run test:migration` (`117/117`) + `migration-reconciliation.test.ts` (`6/6`) passed `2026-12-17` | **YES** |
| 6 | Staging DB owner explicit execution authorization | Required before applying DDL | **PENDING OWNER** |

---

## 2. Pre-Migration State (`lvfovvidtowadmnggzzf`)

- `newsroom.story_production_runs`, `story_production_audit_events`, `story_production_outbox`, `story_production_outbox_consumptions`: **Present** (`036` + `038` fenced 5/6-arg RPCs live).
- `newsroom.gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`: **Absent**.
- Conflicting remote versions (`030`–`038` + `20261030*`–`20261205*`) must **never** be replayed or removed from `supabase_migrations.schema_migrations`.

---

## 3. Authorized Execution Procedure (Strict Order)

Only after REST `402` clears and Staging DB owner approves DDL execution:

1. Confirm Staging backup / PITR recovery checkpoint in Supabase Dashboard.
2. Apply **only** via approved `apply_migration` / `supabase migration`:
   1. `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing` (`IF NOT EXISTS` idempotent alignment; preserves existing `story_production_*` data and `038` fenced outbox RPCs).
   2. `20261216161804_reconcile_gsr_authenticated_reviewer_ledger` (creates `gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`, RLS policies, `gsr_reviewer_profiles_no_self_approval` CHECK, `fn_gsr_bind_review_event`, append-only triggers, `search_path` hardening on `fn_claim_due_schedule_entry` & `fn_publish_story_with_audit`).
3. Confirm `DRY_RUN = "true"` across worker/env configuration and ensure no live stories are published.

---

## 4. Expected Post-Migration Verification Matrix (Pending `402` Clearance)

Once DDL is applied and REST/Auth HTTP `200` is active, execute authenticated integration verification with isolated test accounts (`@thebreakdown-test` fixtures, cleaned up post-run without publishing real content):

| Verification Case | Expected Fail-Closed Outcome | Status |
|---|---|---|
| Managing editor registers & approves reviewer profile | Allowed (`201`/`200`) | **BLOCKED (402 + pending DDL)** |
| Editor self-approves own active reviewer profile | Rejected (`CHECK` + RLS violation) | **BLOCKED (402 + pending DDL)** |
| Ordinary reviewer creates assignment | Rejected by RLS | **BLOCKED (402 + pending DDL)** |
| Imposter submits event for another reviewer's assignment | Rejected by RLS (`WITH CHECK`) | **BLOCKED (402 + pending DDL)** |
| Event insertion triggers `fn_gsr_bind_review_event` | Server binds `auth.uid()`, profile, story, phase, fingerprint, `reviewed_version` | **BLOCKED (402 + pending DDL)** |
| `UPDATE`/`DELETE` on `gsr_review_events` | Blocked by append-only trigger | **BLOCKED (402 + pending DDL)** |
| Duplicate idempotency key event submission | Rejected / deduplicated safely | **BLOCKED (402 + pending DDL)** |
| Profile revocation & assignment expiry | Invalidates eligibility and quorum | **BLOCKED (402 + pending DDL)** |
| Material story edit after review approval | Fingerprint mismatch invalidates previous quorum | **BLOCKED (402 + pending DDL)** |
| Publication without complete 7-phase quorum | Fails closed (`PublicationBlockedError` / `422`) | **BLOCKED (402 + pending DDL)** |
| Outbox claim, lease renewal, stale completion rejection, retry, DLQ, requeue | Stale worker rejected (`NULL`/`undefined`), 5 failures -> `dead_letter`, requeue recovers | **BLOCKED (402 + pending DDL)** |
| `DRY_RUN` scheduler check | Preflight only; zero stories published | **CONFIRMED `DRY_RUN=true`** |
