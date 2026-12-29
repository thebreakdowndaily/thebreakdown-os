# Supabase Security & Database Reconciliation Review

**Date:** 2026-12-29  
**Production Project:** `mskyhaunnlwtwvsqcmav` (`thebreakdown-production`, `ap-south-1`, PostgreSQL `17.11.0.002`, `ACTIVE_HEALTHY`)  
**Staging Project:** `dsqlehdkyzfscrhfzfjv` (`thebreakdown-staging`, `ap-south-1`, PostgreSQL `17.12.0.012`, `ACTIVE_HEALTHY`, created `2026-12-26T07:44:55Z`)  
**Legacy Inactive Projects:** `swektehukscmsgxdzymw` (`INACTIVE`, created `2026-07-19`), `lvfovvidtowadmnggzzf` (`INACTIVE`, created `2026-06-20`)

---

## 1. Production-vs-Staging Migration & Schema Reconciliation

### Exact `supabase_migrations.schema_migrations` Diff (Live Query `2026-12-29`)

| Migration Range | Production (`mskyhaunnlwtwvsqcmav`, 36 rows) | Staging (`dsqlehdkyzfscrhfzfjv`, 40 rows) | Explanation / Provenance |
| :--- | :---: | :---: | :--- |
| `001`–`012` | Applied (`001`..`012`) | Applied (`20261226...`) | Core schema, canonical knowledge platform, workspace, governance, intelligence |
| `btree_gist` extension move | `20261213090153` (`20261213_move_btree_gist_to_extensions`) | `20261227111503` (`pre_013_move_btree_gist_to_extensions`) | Applied manually in Prod (`2026-12-13`), pre-applied before `013` in Staging |
| `013`–`033` | Applied (`013`..`033`) | Applied (`20261227...`) | Corrections, calendar, RLS, API keys, GEO, test quarantine, radar, evidence vault, GSR |
| `platform_prereq_rls_auto_enable` | Function `public.rls_auto_enable()` present, no migration row | `20261227112540` | Staging provisioning wrapper enabling auto-RLS |
| `034`–`035` | `20261213085931`, `20261213090105` | `20261227112557`, `20261227112608` | `SEC-003` RPC authorization & `SEC-004/006` search_path hardening |
| `036_story_production_runs`, `037_gsr_authenticated_reviewer_ledger` | **MISSING** (`-7` tables in `newsroom.*`) | **Applied** (`20261227112636`, `20261227112657`) | Merged onto `main` in `#192` (`f8c5f218`) after `dsqlehdkyzfscrhfzfjv` creation (`2026-12-26`); Production was never promoted past `3d92c345` with DDL approval (`mskyhaunnlwtwvsqcmav` stopped at `035`). |
| `post_rls_least_privilege_grants` | Absent | `20261227112717` | Staging provisioning least-privilege grant pass |
| **New Remediation `038`, `039`, `040`** | Pending Approval | Pending Staging Plan | Local `tbos-master-recovery-20261229` migrations (`038`–`040`), verified in `embedded-postgres` |
| Sidecar `feature/ce-live-001-acceptance` (`034`–`053`) | Not Applied | Not Applied | Divergent feature branch history (**missing `036`**, out-of-order WIP); **never replay onto Prod or Staging**. |

### Schema Object Drift
- Production has **95 tables** (`public`, `newsroom`, `identity`, `audit`, `editorial`, `graph`, `search`); Staging has **102 tables** (+7 tables from `036` and `037`: `newsroom.story_production_runs`, `story_production_audit_events`, `story_production_outbox`, `story_production_outbox_consumptions`, `gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`).
- Note: Applying `038`, `039`, and `040` independently to Staging first does **not** require `036`–`037` in Production (`038`/`039`/`040` guard every table/policy with `to_regclass(...) IS NOT NULL`!). When Production later promotes `f8c5f218` features, `036` and `037` should be reviewed and applied **before or alongside** re-running `038`'s `{public}` policy check.

---

## 2. Prepared Remediation Migrations (`038`, `039`, `040` — Local Only)

### Migration `038_private_role_lookup_security_definer_closure.sql`
- **Problem:** Supabase Advisor Lint `0029` (`authenticated_security_definer_function_executable`) on `public.current_app_role()`.
- **Design:** Creates non-exposed `private` schema (revoked from `PUBLIC` and `anon`, `USAGE` granted to `authenticated`, `service_role`, `publication_broker`); moves `SECURITY DEFINER` role lookup to `private.current_app_role()` (`postgres` owner, `SET search_path = pg_catalog, public, auth, pg_temp`); converts `public.current_app_role()` to `SECURITY INVOKER`; verifies `is_staff()`, `is_editor()`, `is_admin()` remain `SECURITY INVOKER` with `PUBLIC`/`anon` revoked; scopes remaining `{public}` role-helper policies `TO authenticated`.

### Migration `039_rls_geo_and_radar_hardening.sql`
- **Problem:** Live `pg_policies` showed `USING (true)` / `WITH CHECK (true)` for `authenticated` on `public.geo_evidence_assessments` (`020`) and 5 `public.radar_*` tables (`023`).
- **Design:** Replaces permissive `true` policies with `public.is_staff()` / `public.is_editor()` (`TO authenticated`), blocking `guest` accounts while preserving `service_role` (`BYPASSRLS`) and active staff access.

### Migration `040_newsroom_rls_live_role_status_closure.sql`
- **Problem:** Live `pg_policies` across Staging & Prod showed 18 `newsroom.*` tables (`alerts`, `archived_artifacts`, `claim_evidence`, `claims`, `coverage_gaps`, `editorial_feedback`, `observations`, `pipeline_metrics`, `signals`, `source_endpoints`, `source_health_log`, `source_reputation`, `sources`, `story_claims`, `story_clusters`, `story_observations`, `story_velocity`, `verification_events`) and 27 `public.*` tables (`corrections`, `editorial_schedule`, `gov_*`, `publication_gate_log`, `reader_corrections`, `research_*`, `workspace_*`) directly checking `auth.jwt() -> 'app_metadata' ->> 'research_role'` on `{public}` instead of checking live `public.user_roles.status`!
- **Design:** Adds `private.has_active_research_role(TEXT[])` (`SECURITY DEFINER`, `postgres` owner, hardened `search_path`, `PUBLIC`/`anon` revoked) + `public.has_active_research_role(TEXT[])` (`SECURITY INVOKER`). When `public.user_roles` has a row for `auth.uid()`, non-active `status` (`revoked`/`suspended`) or `guest` fails closed immediately (`FALSE`) regardless of stale JWT `research_role` claims. Scopes all updated policies `TO authenticated`.

---

## 3. Staging Migration & Validation Plan (Next Approved Step)

1. Capture automated Supabase backup/snapshot on Staging (`dsqlehdkyzfscrhfzfjv`).
2. Apply `038`, `039`, and `040` sequentially to Staging via `supabase db push` or `apply_migration`.
3. Re-run `supabase/get_advisors` (`security` and `performance`) on Staging to confirm `0029` clears (`0` critical/warn `SECURITY DEFINER` lints in `public`).
4. Run `npm run test:migration` and `npx tsx tests/security/private-role-lookup-migration.test.ts` (`17/17` local tests passing).
5. Enable **Leaked Password Protection** (HaveIBeenPwned) on Production (`mskyhaunnlwtwvsqcmav`) via Supabase Dashboard (`Authentication → Attack Protection`). (Already clear on Staging.)
6. **Production remains UNCHANGED** until explicit human approval after Staging verification.
