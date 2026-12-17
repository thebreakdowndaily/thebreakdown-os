# Database Forensic Reconciliation Report (2026-12-17)

**Reconciled Migrations:**
1. `supabase/migrations/20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (`sha256: cf19d3f9684a091c33f93efed6f76a4d847560311046726a82bc0702533d0c6e`)
2. `supabase/migrations/20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` (`sha256: 9ec71bca9d26a2a381ede8590a12cb3bc0fc52589d997684c3f10b44927ea956`)

---

## 1. Live Schema Comparison (Read-Only Verified `2026-12-17T06:16Z`)

| Object / Area | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) | Repository Intent |
|---|---|---|---|
| `supabase_migrations.schema_migrations` | 36 entries (`001`–`033`, `20261213085931` (`034`), `20261213090105` (`035`), `20261213090153`) | 36 entries (`001`, `030`–`035`, `036_story_production_runs`, `037_story_production_runs_auth_hardening` [collision], `038_autopilot_outbox_fencing`, + 26 timestamped entries) | Legacy `001`–`037` preserved + two forward migrations `20261216161710` & `20261216161804` |
| `newsroom.story_production_runs`, `_audit_events`, `_outbox`, `_outbox_consumptions` | **ABSENT** | **PRESENT** (including `lease_token uuid`, `claim_generation integer NOT NULL`, RLS enabled) | Required in both |
| `newsroom.fn_autopilot_*` (7 RPCs) | **ABSENT** | **PRESENT** (`fn_autopilot_complete_outbox_effect` & `_fail_` have exact 5/6-arg fenced `uuid` `p_lease_token` signatures) | Required in both; must not downgrade Staging |
| `newsroom.gsr_reviewer_profiles`, `gsr_review_assignments`, `gsr_review_events` | **ABSENT** | **ABSENT** | Required in both (with anti-self-approval CHECK + RLS + `fn_gsr_bind_review_event` + append-only trigger) |
| `newsroom.prevent_archived_artifact_mutation` | **PRESENT** (`search_path=pg_catalog, newsroom, pg_temp`) | **PRESENT** (`search_path=""`) | Preserved intact |
| Signing / Publication Audit Objects (`authoritative_claim_audits`, `eic_signing_keys`, `evidence_checkpoints`) | Not present (Prod tracks `001`–`035` baseline) | Present (`037`/`038`/`039` staging-only chain) | Preserved intact without overwriting remote history |

---

## 2. Checksum & Provenance Verification

Verified live SHA-256 checksums on `2026-12-17` against disk files and manifests (`docs/database/migration-provenance-manifest.json` & `docs/database/production-closeout/remote-migration-provenance.json`):
- `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql`: **EXACT MATCH** (`cf19d3f9684a091c33f93efed6f76a4d847560311046726a82bc0702533d0c6e`)
- `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql`: **EXACT MATCH** (`9ec71bca9d26a2a381ede8590a12cb3bc0fc52589d997684c3f10b44927ea956`)

No historical migration was edited, renumbered, deleted, or repaired. Remote DDL was **not** executed due to explicit authorization boundary and active `402` gateway lock.

---

## 3. Isolated PostgreSQL Verification Results (Run `2026-12-17`)

- `npm run test:migration`: **PASSED** (`39/39` migration files + `117/117` isolated PostgreSQL enforcement assertions). Proves RLS enabled on all autopilot & GSR tables, direct write denial, `lease_token` / missing-token / expired-lease fencing rejection, GSR anti-self-approval constraint + RLS + append-only triggers.
- `npx tsx tests/security/migration-reconciliation.test.ts`: **PASSED** (`6/6` assertions):
  - **Path A (Production-like `001..035` + forward `20261216161710` & `20261216161804`):** Preserves existing story rows, creates all 7 autopilot + GSR tables with RLS enabled, installs only fenced 5/6-arg `complete`/`fail` outbox RPC signatures.
  - **Path B (Staging-like `001..036 + 037_auth_hardening + 038_outbox_fencing` + forward migrations):** Preserves pre-existing outbox row and `claim_generation=2` fencing state without data loss or `037` version collision, and creates all 3 GSR tables with RLS enabled.
