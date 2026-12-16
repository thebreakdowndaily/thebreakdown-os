# Production Database Forensic Inventory (`mskyhaunnlwtwvsqcmav`)

**Inspected:** 2026-12-16 (read-only via Supabase CLI `3.6.0` & Supabase SQL)  
**Project Name:** `thebreakdown-production`  
**Project Ref:** `mskyhaunnlwtwvsqcmav`  
**Region:** `ap-south-1`  
**PostgreSQL Engine:** `17.11.0.002` (`release_channel: ga`)  
**Platform Status:** `ACTIVE_HEALTHY` (REST/Storage HTTP gateway currently restricted with `402 exceed_egress_quota` under Free-plan org `pwfzmsccchpaqwwimoih`)

---

## 1. Extension & Schema State

| Extension | Schema |
|---|---|
| `btree_gist` | `extensions` (moved via `20261213090153`) |
| `pg_stat_statements` | `extensions` |
| `pgcrypto` | `extensions` |
| `uuid-ossp` | `extensions` |

Application schemas observed: `public`, `newsroom`, `identity`, `audit`, `editorial`.

---

## 2. Remote `supabase_migrations.schema_migrations` Ledger (36 entries)

| Version | Name | Statements Stored | Bytes | SHA-256 | Repo Match |
|---|---|---|---|---|---|
| `001`–`023` | `001_create_tables.sql` .. `023_radar_persistence_schema.sql` | No (`NULL`) | 0 | `null` | Numbered `001`–`023` |
| `024` | `durable_notification_deliveries` | Yes | 9,209 | `b907466ca975833a0c05b0e464cf6442c6abae37d78db3315bb80f96ea600028` | Matches repo `024` logic (newlines stripped by CLI) |
| `025`–`028` | `NULL` | No (`NULL`) | 0 | `null` | Legacy tracking entries |
| `029` | `audit_trigger_security_definer` | No (`NULL`) | 0 | `null` | `029_audit_trigger_security_definer.sql` |
| `030` | `publisher_worker_rpc` | Yes | 2,172 | `e2f8cf0478e939a027d130126686de6c3f80ea833d5804511396c837ed39b988` | Matches repo `030` |
| `031` | `publisher_worker_authenticator_grant` | Yes | 39 | `5714479d617da478e68e681ac7f1c432c0758f1bb5f5332756fb09e592ae7d07` | Matches repo `031` |
| `032` | `hero_image_accessibility` | Yes | 3,368 | `95bbec54d18748d6aebb99b9110c3ce4348ed41b648ac25479756558e7bed961` | Matches repo `032` |
| `033` | `gold_standard_review_integrity` | No (`NULL`) | 0 | `null` | `033_gold_standard_review_integrity.sql` |
| `20261213085931` | `034_sec003_rpc_authorization_hardening` | Yes | 11,912 | `aa571c01d48d7f4d3206edfbf3ac0abc62b29e8b731453aa8bc770f151ccaad8` | **Exact SHA-256 match** to repo `034_sec003_rpc_authorization_hardening.sql` |
| `20261213090105` | `035_sec004_sec006_search_path_and_identity_rls` | Yes | 2,783 | `4d4afeaa7c37290a1c9db8cc21244a27adecc58f1687e47566d4124287efe62d` | **Exact SHA-256 match** to repo `035_sec004_sec006_search_path_and_identity_rls.sql` |
| `20261213090153` | `20261213_move_btree_gist_to_extensions` | Yes | 49 | `52744234337a8f102d73727fdf993e8c77d58370d1a10943f7a50d16c7f60468` | `ALTER EXTENSION btree_gist SET SCHEMA extensions;` |

### Missing Canonical Objects in Production

The following canonical repository tables, triggers, policies, and RPCs are **absent** from `mskyhaunnlwtwvsqcmav`:
- `newsroom.story_production_runs`
- `newsroom.story_production_audit_events`
- `newsroom.story_production_outbox` (including staging's `lease_token` and `claim_generation` fencing columns)
- `newsroom.story_production_outbox_consumptions`
- All `newsroom.fn_autopilot_*` functions (`0` rows present)
- `newsroom.gsr_reviewer_profiles`
- `newsroom.gsr_review_assignments`
- `newsroom.gsr_review_events`
- `newsroom.fn_gsr_events_immutable()` and `newsroom.fn_gsr_bind_review_event()`

---

## 3. Core Publication & Content Tables

- **`public.stories`** (38 columns, `id uuid`, RLS enabled):
  - 60 rows total; average row size `5,158.5` bytes; max row size `27,495` bytes.
  - Note: Does **not** contain staging-only authorization columns (`publication_authorization_id`, `authorized_candidate_sha256`, `authorized_package_sha256`, `authorization_consumed_at`), nor legacy `publish_at` column.
  - RLS policies: `public_read_published_stories` (`{public}`), `staff_read_all_stories` (`{authenticated}`), `staff_insert_stories` (`{authenticated}`), `staff_update_stories` (`{authenticated}`), `admin_delete_stories` (`{authenticated}`).
  - Triggers: `trg_enforce_story_publication_invariants`, `trg_stories_archive`, `trg_stories_updated_at`, `trg_stories_version_bump`.
  - Indexes (10): `stories_pkey`, `uq_stories_slug`, `idx_stories_category`, `idx_stories_published_at`, `idx_stories_scheduled_at`, `idx_stories_slug`, `idx_stories_status`, `idx_stories_status_scheduled`, `idx_stories_tags`, `idx_stories_test_artifact`.
- **Taxonomy & public tables:** `public.topics` (15 rows), `public.fixes` (6 rows), `public.entities` (42 rows).

---

## 4. Security Posture & Function Audit

- **Role helpers (hardened by `20261213085931`):**
  - `public.current_app_role()`: `SECURITY DEFINER`, `SET search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`; `REVOKE ALL FROM PUBLIC, anon`; `GRANT EXECUTE TO authenticated, service_role`.
  - `public.is_admin()`, `public.is_editor()`, `public.is_staff()`: `SECURITY INVOKER`, `SET search_path TO 'pg_catalog', 'public', 'auth', 'pg_temp'`.
- **`public.increment_rate_limit(text, integer, integer)`:** `SECURITY DEFINER`, `SET search_path TO 'pg_catalog', 'public', 'pg_temp'`; restricted to `service_role`.
- **Search-path gap noted on scheduler RPCs:**
  - `public.fn_publish_story_with_audit(uuid)` and `public.fn_claim_due_schedule_entry()` still have `SET search_path TO 'public'` (lacking `pg_catalog` first / `pg_temp` last).
- **`newsroom` privileges:** Legacy telemetry tables (`alerts`, `claims`, `observations`, `signals`, `sources`, `source_endpoints`, etc.) allow `SELECT` for `anon`/`authenticated`; write access restricted to `service_role`.
- **Supabase Security Advisor Findings (2026-12-16):**
  - `WARN`: `authenticated_security_definer_function_executable` on `public.current_app_role()` (intentional and required for `authenticated` RLS evaluation without `user_roles` recursion).
  - `WARN`: `auth_leaked_password_protection` disabled in Supabase Auth settings (requires Supabase Dashboard/Management API config by owner).
