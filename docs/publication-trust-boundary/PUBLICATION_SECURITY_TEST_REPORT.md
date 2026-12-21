# Publication Security Test Report (P0.4.4 Update)

**Date:** 2026-12-21  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite / Area | Command / Check | Current Evidence |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 294 passed, 0 failed** (`exit 0`, 147/147 PathA-Prod + 147/147 PathB-Staging) |
| Parameterized 17-key Payload Omission | `npm run test:trust-boundary` (Test 13) | **PASS** across all 17 keys (`id`..`charts`, 0 success audits per key) |
| TypeScript ↔ PostgreSQL Canonicalization | `npm run test:trust-boundary` (Test 12) + `canonical-publication-broker.test.ts` | **PASS** — identical SHA-256 bytes across Unicode, nested JSON, `null`, `boolean`, and numeric values |
| Exact Role-Graph & Membership-Option Enforcement | `npm run test:trust-boundary` (Pre-migration + Test 15) | **PASS** — all 3 synthetic intermediate-role paths severed; all 4 permitted `LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE` memberships preserved with `admin_option=false`, `inherit_option=false`, `set_option=true`; all 6 privilege roles verified `NOLOGIN NOINHERIT`; all 25 `(untrusted × protected)` edges denied (`42501`); cross-isolation + exact 4-row `pg_auth_members` identity/option audit passed; adversarial `ADMIN OPTION`, `INHERIT OPTION`, missing `SET OPTION`, `CREATEROLE`, and `anon -> publisher_worker_login` all failed closed (`Trust-boundary role-graph violation`); `service_role` denied `INSERT` on `newsroom.gsr_phase6_machine_evidence` and `newsroom.gsr_phase6_signing_keys` (`42501`) |
| Phase 6 Signed Machine Attestation | `npm run test:trust-boundary` (Tests 15–16) | **PASS** — valid `phase6_runner`→`phase6_evidence_writer` Ed25519 attestation accepted; forged, altered-metrics, expired, revoked-key, EIC-key-reuse (`23514`), and replayed-nonce (`23505`) attestations rejected |
| Security Regression Gate | `npm run test:security` | **PASS** (`exit 0`) — Migration safety PASSED, 30/30 security regression, 75/75 RLS, 45/45 API security, 1226/1226 Intel auth, 78/78 SEC-003/004/006 |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS** (`exit 0`) — Migration safety PASSED + 181/181 direct DB tests |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | **PASS — 12 passed, 0 failed** (`exit 0`) |
| Application Test Chain, Typecheck, Lint & Clean Build | `npm run test`, `npx tsc --noEmit`, `npm run check:lint -- --quiet`, `npm run build` | **PASS** (`exit 0` on all 4; clean build generated **1,147/1,147** static pages with `DATA_PROVIDER=memory` CI placeholder env) |

## Explicit Gaps & Release Blockers

- **Actual Staging `039` compatibility:** **UNVERIFIED** — semantic fixture (`PathB-Staging`) passed `147/147` checks, but verbatim 96,918-byte remote Staging `20261204191311` (`039_reconstruct_publication_trust_boundary`) dump is not archived in the repo for direct replay.
- **PR #202 stacking:** PR #202 targets `fix/production-closeout-20261216` (PR #194), so PR #194 remains an unmerged base dependency unless merged sequentially.
- **External credentials & keys:** Out-of-band `publisher_worker` login (`PUBLICATION_EXECUTOR_DATABASE_URL`), `phase6_runner` login, EIC Ed25519 public keys, and separate Phase 6 machine Ed25519 public keys are intentionally unprovisioned; `DRY_RUN=true` remains active.
