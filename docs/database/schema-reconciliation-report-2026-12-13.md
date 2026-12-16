# Supabase Schema Reconciliation Report (Issue #182)

**Inspected:** 2026-12-13 (read-only against live Supabase projects)  
**Production project:** `thebreakdown-production` (`mskyhaunnlwtwvsqcmav`, `ap-south-1`, Postgres 17.11)  
**Staging project:** `the-breakdown-fact-check` (`lvfovvidtowadmnggzzf`, `ap-northeast-2`, Postgres 17.6)

---

## 1. Migration Ledger Divergence

- **Production (`mskyhaunnlwtwvsqcmav`)** tracks `001`–`033` sequentially, plus timestamped `20261213085931` (`034_sec003_rpc_authorization_hardening`), `20261213090105` (`035_sec004_sec006_search_path_and_identity_rls`), and `20261213090153` (`20261213_move_btree_gist_to_extensions`).
  - Canonical migration `036_story_production_runs.sql` (and newly staged `037_gsr_authenticated_reviewer_ledger.sql`) in `supabase/migrations/` are **not yet applied** to production.
- **Staging (`lvfovvidtowadmnggzzf`)** tracks `001`, `030`–`038` sequentially AND 25+ timestamped ad-hoc migrations (`20261030*`, `20261201*`, `20261204*`, `20261205*`).
  - Matching migration numbers (`034`, `035`, `037`, `038`) do **not** represent identical SQL between staging and production.

---

## 2. Live Object Comparison Summary

| Dimension | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) |
|---|---|---|
| Extensions | 6 (`btree_gist`, `pg_stat_statements`, `pgcrypto`, `plpgsql`, `supabase_vault`, `uuid-ossp`) | Identical 6 extensions & schemas |
| Application tables | 97 | 130 (33 extra tables from ad-hoc staging hotfixes/features) |
| Tables with RLS disabled | 10 (`audit.activity_log`, `audit.story_versions`, `editorial.*` x5, `graph.*` x2, `search.index_entries`) | 6 (`audit.activity_log`, `audit.story_versions`, `graph.edges`, `graph.nodes`, `newsroom.signing_keys`, `search.index_entries`) |
| Functions (`public`, `newsroom`, `audit`, `identity`, `editorial`) | 15 | 74 |
| Triggers | 20 | 93 |
| RLS Policies | 265 | 312 (59 staging-only policies) |
| Indexes | 235 | 338 |
| `SECURITY DEFINER` without `search_path` | 0 (note: `fn_claim_due_schedule_entry` and `fn_publish_story_with_audit` have `search_path=public` without `pg_catalog, pg_temp`) | 0 |
| Auth leaked-password protection | **DISABLED** (Advisor WARN) | **DISABLED** (Advisor WARN) |
| `SECURITY DEFINER` RPCs executable by `authenticated` | 1 (`public.current_app_role()` — used by RLS) | 3 (`public.current_app_role()`, `newsroom.append_evidence_checkpoint()`, `newsroom.is_active_editor_in_chief()`) |

> **Canonical Checksum Provenance:** Full SHA-256 checksums for all 37 canonical migrations (`001`–`037`, verified cleanly on isolated PostgreSQL `108/108` tests) and 9 non-canonical December 2026 hotfixes (`supabase/applied-hotfixes/`) are recorded in [migration-provenance-manifest.json](./migration-provenance-manifest.json). Staging-only reconstructed SQL in PR #183 (`supabase/applied-history/staging/`) is non-canonical provenance only.

---

## 3. Safe Ordered Remediation & Promotion Plan

1. **Do NOT replay staging's archived SQL** (`supabase/migrations/archive/` or PR #183's `supabase/applied-history/staging/`) into production or canonical `supabase/migrations/`.
2. **Harden `search_path` on production RPCs** (`fn_claim_due_schedule_entry`, `fn_publish_story_with_audit`) to `pg_catalog, public, pg_temp` in a reviewed forward migration.
3. **Apply `036_story_production_runs.sql` and `037_gsr_authenticated_reviewer_ledger.sql`** to production only after explicit operation-specific authorization and dry-run verification against isolated local PostgreSQL (`test:migration`).
4. **Enable Leaked Password Protection** in Supabase Dashboard -> Authentication -> Password Security on both `mskyhaunnlwtwvsqcmav` and `lvfovvidtowadmnggzzf`.
5. **Reconcile staging (`lvfovvidtowadmnggzzf`)** by exporting its data/roles if needed and resetting/re-baselining from canonical `supabase/migrations/001`..`037` during a scheduled maintenance window, rather than continuing to layer divergent ad-hoc timestamps.
