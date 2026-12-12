# Production Schema Reconciliation Plan (`mskyhaunnlwtwvsqcmav`)

**Status:** Read-only assessment & forward plan (no production mutations executed)  
**Target Production Project:** `mskyhaunnlwtwvsqcmav`  
**Branch:** `fix/newsroom-production-readiness` (branched from `origin/main` @ `ce7f004157a356229fd458cbbb9ae175efafc688`)

## 1. Observed Production Schema State vs Repository Migrations

| Migration | Present in Repo (`main` / PR #179) | Applied in Production (`mskyhaunnlwtwvsqcmav`) | Dependency / Impact |
| :--- | :--- | :--- | :--- |
| `001`–`033` | Yes | **Applied** | Core `newsroom` (18 tables) & `public.radar_*` tables active. |
| `034_sec003_rpc_authorization_hardening.sql` | Yes | **Absent** | Hardens RPC authorization boundaries. |
| `035_sec004_sec006_search_path_and_identity_rls.sql` | Yes | **Absent** | Pins `search_path` and hardens identity RLS. Depends on `034`. |
| `036_story_production_runs.sql` | Yes | **Absent** | Adds `newsroom.story_production_*` autopilot tables. |
| `037`–`038` (Issue #156 branch) | **Not in `main` / PR #179** | **Absent** | Hardens autopilot auth & outbox fencing (`fn_autopilot_*`). |

Note: `ResearchHandoffRecord` persistence introduced in PR #179 is stored inside `NewsroomPersistedState` JSON (`researchHandoffs`) and requires **no new database migration**.

## 2. Controlled Reconciliation Plan, Risks & Rollback Implications

1. **Pre-Migration Backup:** Create a Supabase PITR/manual snapshot of `mskyhaunnlwtwvsqcmav` before any DDL.
2. **Apply `034` -> `035` (Security Hardening):**
   - *Dependencies:* `033` already applied.
   - *Risk:* Low–Medium (tightens RPC permissions and RLS `search_path`; verify service-role callers still have required grants).
   - *Rollback:* Restore from snapshot or revert specific `REVOKE`/`GRANT`/`ALTER FUNCTION ... SET search_path` statements in a forward corrective migration.
3. **Apply `036` (and `037`–`038` only after Issue #156 merges):**
   - *Dependencies:* `035` applied and Issue #156 staging validation passed.
   - *Risk:* Medium if `036` is applied without `037`–`038` while `AUTOPILOT_STATE_PROVIDER=supabase` is enabled. Keep `AUTOPILOT_STATE_PROVIDER` disabled/memory until `036`–`038` are all applied.
   - *Rollback:* Drop `newsroom.story_production_*` tables/functions in reverse order (`038` -> `037` -> `036`) if autopilot is not yet live, or restore snapshot.
4. **Post-Migration Verification:** Run `npm run test:migration` and `scripts/security/staging-preflight.ts` against staging first, then verify `supabase_migrations.schema_migrations` parity on production.
