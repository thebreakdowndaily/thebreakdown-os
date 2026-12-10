# PR #179 CI Verification & Baseline Comparison Report

**PR:** #179 (`fix/newsroom-production-readiness` -> `main`)  
**Head Commit:** `34d8507596e2bf41a69d7c8cfadbe612266fd682`  
**Branch Sync:** `0` commits behind `origin/main` (`ce7f0041`), `2` commits ahead (`91336f47`, `34d85075`).

## 1. GitHub Actions & Deployment Checks (`gh pr checks 179`)

| Check | Status | Run / Duration | Notes |
| :--- | :--- | :--- | :--- |
| `Continuous Integration & Release Gates` (`pull_request`) | **PASS** | Run `48527001177` (5m25s) | Steps 1–18 all `success`, including `6b. Newsroom Intelligence & Radar Suite` & `Upload newsroom test output`. |
| `Continuous Integration & Release Gates` (`push`) | **IN PROGRESS** | Run `48526991263` | Steps 1–15 (including `6b. Newsroom Intelligence & Radar Suite` and `8. Production Next.js Build Verification`) already `success`; Playwright browser accessibility in progress. |
| `1. Validate & Test (CI)` | **PASS** | Run `48527001139` (6m32s) | Passed. |
| `verify` | **PASS** | Run `48527001167` (1m57s) | Passed. |
| `Gitleaks` | **PASS** | Run `48527001696` (8s) | Passed. |
| `OSV — block newly introduced dependency vulnerabilities` | **PASS** | Run `48527001696` (27s) | Passed. |
| `Vercel` / `Vercel Preview Comments` | **PASS** | Deployment completed | Preview only. |
| `2. Verify Staging Deployment Health` | **SKIPPED** | Run `48527001139` | Not executed (no staging deploy). |
| `3. Verify Production Edge Health & Canary Gate` | **SKIPPED** | Run `48527001139` | Not executed (no production deploy). |
| `OSV — scheduled/current dependency inventory` | **SKIPPED** | Run `48527001696` | Scheduled-only job. |

## 2. Independent Baseline Verification of 11 Vitest Failures

Running the 4 failing Vitest files directly against `origin/main` (`ce7f0041`) in a clean detached worktree produced the **exact same 11 failures (51 passed, 11 failed across 4 files)**:

1. `tests/image-intelligence/image-contract-regression.test.ts` (**2 failed**): `Case 1` and `Case 5` fail on `main` due to manifest/digest-lock state.
2. `tests/story-image-context-gate.test.ts` (**3 failed**): `correctly matches stories...`, `guarantees all 55 stories...` (pending manifest assets), and `ensures resolveStoryHeroImage...` fail identically on `main`.
3. `tests/editorial-remediation-quality.test.ts` (**2 failed**): `should confirm context alignment for authentic photographic assets...` and `should pass all gates for a valid, reviewed story...` fail identically on `main`.
4. `tests/phase2b1-reconciliation.test.ts` (**4 failed**): all 4 fail with `TypeError: fetch failed` because no live Supabase credentials are configured in the offline/local Vitest environment.

**Conclusion:** **0 new regressions** were introduced by PR #179 (`1,554 passed` vs `1,542 passed` on baseline; all +12 new newsroom tests pass).
