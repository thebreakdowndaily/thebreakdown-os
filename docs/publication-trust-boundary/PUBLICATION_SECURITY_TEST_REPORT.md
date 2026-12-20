# Publication Security Test Report (P0.2 Update)

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite | Command | Result |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 70 passed, 0 failed** (`exit 0`) |
| Migration Safety & Direct PG Suite | `npm run test:migration` | **PASS — 44/44 DDL + 180 passed, 0 failed** (`exit 0`) |
| Security Regression Gate | `npm run test:security` | **PASS — 44/44 DDL, 75/75 RLS, 78/78 SEC-003/004/006** (`exit 0`) |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | Verified on prior commit (`12 passed, 0 failed`; unchanged migration files `20261216161710`–`20261218210000`) |

## P0.2 Adversarial Evidence Verified in Real PostgreSQL

1. **Full editorial payload parity:** `fn_execute_publication` now compares all 16 editorial fields (`slug`, `title`, `headline`, `summary`, `hero_image`, `hero_image_alt`, `hero_image_is_decorative`, `author`, `category`, `tags`, `blocks`, `sources`, `claims`, `timeline`, `faq`, `charts`). Tampering `hero_image_alt` and restoring `content_fingerprint` is rejected (`23514`).
2. **Real rubric & freshness re-validation:** Executor re-runs `newsroom.fn_gsr_validate_criteria_responses(phase_id, decision, criteria_responses)` on every passing event; enforces assignment validity (`story_id`, `phase_id`, `content_fingerprint`, `reviewed_version = content_revision`, `status IN ('assigned','completed')`, non-expired), active verified profile, zero active failing/COI events, `>= 2` distinct active `external_expert` Phase 1 approvals, and passed `server_machine_execution` Phase 6 evidence for `awaiting_human_approval` and `content_revision`.
3. **Edit + restore title/fingerprint blocked:** Completing a 7-phase review at `rev 1`, editing `title` (`rev 2`), and restoring the exact original `title` + `content_fingerprint` (`rev 3`) rejects the stale `rev 1` reviews (`23514`).
4. **Fail-closed on missing GSR infrastructure:** Dropping `newsroom.fn_gsr_validate_criteria_responses` causes `fn_execute_publication` to return `success: false, code: '23514'` (`required authenticated GSR ledger infrastructure is missing`) with **0** `publication_executed` audit rows.
5. **No optional `to_regclass` bypasses** remain in the canonical executor's GSR verification path.

## Readiness Breakdown

- **Repository-level security correctness:** **PASS**
- **Actual Staging 039 compatibility:** **UNVERIFIED** (verbatim 96,918-byte remote `20261204191311` dump not yet exported as repo fixture; canonical 039-semantics fixture passed)
- **Production migration readiness:** **CONDITIONAL** (requires Staging E2E first + explicit authorization)
- **Operational publication readiness:** **BLOCKED** pending out-of-band `publisher_worker` LOGIN role / `PUBLICATION_EXECUTOR_DATABASE_URL`, EIC Ed25519 public key registration, and disabling `DRY_RUN=true`
