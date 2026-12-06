# TB-SEC-003 — Independent Production RPC Authorization Review

**Reference:** GitHub Issue #164 (SEC-003), related Issue #90  
**Date:** 2026-12-06  
**Base Commit SHA (`origin/main`):** `885c9ad49e32dcb83a25139ff6224aa9d4bf9b1c`  
**Production Project:** `mskyhaunnlwtwvsqcmav` (read-only inspection only)  
**Staging Project:** `lvfovvidtowadmnggzzf` (read-only inspection only)

---

## 1. Executive Security Verdict

**Verdict: `CONFIRMED EXPOSURE` (for `public.increment_rate_limit(text, integer, integer)`) + `CONFIGURATION RISK` (for the remaining 6 functions).**

- **Confirmed Exposure (`public.increment_rate_limit`):** In production (`mskyhaunnlwtwvsqcmav`), `public.increment_rate_limit(text, integer, integer)` has `acl = null` (inheriting `PUBLIC` `EXECUTE`), `SECURITY DEFINER` owned by `postgres`, and is exposed in `public` via PostgREST (`pgrst.db_schemas=public, graphql_public, newsroom`). Both `anon` and `authenticated` can invoke `/rest/v1/rpc/increment_rate_limit` to `INSERT`/`UPDATE` and opportunistically `DELETE` rows in `public.rate_limit_buckets` for arbitrary `p_bucket_key` values, enabling unauthenticated rate-limit bucket exhaustion/DoS and table state mutation. Across `app/`, `lib/`, `services/`, `workers/`, `features/`, and `scripts/` (`supabase/functions/` does not exist on `origin/main`), the only runtime caller is `features/rate-limiting/stores/postgres-store.ts` (`PostgresRateLimitStore`), which uses `getServiceClient()` (`service_role`), and `scripts/verify-phase3-remote.ts` (also `service_role`). Thus `service_role` `EXECUTE` is sufficient for all legitimate consumers.
- **Configuration Risk (6 remaining functions):**
  - `public.archive_story_version()` (`trigger`) and `public.rls_auto_enable()` (`event_trigger`) have `acl = null` (`PUBLIC` `EXECUTE` = `true`), violating least privilege and triggering Supabase security advisor warnings, **but PostgreSQL rejects direct RPC calls** to `trigger`/`event_trigger` functions (`trigger functions can only be called as triggers`).
  - `public.current_app_role()`, `public.is_admin()`, `public.is_editor()`, and `public.is_staff()` are `SECURITY DEFINER` with explicit `anon` and `authenticated` `EXECUTE` grants. They are `STABLE` read-only role helpers that fail closed to `'guest'` / `false` for `anon` (`auth.uid() IS NULL`). However, `is_admin()`, `is_editor()`, and `is_staff()` do not need `SECURITY DEFINER`, and `anon` does not need `EXECUTE` once the **57 legacy `{public}` RLS policies** in production are scoped `TO authenticated`.

---

## 2. Function-by-Function Privilege & Safety Matrix (Production `mskyhaunnlwtwvsqcmav`)

| Function & Signature | Return Type | Mode / Owner | `acl` (`proacl`) | `PUBLIC` / `anon` / `auth` / `service_role` | `search_path` (`proconfig`) | Callable as RPC? | Mutates State? | Proposed Change & Safety Rationale |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- | :--- | :--- |
| `public.archive_story_version()` | `trigger` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `pg_catalog, pg_temp` | **No** (trigger `trg_stories_archive` on `public.stories`) | Yes (`INSERT` into `audit.story_versions`) | Revoke `PUBLIC, anon, authenticated, service_role`; pin `SET search_path TO 'pg_catalog', 'pg_temp'` with `pg_catalog.row_to_json(OLD)`. **Safe:** Trigger executes under owner `postgres`; `pg_temp` last prevents implicit `pg_temp`-first lookup. |
| `public.rls_auto_enable()` | `event_trigger` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `pg_catalog` | **No** (event trigger `ensure_rls` on `ddl_command_end`) | Yes (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY`) | Revoke `PUBLIC, anon, authenticated, service_role`; set `SET search_path TO 'pg_catalog', 'pg_temp'`. **Safe:** Event triggers fire internally under `evtowner` (`postgres`); `pg_temp` last prevents implicit `pg_temp`-first lookup. |
| `public.increment_rate_limit(p_bucket_key text, p_window_seconds integer, p_max_limit integer)` | `TABLE(...)` | `SECURITY DEFINER` / `postgres` | `null` | `T` / `T` / `T` / `T` | `public, pg_temp` | **Yes** (`/rest/v1/rpc/increment_rate_limit`) | **Yes** (`INSERT`/`UPDATE`/`DELETE` on `public.rate_limit_buckets`) | Revoke `PUBLIC, anon, authenticated`; grant `EXECUTE` to `service_role` only; set `search_path TO 'pg_catalog', 'public', 'pg_temp'`. **Safe:** `features/rate-limiting/stores/postgres-store.ts` (`getServiceClient()`) and `scripts/verify-phase3-remote.ts` both use `service_role`; 0 callers in `app/`, `lib/`, `services/`, `workers/`. |
| `public.current_app_role()` | `text` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (`STABLE`) | No (reads `public.user_roles` / `auth.jwt()`) | **Keep `SECURITY DEFINER`**; revoke `PUBLIC, anon`; grant `authenticated, service_role`; set `search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`. **Safe:** Must remain `SECURITY DEFINER` to avoid `user_roles` RLS recursion; `pg_temp` last blocks temp-table shadowing. |
| `public.is_admin()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (`STABLE`) | No (calls `current_app_role()`) | Convert to `SECURITY INVOKER`; revoke `PUBLIC, anon`; grant `authenticated, service_role`; set `search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`. **Safe:** Delegates to `current_app_role()`. |
| `public.is_editor()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (`STABLE`) | No (calls `current_app_role()`) | Convert to `SECURITY INVOKER`; revoke `PUBLIC, anon`; grant `authenticated, service_role`; set `search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`. **Safe:** Same delegation to `current_app_role()`. |
| `public.is_staff()` | `boolean` | `SECURITY DEFINER` / `postgres` | `{postgres=X, authenticated=X, anon=X}` | `F` / `T` / `T` / `F` | `public, auth, pg_temp` | Yes (`STABLE`) | No (calls `current_app_role()`) | Convert to `SECURITY INVOKER`; revoke `PUBLIC, anon`; grant `authenticated, service_role`; set `search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`. **Safe:** Same delegation to `current_app_role()`. |

---

## 3. Production vs. Staging Comparison

- **Migrations:** Production (`mskyhaunnlwtwvsqcmav`) has `001`–`033` applied. Staging (`lvfovvidtowadmnggzzf`) has `001`, `030`–`036`, `037_*`, `20261201*` security hotfixes, `038_*`, `039_*`, and `20261205122623` (`034_harden_security_definer_and_trigger_search_paths`).
- **Staging verification (`lvfovvidtowadmnggzzf`):**
  - **0** `anon_security_definer_function_executable` advisor warnings and **0** `anon` `EXECUTE` grants on all 7 functions.
  - `archive_story_version()` and `rls_auto_enable()` have `acl = {postgres=X/postgres}` (`public_exec = false`, `anon_exec = false`, `auth_exec = false`, `service_exec = false`).
  - `increment_rate_limit(...)` has `acl = {postgres=X/postgres,service_role=X/postgres}`.
  - `is_admin()`, `is_editor()`, `is_staff()` are `SECURITY INVOKER` with `authenticated, service_role` only.
  - `current_app_role()` remains `SECURITY DEFINER` with `authenticated, service_role` only (producing an intentional `authenticated_security_definer_function_executable` notice in staging to avoid `user_roles` RLS recursion).
- **Staging `search_path` comparison (function-by-function):**
  - `increment_rate_limit`: `public, pg_temp` (already has `pg_temp` last; `pg_catalog` is implicit rather than explicit first).
  - `current_app_role`, `is_admin`, `is_editor`, `is_staff`: `public, auth, pg_temp` (already have `pg_temp` last; `pg_catalog` is implicit rather than explicit first).
  - `archive_story_version`: `search_path=""` (uses `pg_catalog.row_to_json(OLD)`).
  - `rls_auto_enable`: `search_path=pg_catalog` (omits `pg_temp`, though all internal references are `pg_catalog` / schema-qualified).
  - **Do NOT apply PR #171's numeric migration `034` to staging** (`lvfovvidtowadmnggzzf` already has SEC-003-equivalent ACL/RLS hardening and already records numeric `034_database_publication_authorization`). Any `search_path` alignment on staging requires a separate staging integration decision.
  - **Crucial RLS difference:** All 59 role-helper RLS policies in staging target `{authenticated}`; **57 of 59** in production target `{public}`.

---

## 4. Actual Event-Trigger (`public.rls_auto_enable()`) & PostgREST Evidence

- **Event-trigger registration (`pg_event_trigger` on `mskyhaunnlwtwvsqcmav`):**
  - `evtname`: `ensure_rls`, `evtevent`: `ddl_command_end`, `evtowner`: `postgres`, `evtfoid`: `rls_auto_enable()`, `evtenabled`: `O` (origin/local), `evttags`: `["CREATE TABLE", "CREATE TABLE AS", "SELECT INTO"]`.
- **Complete production `pg_get_functiondef('public.rls_auto_enable()'::regprocedure)`:**
  ```sql
  CREATE OR REPLACE FUNCTION public.rls_auto_enable()
   RETURNS event_trigger
   LANGUAGE plpgsql
   SECURITY DEFINER
   SET search_path TO 'pg_catalog'
  AS $function$
  DECLARE
    cmd record;
  BEGIN
    FOR cmd IN
      SELECT *
      FROM pg_event_trigger_ddl_commands()
      WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
        AND object_type IN ('table','partitioned table')
    LOOP
       IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
        BEGIN
          EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
          RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
        EXCEPTION
          WHEN OTHERS THEN
            RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
        END;
       ELSE
          RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
       END IF;
    END LOOP;
  END;
  $function$
  ```
- **`search_path = pg_catalog` compatibility:** Every function/relation referenced (`pg_event_trigger_ddl_commands()`, `format()`) is in `pg_catalog`, and `cmd.object_identity` is schema-qualified by PostgreSQL. No unqualified user-schema references exist.
- **PostgREST exposure:** Production `authenticator` has `pgrst.db_schemas=public, graphql_public, newsroom` (staging: `public, graphql_public, editorial, audit, newsroom`), and `PUBLIC`/`anon`/`authenticated` have `USAGE` on `public`.

---

## 5. Exact 57-Policy Auditable Inventory (Production `mskyhaunnlwtwvsqcmav`)

In production, `pg_policies` contains **59** policies referencing `is_admin`, `is_editor`, `is_staff`, or `current_app_role`: **2** already target `{authenticated}` (`public.api_keys.api_keys_admin_all`, `public.rate_limit_buckets.rate_limit_admin_all`) and **57** target `{public}`:

| # | Schema.Table | Policy Name | Cmd | Existing Roles | `USING` | `WITH CHECK` | Proposed Roles | Why `anon` `EXECUTE` Is Unnecessary |
| ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `identity.users` | `admin_insert_user` | `INSERT` | `{public}` | `—` | `((auth.uid() IS NOT NULL) AND (((auth.uid())::text = (id)::text) OR is_admin()))` | `{authenticated}` | Requires auth.uid() IS NOT NULL; anon never matches |
| 2 | `identity.users` | `self_read_user` | `SELECT` | `{public}` | `((auth.uid() IS NOT NULL) AND (((auth.uid())::text = (id)::text) OR is_admin()))` | `—` | `{authenticated}` | Requires auth.uid() IS NOT NULL; anon never matches |
| 3 | `identity.users` | `self_update_user` | `UPDATE` | `{public}` | `((auth.uid() IS NOT NULL) AND (((auth.uid())::text = (id)::text) OR is_admin()))` | `((auth.uid() IS NOT NULL) AND (((auth.uid())::text = (id)::text) OR is_admin()))` | `{authenticated}` | Requires auth.uid() IS NOT NULL; anon never matches |
| 4 | `public.ai_visibility_observations` | `admin_delete_geo_observations` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 5 | `public.ai_visibility_observations` | `editor_update_geo_observations` | `UPDATE` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 6 | `public.ai_visibility_observations` | `staff_insert_geo_observations` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 7 | `public.ai_visibility_observations` | `staff_read_geo_observations` | `SELECT` | `{public}` | `is_staff()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 8 | `public.dataset_dimensions` | `admin_delete_dataset_dimensions` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 9 | `public.dataset_dimensions` | `staff_insert_dataset_dimensions` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 10 | `public.dataset_dimensions` | `staff_update_dataset_dimensions` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 11 | `public.dataset_metrics` | `admin_delete_dataset_metrics` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 12 | `public.dataset_metrics` | `staff_insert_dataset_metrics` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 13 | `public.dataset_metrics` | `staff_update_dataset_metrics` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 14 | `public.dataset_observations` | `admin_delete_dataset_observations` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 15 | `public.dataset_observations` | `staff_insert_dataset_observations` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 16 | `public.dataset_observations` | `staff_update_dataset_observations` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 17 | `public.dataset_series` | `admin_delete_dataset_series` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 18 | `public.dataset_series` | `staff_insert_dataset_series` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 19 | `public.dataset_series` | `staff_update_dataset_series` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 20 | `public.dataset_versions` | `admin_delete_dataset_versions` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 21 | `public.dataset_versions` | `staff_insert_dataset_versions` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 22 | `public.dataset_versions` | `staff_update_dataset_versions` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 23 | `public.dataset_visualizations` | `admin_delete_dataset_visualizations` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 24 | `public.dataset_visualizations` | `staff_insert_dataset_visualizations` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 25 | `public.dataset_visualizations` | `staff_update_dataset_visualizations` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 26 | `public.datasets` | `admin_delete_datasets` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 27 | `public.datasets` | `staff_insert_datasets` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 28 | `public.datasets` | `staff_update_datasets` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 29 | `public.entities` | `admin_delete_entities` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 30 | `public.entities` | `editor_insert_entities` | `INSERT` | `{public}` | `—` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 31 | `public.entities` | `editor_update_entities` | `UPDATE` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 32 | `public.entity_relationships` | `editor_write_entity_relationships` | `ALL` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 33 | `public.fixes` | `admin_delete_fixes` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 34 | `public.fixes` | `editor_insert_fixes` | `INSERT` | `{public}` | `—` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 35 | `public.fixes` | `editor_update_fixes` | `UPDATE` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 36 | `public.fixes` | `staff_read_all_fixes` | `SELECT` | `{public}` | `is_staff()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 37 | `public.media_items` | `admin_delete_media` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 38 | `public.media_items` | `staff_insert_media` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 39 | `public.media_items` | `staff_update_media` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 40 | `public.stories` | `admin_delete_stories` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 41 | `public.stories` | `staff_insert_stories` | `INSERT` | `{public}` | `—` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 42 | `public.stories` | `staff_read_all_stories` | `SELECT` | `{public}` | `is_staff()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 43 | `public.stories` | `staff_update_stories` | `UPDATE` | `{public}` | `is_staff()` | `is_staff()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 44 | `public.story_entities` | `editor_write_story_entities` | `ALL` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 45 | `public.story_timelines` | `editor_write_story_timelines` | `ALL` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 46 | `public.story_topics` | `editor_write_story_topics` | `ALL` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 47 | `public.timelines` | `admin_delete_timelines` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 48 | `public.timelines` | `editor_insert_timelines` | `INSERT` | `{public}` | `—` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 49 | `public.timelines` | `editor_update_timelines` | `UPDATE` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 50 | `public.topic_entities` | `editor_write_topic_entities` | `ALL` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 51 | `public.topics` | `admin_delete_topics` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 52 | `public.topics` | `editor_insert_topics` | `INSERT` | `{public}` | `—` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 53 | `public.topics` | `editor_update_topics` | `UPDATE` | `{public}` | `is_editor()` | `is_editor()` | `{authenticated}` | Staff/editor/admin-only gate (returns false for anon); public reads use separate public_read_* policies |
| 54 | `public.user_roles` | `admin_delete_user_roles` | `DELETE` | `{public}` | `is_admin()` | `—` | `{authenticated}` | Requires is_admin() or auth.uid() IS NOT NULL; anon never matches |
| 55 | `public.user_roles` | `admin_insert_user_roles` | `INSERT` | `{public}` | `—` | `is_admin()` | `{authenticated}` | Requires is_admin() or auth.uid() IS NOT NULL; anon never matches |
| 56 | `public.user_roles` | `admin_update_user_roles` | `UPDATE` | `{public}` | `is_admin()` | `is_admin()` | `{authenticated}` | Requires is_admin() or auth.uid() IS NOT NULL; anon never matches |
| 57 | `public.user_roles` | `self_select_user_roles` | `SELECT` | `{public}` | `((auth.uid() IS NOT NULL) AND ((auth.uid() = user_id) OR is_admin()))` | `—` | `{authenticated}` | Requires is_admin() or auth.uid() IS NOT NULL; anon never matches |

Migration `034_sec003_rpc_authorization_hardening.sql` replaces dynamic discovery with this **explicit 57-policy allowlist** and **fails closed** (`RAISE EXCEPTION`) if any allowlisted policy is missing or any unexpected `{public}` role-helper policy exists.

---

## 6. Review of Proposed Migration & Migration Numbering Reconciliation

- **Proposed migration on `origin/main`:** [034_sec003_rpc_authorization_hardening.sql](file:///C:/newsjack-content/tbos-sec-003-review/supabase/migrations/034_sec003_rpc_authorization_hardening.sql)
- **Migration numbering conflict & integration dependency:**
  - `origin/main` ends at `033_gold_standard_review_integrity.sql` (matching production `mskyhaunnlwtwvsqcmav`).
  - Based on the known primary-checkout inventory (`feature/ce-live-001-acceptance`, uncommitted) and Issue #164 comments, `034`–`051` are already used by local work-in-progress migrations (`034_evidence_checkpoints_ledger.sql`, ..., `046_staging_security_containment_reconciliation.sql`, `048_publication_integrity_and_corrections_closure.sql`, `050_security_and_publication_boundary_hardening.sql`, `051_authorization_v4_context_closure.sql`), while staging (`lvfovvidtowadmnggzzf`) applied `20261205122623_034_harden_security_definer_and_trigger_search_paths`.
  - **Recommended migration order:**
    1. If SEC-003 is applied to production **before** the `034`–`051` feature/publication chain lands on `main`, apply `034_sec003_rpc_authorization_hardening.sql` (and renumber the incoming `034_evidence_checkpoints_ledger.sql`..`051` chain, or fold SEC-003 into the `034`–`051` sequence).
    2. If the `034`–`051` chain lands on `main` first, fold any remaining delta (e.g., placing `pg_catalog` first and `pg_temp` explicitly last in `search_path`, and the explicit 57-policy fail-closed allowlist) into a new sequential migration (`052_*`) rather than colliding with `034_evidence_checkpoints_ledger.sql`.

---

## 7. Verification Results (Isolated Worktree `tbos-sec-003-review`)

| Command | Outcome | Scope / Exact Results |
| :--- | :--- | :--- |
| `npx tsx tests/security/sec-003-rpc-authorization.test.ts` | **`PASS`** | **54 passed, 0 failed** (exit 0) in disposable `EmbeddedPostgres` across `001..033` + `034` (including `pg_temp` omission vs `pg_temp`-last reproduction, `publisher_worker` compatibility, and all 7 `proconfig` checks). |
| `npm run check:type` | **`PASS`** | `tsc --noEmit` exited `0` (0 errors). |
| `npm run check:lint` | **`PASS`** | `eslint app components providers styles hooks types features` exited `0` (0 errors, 511 pre-existing warnings). |
| `npm run test:security` | **`PASS`** | Exited `0`: `verify-migrations.ts` **34/34** passed + `auth-regression.test.ts`, `auth-redirect.test.ts`, `rls.test.ts`, `api-security.test.ts`, `intel-auth.test.ts` all passed. |
| `npm run test:migration` | **`PASS`** | `verify-migrations.ts` **34/34** passed; `tests/security/database-enforcement.test.ts` **34 passed, 0 failed** (exited `0`): RLS table config, story isolation, User A/B bookmarks, reporter/owner delete boundaries, `anon` `permission denied` on `current_app_role()`/`is_staff()`/`is_editor()`/`is_admin()`, `user_metadata` spoofing resistance, suspended-user fail-closed, and hardened `search_path` with `pg_temp` explicitly last. |

- **`pg_temp` Search-Path Reproduction Note:** In disposable `EmbeddedPostgres`, omitting `pg_temp` (`SET search_path TO 'pg_catalog', 'public'`) allowed a session `pg_temp` table to shadow an unqualified relation (`SHADOWED`), whereas placing `pg_temp` explicitly last (`SET search_path TO 'pg_catalog', 'public', 'pg_temp'`) prevented that relation shadowing (`REAL`). Schema-qualified references (`SET search_path TO ''` with `public.`/`pg_catalog.`) do not rely on unqualified relation lookup. (An initial exploratory run of an out-of-repo scratch script `repro-pgtemp.ts` exited `1` with `MODULE_NOT_FOUND` for `embedded-postgres` because `NODE_PATH` was unset; setting `NODE_PATH` resolved it on rerun with `exit 0`.)
- **Vercel Deployment Verification (commit `32329030f2fa36468f0c374b3e289c4516383d9e`):** Confirmed `environment: Preview` (`id: 8320595878`, `creator: vercel[bot]`, status `success` — `Deployment has completed`). Not a production deployment.

---

## 8. Remaining Blockers & Human Approval Requirements

1. **Migration numbering coordination (BLOCKER before merge):** `034_sec003_rpc_authorization_hardening.sql` is sequential on `origin/main` (`033` is latest), whereas the uncommitted `feature/ce-live-001-acceptance` inventory already uses `034`–`051` (`034_evidence_checkpoints_ledger.sql` .. `051_authorization_v4_context_closure.sql`), and staging (`lvfovvidtowadmnggzzf`) applied `20261205122623_034_harden_security_definer_and_trigger_search_paths`. Reconcile integration order with the release owner before merging to `main`.
2. **Human authorization required:** Do not apply to production (`mskyhaunnlwtwvsqcmav`), merge PR #171, or close Issue #164 without explicit database/platform owner sign-off.
