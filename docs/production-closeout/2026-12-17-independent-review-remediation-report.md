# The Breakdown OS — Independent Review Remediation Report

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216` (`C:/newsjack-content/tbos-production-closeout`)  
**Remote PR Head Preserved:** `882a35104b68312bcd853b295df25d9f49fefa84` (all 5 remote commits preserved)  
**Rebased Polling Remediation Commit:** `e41947cde9b62bc50358409865111a04a6fb41dc` (local backup ref preserved at `backup/pre-rebase-87dd4274` -> `87dd4274ecbad58d959f85d86ac1d005545542a0`)  
**Follow-Up Remediation Commit:** `4902456b5ef2a0b92e86798afe9f71d357c72b98`  
**Operational Constraints:** `DRY_RUN=true` preserved; zero pushes, merges, deployments, remote migrations, credential rotations, Render deletions, Cloudflare changes, or production data writes executed.

---

## 1. Summary of Findings & Implemented Remediations

### Phase 1 — Git History Preservation & Rebase
- Verified working tree clean before rebase and created immutable local backup ref `backup/pre-rebase-87dd4274` at `87dd4274ecbad58d959f85d86ac1d005545542a0`.
- Rebased `87dd4274` cleanly onto `origin/fix/production-closeout-20261216` (`882a35104b68312bcd853b295df25d9f49fefa84`) with zero merge conflicts (`e41947cd`), preserving all 5 remote commits (`ff5248a7..882a3510`).

### Phase 2A — Preserve Supabase Error Identity Across `services/editorial/schedule.ts`
- **Root defect fixed:** `logGateResult()` previously constructed `new Error(...)` without `status`, `statusCode`, `code`, or `{ cause }`, stripping HTTP `402` (`exceed_egress_quota`) metadata and causing the batch catch handler in `validateAndPublishDueStories()` to issue compensating `'ready'` reset writes and continue looping over remaining due entries. Additionally, `repo.saveStory()` catch handling inside `validateAndPublishEntry()` could run fallback gate logging / `'blocked'` writes after a `402` quota error.
- **Implemented fix ([services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts)):**
  - Wrapped `publication_gate_log.insert` in `logGateResult()` with `withSupabaseBreaker(..., { breaker, signal })`.
  - Added `preserveSupabaseError()` preserving `status`, `statusCode`, `code`, `details`, `hint`, and `{ cause: err }` (or returning `CircuitBreakerOpenError` unchanged).
  - Updated `validateAndPublishEntry()` so quota/circuit-open/`AbortError` failures during `repo.saveStory()` immediately rethrow to `validateAndPublishDueStories()` without attempting compensating `'ready'` resets, fallback fail logs, or `'blocked'` writes, stopping subsequent entries immediately.
  - Wrapped `editorial_schedule` / `stories` status mutations via `runBreakerMutation()` (`withSupabaseBreaker`) and claim-release error checks (`resetError` on `402` throws cleanly).
  - Populated explicit fallback `checks` (`gsr_ledger_unavailable` / `canonical_publication_rejected`) when `evaluatePublicationContractAsync()` fails before gate checks so `publication_gate_log` and `editorial_schedule.block_reason` never record empty reasons.

### Phase 2B — Wire Stale `in_progress` Schedule-Claim Recovery Safely
- **Schema & execution budget check:** Verified `editorial_schedule` in [supabase/migrations/014_editorial_calendar.sql](file:///C:/newsjack-content/tbos-production-closeout/supabase/migrations/014_editorial_calendar.sql) includes `status` and `updated_at` (`trg_editorial_schedule_updated_at`) and has no `publish_at` column. Verified [app/api/editorial/publish-due/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/editorial/publish-due/route.ts) `maxDuration = 30` and [services/editorial/schedule-cf.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule-cf.ts) 10s request timeout.
- **Implemented fix ([services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts)):**
  - Defined `DEFAULT_STALE_CLAIM_AGE_MINUTES = 5` (10x Vercel `maxDuration = 30s`) so live worker claims are never preempted mid-execution while crashed `in_progress` claims recover cleanly on subsequent runs.
  - Wired `await recoverStaleScheduleClaims(now, options.staleClaimMaxAgeMinutes ?? DEFAULT_STALE_CLAIM_AGE_MINUTES, options)` at the start of `validateAndPublishDueStories()` before querying `dueEntries`, honoring `options.signal?.aborted` and halts with zero retries / zero follow-up queries if HTTP `402` occurs.
  - Used `.eq('status', 'in_progress').lte('updated_at', cutoffIso).select('id')` inside `withBoundedBackoff()`.

### Phase 3 — Resolve Publication Governance Blocker (`lib/editorial/canonical-publication.ts` & `gsr-ledger.service.ts`)
- **Governance policy ruling:** Under `docs/editorial/editorial-constitution.md` (Article XI) and `AGENTS.md`, authenticated human Gold Standard Review quorum is mandatory. The scheduler's synthetic `schedulerPrincipal` (`userId: 'system-scheduler'`, `role: 'owner'`) satisfies RBAC execution only and must never be accepted as human editorial review.
- **Implemented fix ([lib/editorial/canonical-publication.ts](file:///C:/newsjack-content/tbos-production-closeout/lib/editorial/canonical-publication.ts) & [services/editorial/gsr-ledger.service.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/gsr-ledger.service.ts)):**
  - Added `resolveAuthenticatedGsrPolicy()` so authenticated GSR ledger enforcement is mandatory fail-closed whenever `DATA_PROVIDER === 'supabase'`, `VERCEL_ENV` (`production` | `preview`), `APP_ENV` (`production` | `staging`), non-Vitest `NODE_ENV === 'production'`, `ENFORCE_AUTHENTICATED_GSR_LEDGER === 'true'`, or explicit `gsrLedger`/`requireAuthenticatedGsrLedger` options are set.
  - Explicitly rejected attempts to disable the ledger (`ENFORCE_AUTHENTICATED_GSR_LEDGER=false`) in Supabase/staging/production runtimes with `httpStatus: 503` (`RELEASE_BLOCKER_GSR_POLICY_VIOLATION`).
  - Returned explicit fail-closed release blockers when ledger config is missing (`503 RELEASE_BLOCKER_GSR_CONFIG_MISSING`), when GSR tables (`newsroom.gsr_*`) are missing (`503 RELEASE_BLOCKER_GSR_SCHEMA_MISSING` matching PostgreSQL `42P01` / PostgREST `PGRST205`), or when ledger verification fails (`503 RELEASE_BLOCKER_GSR_LEDGER_UNAVAILABLE`), while rethrowing HTTP `402` / `CircuitBreakerOpenError` immediately so batch loops stop cleanly.
  - Added `hasSyntheticSchedulerAudit()` defense-in-depth rejecting `'system-scheduler'`, `'scheduler@breakdown.local'`, or `'editorial scheduler'` as phase `auditorId`/`auditorName` even in in-memory runs.
  - Hardened `SupabaseGsrLedgerRepository`: replaced `select('*')` with `GSR_PROFILE_COLUMNS`, `GSR_ASSIGNMENT_COLUMNS`, and `GSR_EVENT_COLUMNS`, wrapped read methods with `withSupabaseBreaker`, and updated `GsrLedgerError` + `throwGsrSupabaseError()` to preserve HTTP `402` status/code/`cause` and SQLSTATE `42P01`/`PGRST205`.

### Phase 4 — Circuit-Breaker & Egress Audit of Remaining Supabase Callers
- **Guarded additional unguarded public/high-frequency paths:**
  - Wrapped public discovery GET queries in [app/api/v2/stories/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/v2/stories/route.ts), [app/api/v2/topics/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/v2/topics/route.ts), [app/api/v2/fixes/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/v2/fixes/route.ts), [app/api/v2/entities/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/v2/entities/route.ts), and [app/api/v2/timelines/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/v2/timelines/route.ts) with `withSupabaseBreaker`, so `db()` list routes short-circuit cleanly with `lib/api-v2` `503 + Retry-After: 60` once an isolate sees HTTP `402` or repeated upstream failures.
  - Replaced `select('*', { count: 'exact', head: true })` and wrapped `count()` in `withSupabaseBreaker` in [services/repositories/supabase/story.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/story.ts), [services/repositories/supabase/topic.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/topic.ts), and [services/repositories/supabase/fix.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/fix.ts) (used by `/api/v1/analytics`).
  - Replaced `select('*')` in [app/intel/editorial/actions.ts](file:///C:/newsjack-content/tbos-production-closeout/app/intel/editorial/actions.ts) with `STORY_DETAIL_COLUMNS` and `EDITORIAL_SCHEDULE_COLUMNS`, and in [services/editorial/gsr-ledger.service.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/gsr-ledger.service.ts) with explicit column lists.
- **Preserved contracts intentionally left unchanged:**
  - `getStoryBySlug` ([services/repositories/supabase/story.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/story.ts)) retains detail projection expected by full-story consumers; `v2/topics`, `v2/fixes`, `v2/timelines`, `v2/graph`, `media.ts`, `corrections-service.ts`, `topic-autopilot.ts`, `durable-store.ts`, and `api-keys/service.ts` keep their schema shapes where contract compatibility or dynamic columns apply.
- **Architectural boundary documented:** `DbCircuitBreaker` state (`supabaseDbCircuitBreaker`, `rateLimitDbCircuitBreaker`, `schedulerQuotaCircuitBreaker`) is **isolate-local** (in-process per serverless isolate / Worker isolate). It prevents retry storms and repeat intra-isolate queries after `402`/`5xx`, but does **not** synchronize cooldown state organization-wide across separate Vercel serverless instances or Supabase REST clients without shared state.

---

## 2. Changed Files Inventory (Commits `e41947cd` -> `4902456b` + Report)

| File | Change Scope | Commit |
|---|---|---|
| `services/editorial/schedule.ts` | Preserve `logGateResult()` error metadata (`status`/`statusCode`/`code`/`cause`), `withSupabaseBreaker` mutations, halt `402` cleanly in `saveStory`/`BLOCK` paths, wire `recoverStaleScheduleClaims()` (`DEFAULT_STALE_CLAIM_AGE_MINUTES = 5`) | `4902456b` |
| `lib/editorial/canonical-publication.ts` | Enforce fail-closed GSR quorum in Supabase/staging/production runtimes, reject `ENFORCE_AUTHENTICATED_GSR_LEDGER=false`, reject synthetic scheduler auditor IDs, classify missing schema (`42P01`/`PGRST205`) vs missing config vs `402` | `4902456b` |
| `services/editorial/gsr-ledger.service.ts` | Explicit GSR column lists (`GSR_PROFILE_COLUMNS`, `GSR_ASSIGNMENT_COLUMNS`, `GSR_EVENT_COLUMNS`), `withSupabaseBreaker` on reads, `throwGsrSupabaseError()` preserving `402`/SQLSTATE | `4902456b` |
| `app/intel/editorial/actions.ts` | Replace `select('*')` with `STORY_DETAIL_COLUMNS` and `EDITORIAL_SCHEDULE_COLUMNS` | `4902456b` |
| `services/repositories/supabase/story.ts` | Wrap `count()` in `withSupabaseBreaker` + `.select('id', { count: 'exact', head: true })` | `4902456b` |
| `services/repositories/supabase/topic.ts` | Wrap `count()` in `withSupabaseBreaker` + `.select('id', { count: 'exact', head: true })` | `4902456b` |
| `services/repositories/supabase/fix.ts` | Wrap `count()` in `withSupabaseBreaker` + `.select('id', { count: 'exact', head: true })` | `4902456b` |
| `app/api/v2/stories/route.ts` | Wrap GET query with `withSupabaseBreaker` | `4902456b` |
| `app/api/v2/topics/route.ts` | Wrap GET query with `withSupabaseBreaker` | `4902456b` |
| `app/api/v2/fixes/route.ts` | Wrap GET query with `withSupabaseBreaker` | `4902456b` |
| `app/api/v2/entities/route.ts` | Wrap GET query with `withSupabaseBreaker` | `4902456b` |
| `app/api/v2/timelines/route.ts` | Wrap GET query with `withSupabaseBreaker` | `4902456b` |
| `tests/scheduled-publish-polling-resilience.test.ts` | Update scheduler mocks for stale-claim recovery pre-pass + add `logGateResult()` `402` metadata/halt and live-vs-stale `recoverStaleScheduleClaims()` regression tests | `4902456b` |
| `tests/editorial/gsr-ledger-service.test.ts` | Add fail-closed tests for missing Supabase config, `ENFORCE_AUTHENTICATED_GSR_LEDGER=false` rejection, `42P01` schema-missing blocker, synthetic `schedulerPrincipal` rejection, and `402` propagation | `4902456b` |
| `docs/production-closeout/2026-12-17-independent-review-remediation-report.md` | This remediation report | Follow-up docs commit |

*(Prior rebased local commit `e41947cd` modified `app/api/editorial/publish-due/route.ts`, `lib/resilience/db-circuit-breaker.ts`, `services/editorial/schedule-cf.ts`, `services/editorial/schedule.ts`, `services/repositories/supabase/*`, `tests/scheduled-publish-polling-resilience.test.ts`, `workers/scheduled-publish/dist/index.js`, and docs.)*

---

## 3. Automated Verification Results & Baseline Comparison

All suites below were executed **after the final code and test edits** on branch `fix/production-closeout-20261216` (`4902456b`):

| Check | Command | Outcome | Notes |
|---|---|---|---|
| Targeted Vitest | `npx vitest run tests/scheduled-publish-polling-resilience.test.ts tests/scheduled-publish-dispatch.test.ts tests/editorial/gsr-ledger-service.test.ts tests/editorial/gsr-governance.test.ts tests/editorial/gold-standard-review-integrity.test.ts tests/supabase-egress-optimization.test.ts tests/free-tier-resilience.test.ts tests/topic-autopilot.test.ts` | **PASSED** (8/8 files, 102/102 tests) | 100% pass after final edit |
| TypeScript | `npm run check:type` | **PASSED** (exit 0) | 0 errors |
| ESLint | `npm run check:lint` | **PASSED** (exit 0) | 0 errors (511 pre-existing warnings) |
| Security suite | `npm run test:security` | **PASSED** (exit 0) | 39/39 migrations, auth, redirect, 75 RLS checks, API security, intel-auth, 78 SEC-003 RPC checks passed |
| Core test chain | `npm run test` | **PASSED** (exit 0) | All 35 `npx tsx` test scripts passed |
| Scheduled worker bundle | `npm run build:scheduled-worker` | **PASSED** (exit 0) | Built `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| Production build | `npm run build` | **PASSED** (exit 0) | Next.js 15.5.31 production build & 1104 static pages generated |
| Full Vitest suite | `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1651 passed, 12 failed, 5 skipped (1668 tests)** | All 12 failures are identical to parent `882a3510` (see below) |
| Parent baseline comparison (`882a3510`) | Isolated clean worktree at `882a3510` running the 5 failing Vitest files | **5 failed (5 files); 12 failed, 55 passed (67 tests)** | Confirms 0 new failures introduced by `e41947cd` or `4902456b` |

### Baseline Vitest Failures Verified Present on `882a3510`
1. `tests/cloudflare-cache-rules-draft.test.ts` (1 failure): `bypasses non-GET/HEAD, Authorization, x-api-key, apikey, all cookies, and sensitive query params under last-match-wins semantics`.
2. `tests/editorial-remediation-quality.test.ts` (2 failures): image context alignment & valid reviewed story gate matrix.
3. `tests/phase2b1-reconciliation.test.ts` (4 failures): Memory vs Supabase parity and Namami Gange / quarantine visibility checks.
4. `tests/story-image-context-gate.test.ts` (3 failures): manifest image match, 55-story registry check (`ng-ch-*` pending assets), and provenance check.
5. `tests/image-intelligence/image-contract-regression.test.ts` (2 failures): Case 1 and Case 5 BCCI Ranji asset validation.

*(Note: `tests/evidence-vault/publication-guard-unification.test.ts` attempts live staging PostgreSQL connection using `.env` and exited with `28P01` password authentication failure before touching remote state; not modified.)*

---

## 4. Readiness Verdicts

### GSR Governance Readiness Verdict: **FAIL-CLOSED IN CODE — BLOCKED ON REMOTE SCHEMA MIGRATION**
- **In codebase (`4902456b`):** Canonical publication enforces fail-closed authenticated GSR human quorum across Supabase, preview, staging, and production runtimes without relying on synthetic `schedulerPrincipal` ownership or permissive fallback flags. Missing credentials, disabled-ledger overrides, missing schema (`42P01`/`PGRST205`), and incomplete human reviewer quorums fail closed cleanly.
- **Blocking operational state:** Forward migrations `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` and `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` are not yet applied to remote Supabase environments (`mskyhaunnlwtwvsqcmav` / `lvfovvidtowadmnggzzf`). Until those migrations are applied and `ENFORCE_AUTHENTICATED_GSR_LEDGER=true` (defense-in-depth) + verified human `newsroom.gsr_*` profiles exist, scheduled or manual Supabase publications correctly fail closed with `503 RELEASE_BLOCKER_GSR_SCHEMA_MISSING`.

### Scheduled Publishing Readiness Verdict: **SAFE WITH `DRY_RUN=true` — HOLD LIVE ACTIVATION**
- `DRY_RUN="true"` remains active in Cloudflare Cron configuration, so zero autonomous live publications can execute.
- `recoverStaleScheduleClaims()` (`DEFAULT_STALE_CLAIM_AGE_MINUTES = 5`), atomic CAS claims (`editorial_schedule.status = 'in_progress'`), HTTP `402` metadata preservation through `logGateResult()` and `saveStory()`/`BLOCK` paths, immediate batch halting without compensating resets on `402`, and canonical publication gate delegation are implemented and regression-tested.
- **Do not flip `DRY_RUN=false`** until Supabase quota resets (`402` cleared), migrations `20261216161710` & `20261216161804` are applied, PR #194 is reviewed/merged/deployed to production, and end-to-end staging dry-run & live verification pass.

---

## 5. Remaining Operational & Infrastructure Blockers

1. **External Render Poller (`74.220.49.18`):** Permanently retire the off-repo Render service polling staging `stories.publish_at` every 60s and rotate its credential (owner Render Dashboard action).
2. **Supabase Free-Plan `402 exceed_egress_quota`:** Wait for monthly quota cycle reset (or owner billing decision; Free tier policy retained in code).
3. **Production Deployment Lag (`9a2e36ac` on `https://thebreakdown.in`):** Production still serves the pre-optimization `revalidate = 60` build until PR #194 receives independent review approval, merges to `main`, and deploys to Vercel.
4. **Pending Remote Migrations:** Explicitly authorized application & verification of `20261216161710` and `20261216161804` on staging (`lvfovvidtowadmnggzzf`) followed by production (`mskyhaunnlwtwvsqcmav`).
5. **Cloudflare Cache Rules Draft & Origin Poller Audit:** Review and deploy approved edge cache rules (note `tests/cloudflare-cache-rules-draft.test.ts` pre-existing failure) and identify the external `:59` 60s origin poller hitting `/` in production.
6. **Vercel Runtime Flag Defense-in-Depth:** Set `ENFORCE_AUTHENTICATED_GSR_LEDGER=true` in Vercel Production/Preview environment variables after schema migration (even though code now enforces GSR fail-closed automatically in Supabase/platform runtimes).
