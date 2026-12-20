# Staging Database Forensic Inventory (`lvfovvidtowadmnggzzf`)

**Inspected:** 2026-12-18 (strictly read-only via Supabase MCP SQL & Security Advisors)  
**Project Name:** `the-breakdown-fact-check` (`org_id: pwfzmsccchpaqwwimoih`, Free plan)  
**Project Ref:** `lvfovvidtowadmnggzzf`  
**Region:** `ap-northeast-2`  
**PostgreSQL Engine:** `17.6.1.127` (`release_channel: ga`)  
**Platform Status:** `ACTIVE_HEALTHY`

---

## 1. Schema, Sequence & PostgREST Exposure Summary

- **Application tables:** `127` tables across `5` schemas (`public`: 81, `newsroom`: 29, `editorial`: 9, `identity`: 5, `audit`: 3) — `35` more tables than Production — with `312` active RLS policies (`pg_policies`).
- **Sequences (`public`, `newsroom`, `editorial`, `audit`):** `1` sequence (`public.publication_audit_events_id_seq`).
- **`authenticator` PostgREST configuration (`pgrst.db_schemas`):** `public, graphql_public, editorial, audit, newsroom`
- **Dedicated Trust-Boundary Roles Present (Staging-only):** `publication_security_owner` (`NOLOGIN`), `publication_broker`, `publisher_worker`, `eic_key_registry_admin`.

---

## 2. Remote `supabase_migrations.schema_migrations` Ledger (`36` entries)

None of the `6` pending PR #194 forward migrations (`20261216161710`–`20261218210000`) appears in `supabase_migrations.schema_migrations`.

### Sequential & Stub Entries (`10` entries)
- `001` (`create_tables`, `6,705` bytes stored / `24` statements) — entries `002`–`029` are **absent**.
- `030` (`030_publisher_worker_rpc`, `0` bytes), `031` (`031_publisher_worker_authenticator_grant`, `0` bytes)
- `032` (`032_hero_image_accessibility`, `35` bytes comment stub), `033` (`033_gold_standard_review_integrity`, `31` bytes comment stub)
- `034` (`034_database_publication_authorization`, `59` bytes stub — **NOT** repo `034` SEC-003)
- `035` (`035_publication_assurance_hardening`, `64` bytes stub — **NOT** repo `035` SEC-004/006)
- `036` (`036_story_production_runs`, `22,424` bytes) — matches canonical repo `036_story_production_runs.sql`.
- `037` (`037_story_production_runs_auth_hardening`, `3,400` bytes) — **COLLIDES on version `037`** with repo `037_gsr_authenticated_reviewer_ledger.sql`.
- `038` (`038_autopilot_outbox_fencing`, `9,862` bytes) — adds `lease_token`, `claim_generation`, and fenced `complete`/`fail` signatures.

### Timestamped MCP Hotfix Entries (`26` entries)
- `20261030132235`–`20261030163110` (`7` entries): `032_hero_image_accessibility`, `033_gold_standard_review_integrity`, `037_asymmetric_editorial_signing`, `037_add_signer_rpc`, `037_update_publish_rpc`, `037_update_trigger`, `037_public_signer_rpc`.
- `20261201053054`–`20261201133605` (`14` entries): `restrict_delete_story_cascading_execute`, `restrict_published_story_snapshots_public_read`, `20261201_*` hardening, `harden_api_role_object_privileges`, `restrict_role_helper_rpcs_to_authenticated`, `make_role_predicate_wrappers_security_invoker`.
- `20261204164830`–`20261205122623` (`5` entries): `038_authoritative_claim_audit_ledger` (`39,529` bytes), `038_reconcile_035_publication_prerequisites`, `038_reconcile_039_role_ownership`, `039_reconstruct_publication_trust_boundary` (`96,918` bytes), `034_harden_security_definer_and_trigger_search_paths`.

---

## 3. Autopilot, GSR & Publication Trust-Boundary State

### Autopilot Present
Staging ALREADY has all `4` Autopilot tables (`0` rows each), `lease_token uuid`, `claim_generation integer`, and all `8` fenced `newsroom.fn_autopilot_*` RPCs (`complete` and `fail` use the 5-arg fenced signature with `p_lease_token`).

### GSR & Pending PR #194 Objects Missing
All `5` GSR tables (`gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`, `gsr_review_event_actions`, `gsr_phase6_machine_evidence`), all `newsroom.fn_gsr_*` RPCs, `newsroom.fn_autopilot_claim_publish_run`, `newsroom.fn_autopilot_publish_story_fenced`, `public.fn_publish_scheduled_story_fenced`, and `public.stories.content_revision` are **MISSING**.

### Staging-Only Publication Trust Boundaries (`039` + `037_asymmetric_editorial_signing` + `038_authoritative_claim_audit_ledger`)
Staging has `35` tables not in Production and **4 active BEFORE triggers** enforcing legacy/staging-specific publication contracts on `public.stories` (`344` rows: `84` published, `197` draft, `54` review, `9` scheduled, `19` `is_test_artifact`) and `public.editorial_schedule` (`18` columns including `publication_authorization_id`, `published_by`):
1. `trg_enforce_story_publication_invariants` (`public.stories`): requires a consumed row in Staging-only `newsroom.editorial_approvals` (`is_valid = true AND is_revoked = false AND used_at IS NOT NULL AND consumed_by_publication_id IS NOT NULL`).
2. `trg_enforce_publication_authority` (`public.stories`): requires `editorial.reviews = 'approved'`, `editorial.fact_checks = 'passed'`, `> 0` `editorial.story_claims`, and `0` unverified `editorial.claim_verifications`.
3. `trg_stories_b_publication_fence` (`039`, `public.stories`): blocks any transition to `status = 'published'` unless `current_user = 'publication_security_owner'`, a row exists in `public.consumed_release_authorizations`, and `authorized_candidate_sha256` matches `content_fingerprint`.
4. `trg_editorial_schedule_publication_fence` (`039`, `public.editorial_schedule`): blocks any transition of `editorial_schedule.status = 'published'` unless `current_user = 'publication_security_owner'`, `OLD.status = 'validated'`, `v_story.status = 'published'`, and `publication_authorization_id` matches.

---

## 4. Critical & High Data API Exposure Findings

### CRITICAL/HIGH: `editorial.*` Public Exposure via PostgREST (`anon` + `authenticated`)
- `editorial` is listed in `pgrst.db_schemas`, has `USAGE` granted to `anon` and `authenticated`, and grants `["SELECT","INSERT","UPDATE","DELETE"]` to BOTH `anon` and `authenticated` across all `9` `editorial.*` tables (`claims`: 339 rows, `sources`: 112, `story_claims`: 259, `claim_verifications`: 259, `claim_citations`: 90, `evidence_items`: 118, `claim_verification_evidence`: 56, `reviews`: 140, `fact_checks`: 139).
- All `7` core `editorial.*` claim/evidence tables have `public_read_*` RLS policies (`FOR SELECT TO {public} USING (true)`), exposing unpublished editorial work via unauthenticated PostgREST reads:
  - `83` claims on non-published (`draft`/`review`/`scheduled`) stories (`80` unlinked claims)
  - `45` sources on non-published stories
  - `53` evidence items on non-published stories
- Repo search across `app/`, `services/`, `lib/`, and `features/` found `0` application references to the `editorial` schema (app code uses `public.*` JSONB and `research_*` / `newsroom.*`).

### Other Security & Advisor Findings (`2026-12-18`)
- **RLS Disabled (`3` tables):** `audit.activity_log` (`675` rows, `[]` privs; `audit` is in `pgrst.db_schemas`), `audit.story_versions` (`551` rows, `[]` privs), and `newsroom.signing_keys` (`2` rows, `[]` privs; `newsroom` is in `pgrst.db_schemas`).
- **RLS Enabled, `0` Policies (`15` tables — deny-by-default):** `audit.published_story_snapshots` (`10`), `identity.{follows, reader_profiles, reading_history}` (`0`), `public.{admin_users(1), bookmarks(0), cms_content(28), pipeline_log(0), publication_tokens(0), publish_log(15), story_revisions(16), story_sources(41), story_templates(9), story_updates(0), users(0)}` (`10` of these `public.*` tables still carry `anon`/`auth` `SELECT,INSERT,UPDATE,DELETE` table grants masked only by empty RLS).
- **Overly Permissive `authenticated` Policies (`qual=true`):** Same `public.geo_evidence_assessments` and `public.radar_*` policies as Production, plus `039` role-scoped policies for `publication_security_owner`, `publication_broker`, `eic_key_registry_admin`.
- **Supabase Security Advisors (`2026-12-18`):** `15` `rls_enabled_no_policy` INFOs; `3` `authenticated_security_definer_function_executable` WARNs (`newsroom.append_evidence_checkpoint`, `newsroom.is_active_editor_in_chief`, `public.current_app_role`); `1` `auth_leaked_password_protection` WARN.
