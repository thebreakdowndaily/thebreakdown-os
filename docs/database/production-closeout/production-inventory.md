# Production Database Forensic Inventory (`mskyhaunnlwtwvsqcmav`)

**Inspected:** 2026-12-18 (strictly read-only via Supabase MCP SQL & Security Advisors)  
**Project Name:** `thebreakdown-production` (`org_id: pwfzmsccchpaqwwimoih`, Free plan)  
**Project Ref:** `mskyhaunnlwtwvsqcmav`  
**Region:** `ap-south-1`  
**PostgreSQL Engine:** `17.11.0.002` (`release_channel: ga`)  
**Platform Status:** `ACTIVE_HEALTHY`

---

## 1. Schema, Sequence & PostgREST Exposure Summary

- **Application tables:** `92` tables across `5` schemas (`public`: 62, `newsroom`: 18, `identity`: 5, `editorial`: 5, `audit`: 2), with `265` active RLS policies (`pg_policies`).
- **Sequences (`public`, `newsroom`, `editorial`, `audit`):** `0` custom sequences (`pg_catalog` check on `information_schema.sequences`).
- **`authenticator` PostgREST configuration (`pgrst.db_schemas`):** `public, graphql_public, newsroom`
- **Schema `USAGE` grants:**
  - `public`, `newsroom`: `USAGE` granted to `anon`, `authenticated`, `service_role`.
  - `editorial`, `audit`: `anon_usage = false`, `auth_usage = false`, `sr_usage = false` (neither schema is exposed via PostgREST `pgrst.db_schemas`).

---

## 2. Remote `supabase_migrations.schema_migrations` Ledger (`36` entries)

None of the `6` pending PR #194 forward migrations (`20261216161710`–`20261218210000`) appears in `supabase_migrations.schema_migrations`.

| Version | Name | Statements Stored | Bytes | Remote SQL SHA-256 | Repo Match |
|---|---|---|---|---|---|
| `001`–`023` | `001_create_tables.sql` .. `023_radar_persistence_schema.sql` | No (`NULL`) | 0 | `null` | Sequential `001`–`023` |
| `024` | `durable_notification_deliveries` | Yes (`16` stmts) | 9,209 | `b907466ca975833a0c05b0e464cf6442c6abae37d78db3315bb80f96ea600028` | Matches repo `024` logic |
| `025`–`028` | `NULL` | No (`NULL`) | 0 | `null` | Legacy tracking entries |
| `029` | `audit_trigger_security_definer` | No (`NULL`) | 0 | `null` | `029_audit_trigger_security_definer.sql` |
| `030` | `publisher_worker_rpc` | Yes (`7` stmts) | 2,172 | `e2f8cf0478e939a027d130126686de6c3f80ea833d5804511396c837ed39b988` | Matches repo `030` |
| `031` | `publisher_worker_authenticator_grant` | Yes (`1` stmt) | 39 | `5714479d617da478e68e681ac7f1c432c0758f1bb5f5332756fb09e592ae7d07` | Matches repo `031` |
| `032` | `hero_image_accessibility` | Yes (`19` stmts) | 3,368 | `95bbec54d18748d6aebb99b9110c3ce4348ed41b648ac25479756558e7bed961` | Matches repo `032` |
| `033` | `gold_standard_review_integrity` | No (`NULL`) | 0 | `null` | `033_gold_standard_review_integrity.sql` |
| `20261213085931` | `034_sec003_rpc_authorization_hardening` | Yes (`1` stmt) | 11,912 | `aa571c01d48d7f4d3206edfbf3ac0abc62b29e8b731453aa8bc770f151ccaad8` | **Exact SHA-256 match** to repo `034_sec003_rpc_authorization_hardening.sql` |
| `20261213090105` | `035_sec004_sec006_search_path_and_identity_rls` | Yes (`1` stmt) | 2,783 | `4d4afeaa7c37290a1c9db8cc21244a27adecc58f1687e47566d4124287efe62d` | **Exact SHA-256 match** to repo `035_sec004_sec006_search_path_and_identity_rls.sql` |
| `20261213090153` | `20261213_move_btree_gist_to_extensions` | Yes (`1` stmt) | 49 | `52744234337a8f102d73727fdf993e8c77d58370d1a10943f7a50d16c7f60468` | `ALTER EXTENSION btree_gist SET SCHEMA extensions;` |

### Missing Canonical Objects in Production

All Autopilot and GSR tables, triggers, columns, and RPCs introduced in `036`–`037` and the `6` pending timestamped migrations are **absent** from `mskyhaunnlwtwvsqcmav`:
- `newsroom.story_production_runs`, `newsroom.story_production_audit_events`, `newsroom.story_production_outbox`, `newsroom.story_production_outbox_consumptions` (`0` rows/objects)
- All `newsroom.fn_autopilot_*` functions
- `newsroom.gsr_reviewer_profiles`, `newsroom.gsr_review_assignments`, `newsroom.gsr_review_events`, `newsroom.gsr_review_event_actions`, `newsroom.gsr_phase6_machine_evidence`
- `newsroom.fn_gsr_*` triggers, checklist validator, submission RPC, adjudication RPC, and historical backfill RPC
- `public.fn_publish_scheduled_story_fenced(...)` and `public.editorial_schedule.updated_by`
- `public.stories.content_revision` and `trg_stories_content_revision_bump`

---

## 3. Core Content & Publication Baseline

- **`public.stories`** (`38` columns, RLS enabled, `5` policies, `5` non-internal triggers):
  - `60` rows total (`45` published, `15` draft, `0` scheduled, `0` review, `0` `is_test_artifact`).
  - Does **not** contain `content_revision`, nor Staging-only `039` trust-boundary columns (`publication_authorization_id`, `authorized_candidate_sha256`, `authorized_package_sha256`, `authorization_consumed_at`), nor Staging `039` roles (`publication_security_owner`, `publication_broker`, `eic_key_registry_admin`).
  - Triggers: `trg_enforce_story_publication_invariants` (checks `published_at IS NOT NULL` and non-legacy `claims[*].archiveId`), `trg_stories_archive`, `trg_stories_updated_at`, `trg_stories_version_bump`.
- **`public.editorial_schedule`** (`16` columns, RLS enabled, `3` policies, trigger `trg_editorial_schedule_updated_at`).

---

## 4. Security & RLS Posture Audit

### Tables with RLS Disabled (`7` tables)

| Schema.Table | Est. Rows | `anon`/`auth` Privileges | Schema Exposed via PostgREST? | Risk Assessment |
|---|---|---|---|---|
| `audit.activity_log` | `0` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `audit.story_versions` | `222` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `editorial.claim_citations` | `0` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `editorial.claims` | `140` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `editorial.evidence_items` | `0` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `editorial.sources` | `0` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |
| `editorial.story_claims` | `140` | `[]` | No (`anon_usage=false`) | Defense-in-depth gap only |

Zero tables in Production have `rls_enabled = true` with `policy_count = 0`.

### Overly Permissive Policies & Search-Path Gaps

1. **Permissive `authenticated` write policies (`qual=true` / `with_check=true`):**
   - `public.geo_evidence_assessments`: `editor_update_geo_evidence_assessments` (`UPDATE` for `{authenticated,service_role}`, `qual=true`), `staff_insert_geo_evidence_assessments` (`INSERT` for `{authenticated,service_role}`, `with_check=true`).
   - `public.radar_content_fingerprints`, `public.radar_latency_records`, `public.radar_pipeline_runs`, `public.radar_poll_locks`, `public.radar_source_health`: `Allow authenticated all radar_*` (`ALL` for `{authenticated}`, `qual=true`).
   - `public.research_claim_evidence_relationships`: `authenticated` granted `SELECT, INSERT, UPDATE, DELETE`.
2. **Legacy `newsroom.*` `SELECT` grants:** `anon` and `authenticated` hold `SELECT` grants on `17` existing `newsroom.*` tables (`alerts`, `claims`, etc.); access is gated by JWT `app_metadata.research_role` RLS policies (`0` rows visible to `anon`).
3. **Mutable/incomplete `search_path` on legacy scheduler RPCs:**
   - `public.fn_claim_due_schedule_entry()` (`SECURITY DEFINER`) and `public.fn_publish_story_with_audit(uuid)` (`SECURITY DEFINER`) still have `SET search_path TO 'public'` (fixed to `'pg_catalog', 'public', 'pg_temp'` by pending migration `20261216161804`).
4. **Supabase Security Advisors (`2026-12-18`):**
   - `WARN`: `authenticated_security_definer_function_executable` on `public.current_app_role()` (intentional for RLS evaluation; hardened to `pg_catalog, public, auth, pg_temp`).
   - `WARN`: `auth_leaked_password_protection` disabled in Supabase Auth settings.
