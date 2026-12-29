# Supabase Database & Authentication Integration

**Last Revalidated:** 2026-12-29  
**Organization:** `pwfzmsccchpaqwwimoih`

## 1. Project Inventory (`supabase/list_projects`)

| Project Ref | Name | Region | Engine | Live Status | Purpose / Disposition |
|---|---|---|---|---|---|
| `mskyhaunnlwtwvsqcmav` | `thebreakdown-production` | `ap-south-1` | PostgreSQL 17.11 | `ACTIVE_HEALTHY` | **Production** — DO NOT touch without explicit owner approval |
| `dsqlehdkyzfscrhfzfjv` | `thebreakdown-staging` | `ap-south-1` | PostgreSQL 17.12 | `ACTIVE_HEALTHY` | **Staging** — Active target for Preview & Migrations `038`–`040` |
| `swektehukscmsgxdzymw` | `thebreakdown/ 403` | `ap-northeast-2` | PostgreSQL 17.6 | `INACTIVE` | Legacy retired project (contained historical leaked JWTs) |
| `lvfovvidtowadmnggzzf` | `the-breakdown-fact-check` | `ap-northeast-2` | PostgreSQL 17.6 | `INACTIVE` | Legacy retired project (deprecated staging ref) |

## 2. Live Staging Schema & Recovery Verification (`dsqlehdkyzfscrhfzfjv`)

- Extensions installed: `btree_gist@1.7`, `pg_stat_statements@1.11`, `pgcrypto@1.3`, `plpgsql@1.0`, `supabase_vault@0.3.2`, `uuid-ossp@1.1`.
- Schemas present: `audit`, `auth`, `editorial`, `extensions`, `graph`, `graphql`, `graphql_public`, `identity`, `newsroom`, `public`, `realtime`, `search`, `storage`, `supabase_migrations`, `vault` (`private` does not exist yet until Migration `038`).
- WAL backup status: `archived_count: 88`, `failed_count: 0`, `last_archived_time: 2026-12-29 09:15:56.5498+00`.
- Applied migrations (`schema_migrations`):
  - **Staging (`40`):** `001`–`037`, `pre_013_move_btree_gist_to_extensions`, `platform_prereq_rls_auto_enable`, `post_rls_least_privilege_grants`.
  - **Production (`36`):** `001`–`035`, `20261213_move_btree_gist_to_extensions` (missing `036`, `037`, `post_rls_least_privilege_grants`, plus `038`–`040`).

## 3. Migrations `038`–`040` & Security Advisors

| Item | Live Advisor State | Migration Remediation (Local Verified `17/17`, Unapplied on Staging/Prod) |
|---|---|---|
| `public.current_app_role()` | Staging **WARN** & Prod **WARN** (`0029_authenticated_security_definer_function_executable`) | **038:** Moves `SECURITY DEFINER` function to unexposed `private.current_app_role()` with `search_path = pg_catalog, public, auth, pg_temp`; converts `public.current_app_role()` to `SECURITY INVOKER`; revokes `PUBLIC`/`anon` |
| `geo_evidence_assessments` & `radar_*` (`5` tables) | Live Staging has `7` `{authenticated}` policies with `qual=true` / `with_check=true` | **039:** Restricts read/insert/update to `public.is_staff()` / `public.is_editor()` (`TO authenticated`) |
| `newsroom.*` (`18` tables) & internal `public.*` | Live Staging has `142` policies using `auth.jwt() -> 'app_metadata' ->> 'research_role'` directly | **040:** Introduces `private.has_active_research_role(TEXT[])`, failing closed on suspended/revoked/`guest` rows in `public.user_roles`. Covers all `142` Staging policies (`0` missed). *Residual note:* when no `public.user_roles` row exists, legacy `app_metadata.research_role` fallback still applies. |
| Auth HIBP Protection | Staging **clean**; Prod **WARN** (`auth_leaked_password_protection`) | Enable Leaked Password Protection in Production Supabase Dashboard (Owner action) |

## 4. Known Non-`0029` `SECURITY DEFINER` Functions on Staging

Observed via `pg_proc` on `dsqlehdkyzfscrhfzfjv`: `newsroom.fn_autopilot_*` (8 functions), `public.archive_story_version`, `public.fn_claim_due_schedule_entry`, `public.fn_publish_story_with_audit`, `public.increment_rate_limit`, `public.radar_claim_notification_delivery`, `public.rls_auto_enable`. None triggered Advisor `0029` on Staging, though `fn_claim_due_schedule_entry` & `fn_publish_story_with_audit` carry `search_path=public` and should remain restricted from `anon`/`PUBLIC` in future audits.
