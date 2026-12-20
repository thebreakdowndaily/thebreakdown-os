# Publication Security Test Report (P0.1 Update)

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite | Command | Result |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 62 passed, 0 failed** (`exit 0`) |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | **PASS — 12 passed, 0 failed** (`exit 0`, 7 forward migrations) |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **44/44 static DDL** + `database-enforcement.test.ts` (see final run output) |
| Security Regression Gate | `npm run test:security` | **PASS — 44/44 DDL, 75/75 RLS, 78/78 SEC-003/004/006** (`exit 0`) |
| Canonical Broker Unit Tests | `npx vitest run tests/canonical-publication-broker.test.ts` | **PASS — 5 passed, 0 failed** (`exit 0`) |
| TypeScript | `npx tsc --noEmit` | **PASS — exit 0** |
| ESLint | `npm run check:lint -- --quiet` | **PASS — exit 0** |

## P0.1 Adversarial Evidence Verified in Real PostgreSQL

1. **Content-tampering attack rejected:** Edit-then-restore-fingerprint (`title` changed after signing, `content_fingerprint` manually restored) rejected by `fn_execute_publication` (`23514`) with **0** `publication_executed` audit rows. Candidate SHA-256 independently recomputed via `pg_catalog.sha256`.
2. **Fabricated JSON-only GSR rejected:** `gold_standard_audit.overallPassed = true` without authenticated rows in `newsroom.gsr_review_events` rejected (`23514`). Full 7-phase authenticated quorum + 2 distinct active `external_expert`s + passed `server_machine_execution` Phase 6 evidence for current `content_revision` succeeds.
3. **RLS role boundaries verified with `SET ROLE`:** `publication_broker` denied `INSERT` on `consumed_release_authorizations` (`42501`); `eic_key_registry_admin` denied `EXECUTE` on `fn_execute_publication` (`42501`); `service_role`, `postgres`, and `authenticated` blocked from direct story publication.
4. **Internal Ed25519 verifier RPCs closed:** `fn_verify_ed25519` and all 8 `fn_ed25519_*` helpers revoked from `PUBLIC`, `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, and `publisher_worker`.
5. **Path B honesty note:** Path B tests pre-existing `037`/`038` state + canonical `039` semantics against isolated PG clusters; the verbatim 96,918-byte remote Staging `20261204191311` (`039_reconstruct_publication_trust_boundary`) dump resides only in Staging's `supabase_migrations.schema_migrations` and is **NOT** yet imported as a repo fixture — exact verbatim Staging replay remains **UNVERIFIED** pending fixture export/staging execution.
6. **Broker / autopilot / schedule contracts:** Typed `publicationOperationId` / `operationId` and `publicationExecutor` fields added; unconditional `AutopilotPersistenceError` removed; missing credentials fail closed (`503`) with zero `service_role` fallback.
7. **Mandatory CI wired:** `test:migration`, `test:migration-reconciliation`, and `test:trust-boundary` registered in both `.github/workflows/ci.yml` and `.github/workflows/production-deploy.yml`.
