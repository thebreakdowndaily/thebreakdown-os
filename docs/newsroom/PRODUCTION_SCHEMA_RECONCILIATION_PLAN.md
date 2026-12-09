# Production Schema Reconciliation Plan (`mskyhaunnlwtwvsqcmav`)

**Status:** Read-only assessment & forward plan (no production mutations executed)  
**Target Production Project:** `mskyhaunnlwtwvsqcmav`  
**Branch:** `fix/newsroom-production-readiness` (branched from `origin/main` @ `ce7f004157a356229fd458cbbb9ae175efafc688`)

## 1. Observed Production Schema State (Read-Only)

Read-only inspection of production Supabase (`mskyhaunnlwtwvsqcmav`) confirmed:

- `supabase_migrations.schema_migrations`: migrations `001` through `033` are applied.
- Migrations `034` (`034_sec003_rpc_authorization_hardening.sql`), `035` (`035_sec004_sec006_search_path_and_identity_rls.sql`) from `origin/main`, and `036`–`038` from the Issue #156 autopilot branch are **absent** from production.
- `newsroom` schema contains 18 relational tables (`alerts`, `archived_artifacts` (1 row), `claim_evidence`, `claims`, `coverage_gaps`, `editorial_feedback`, `observations`, `pipeline_metrics`, `signals`, `source_endpoints`, `source_health_log`, `source_reputation`, `sources`, `story_claims`, `story_clusters`, `story_observations`, `story_velocity`, `verification_events`).
- Autopilot tables (`newsroom.story_production_runs`, `newsroom.story_production_audit_events`, `newsroom.story_production_outbox`, `newsroom.story_production_outbox_consumptions`) and all 8 `fn_autopilot_*` RPCs are **absent** from production.

## 2. Why Autopilot Is Incompatible With Current Production

- Current `TopicAutopilot` Supabase persistence expects `story_production_*` tables and `fn_autopilot_*` RPCs introduced in migrations `036`–`038`.
- Attempting to run autopilot Supabase persistence against `mskyhaunnlwtwvsqcmav` today will fail closed with missing relation/function errors.
- Meanwhile, the core newsroom ingestion (`observations`, `story_clusters`, `signals`, `alerts`, `coverage_gaps`, `archived_artifacts`, `pipeline_metrics`) operates on the `001`–`033` schema and `public.radar_*` tables.

## 3. Recommended Controlled Reconciliation Sequence

1. **Snapshot & Preflight:** Take a full Supabase backup/snapshot of `mskyhaunnlwtwvsqcmav` before any DDL.
2. **Apply `origin/main` security migrations (`034`, `035`) first:** Verify zero drift against `supabase_migrations.schema_migrations` (`001`–`033`).
3. **Merge & Apply Issue #156 hardened migrations (`036`–`038`):** Only after Issue #156 staging validation completes and PR approval is granted, apply `036_story_production_runs.sql`, `037_story_production_runs_auth_hardening.sql`, and `038_autopilot_outbox_fencing.sql` in order.
4. **Verify:** Run `npm run test:migration` parity checks (RLS, `SECURITY DEFINER`, pinned `search_path`, and table/RPC presence) before enabling `AUTOPILOT_STATE_PROVIDER=supabase` in production.

## 4. Guardrails

- **No production migrations were executed in this remediation.**
- **No production data, secrets, or Vercel cron configurations were modified.**
