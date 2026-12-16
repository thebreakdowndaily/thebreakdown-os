# Staging Database Forensic Inventory (`lvfovvidtowadmnggzzf`)

**Inspected:** 2026-12-16 (read-only via Supabase CLI `3.6.0` & Supabase SQL)  
**Project Name:** `the-breakdown-fact-check`  
**Project Ref:** `lvfovvidtowadmnggzzf`  
**Region:** `ap-northeast-2`  
**PostgreSQL Engine:** `17.6.1.127` (`release_channel: ga`)  
**Platform Status:** `ACTIVE_HEALTHY` (REST/Storage HTTP gateway shares Free-plan org `pwfzmsccchpaqwwimoih` `402 exceed_egress_quota` restriction)

---

## 1. Extension & Schema State

| Extension | Schema |
|---|---|
| `btree_gist` | `extensions` |
| `pg_stat_statements` | `extensions` |
| `pgcrypto` | `extensions` |
| `uuid-ossp` | `extensions` |

Schemas include `public`, `newsroom`, `identity`, `audit`, `editorial`.

---

## 2. Remote `supabase_migrations.schema_migrations` Ledger (36 entries)

Staging has a non-canonical, historically branched migration ledger combining sequential entries, stub markers, and 26 timestamped MCP hotfixes:

### Sequential & Stub Entries
- `001` (`create_tables`, 6,707 bytes, `sha256: 299f1ddea85e75b7fde2859eb930f9fd32a351d86e613e8be8c9ef38a48c9668`) — **Note:** `002`–`029` are **absent** from `schema_migrations`.
- `030` (`030_publisher_worker_rpc`, 0 bytes), `031` (`031_publisher_worker_authenticator_grant`, 0 bytes)
- `032` (`032_hero_image_accessibility`, 35 bytes stub `-- Hero image accessibility columns`)
- `033` (`033_gold_standard_review_integrity`, 31 bytes stub `-- Gold standard review columns`)
- `034` (`034_database_publication_authorization`, 59 bytes stub — **NOT** SEC-003)
- `035` (`035_publication_assurance_hardening`, 64 bytes stub — **NOT** SEC-004/006)
- `036` (`036_story_production_runs`, 22,424 bytes, `sha256: 5b31e20ce012c6cfb655eb657f4e6e69504f697edb418466ba5fab93e6b6a42d`) — **Matches** canonical repo `036_story_production_runs.sql`.
- `037` (`037_story_production_runs_auth_hardening`, 3,400 bytes, `sha256: 1c771fa56b590f0e9e4b1abfdfa6a4d7ff03f098eafe16aa7d6364cdf189f32f`) — **COLLIDES on version `037`** with repo `037_gsr_authenticated_reviewer_ledger.sql` (`43dcf10c...`).
- `038` (`038_autopilot_outbox_fencing`, 9,862 bytes, `sha256: e90bc1f254cef8c962b8ae4e6739fe9f17c1e5172fd14ea9612fda549fdca4db`) — Adds `lease_token uuid`, `claim_generation integer DEFAULT 0`, bounded lease checks (`1..3600`), and fenced `complete`/`fail` signatures **not yet reflected in repo `main`**.

### Timestamped Ad-Hoc Entries (26 entries)
- `20261030132235`–`20261030163110`: `032`, `033`, `037_asymmetric_editorial_signing`, `037_add_signer_rpc`, `037_update_publish_rpc`, `037_update_trigger`, `037_public_signer_rpc`.
- `20261201053054`–`20261201133605`: `restrict_delete_story_cascading_execute`, `restrict_published_story_snapshots_public_read`, `20261201_*` checkpoint/publication hardening, `harden_api_role_object_privileges`, `restrict_role_helper_rpcs_to_authenticated`, `make_role_predicate_wrappers_security_invoker`.
- `20261204164830`–`20261205122623`: `038_authoritative_claim_audit_ledger`, `038_reconcile_035_publication_prerequisites`, `038_reconcile_039_role_ownership`, `039_reconstruct_publication_trust_boundary`, `034_harden_security_definer_and_trigger_search_paths`.

---

## 3. Autopilot Ledger & Outbox State in Staging

Staging ALREADY contains all 4 autopilot tables (RLS enabled on all 4) and all 8 fenced RPCs:
- `newsroom.story_production_runs` (26 columns): `authenticated` has `SELECT` only (`staff_select_own_or_editor_runs`); direct `INSERT`/`UPDATE` policies dropped by staging `037_story_production_runs_auth_hardening`.
- `newsroom.story_production_audit_events` (9 columns): `authenticated` has `SELECT` only (`staff_select_own_or_editor_audit`); direct `INSERT` policy dropped.
- `newsroom.story_production_outbox` (16 columns): Includes `lease_token uuid` and `claim_generation integer NOT NULL DEFAULT 0`. Only `service_role` has access (`service_role_all_outbox`).
- `newsroom.story_production_outbox_consumptions` (4 columns): Only `service_role` has access (`service_role_all_outbox_consumptions`).
- **RPC Signatures Currently Deployed on Staging (`newsroom.*`):**
  - `fn_autopilot_claim_or_create_run(...)`
  - `fn_autopilot_transition_run(...)`
  - `fn_autopilot_claim_outbox_effects(p_run_id uuid, p_lease_seconds integer, p_now timestamptz)`
  - `fn_autopilot_claim_pending_outbox_batch(p_limit integer, p_lease_seconds integer, p_now timestamptz)`
  - **`fn_autopilot_complete_outbox_effect(p_effect_id uuid, p_lease_token uuid, p_completed_at timestamptz, p_expected_attempts integer, p_expected_generation integer)`** (legacy 2-arg dropped)
  - **`fn_autopilot_fail_outbox_effect(p_effect_id uuid, p_lease_token uuid, p_error text, p_now timestamptz, p_expected_attempts integer, p_expected_generation integer)`** (legacy 3-arg dropped)
  - `fn_autopilot_requeue_outbox_effect(p_effect_id uuid, p_actor_id text, p_now timestamptz)`
  - `fn_autopilot_record_consumer_receipt(p_consumer_name text, p_effect_key text, p_run_id uuid, p_now timestamptz)`

---

## 4. Missing GSR Objects in Staging

- `newsroom.gsr_reviewer_profiles`: **MISSING**
- `newsroom.gsr_review_assignments`: **MISSING**
- `newsroom.gsr_review_events`: **MISSING**
- `newsroom.fn_gsr_events_immutable()` and `newsroom.fn_gsr_bind_review_event()`: **MISSING**

---

## 5. Additional Staging Schema & Advisor Notes

- **`public.stories`:** 42 columns (includes staging-only `publication_authorization_id`, `authorized_candidate_sha256`, `authorized_package_sha256`, `authorization_consumed_at`), plus staging `039_reconstruct_publication_trust_boundary` triggers & `publish_story_atomic(...)`.
- **`public.current_app_role()`, `is_admin()`, `is_editor()`, `is_staff()`:** Staging sets `search_path TO 'public', 'auth', 'pg_temp'` (vs Production `pg_catalog, public, auth, pg_temp`), and `is_admin`/`is_editor`/`is_staff` remain SQL functions without `pg_catalog` first.
- **`pg_stat_statements` top queries on staging:** `SELECT "public"."stories"."id", "public"."stories"."title", "public"."stories"."publish_at" FROM "public"."stories" WHERE status = $1` (`3,829` calls — external poller documented in Phase 5).
- **Supabase Security Advisor Findings (2026-12-16):**
  - `INFO`: `rls_enabled_no_policy` on 15 tables (`audit.published_story_snapshots`, `identity.follows`, `identity.reader_profiles`, `identity.reading_history`, `public.admin_users`, `public.bookmarks`, `public.cms_content`, `public.pipeline_log`, `public.publication_tokens`, `public.publish_log`, `public.story_revisions`, `public.story_sources`, `public.story_templates`, `public.story_updates`, `public.users`).
  - `WARN`: `authenticated_security_definer_function_executable` on `newsroom.append_evidence_checkpoint`, `newsroom.is_active_editor_in_chief`, `public.current_app_role`.
  - `WARN`: `auth_leaked_password_protection` disabled.
