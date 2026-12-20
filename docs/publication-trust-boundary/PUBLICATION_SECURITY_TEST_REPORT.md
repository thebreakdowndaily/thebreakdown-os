# Publication Security Test Report (P0.4.1 Update)

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite / Area | Command / Check | Current Evidence |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 280 passed, 0 failed** (`exit 0`, 140/140 PathA-Prod + 140/140 PathB-Staging) |
| Parameterized 17-key Payload Omission | `npm run test:trust-boundary` (Test 13) | **PASS** across all 17 keys (`id`..`charts`, 0 success audits per key) |
| TypeScript ↔ PostgreSQL Canonicalization | `npm run test:trust-boundary` (Test 12) + `canonical-publication-broker.test.ts` | **PASS** — identical SHA-256 bytes across Unicode, nested JSON, `null`, `boolean`, and numeric values |
| Complete Role-Graph Isolation | `npm run test:trust-boundary` (Test 15) | **PASS** — all 6 trust-boundary privilege roles verified `NOLOGIN NOINHERIT`; `pg_has_role(..., 'member') = false` and non-superuser `SET LOCAL ROLE` denied (`42501`) across all 25 `(anon, authenticated, authenticator, service_role, publication_broker)` × `(publisher_worker, publication_security_owner, eic_key_registry_admin, phase6_evidence_writer, phase6_key_registry_admin)` edges; cross-isolation verified for `publisher_worker` and `phase6_runner` logins; `pg_auth_members` audit verified zero unexpected non-superuser edges; `service_role` denied `INSERT` on both `newsroom.gsr_phase6_machine_evidence` and `newsroom.gsr_phase6_signing_keys` (`42501`) |
| Phase 6 Signed Machine Attestation | `npm run test:trust-boundary` (Tests 15–16) | **PASS** — valid `phase6_runner`→`phase6_evidence_writer` Ed25519 attestation accepted; forged, altered-metrics, expired, revoked-key, EIC-key-reuse (`23514`), and replayed-nonce (`23505`) attestations rejected |
| Security Regression Gate | `npm run test:security` | **PASS** (`exit 0`) — Migration safety PASSED, 30/30 security regression, 75/75 RLS, 45/45 API security, 1226/1226 Intel auth, 78/78 SEC-003/004/006 |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS** (`exit 0`) — Migration safety PASSED + 181/181 direct DB tests |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | **PASS — 12 passed, 0 failed** (`exit 0`) |
| Application Test Chain, Typecheck, Lint & Clean Build | `npm run test`, `npx tsc --noEmit`, `npm run check:lint -- --quiet`, `npm run build` | **PASS** (`exit 0` on all 4; clean build generated **1,147/1,147** static pages with `DATA_PROVIDER=memory` CI placeholder env) |

## Explicit Gaps & Release Blockers

- **Actual Staging `039` compatibility:** **UNVERIFIED** — semantic fixture (`PathB-Staging`) passed `140/140` checks, but verbatim 96,918-byte remote Staging `20261204191311` (`039_reconstruct_publication_trust_boundary`) dump is not archived in the repo for direct replay.
- **PR #202 stacking:** PR #202 targets `fix/production-closeout-20261216` (PR #194), so PR #194 remains an unmerged base dependency unless merged sequentially.
- **External credentials & keys:** Out-of-band `publisher_worker` login (`PUBLICATION_EXECUTOR_DATABASE_URL`), `phase6_runner` login, EIC Ed25519 public keys, and separate Phase 6 machine Ed25519 public keys are intentionally unprovisioned; `DRY_RUN=true` remains active.
