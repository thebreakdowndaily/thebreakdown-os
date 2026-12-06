# TB-SEC-003 — Independent Production RPC Authorization Review

**Reference:** GitHub Issue #164 (SEC-003), related Issue #90  
**Date:** 2026-12-06  
**Base Commit SHA (`origin/main`):** `885c9ad49e32dcb83a25139ff6224aa9d4bf9b1c`  
**Production Project:** `mskyhaunnlwtwvsqcmav` (read-only inspection only)  
**Staging Project:** `lvfovvidtowadmnggzzf` (read-only inspection only)

---

## 1. Executive Security Verdict

**Verdict: `CONFIRMED EXPOSURE` (for `public.increment_rate_limit(text, integer, integer)`) + `CONFIGURATION RISK` (for the remaining 6 functions).**

- **Confirmed Exposure (`public.increment_rate_limit`):** In production (`mskyhaunnlwtwvsqcmav`), `public.increment_rate_limit(text, integer, integer)` has `acl = null` (inheriting `PUBLIC` `EXECUTE`), `SECURITY DEFINER` owned by `postgres`, and is exposed in `public` via PostgREST (`pgrst.db_schemas=public, graphql_public, newsroom`). Both `anon` and `authenticated` can invoke `/rest/v1/rpc/increment_rate_limit` to `INSERT`/`UPDATE` and opportunistically `DELETE` rows in `public.rate_limit_buckets` for arbitrary `p_bucket_key` values, enabling unauthenticated rate-limit bucket exhaustion/DoS and table state mutation. Zero application code in `app/`, `lib/`, or `services/` requires `anon` or `authenticated` `EXECUTE` on this function.
- **Configuration Risk (6 remaining functions):**
  - `public.archive_story_version()` (`trigger`) and `public.rls_auto_enable()` (`event_trigger`) have `acl = null` (`PUBLIC` `EXECUTE` = `true`), violating least privilege and triggering Supabase security advisor warnings, **but PostgreSQL rejects direct RPC calls** to `trigger`/`event_trigger` functions (`trigger functions can only be called as triggers`).
  - `public.current_app_role()`, `public.is_admin()`, `public.is_editor()`, and `public.is_staff()` are `SECURITY DEFINER` with explicit `anon` and `authenticated` `EXECUTE` grants. They are `STABLE` read-only role helpers that return `'guest'` / `false` for `anon` (`auth.uid() IS NULL`), so `anon` cannot escalate privileges via direct RPC calls. However, `is_admin()`, `is_editor()`, and `is_staff()` do not need `SECURITY DEFINER`, and `anon` does not need `EXECUTE` once the 56 legacy `{public}` RLS policies in production are scoped `TO authenticated`.

---

## 2. Function-by-Function Privilege Matrix (Production `mskyhaunnlwtwvsqcmav`)

Authoritative `pg_proc` / `has_function_privilege` / `pg_trigger` / `pg_event_trigger` inspection on `mskyhaunnlwtwvsqcmav`:

| Function & Signature | Return Type | Mode / Owner | `acl` (`proacl`) | `PUBLIC` / `anon` / `auth` / `service_role` | `search_path` (`proconfig`) | Callable as RPC? | Mutates State? | Necessity of Existing Grants |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `public.archive_story_version()` | `trigger` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `pg_catalog, pg_temp` | **No** (trigger-only: `trg_stories_archive` on `public.stories`) | Yes (`INSERT` into `audit.story_versions` on trigger fire) | **Unnecessary** (`REVOKE ALL FROM PUBLIC, anon, authenticated, service_role`) |
| `public.rls_auto_enable()` | `event_trigger` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `pg_catalog` | **No** (event-trigger-only: `ensure_rls` on `ddl_command_end`) | Yes (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on DDL) | **Unnecessary** (`REVOKE ALL FROM PUBLIC, anon, authenticated, service_role`) |
| `public.increment_rate_limit(p_bucket_key text, p_window_seconds integer, p_max_limit integer)` | `TABLE(allowed boolean, current_count integer, remaining integer, reset_seconds integer)` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `public, pg_temp` | **Yes** (`/rest/v1/rpc/increment_rate_limit`) | **Yes** (`INSERT`/`UPDATE`/`DELETE` on `public.rate_limit_buckets`) | **Excessive & Exposed** (`service_role` only; revoke `PUBLIC, anon, authenticated`) |
| `public.current_app_role()` | `text` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (read-only `STABLE`) | No (reads `public.user_roles` / `auth.jwt()`) | `anon` unnecessary after `{public}` RLS policies scoped `TO authenticated`; `SECURITY DEFINER` **required** to avoid `user_roles` RLS recursion |
| `public.is_admin()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (read-only `STABLE`) | No (calls `current_app_role()`) | `SECURITY INVOKER` + `authenticated, service_role` only (after RLS policy scoping) |
| `public.is_editor()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (read-only `STABLE`) | No (calls `current_app_role()`) | `SECURITY INVOKER` + `authenticated, service_role` only (after RLS policy scoping) |
| `public.is_staff()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (read-only `STABLE`) | No (calls `current_app_role()`) | `SECURITY INVOKER` + `authenticated, service_role` only (after RLS policy scoping) |

---

## 3. Production vs. Staging Comparison

- **Migrations:** Production (`mskyhaunnlwtwvsqcmav`) has `001`–`033` applied. Staging (`lvfovvidtowadmnggzzf`) has `001`, `030`–`036`, `037_*`, `20261201*` security hotfixes, `038_*`, `039_*`, and `20261205122623` (`034_harden_security_definer_and_trigger_search_paths`).
- **Staging verification (`lvfovvidtowadmnggzzf`):**
  - Confirmed **0** `anon_security_definer_function_executable` advisor warnings and **0** `anon` `EXECUTE` grants on all 7 functions.
  - `archive_story_version()` and `rls_auto_enable()` have `acl = {postgres=X/postgres}` (`public_exec = false`, `anon_exec = false`, `auth_exec = false`, `service_exec = false`); `archive_story_version()` uses `search_path=""` and `pg_catalog.row_to_json(OLD)`.
  - `increment_rate_limit(...)` has `acl = {postgres=X/postgres,service_role=X/postgres}` (`service_role` only).
  - `is_admin()`, `is_editor()`, and `is_staff()` are `SECURITY INVOKER` (`prosecdef = false`) with `acl = {postgres=X/postgres,authenticated=X/postgres,service_role=X/postgres}`.
  - `current_app_role()` remains `SECURITY DEFINER` with `authenticated, service_role` `EXECUTE` (which intentionally triggers an `authenticated_security_definer_function_executable` advisor notice in staging because `public.user_roles` RLS calls `is_admin()` -> `current_app_role()`).
  - **Crucial difference:** All 59 RLS policies referencing `is_admin()`, `is_editor()`, `is_staff()`, or `current_app_role()` in staging target `{authenticated}`, whereas **56 of 59** in production target `{public}`.

---

## 4. Actual PostgREST Exposure Evidence

- **Production `authenticator` config:** `pgrst.db_schemas=public, graphql_public, newsroom`
- **Staging `authenticator` config:** `pgrst.db_schemas=public, graphql_public, editorial, audit, newsroom`
- **Schema `USAGE`:** `PUBLIC`, `anon`, and `authenticated` all have `USAGE` on `public` in both environments.
- **Advisor output (`supabase/get_advisors` type `security` on `mskyhaunnlwtwvsqcmav`):** Reports all 7 functions under both `anon_security_definer_function_executable` and `authenticated_security_definer_function_executable`.

---

## 5. Application & Database Dependency Analysis

- **Application codebase (`origin/main` `app/`, `lib/`, `services/`):**
  - `increment_rate_limit`: **0** callers in `app/`, `lib/`, `services/`. Only referenced in `supabase/migrations/016_api_keys_and_rate_limiting.sql`, `supabase/schema.ts`, and `scripts/verify-phase3-remote.ts`.
  - `archive_story_version`: Trigger-only via `trg_stories_archive` on `public.stories`.
  - `rls_auto_enable`: Event-trigger-only via `ensure_rls` on `ddl_command_end`.
  - `current_app_role`, `is_admin`, `is_editor`, `is_staff`: Referenced in **59 RLS policies** (`identity.users` and `public.*` tables).
- **Breaking-change risk if `anon` `EXECUTE` is revoked naively:**
  - In production, 56 RLS policies (including `staff_read_all_stories` on `public.stories`) are defined `FOR ... TO public` (`roles = {public}`). If `anon` `EXECUTE` on `is_staff()` is revoked without first altering those policies `TO authenticated`, anonymous `SELECT` queries on `public.stories` will fail with `ERROR: permission denied for function is_staff`.

---

## 6. Confirmed Vulnerabilities vs. Theoretical Risks

- **Confirmed Vulnerability:** `public.increment_rate_limit(text, integer, integer)` is directly callable by `anon` and `authenticated` via PostgREST `/rest/v1/rpc/increment_rate_limit` and mutates `public.rate_limit_buckets` under `postgres` (`SECURITY DEFINER`).
- **Theoretical / Configuration Risks (Non-Exploitable via direct RPC):**
  - `archive_story_version()` and `rls_auto_enable()` cannot be called as ordinary RPCs in PostgreSQL.
  - `current_app_role()`, `is_admin()`, `is_editor()`, and `is_staff()` are `STABLE` read-only functions that fail closed to `'guest'` / `false` when `auth.uid() IS NULL`.

---

## 7. Review of Proposed Migration

- **Local dirty-checkout drafts (`046`, `048`, `050` in `C:/newsjack-content/thebreakdown-os`):**
  - `046` revokes `increment_rate_limit`, `archive_story_version`, and `rls_auto_enable` appropriately, but keeps `anon` `EXECUTE` on the 4 role helpers.
  - `048` correctly alters `{public}` RLS policies `TO authenticated` first, then converts `is_staff`, `is_editor`, `is_admin` to `SECURITY INVOKER` and revokes `PUBLIC, anon` on all 4 role helpers.
  - However, `046`–`050` are uncommitted in the dirty checkout and are not on `origin/main`.
- **Proposed minimal migration on `origin/main`:** [034_sec003_rpc_authorization_hardening.sql](file:///C:/newsjack-content/tbos-sec-003-review/supabase/migrations/034_sec003_rpc_authorization_hardening.sql)
  - Performs the exact minimal remediation: scopes `{public}` RLS policies `TO authenticated` first, revokes `PUBLIC, anon, authenticated` (and `service_role` for triggers) as appropriate, converts `is_admin`/`is_editor`/`is_staff` to `SECURITY INVOKER`, pins `archive_story_version()` to `SET search_path TO ''` with `pg_catalog.row_to_json(OLD)`, and removes `pg_temp` from `search_path` on the remaining functions.

---

## 8. Adversarial Verification Results (`EmbeddedPostgres`)

Executed [sec-003-rpc-authorization.test.ts](file:///C:/newsjack-content/tbos-sec-003-review/tests/security/sec-003-rpc-authorization.test.ts) against a disposable `EmbeddedPostgres` cluster (`001`–`033` + `034`):

- **Result:** **27 passed, 0 failed** (exit 0).
- **Verified behaviors:**
  - Pre-remediation: `anon` successfully executed `increment_rate_limit` and mutated `rate_limit_buckets` (exposure reproduced); `archive_story_version()` rejected as direct RPC.
  - Post-remediation: `PUBLIC` and `anon` `EXECUTE` denied on all 7 functions; `anon` still reads published `public.stories`; `authenticated` `reporter` cannot escalate or call `increment_rate_limit`; `authenticated` `owner` retains `is_admin`/`is_editor`/`is_staff`; `service_role` can execute `increment_rate_limit` and story updates fire `trg_stories_archive`; `pg_temp.user_roles` shadowing cannot hijack `current_app_role()`.

---

## 9. Minimal Remediation Recommendations

1. Review and approve [034_sec003_rpc_authorization_hardening.sql](file:///C:/newsjack-content/tbos-sec-003-review/supabase/migrations/034_sec003_rpc_authorization_hardening.sql) (or reconcile its ordering if `046`–`050` are landed first).
2. Apply only with explicit human authorization to `mskyhaunnlwtwvsqcmav`, then re-run `supabase/get_advisors` (`security`) and `npm run test:smoke-prod`.

---

## 10. Remaining Blockers & Human Approval Requirements

- **Human authorization required** before applying any DDL/migration to production (`mskyhaunnlwtwvsqcmav`) or merging this PR.
- **Unrun checks in isolated worktree:** `npm run check:type`, `npm run check:lint`, and `npm run test:security` (full suite) were not run inside `tbos-sec-003-review` (no `node_modules` installed in the worktree); CI workflows will run on the draft PR.
- **Migration numbering coordination:** `034_sec003_rpc_authorization_hardening.sql` is sequential on `origin/main` (`033` is latest); if the uncommitted `034`–`050` files in `feature/ce-live-001-acceptance` are merged separately, renumber or fold into the canonical chain.
