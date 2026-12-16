# Forward Migration Promotion & Recovery Plan (Staging & Production)

**Target Migrations:**
1. `supabase/migrations/20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (`22,932` bytes, `sha256: cf19d3f9684a091c33f93efed6f76a4d847560311046726a82bc0702533d0c6e`)
2. `supabase/migrations/20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` (`13,251` bytes, `sha256: 9ec71bca9d26a2a381ede8590a12cb3bc0fc52589d997684c3f10b44927ea956`)

**Status:** **PENDING OWNER APPROVAL & QUOTA CLEARANCE (`402 exceed_egress_quota`)**  
Both migrations are non-destructive, idempotent, and verified locally on isolated PostgreSQL 17 across fresh (`001..037+`), Production-like (`001..035`), and Staging-like (`001..036 + 037_auth_hardening + 038_outbox_fencing`) schemas.

---

## 1. Why `supabase db push` Cannot Be Run Blindly

Running `npx supabase db push --dry-run` against both remotes stops safely with `DbPushMissingLocalError`:
- **Staging (`lvfovvidtowadmnggzzf`)** contains 27 remote-only ledger entries (`038_autopilot_outbox_fencing` + 26 timestamped entries) not in local `supabase/migrations/`.
- **Production (`mskyhaunnlwtwvsqcmav`)** records SEC-003 (`034`) and SEC-004/006 (`035`) under `20261213085931`, `20261213090105`, `20261213090153` rather than `034`/`035`.

Blindly repairing or replaying earlier numbered files (`002..029` on staging, `034`/`035` on prod) risks collision or fail-closed rejection (`034` checks that policies are still `{public}`). Instead, promote **only** the two forward timestamped migrations (`20261216161710` and `20261216161804`).

---

## 2. Phase 4 Execution Order — Staging (`lvfovvidtowadmnggzzf`)

### Preflight
1. Confirm quota restriction (`402 exceed_egress_quota`) is cleared on org `pwfzmsccchpaqwwimoih`.
2. Confirm explicit owner authorization for staging DDL execution.
3. Capture pre-migration snapshot of `supabase_migrations.schema_migrations`, `newsroom.story_production_*` row counts, and advisor warnings.

### Apply (in order)
1. Apply `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing` via reviewed `apply_migration`.
   - Expected effect on Staging: idempotent convergence preserving `story_production_runs`, `story_production_audit_events`, `story_production_outbox` (`lease_token`, `claim_generation`), `story_production_outbox_consumptions`, and all 8 fenced RPCs with zero data loss.
2. Apply `20261216161804_reconcile_gsr_authenticated_reviewer_ledger` via reviewed `apply_migration`.
   - Expected effect on Staging: creates `newsroom.gsr_reviewer_profiles`, `newsroom.gsr_review_assignments`, `newsroom.gsr_review_events`, triggers (`fn_gsr_events_immutable`, `fn_gsr_bind_review_event`), self-approval constraint + RLS policies, and least-privilege grants.

### Post-Migration Verification (Staging)
- Run Supabase `get_advisors` (`security`) and verify no unexpected `SECURITY DEFINER` or permissive RLS grants were added.
- Run live authenticated Supabase GSR integration checks against `lvfovvidtowadmnggzzf`:
  - Managing editor registers & approves active reviewer profile; self-approval blocked by DB constraint/RLS.
  - Ordinary reviewer denied profile creation & assignment creation.
  - Managing editor creates assignment; only assigned reviewer submits review event; imposter blocked; trigger binds `auth.uid()`, `profile_type`, `content_fingerprint`, `reviewed_version`.
  - Append-only trigger blocks `UPDATE` & `DELETE` on `gsr_review_events`; idempotency key deduplicates retries.
  - Profile revocation revokes assignments and blocks publication; content edit invalidates prior quorum; full 7-phase quorum required.
  - Durable autopilot outbox fencing (`claimOutboxEffects` + `completeOutboxEffect`/`failOutboxEffect` with `leaseToken`) passes while `DRY_RUN=true`.

---

## 3. Phase 6 Execution Order — Production (`mskyhaunnlwtwvsqcmav`)

### Gate Prerequisites (All Mandatory)
- Staging migrations applied cleanly without data loss.
- Live authenticated GSR + outbox tests passed on Staging.
- Owner authorization granted specifically for Production DDL execution.
- Recent PITR / pg_dump backup verified in Supabase dashboard (`mskyhaunnlwtwvsqcmav`).

### Apply (in order)
1. Apply `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing` to `mskyhaunnlwtwvsqcmav`.
   - Expected effect: creates `newsroom.story_production_runs`, `story_production_audit_events`, `story_production_outbox` (with `lease_token`, `claim_generation`), `story_production_outbox_consumptions`, RLS (`authenticated` SELECT-only), and all 8 fenced RPCs (`service_role` only). Zero changes to `public.stories`, `topics`, `fixes`, `entities`, `user_roles`, or existing rows.
2. Apply `20261216161804_reconcile_gsr_authenticated_reviewer_ledger` to `mskyhaunnlwtwvsqcmav`.
   - Expected effect: creates `newsroom.gsr_reviewer_profiles`, `newsroom.gsr_review_assignments`, `newsroom.gsr_review_events`, triggers, RLS, grants; hardens `search_path` (`pg_catalog, public, pg_temp`) on `public.fn_claim_due_schedule_entry()` and `public.fn_publish_story_with_audit(uuid)` without altering grants.

### Rollback & Recovery Limitations
- Additive objects (`newsroom.story_production_*` and `newsroom.gsr_*`) can be dropped cleanly only if no production runs/review events have been written yet; once live audit or review events exist, **never truncate/drop audit ledgers** — fix forward.
- `search_path` alterations on `fn_claim_due_schedule_entry` / `fn_publish_story_with_audit` can be reverted instantaneously via `ALTER FUNCTION ... SET search_path TO 'public'` if unexpected resolution issues arise.

### Post-Migration Verification (Production)
- Inspect `newsroom` tables, indexes, triggers, policies, and `pg_proc.proconfig` via read-only SQL.
- Re-run `get_advisors` (`security`) and compare before/after findings.
- Run controlled authenticated GSR verification on isolated test user/story records (`DRY_RUN=true`, zero real story publication), cleaning up only mutable test fixtures while leaving zero synthetic public content.
