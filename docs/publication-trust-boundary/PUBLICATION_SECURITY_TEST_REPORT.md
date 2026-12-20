# Publication Security Test Report (P0.4 Update)

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite / Area | Command / Check | Current Evidence |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 160 passed, 0 failed** (`exit 0`, PathA-Prod + PathB-Staging) |
| Parameterized 17-key Payload Omission | `npm run test:trust-boundary` (Test 13) | **PASS** across all 17 keys (`id`..`charts`, 0 success audits per key) |
| TypeScript ↔ PostgreSQL Canonicalization | `npm run test:trust-boundary` (Test 12) + `canonical-publication-broker.test.ts` | **PASS** — identical SHA-256 bytes across Unicode, nested JSON, `null`, `boolean`, and numeric values |
| Phase 6 Signed Machine Attestation | `npm run test:trust-boundary` (Tests 15–16) | **PASS** — valid `phase6_runner`→`phase6_evidence_writer` Ed25519 attestation accepted; forged, altered-metrics, expired, revoked-key, EIC-key-reuse (`23514`), and replayed-nonce (`23505`) attestations rejected; `phase6_evidence_writer` verified `NOLOGIN NOINHERIT` |
| Security Regression Gate | `npm run test:security` | **PASS — 44/44 DDL, 75/75 RLS, 78/78 SEC-003/004/006** (`exit 0`) |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS — 44/44 DDL + 181/181 DB tests** (`exit 0`) |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | Executed with `npm run test` (see final reply) |
| Canonical Broker Unit Tests | `npx vitest run tests/canonical-publication-broker.test.ts` | Executed with `npm run test` (see final reply) |
| Full Application Test Chain & Build | `npm run test` / `npm run build` | Executed in background (see final reply) |

## Explicit Gaps & Release Blockers

- **Actual Staging `039` compatibility:** **UNVERIFIED** — semantic fixture (`PathB-Staging`) passed `80/80` checks, but verbatim 96,918-byte remote Staging `20261204191311` (`039_reconstruct_publication_trust_boundary`) dump is not archived in the repo for direct replay.
- **PR #202 stacking:** PR #202 targets `fix/production-closeout-20261216` (PR #194), so PR #194 remains an unmerged base dependency unless merged sequentially.
- **External credentials & keys:** Out-of-band `publisher_worker` login (`PUBLICATION_EXECUTOR_DATABASE_URL`), `phase6_runner` login, EIC Ed25519 public keys, and separate Phase 6 machine Ed25519 public keys are intentionally unprovisioned; `DRY_RUN=true` remains active.
