# Publication Security Test Report (P0.4.5 Update)

**Date:** 2026-12-21  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite / Area | Command / Check | Current Evidence |
|---|---|---|
| Three-Path Trust-Boundary PG Suite (with Verbatim Staging `039`) | `npm run test:trust-boundary` | **PASS — 325 passed, 0 failed** (`exit 0`, `PathA-Prod` + `PathB-Staging` replayed over archived verbatim 96,918-byte Staging `039` `20261204191311`, `sha256: b9a01f06574a4bbef46ba26582c39df96cff65b296b9ab79c827d1a50159665a`) |
| Parameterized 17-key Payload Omission | `npm run test:trust-boundary` (Test 13) | **PASS** across all 17 keys (`id`..`charts`, 0 success audits per key) |
| TypeScript ↔ PostgreSQL Canonicalization | `npm run test:trust-boundary` (Test 12) + `canonical-publication-broker.test.ts` | **PASS** — identical SHA-256 bytes across Unicode, nested JSON, `null`, `boolean`, and numeric values |
| IR-001 & IR-003 Bidirectional Role-Graph & Least-Privilege Logins | `npm run test:trust-boundary` (Pre-migration + Test 15) | **PASS** — incoming & outgoing `pg_auth_members` edges audited; `pg_read_all_data`, `service_role`, and intermediate roles stripped from logins & protected roles; non-superuser `workerClient`/`runnerClient` `SET LOCAL ROLE` to `pg_read_all_data`/`service_role` denied (`42501`); all 4 logins verified `LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`; `ADMIN OPTION`, `INHERIT OPTION`, missing `SET OPTION`, `CREATEROLE`, `CREATEDB`, `REPLICATION`, `BYPASSRLS`, and `anon -> publisher_worker_login` all failed closed |
| IR-002 Canonical Ed25519 Key Identity & Separation | `npm run test:trust-boundary` (Test 15) | **PASS** — distinct keys yield distinct `canonical_key_fingerprint` (`sha256` of 32-byte raw key); CRLF vs LF and 32-char wrapped PEM reuse of EIC key rejected (`23514`) by `fn_execute_publication`; malformed SPKI, wrong OID, invalid curve point, and mismatched fingerprint rejected (`23514`); revoked/expired keys rejected |
| Phase 6 Signed Machine Attestation | `npm run test:trust-boundary` (Tests 15–16) | **PASS** — valid `phase6_runner`→`phase6_evidence_writer` Ed25519 attestation accepted; forged, altered-metrics, expired, revoked-key, EIC-key-reuse (`23514`), and replayed-nonce (`23505`) attestations rejected |
| Security Regression Gate | `npm run test:security` | **PASS** (`exit 0`) — Migration safety PASSED, 30/30 security regression, 75/75 RLS, 45/45 API security, 1226/1226 Intel auth, 78/78 SEC-003/004/006 |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS** (`exit 0`) — Migration safety PASSED + 181/181 direct DB tests |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | **PASS — 12 passed, 0 failed** (`exit 0`) |
| Application Test Chain, Typecheck, Lint & Clean Build | `npm run test`, `npx tsc --noEmit`, `npm run check:lint -- --quiet`, `npm run build` | **PASS** (`exit 0` on all 4; clean build generated **1,147/1,147** static pages with `DATA_PROVIDER=memory` CI placeholder env) |

## Verbatim Staging `039` & Production Gap Reconciliation

- **Verbatim Staging `039` (`20261204191311`, 96,918 bytes):** **ARCHIVED & VERIFIED** — fetched via read-only `SELECT` from `lvfovvidtowadmnggzzf` (`PostgreSQL 17.6`, `sha256: b9a01f06574a4bbef46ba26582c39df96cff65b296b9ab79c827d1a50159665a`), archived at `tests/security/fixtures/staging_039_20261204191311.sql`, and replayed in `PathB-Staging` (`npm run test:trust-boundary`: `325 passed, 0 failed`). Replay also caught and resolved three real Staging `039` / PG17 incompatibilities: `NOSUPERUSER CREATEROLE` `postgres` ownership grant (`20261204172808`), `chk_eic_key_revocation`, and `verified_release_authorizations.authorization_record` (`trg_verified_release_authorizations_guard`).
- **Production migration gap (`mskyhaunnlwtwvsqcmav`, `PostgreSQL 17.11`):** Production currently stops at `035` (`20261213090153`) with `postgres` as `NOSUPERUSER CREATEROLE` and `publisher_worker` as `INHERIT`. Before `20261220160000_canonical_publication_trust_boundary.sql` can run on Production, `036_story_production_runs.sql`, `037_gsr_authenticated_reviewer_ledger.sql`, and PR #194's six forward migrations (`20261216161710`..`20261218210000`) must be applied in order.
- **PR #202 stacking:** PR #202 targets `fix/production-closeout-20261216` (PR #194), so PR #194 remains an unmerged base dependency unless merged sequentially.
- **External credentials & keys:** Out-of-band `publisher_worker_login` (`PUBLICATION_EXECUTOR_DATABASE_URL`), `phase6_runner`, `eic_key_registry_admin_login`, `phase6_key_registry_admin_login`, EIC Ed25519 public keys, and separate Phase 6 machine Ed25519 public keys remain unprovisioned; `DRY_RUN=true` and Cloudflare publication cron disabled.
