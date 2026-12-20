# Publication Security Test Report (P0.3 Update)

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite | Command | Result |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 78 passed, 0 failed** (`exit 0`) |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS — 44/44 DDL + 181 passed, 0 failed** (`exit 0`) |
| Security Regression Gate | `npm run test:security` | **PASS — 44/44 DDL, 75/75 RLS, 78/78 SEC-003/004/006** (`exit 0`) |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | Executed (see final summary) |
| Canonical Broker Unit Tests | `npx vitest run tests/canonical-publication-broker.test.ts` | **PASS — 5/5** (`exit 0`) |
| TypeScript & ESLint | `npx tsc --noEmit` / `npm run check:lint -- --quiet` | **PASS** (`exit 0`) |

## P0.3 Evidence Verified in Real PostgreSQL

1. **Strict complete 17-key canonical payload:** `id`, `slug`, `title`, `headline`, `summary`, `heroImage`, `heroImageAlt`, `heroImageIsDecorative`, `author`, `category`, `tags`, `blocks`, `sources`, `claims`, `timeline`, `faq`, `charts` are **all required** (explicit `null` permitted for nullable fields); `id` must match `story_id`; unknown extra keys are rejected (`23514`).
2. **Adversarial omission & unknown-field tests:** Omitting `heroImageAlt` or injecting `unexpectedField` in a signed candidate payload is rejected (`23514`) with **0** `publication_executed` audit rows.
3. **Dedicated Phase 6 evidence-writer boundary:** `phase6_evidence_writer` (`NOLOGIN NOINHERIT`) created; `service_role` and `authenticator` do **not** hold membership; `INSERT, UPDATE, DELETE` revoked from `PUBLIC`, `anon`, `authenticated`, and `service_role`; `service_role` `INSERT` on `newsroom.gsr_phase6_machine_evidence` rejected (`42501`) in both `test:trust-boundary` and `database-enforcement.test.ts`.
4. **Honest provenance caveat:** Restricting DB writes to `phase6_evidence_writer` prevents ordinary `service_role` fabrication; cryptographic signed execution attestation from an isolated machine-execution service requires out-of-band key provisioning and remains an operational prerequisite.

## Readiness Breakdown

- **Candidate payload completeness:** **PASS**
- **Authenticated human-review integrity:** **PASS**
- **Machine evidence provenance:** **CONDITIONAL** (`service_role` write blocked; dedicated `phase6_evidence_writer` login & external attestation key pending provisioning)
- **Actual Staging `039` compatibility:** **UNVERIFIED** (verbatim 96,918-byte remote `20261204191311` dump not yet archived as repo fixture)
- **Production migration readiness:** **CONDITIONAL** (Staging first + explicit release authorization)
- **Operational publication readiness:** **BLOCKED** pending out-of-band `publisher_worker` + `phase6_evidence_writer` LOGIN roles, EIC Ed25519 public keys, and disabling `DRY_RUN=true`
