# Database Release Readiness & Migration Safety Report (Phase 4)

**Date:** 2026-12-17  
**Canonical Branch:** `fix/production-closeout-20261216`  
**Remote Execution Status:** **NOT EXECUTED — AWAITS EXPLICIT OWNER AUTHORIZATION + 402 RECOVERY**

---

## 1. Authoritative Schema Comparison (`Production` vs `Staging` vs `Repo`)

| Dimension | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) | Canonical Repo (`fix/production-closeout-20261216`) |
|---|---|---|---|
| **Applied Ledger Entries** | `36` (`001`–`033`, `20261213085931`=`034`, `20261213090105`=`035`, `20261213090153`) | `36` (`001`, stubs `030`–`035`, `036`, `037_story_production_runs_auth_hardening`, `038_autopilot_outbox_fencing`, + 26 timestamped entries) | `39` SQL files (`001`–`037` + `20261216161710` + `20261216161804`) |
| **`newsroom.story_production_*` tables & fenced outbox** | **MISSING** (`0` tables) | **PRESENT** (`runs`, `audit_events`, fenced `outbox`, `consumptions`, 8 RPCs) | Defined in `036` + reconciled idempotently in `20261216161710` |
| **`newsroom.gsr_*` tables & triggers** | **MISSING** (`0` tables) | **MISSING** (`0` tables) | Defined in `037` + reconciled idempotently in `20261216161804` |
| **Migration `037` collision** | Not applied | `037_story_production_runs_auth_hardening` | `20261216161710` / `20261216161804` resolve drift safely forward-only |

---

## 2. Verified Pending Forward Migration Artifacts & Checksums

Recomputed SHA-256 checksums on checked-out files:

| File | SHA-256 | Staging Effect | Production Effect |
|---|---|---|---|
| `supabase/migrations/20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` | `CF19D3F9684A091C33F93EFED6F76A4D847560311046726A82BC0702533D0C6E` | Idempotently verifies existing `story_production_*` tables & fenced RPCs without regressing `038` fencing | Creates `story_production_*` tables, `audit_events`, fenced `outbox`, `consumptions`, RLS policies, & 8 fenced RPCs (`service_role` only) |
| `supabase/migrations/20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` | `9EC71BCA9D26A2A381EDE8590A12CB3BC0FC52589D997684C3F10B44927EA956` | Creates `gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events`, triggers, FKs, self-approval guards, & grants | Same non-destructive convergence; hardens `search_path` if legacy functions exist; preserves `signing_keys` & stories |

*Note:* Legacy files `036_story_production_runs.sql` (`5B31E20CE012C6CFB655EB657F4E6E69504F697EDB418466BA5FAB93E6B6A42D`) and `037_gsr_authenticated_reviewer_ledger.sql` (`43DCF10CF3FC0DA57EC59A122554088EE0948D0531776B05D0BED971AB694A20`) remain unmodified in `supabase/migrations/` for historical integrity.

---

## 3. Supabase Security Advisors (Live Read-Only Snapshot)

- **Production (`mskyhaunnlwtwvsqcmav`):**
  - `WARN`: `auth_leaked_password_protection` disabled in Supabase Auth settings (Dashboard Auth setting; code uses local policy without misclaiming HIBP).
  - `WARN`: `current_app_role()` `SECURITY DEFINER` executable check (verify/audit in follow-up hardening if not intentionally required for RLS wrappers).
- **Staging (`lvfovvidtowadmnggzzf`):**
  - `WARN`: `auth_leaked_password_protection` disabled; `3` `SECURITY DEFINER` functions (`append_evidence_checkpoint`, `is_active_editor_in_chief`, `current_app_role`).
  - `INFO`: `15` `rls_enabled_no_policy` notices across legacy staging-only/internal tables + RLS disabled on staging `newsroom.signing_keys` (pre-existing staging state, not introduced by PR #194).

---

## 4. Disposable Local PostgreSQL Verification

- `npm run test:migration`: **PASSED** (`39/39` repository migrations + `117/117` live PostgreSQL security/fencing assertions).
- `npx tsx tests/security/migration-reconciliation.test.ts`: **PASSED** (`6/6` simulation paths across Staging-shaped and Production-shaped schemas, verifying no dropped data, exact `lease_token`/`claim_generation` fencing, self-approval rejection, and GSR immutability).
- `npm run test:security`: **PASSED** (`verify-migrations 39/39`, `rls 75/75`, `sec-003 78/78`).

---

## 5. Backup Posture & Rollback Limitations

- **Free-Plan Backup Reality:** Automated Point-in-Time Recovery (PITR) is not included on Supabase Free tier (`tier_free`). Prior to running **either** Staging or Production DDL, the operator MUST run a manual pre-flight backup:
  ```bash
  npx supabase db dump --linked --schema-only -f backup-schema-pre-20261217.sql
  npx supabase db dump --linked --data-only -f backup-data-pre-20261217.sql
  ```
- **Rollback Boundary:** Both forward migrations (`20261216161710` & `20261216161804`) only add missing tables, columns, triggers, RLS policies, and hardened RPCs (`IF NOT EXISTS` / `CREATE OR REPLACE`) without altering existing `public.stories` data. If rollback were ever needed after promotion, it must be executed via explicit forward-only compensating SQL (never deleting migration ledger rows or blindly `DROP SCHEMA`), preserving audit records.
- **Authorization Boundary:** No remote DDL has been or will be run against `lvfovvidtowadmnggzzf` or `mskyhaunnlwtwvsqcmav` without explicit owner authorization after HTTP `402` clears.
