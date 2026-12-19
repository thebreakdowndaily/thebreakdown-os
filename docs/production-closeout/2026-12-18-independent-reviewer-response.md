# The Breakdown OS — Independent Technical Reviewer Remediation Response (PR #194)

**Date:** 2026-12-18  
**Branch:** `fix/production-closeout-20261216` (`C:/newsjack-content/tbos-production-closeout`)  
**Reviewed PR Head:** `070874755792632b90b4acaf19441510a4742831`  
**Local Remediation Commit:** `65fd00173dfd2debcc046ec6b4f5e749766437df`  
**Constraints Preserved:** `DRY_RUN=true`; zero pushes, merges, deployments, remote migrations, Cloudflare edits, Render changes, or live publishing activations executed.

---

## 1. Changed-File List (Commit `65fd0017` + Docs Tip)

| File | Finding | Scope |
|---|---|---|
| `lib/editorial/gsr-governance.ts` | 1, 2, 3 | Added `Phase6MachineEvidenceRecord`, `computePhase6MachineOutputDigest`, `createPhase6MachineEvidence`, `verifyPhase6MachineEvidence` (`PHASE6_MACHINE_RULESET_VERSION = 'phase6-density-v1'`, 30-day max age), removed hardcoded `automatedDensityPassed = true`, enforced Phase 1 normalized `disciplineOrPerspective` diversity (>= 2 experts, >= 2 distinct perspectives), added full 7-phase `PHASE_CHECKLIST_CRITERIA` (`1.1`–`7.10`), `buildPassingChecklistResponses`, `validatePhaseCriteriaResponses`, `validateConflictOfInterestDeclaration`, and publication-time COI & checklist validation inside `evaluateAuthenticatedGsrQuorum()` |
| `services/editorial/gsr-ledger.service.ts` | 1, 2, 3 | Added `getLatestPhase6MachineEvidence` and `recordPhase6MachineEvidence` backed by existing `newsroom.story_production_runs.gate_preview.phase6MachineEvidence` (no invented tables), enforced `disciplineOrPerspective` when registering `external_expert` profiles, enforced checklist & COI validation + COI assignment revocation in `submitReviewDecision()`, and removed `automatedDensityPassed = true` from `evaluateStoryQuorum()` and `verifyStoryForPublication()` |
| `services/editorial/schedule.ts` | 4 | Added `ScheduleClaimOwnershipError`, unique per-attempt `__claim:<uuid>` fence in `block_reason`, `updateOwnedScheduleRow()` asserting `.eq('id', scheduleId).eq('status', 'in_progress').eq('block_reason', ownedFence).select('id').maybeSingle()`, pre-publish ownership re-verification prior to `repo.saveStory()`, clearing `block_reason` on completion/stale recovery, and conservative `ownedClaimFence` gating so ambiguous claim errors never reset another worker's active claim |
| `features/rate-limiting/limiter.ts` | 5 | Blocked `MemoryRateLimitStore` fallback on all `failClosed: true` tiers (even when wired as fallback behind Postgres) and refused per-instance memory primary counters across distributed/production runtimes while preserving graceful degradation strictly for `public_api` / `unlimited` |
| `features/rate-limiting/stores/postgres-store.ts` | 5 | Preserved numeric `status`/`statusCode` and string `code` directly on thrown `PostgresRateLimitStore` errors (alongside `{ cause }`) |
| `lib/infrastructure/cache-policy.ts` | 6 | Replaced `SENSITIVE_COOKIE_PREFIX_RE` allow-by-omission check in `requestHasCredentials()` so any non-empty `Cookie`, `Authorization`, or `x-api-key` header forces `Cache-Control: private, no-cache, no-store, must-revalidate` and `Vary: Cookie, Authorization, x-api-key` |
| `tests/editorial/gsr-governance.test.ts` | 1, 2, 3 | Updated fixtures and added unit/quorum tests for missing/stale/mismatched/tampered Phase 6 machine evidence + human editor requirement, missing/duplicate perspectives and duplicate users in Phase 1, and incomplete criteria + unresolved COI exclusion |
| `tests/editorial/gsr-ledger-service.test.ts` | 1, 2, 3 | Updated GSR ledger service/API handler fixtures and added regression tests for `422` expert missing perspective, `422` incomplete criteria, `422` missing negative-response explanation, `422` conflicted pass rejection, COI assignment revocation, and stale Phase 6 machine evidence |
| `tests/scheduled-publish-polling-resilience.test.ts` | 4 | Added two-worker regression tests for ambiguous `503` claim failure leaving another worker's active claim untouched, plus stale-worker fence loss before `repo.saveStory()` preventing duplicate story mutations |
| `tests/free-tier-resilience.test.ts` | 5, 6 | Added HTTP `402` regression test across all 8 `failClosed` tiers (`auth`, `ai`, `intelligence`, `export`, `search`, `mutation`, `checkout`, `standard_api`) + `public_api` graceful degradation, and arbitrary/unrecognized `Cookie` isolation tests |
| `tests/image-intelligence/public-story-image-approval.test.ts` | 4 | Updated static source assertion for the fenced `block_reason: claimFence` atomic `in_progress` claim transition |
| `docs/production-closeout/2026-12-18-independent-reviewer-response.md` | All | This remediation response |

---

## 2. Root-Cause Explanation & Remediation Per Finding

### Finding 1 — GSR Phase 6 Machine Evidence
- **Root cause:** `evaluateAuthenticatedGsrQuorum()` defaulted `automatedDensityPassed = true`, and both `GsrLedgerService.evaluateStoryQuorum()` and `GsrLedgerService.verifyStoryForPublication()` hardcoded `automatedDensityPassed = true`. Phase 6 therefore checked only whether an authenticated `editor` submitted a pass event, with zero verification of objective machine density execution, ruleset version, story version/fingerprint currency, or output integrity.
- **Fix:** Using the existing reconciled `newsroom.story_production_runs` schema (`20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql`, field `gate_preview.phase6MachineEvidence`) without inventing an unmigrated table, implemented `Phase6MachineEvidenceRecord` binding `jobRunId`, `storyId`, `storyVersion`, `contentFingerprint`, `rulesetVersion` (`phase6-density-v1`), `executedAt`, `passed`, `metrics`, and SHA-256 `outputDigest`. Both `GsrLedgerService.verifyStoryForPublication()` and `evaluateStoryQuorum()` now load and cryptographically verify machine evidence via `verifyPhase6MachineEvidence()`, failing closed on missing, stale (`> 30d` or future), mismatched fingerprint/version/ruleset, failed, or digest-tampered evidence while keeping authenticated human `editor` approval mandatory.

### Finding 2 — GSR Phase 1 Expert Diversity
- **Root cause:** Phase 1 checked only `distinct reviewerUserId >= 2` across `external_expert` events. Two experts with identical disciplinary background or blank `disciplineOrPerspective` satisfied quorum, contradicting Editorial Constitution Article XI ("Minimum 2 experts from different disciplinary or interpretive perspectives").
- **Fix:** Enforced non-blank `disciplineOrPerspective` at `GsrLedgerService.approveOrRegisterProfile()` (`422`) and `validateReviewerSubmissionEligibility()`. Normalized perspectives in `evaluateAuthenticatedGsrQuorum()` (`trim().toLowerCase().replace(/\s+/g, ' ')`) and required **both** `>= 2` distinct authenticated `reviewerUserId`s **and** `>= 2` distinct normalized perspectives while preserving author-independence exclusion.

### Finding 3 — Review Criteria & Conflicts of Interest
- **Root cause:** `GsrLedgerService.submitReviewDecision()` accepted arbitrary single-item arrays (e.g., `[{ id: '1.1', passed: true }]`) on passing decisions without verifying checklist completeness or negative explanations, `evaluateAuthenticatedGsrQuorum()` did not inspect `criteriaResponses` at publication time, and `conflictOfInterestDeclared: true` was stored on events without affecting approval eligibility or quorum validity.
- **Fix:** Defined canonical `PHASE_CHECKLIST_CRITERIA` across Phases 1–7 (`1.1`–`1.8`, `2.1`–`2.6`, `3.1`–`3.10`, `4.1`–`4.12`, `5.1`–`5.12`, `6.1`–`6.12`, `7.1`–`7.10`) aligned with `docs/editorial/editorial-review-checklist.md`. Added `validatePhaseCriteriaResponses()` (unknown/duplicate ID rejection, mandatory `notes` on `passed: false`, full checklist completeness + all `passed: true` required for `decision: 'pass'`) and `validateConflictOfInterestDeclaration()` (COI requires explanatory notes, rejects `decision: 'pass'`, revokes conflicted assignment on escalation). Both validations execute on submission (`422`) AND again during `evaluateAuthenticatedGsrQuorum()` so any unresolved COI event or incomplete checklist blocks publication quorum fail-closed.

### Finding 4 — Scheduler Claim Ownership (`services/editorial/schedule.ts`)
- **Root cause:** Claims transitioned rows to `status: 'in_progress'` without an ownership token, and outer error handling reset `.eq('id', scheduleId).eq('status', 'in_progress')` unconditionally even when the initial claim update failed ambiguously (e.g., gateway `503`/timeout while another worker won the lock). Subsequent publish/block transitions also did not prove the worker still owned the claim before mutating `stories` or `editorial_schedule`.
- **Fix:** Generated a per-attempt unique token `claimFence = __claim:${crypto.randomUUID()}` persisted in existing `editorial_schedule.block_reason` on `in_progress` claim (compatible with `014_editorial_calendar.sql` without requiring an unapplied remote schema change) and echoed via `.select('id, status, block_reason').single()`. Tracked `ownedClaimFence` strictly on verified claim success, gated every follow-up write and pre-save re-verification through `updateOwnedScheduleRow()` asserting `.eq('status', 'in_progress').eq('block_reason', ownedFence).select('id').maybeSingle()` (`ScheduleClaimOwnershipError` if lost), cleared `block_reason` on completion and stale-claim recovery, and left entries untouched on ambiguous errors so active claims owned by other workers are never clobbered.

### Finding 5 — Distributed Rate Limiting (`features/rate-limiting/limiter.ts`)
- **Root cause:** When `PostgresRateLimitStore` was paired with `MemoryRateLimitStore` fallback (`hasServerSupabaseConfig()`), `executeFallbackOrFail()` ran `this.fallbackStore.increment(...)` before checking `policy.failClosed`. Under Supabase HTTP `402` or circuit-breaker open state, sensitive tiers (`auth`, `ai`, `checkout`, `mutation`, `standard_api`, `export`, `search`, `intelligence`) silently degraded to per-instance memory counters instead of failing closed.
- **Fix:** Refused `MemoryRateLimitStore` fallback whenever `policy.failClosed === true` and enforced fail-closed denial across production/distributed runtimes if primary store is `memory`. Preserved graceful degradation solely for `public_api` / `unlimited`. Preserved HTTP `status`/`statusCode`/`code` directly on `PostgresRateLimitStore` errors.

### Finding 6 — Cache Credential Isolation (`lib/infrastructure/cache-policy.ts`)
- **Root cause:** `requestHasCredentials()` matched `Cookie` names only against `SENSITIVE_COOKIE_PREFIX_RE`, allowing arbitrary or unrecognized cookie names (e.g. `custom_session_id`, `__Secure-sid`) on `/api/...` routes to receive `public, s-maxage=...` CDN cache headers.
- **Fix:** Updated `requestHasCredentials()` to treat **any** non-empty `Cookie` header (alongside non-empty `Authorization` and `x-api-key`) as credentialed, forcing `Cache-Control: private, no-cache, no-store, must-revalidate` and `Vary: Cookie, Authorization, x-api-key` while keeping anonymous cacheability intact.

---

## 3. Verification Results & Baseline Comparison

All checks below ran **after final code and test edits** on branch `fix/production-closeout-20261216`:

| Check | Outcome | Details |
|---|---|---|
| Targeted Vitest (9 files) | **PASSED** (`106/106` tests) | `gsr-governance` (9), `gsr-ledger-service` (12), `gold-standard-review-integrity` (15), `scheduled-publish-polling-resilience` (11), `scheduled-publish-dispatch` (16), `free-tier-resilience` (16), `supabase-egress-optimization` (14), `supabase-server-credentials` (9), `api-rbac-and-feed-resilience` (4) |
| `npm run check:type` | **PASSED** (exit `0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (exit `0`) | `0` errors (`514` pre-existing warnings) |
| `npm run test:security` | **PASSED** (exit `0`) | `39/39` migrations, auth/redirect, `75` RLS checks, `30` API security, `intel-auth`, `78` SEC-003 RPC checks passed |
| `npm run test` | **PASSED** (exit `0`) | All `35` core `npx tsx` test scripts passed (after `public-story-image-approval.test.ts` update) |
| `npm run build:scheduled-worker` | **PASSED** (exit `0`) | `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| `npm run build` | **PASSED** (exit `0`) | Next.js `15.5.31` build & `1,104` static pages |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,657 passed, 12 failed, 5 skipped (1,674 tests)** | Exact same 12 failures across the same 5 baseline files verified on `882a3510` / `07087475` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `0` new failures |

---

## 4. Remaining Risks & Operational Dependencies

1. **Remote Supabase schema migrations unapplied:** `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (creating `newsroom.story_production_runs`) and `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` (creating `newsroom.gsr_*`) are not yet applied remotely; Supabase publication paths remain fail-closed (`503 RELEASE_BLOCKER_GSR_SCHEMA_MISSING`) until explicitly applied and verified.
2. **Schedule claim token storage trade-off:** Using `editorial_schedule.block_reason` (`__claim:<uuid>`) avoids an unapplied DDL dependency before remote deployment, assuming manual operators do not rely on preserving `block_reason` on `ready`/`validated` entries while actively in-flight; a dedicated `claim_token UUID` column should follow once remote migration sequencing resumes.
3. **Isolate-local breaker & rate-limit unavailability:** `DbCircuitBreaker` coordinates per serverless isolate (not cluster-wide); under HTTP `402` from Supabase without Redis (`UPSTASH_REDIS_*`) configured, all sensitive `failClosed` rate-limit tiers intentionally return `allowed: false` (denying auth/mutations/checkout/AI cleanly) until `402` clears or Redis is provisioned.
4. **Pending external owner actions:** Retiring the off-repo Render `publish_at` poller (`74.220.49.18`), clearing Supabase `402 exceed_egress_quota`, independent human PR #194 review/merge/deploy, Cloudflare cache ruleset fix (`cloudflare-cache-rules-draft.test.ts`), and verifying with `DRY_RUN=true` before any release toggle.

---

## 5. Independent-Review Response Summary

All six findings raised against commit `07087475` were remediated in commit `65fd0017` on `fix/production-closeout-20261216`.

---

## 6. Second-Pass Remediation (`REQUEST CHANGES` on Commit `5497a265`)

### Changed / Added Files (Second Pass)

| File | Finding | Scope |
|---|---|---|
| `supabase/migrations/20261218090000_gsr_ledger_hardening_and_scheduler_publish.sql` | 1, 2, 3, 4 | Adds server-only append-only `newsroom.gsr_phase6_machine_evidence` with DB trigger binding to `newsroom.story_production_runs(id, version, stage, created_at)` and `public.stories(id, version)`; adds `uq_gsr_one_terminal_event_per_assignment`, `FOR UPDATE` locking + COI CHECK constraints, `AFTER INSERT` atomic assignment transition trigger, and `newsroom.fn_gsr_submit_review_decision()` RPC; adds append-only `newsroom.gsr_review_event_actions` ledger with RLS, self-clearance/ordinary-reviewer prohibition, and `newsroom.fn_gsr_adjudicate_review_event()` RPC; adds `public.fn_publish_scheduled_story_fenced()` `SECURITY DEFINER` RPC (`service_role` only) |
| `lib/editorial/gsr-governance.ts` | 1, 2 | Updates Phase 6 ruleset to `phase6-density-v2` (`executionSource = 'server_machine_execution'`), removes misleading signature wording (documents `outputDigest` strictly as unkeyed SHA-256 integrity checksum, not proof of origin), derives objective thresholds strictly from `publication-gate.ts` (Gates 5, 6, 7, 7b, 12, 16) + `lib/story/narrative-metrics.ts` (no invented thresholds for `standard`/`briefing`), enforces `productionRun` metadata + `expectedStoryVersion` + full metric/threshold recomputation inside `verifyPhase6MachineEvidence()`, and adds `ReviewEventAction` history ingestion in `evaluateAuthenticatedGsrQuorum()` |
| `services/editorial/gsr-ledger.service.ts` | 1, 2, 3 | Removes caller-supplied `options.evidence` in `recordPhase6MachineEvidence()` and caller `phase6MachineEvidence` override in `evaluateStoryQuorum()`; requires live `story_production_runs` row + `public.stories.version` verification in both `InMemoryGsrLedgerRepository` and `SupabaseGsrLedgerRepository`; switches `submitReviewDecision()` to atomic `submitAssignmentEvent()` (`newsroom.fn_gsr_submit_review_decision`); adds `adjudicateReviewEvent()` and `listEventActionsForStory()` (`newsroom.gsr_review_event_actions` / `fn_gsr_adjudicate_review_event`) |
| `app/api/editorial/gsr/handlers.ts` & `app/api/editorial/gsr/events/adjudicate/route.ts` | 2 | Adds authenticated HTTP endpoint `POST /api/editorial/gsr/events/adjudicate` validating editorial managing authority (`managing_editor`/`owner`), blocking self-clearance, and recording append-only adjudication actions |
| `services/editorial/schedule.ts` | 4 | Replaces the TOCTOU pre-publish ownership update + `repo.saveStory()` + schedule finalization sequence with a single atomic `db.rpc('fn_publish_scheduled_story_fenced', ...)` call verifying the active `__claim:<uuid>` fence, updating `public.stories`, and finalizing `public.editorial_schedule` in one PostgreSQL transaction; stops relying on the process-local publication token as a substitute for DB claim fencing; maps `version` in `rowToStory` |
| `services/repositories/supabase/story.ts` & `lib/editorial/canonical-publication.ts` & `supabase/schema.ts` | 1, 4 | Maps `version` in `SupabaseStoryRepository.rowToStory`, preserves projected `goldStandardAudit` / `contentFingerprint` on `decision.updatedStory` in `evaluatePublicationContractAsync`, and types `fn_publish_scheduled_story_fenced` on `Database['public']['Functions']` |
| `tests/security/database-enforcement.test.ts` & `tests/security/migration-reconciliation.test.ts` | 1, 2, 3, 4 | Adds real isolated `embedded-postgres` verification covering Phase 6 triggers/RLS, full COI adjudication + replacement resolution + ordinary-reviewer/self-clearance rejection + action immutability, two-connection concurrent `fn_gsr_submit_review_decision` + direct PostgREST `INSERT` concurrency/blocking + idempotent retry, `fn_publish_scheduled_story_fenced` stale-worker rejection + atomic publication + `audit.story_versions` archiving, and dual-path Prod/Staging reconciliation across all 3 forward migrations |
| `tests/editorial/gsr-governance.test.ts`, `tests/editorial/gsr-ledger-service.test.ts`, `tests/scheduled-publish-polling-resilience.test.ts` | 1, 2, 3, 4 | Adds adversarial tests for forged Phase 6 metrics, forged `passed: true`, fabricated `jobRunId`, run/story version drift, COI lifecycle + HTTP endpoint, concurrent duplicate submissions, and deterministic Worker A pause -> Worker B reclaim -> Worker A resume failing atomic RPC publication |

### Second-Pass Verification Results (After Final Code & Test Edits)

| Check | Outcome | Details |
|---|---|---|
| `npm run check:type` | **PASSED** (exit `0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (exit `0`) | `0` errors across ESLint targets |
| `npm run test:security` | **PASSED** (exit `0`) | `40/40` migrations verified + auth/redirect + `75` RLS checks + `30` API security + `intel-auth` + `78` SEC-003 RPC checks passed |
| `npm run test:migration` | **PASSED** (exit `0`) | `40/40` migrations + `Direct Database Tests Completed: 135 passed, 0 failed` (`embedded-postgres`) |
| `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED** (exit `0`) | `6 passed, 0 failed` across Path A (Prod) and Path B (Staging) with all 3 forward migrations |
| `npm run test` | **PASSED** (exit `0`) | Complete core `npx tsx` test chain passed |
| `npm run build:scheduled-worker` | **PASSED** (exit `0`) | Scheduled worker bundle built cleanly |
| `npm run build` | **PASSED** (exit `0`) | Production Next.js `15.5.31` build succeeded |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,661 passed, 12 failed, 5 skipped (1,678 tests)** | Exact same 12 baseline failures across the same 5 baseline files as `5497a265` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `+4` new passing tests, `0` new failures |

### Unresolved Limitations & External Blockers

1. **Pending remote migrations (3 forward migrations):** `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql`, `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql`, and `20261218090000_gsr_ledger_hardening_and_scheduler_publish.sql` have been verified against isolated PostgreSQL clusters (`embedded-postgres`) and static DDL gates, but have **not** been applied to staging or production Supabase.
2. **Schedule claim storage compatibility:** `editorial_schedule.block_reason` continues to hold `__claim:<uuid>` so zero unapplied columns are assumed on `editorial_schedule` prior to remote migration rollout, while `public.fn_publish_scheduled_story_fenced` enforces atomic claim-token validation alongside story publication and schedule finalization.
3. **External operational items unchanged:** `DRY_RUN=true` remains enforced; Supabase Free plan HTTP `402 exceed_egress_quota`, off-repo Render poller retirement, Cloudflare cache rule remediation, and independent human PR #194 approval remain external owner actions.

---

## 7. Third-Pass Remediation (`REQUEST CHANGES` on Commit `60a2159d`)

### Changed / Added Files (Third Pass)

| File | Finding | Scope |
|---|---|---|
| `supabase/migrations/20261218140000_third_pass_publication_fencing_and_gsr_history.sql` | 1, 2, 4, 5 | Adds `publish_claim_token` & `publish_claim_expires_at` lease columns on `newsroom.story_production_runs`, `newsroom.fn_autopilot_claim_publish_run()`, and single-transaction `newsroom.fn_autopilot_publish_story_fenced()` (`service_role` only); updates `fn_autopilot_transition_run` to clear claim leases on non-`publishing` transitions and honor `expected_publish_claim_token`; updates `public.fn_publish_scheduled_story_fenced()` to require `p_expected_story_version` and reject `story_version_mismatch` / `content_fingerprint_mismatch` / `audit_fingerprint_mismatch` before any mutation; updates `newsroom.fn_gsr_adjudicate_review_event()` idempotency check to validate all 5 payload fields (`target_event_id`, `actor_user_id`, `action_kind`, `reason`, `replacement_event_id`); adds immutable `discipline_or_perspective` snapshot column on `newsroom.gsr_review_events` populated in `fn_gsr_bind_review_event()` and `fn_gsr_submit_review_decision()` |
| `services/editorial/topic-autopilot.ts` & `app/api/v2/newsroom/autopilot/handlers.ts` | 1, 3 | Replaces unleased `publishing` resumption with DB/store-enforced lease acquisition (`claimPublishRun`) and atomic PostgreSQL publication (`publishFencedStory` -> `fn_autopilot_publish_story_fenced`), rejecting concurrent active claims and stale workers (`ConcurrentAutopilotTransitionError`); aligns `sourcesCount`/`claimsCount` with canonical slice counts (`canonicalSources.length`/`canonicalClaims.length`) and invokes real server-side Phase 6 producer after `awaiting_human_approval` (keeping `productionRunVersion` bound cleanly without invalidating `run.version`); injects optional `getGsrRepo` dependency on autopilot API handler |
| `services/editorial/schedule.ts` & `supabase/schema.ts` | 2 | Passes `p_expected_story_version` and approved `p_content_fingerprint` into `public.fn_publish_scheduled_story_fenced`, types the updated RPC signature/returns in `supabase/schema.ts`, and fails closed when PostgreSQL rejects `story_version_mismatch` or fingerprint drift |
| `lib/editorial/publication-token.ts`, `lib/editorial/canonical-publication.ts`, `services/interfaces/story.ts`, `services/repositories/supabase/story.ts`, `services/repositories/memory/story.ts` | 1 | Binds `expectedVersion` and `expectedContentFingerprint` to single-use publication capability tokens (`issuePublicationToken` / `consumePublicationTokenWithContext`); enforces version-fenced conditional `UPDATE` (`ConcurrentStoryModificationError` 409) in `SupabaseStoryRepository.saveStory` instead of blind `.upsert()` for existing versioned stories |
| `lib/editorial/gsr-governance.ts`, `services/editorial/gsr-ledger.service.ts`, `app/api/editorial/gsr/handlers.ts`, `app/api/editorial/gsr/phase6/route.ts` | 3, 4, 5 | Adds `disciplineOrPerspective` to `AppendOnlyReviewEvent`, snapshots it from verified reviewer profiles at submission time across memory & Supabase repositories, and reads only the event snapshot in `evaluateAuthenticatedGsrQuorum()`; enforces all-5-field idempotency conflict verification in `InMemoryGsrLedgerRepository.adjudicateReviewEvent()`; exposes server-side `POST /api/editorial/gsr/phase6` (`handleGsrPhase6Post` with `.strict()` `{ storyId, jobRunId }`) |
| `tests/security/database-enforcement.test.ts` | 1, 2, 4, 5 | Updates scheduler RPC assertions for `p_expected_story_version` and adds real PostgreSQL multi-connection tests for scheduler `story_version_mismatch` race, autopilot claim/publish RPC RBAC & stale-worker lease takeover, 5-field adjudication idempotency conflict (`23505`), and immutable `gsr_review_events.discipline_or_perspective` snapshot after profile edit |
| `tests/topic-autopilot.test.ts`, `tests/scheduled-publish-polling-resilience.test.ts`, `tests/editorial/gsr-governance.test.ts`, `tests/editorial/gsr-ledger-service.test.ts` | 1, 2, 3, 4, 5 | Updates Crash Window A/B lease handling and Phase 1 snapshot fixtures; adds regression tests for autopilot paused-worker stale takeover, end-to-end `runTopicAutopilot` -> Phase 6 -> authenticated GSR approvals -> verification -> publish, scheduler `story_version_mismatch` + `ConcurrentStoryModificationError`, 5-field adjudication idempotency, `POST /api/editorial/gsr/phase6` forged-field rejection, and immutable reviewer perspective history |

### Third-Pass Verification Results (After Final Code & Test Edits)

| Check | Outcome | Details |
|---|---|---|
| `npm run check:type` | **PASSED** (exit `0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (exit `0`) | `0` errors (`514` pre-existing warnings) |
| Targeted Vitest (4 suites) | **PASSED** (`56/56` tests) | `topic-autopilot` (17), `gsr-governance` (12), `gsr-ledger-service` (14), `scheduled-publish-polling-resilience` (13) |
| `npm run test:security` | **PASSED** (exit `0`) | `41/41` migrations verified + auth/redirect + `75` RLS checks + `30` API security + `intel-auth` + `78` SEC-003/004 checks passed |
| `npm run test:migration` | **PASSED** (exit `0`) | `41/41` migrations + `Direct Database Tests Completed: 146 passed, 0 failed` (`embedded-postgres`) |
| `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED** (exit `0`) | `6 passed, 0 failed` across Path A (Prod) and Path B (Staging) with all 4 forward migrations |
| `npm run test` | **PASSED** (exit `0`) | Complete core `npx tsx` test chain passed |
| `npm run build:scheduled-worker` | **PASSED** (exit `0`) | `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| `npm run build` | **PASSED** (exit `0`) | Production Next.js `15.5.31` build & `1,106` routes succeeded |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,666 passed, 12 failed, 5 skipped (1,683 tests)** | Exact same 12 baseline failures across the same 5 baseline files as `60a2159d` / `5497a265` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `+5` new passing tests (`1,661 -> 1,666`), `0` new failures |

### Remaining Unresolved Operational Items (Unchanged)

1. **Remote forward migrations (4 pending files):** `20261216161710`, `20261216161804`, `20261218090000`, and `20261218140000` are verified in isolated PostgreSQL clusters (`embedded-postgres`) and static migration gates, but remain unapplied on remote staging and production Supabase until explicit human release execution.
2. **External blockers unchanged:** `DRY_RUN=true` remains active; Supabase Free plan HTTP `402 exceed_egress_quota`, off-repo Render poller retirement, Cloudflare cache rule remediation, and independent human PR #194 approval remain external owner actions.

---

## 8. Fourth-Pass Remediation (`REQUEST CHANGES` on Commit `3937fba5`)

### Changed / Added Files (Fourth Pass)

| File | Finding | Scope |
|---|---|---|
| `services/editorial/topic-autopilot.ts` | 1 | Enforces `SupabaseTopicAutopilotStore` + `publishFencedStory()` when `NODE_ENV === 'production'` inside `createTopicAutopilotStore()`, `runTopicAutopilot()`, and `approveAndPublishAutopilotRun()` (including an explicit fail-closed guard on the non-SQL fallback branch), rejecting `'memory'` / `'file'` / non-atomic stores with `AutopilotPersistenceError` while retaining memory/file stores for local tests only |
| `supabase/migrations/20261218180000_fourth_pass_checklist_phase6_chronology.sql` | 2, 3 | Adds immutable `newsroom.fn_gsr_validate_criteria_responses()` enforcing all canonical 7-phase criteria IDs (`1.1`–`7.10`), unknown/duplicate rejection, mandatory notes on `passed = false`, no failed items on `'pass'`, and calls it in both `newsroom.fn_gsr_bind_review_event()` (direct PostgREST `INSERT`s) and `newsroom.fn_gsr_submit_review_decision()` (RPC) before assignment completion; restricts normal `server_machine_execution` Phase 6 evidence insertion inside `newsroom.fn_gsr_phase6_bind_and_validate()` strictly to pre-publication `awaiting_human_approval`; adds audited `newsroom.fn_gsr_backfill_phase6_machine_evidence()` (`service_role` only, `execution_source = 'historical_backfill'`, non-empty `backfill_reason`, refuses to overwrite/duplicate existing evidence) |
| `lib/editorial/gsr-governance.ts` & `services/editorial/gsr-ledger.service.ts` | 3 | Restricts `VALID_PHASE6_RUN_STAGES` in TypeScript strictly to `new Set(['awaiting_human_approval'])` matching the database trigger, adds `backfillReason` / `backfillActorUserId` / `'historical_backfill'` typing on `Phase6MachineEvidenceRecord`, and implements audited `GsrLedgerService.backfillPhase6MachineEvidence()` across `InMemoryGsrLedgerRepository` and `SupabaseGsrLedgerRepository` |
| `tests/topic-autopilot.test.ts` | 1 | Adds production-mode tests proving `createTopicAutopilotStore()`, `runTopicAutopilot()`, and `approveAndPublishAutopilotRun()` reject `memory`, `file`, and partial stores without `publishFencedStory()` when `NODE_ENV === 'production'` and leave the story unpublished |
| `tests/editorial/gsr-ledger-service.test.ts`, `tests/editorial/gsr-governance.test.ts`, `tests/scheduled-publish-polling-resilience.test.ts` | 3 | Aligns test fixtures to `awaiting_human_approval` and adds tests proving editors cannot record ordinary Phase 6 evidence in `draft_compiled`, `gate_evaluated`, `publishing`, `published`, `blocked`, or `failed` stages (`422`), while audited `backfillPhase6MachineEvidence()` records `historical_backfill` without overwriting existing evidence (`409`) |
| `tests/security/database-enforcement.test.ts` | 2, 3 | Updates Phase 1 `'pass'` fixtures to complete 8-criterion checklists and adds real PostgreSQL tests for both `fn_gsr_submit_review_decision()` and direct PostgREST `INSERT INTO newsroom.gsr_review_events` (incomplete, unknown, duplicate, unnoted negative, failed-on-pass, COI-pass rejections leaving assignment `'assigned'`), plus `trg_gsr_phase6_bind_and_validate` rejection across all non-`awaiting_human_approval` stages and `fn_gsr_backfill_phase6_machine_evidence()` RBAC & non-overwrite enforcement |

### Fourth-Pass Verification Results (After Final Code & Test Edits)

| Check | Result | Details |
|---|---|---|
| `npm run check:type` | **PASSED** (`exit 0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (`exit 0`) | `0` errors (`514` pre-existing warnings) |
| Targeted Vitest (4 suites) | **PASSED** (`58/58`) | `topic-autopilot` (`18`), `gsr-governance` (`12`), `gsr-ledger-service` (`15`), `scheduled-publish-polling-resilience` (`13`) |
| `npm run test:security` | **PASSED** (`exit 0`) | `42/42` migrations verified, auth/redirect, `75` RLS checks, `api-security`, `intel-auth`, `78` SEC-003/004 checks |
| `npm run test:migration` | **PASSED** (`exit 0`) | `42/42` static migrations + `Direct Database Tests Completed: 168 passed, 0 failed` (`embedded-postgres`) |
| `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED** (`exit 0`) | `6 passed, 0 failed` across Path A (Prod) and Path B (Staging) with all 5 forward migrations |
| `npm run test` | **PASSED** (`exit 0`) | Complete core `npx tsx` test chain |
| `npm run build:scheduled-worker` | **PASSED** (`exit 0`) | Built `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| `npm run build` | **PASSED** (`exit 0`) | Production Next.js `15.5.31` build & `1,106` static routes succeeded |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,668 passed, 12 failed, 5 skipped (1,685 tests)** | Exact same 12 baseline failures across the same 5 baseline files as `3937fba5` / `60a2159d` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `+2` new passing tests (`1,666 -> 1,668`), `0` new failures |

### Remaining Unresolved Operational Limitations

1. **Pending remote migrations (5 forward migrations at Fourth Pass; superseded by 6 forward migrations in Fifth Pass below):** `20261216161710`, `20261216161804`, `20261218090000`, `20261218140000`, and `20261218180000` are verified in isolated PostgreSQL clusters (`embedded-postgres`) and static migration gates, but remain unapplied on staging and production Supabase until explicit human release execution.
2. **External blockers unchanged:** `DRY_RUN=true` remains active; Supabase Free plan HTTP `402 exceed_egress_quota`, off-repo Render poller retirement, Cloudflare cache rule remediation, and independent human PR #194 approval remain external owner actions.

---

## 9. Fifth-Pass Remediation — Phase 6 Evidence Lifecycle Correctness

**Defect closed:** `VALID_PHASE6_RUN_STAGES` previously contained only `awaiting_human_approval` and was shared by both Phase 6 evidence **creation** and `verifyPhase6MachineEvidence()`. Once a story advanced from `awaiting_human_approval` -> `publishing` -> `published` (which increments `productionRun.version` and triggers `bump_story_version()` on `public.stories`), post-publication verification via `GsrLedgerService.verifyStoryForPublication()` (`GET /api/editorial/gsr`) falsely invalidated legitimately recorded pre-publication Phase 6 evidence.

### Changes Implemented in Fifth Pass

| Component / File | What Changed |
|---|---|
| `supabase/migrations/20261218210000_fifth_pass_phase6_lifecycle_provenance.sql` | Adds `public.stories.content_revision` + `bump_story_content_revision()` trigger (`trg_stories_content_revision_bump`) that increments strictly when editorial content fields (`slug`, `title`, `headline`, `summary`, `hero_image`, `hero_image_alt`, `hero_image_is_decorative`, `author`, `category`, `tags`, `blocks`, `sources`, `claims`, `timeline`, `faq`, `charts`) change while staying unchanged on publication status/metadata updates; adds immutable `run_stage_at_execution` and `story_content_revision` plus `gsr_phase6_machine_evidence_stage_source_check` (`execution_source <> 'server_machine_execution' OR run_stage_at_execution = 'awaiting_human_approval'`) on `newsroom.gsr_phase6_machine_evidence`; updates `newsroom.fn_gsr_phase6_bind_and_validate()` to take `FOR SHARE` locks on `newsroom.story_production_runs` and `public.stories` (serializing cleanly with `FOR UPDATE` publication claims), enforce `awaiting_human_approval` and matching `story_content_revision` on `server_machine_execution`, and reject tampered `run_stage_at_execution`; updates `newsroom.fn_gsr_backfill_phase6_machine_evidence()` to stamp `run_stage_at_execution` and `story_content_revision` on `historical_backfill`. |
| `lib/editorial/gsr-governance.ts` | Splits policy into `PHASE6_EVIDENCE_CREATION_STAGES` (`awaiting_human_approval` only) vs `PHASE6_EVIDENCE_VERIFICATION_RUN_STAGES` (`awaiting_human_approval`, `blocked`, `publishing`, `published`); adds `runStageAtExecution` and `storyContentRevision` to `Phase6MachineEvidenceRecord` and SHA-256 `computePhase6OutputDigest()`; updates `verifyPhase6MachineEvidence()` to enforce `executionSource === 'server_machine_execution'`, `runStageAtExecution === 'awaiting_human_approval'`, monotonic non-regression (`productionRun.version >= productionRunVersion` and `storyVersion >= evidence.storyVersion`), exact `storyContentRevision` equality (when provided on both story and evidence), exact `contentFingerprint` equality, ruleset/metric/threshold consistency, and output digest integrity. |
| `services/editorial/gsr-ledger.service.ts` & `services/editorial/topic-autopilot.ts` | Persists and queries `run_stage_at_execution` and `story_content_revision` across `InMemoryGsrLedgerRepository`, `SupabaseGsrLedgerRepository`, and `TopicAutopilotService`; validates `execution_source = 'server_machine_execution'` + `story_content_revision` during `verifyStoryForPublication()`. |
| `types/canonical.ts`, `supabase/schema.ts`, `services/repositories/supabase/story.ts`, `services/repositories/memory/story.ts` | Exposes optional `Story.contentRevision` (`content_revision` in `STORY_DETAIL_COLUMNS` / `rowToStory` / `rowFromStory`) and bumps `contentRevision` in `MemoryStoryService.saveStory()` strictly when `computeStoryContentFingerprint()` changes. |
| `tests/editorial/gsr-governance.test.ts`, `tests/editorial/gsr-ledger-service.test.ts`, `tests/security/database-enforcement.test.ts` | Adds Fifth-Pass regression tests covering Tests A–F: normal creation in `awaiting_human_approval`, verification across `publishing` and `published` (including `GET /api/editorial/gsr` handler), material editorial content edit invalidation (`content_revision` bump + fingerprint mismatch), prohibited creation stages & tampered `run_stage_at_execution`, `historical_backfill` isolation & non-overwrite, and two-connection PostgreSQL lock serialization between Phase 6 evidence insertion (`FOR SHARE`) and publish claim (`FOR UPDATE`). |

### Fifth-Pass Verification Results (After Final Code & Test Edits)

| Check | Result | Details |
|---|---|---|
| `npm run check:type` | **PASSED** (`exit 0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (`exit 0`) | `0` ESLint errors |
| Targeted Vitest (4 suites) | **PASSED** (`60/60`) | `topic-autopilot` (`18`), `gsr-governance` (`13`), `gsr-ledger-service` (`16`), `scheduled-publish-polling-resilience` (`13`) |
| `npm run test:security` | **PASSED** (`exit 0`) | `43/43` static migrations, auth/redirect, RLS, `api-security`, `intel-auth`, `78` SEC-003/004 checks |
| `npm run test:migration` | **PASSED** (`exit 0`) | `43/43` static migrations + `Direct Database Tests Completed: 176 passed, 0 failed` (`embedded-postgres`) |
| `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED** (`exit 0`) | `6 passed, 0 failed` across Path A (Prod) and Path B (Staging) with all 6 forward migrations |
| `npm run test` | **PASSED** (`exit 0`) | Complete core `npx tsx` test chain |
| `npm run build:scheduled-worker` | **PASSED** (`exit 0`) | Built `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| `npm run build` | **PASSED** (`exit 0`) | Production Next.js build succeeded |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,670 passed, 12 failed, 5 skipped (1,687 tests)** | Exact same 12 baseline failures across the same 5 baseline files as `86c2450f` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `+2` new passing tests (`1,668 -> 1,670`), `0` new failures |

### Remaining Unresolved Operational Limitations

1. **Pending remote migrations (6 forward migrations):** `20261216161710`, `20261216161804`, `20261218090000`, `20261218140000`, `20261218180000`, and `20261218210000` (updated in Sixth Pass below) are verified in isolated PostgreSQL clusters (`embedded-postgres`) and static migration gates, but remain unapplied on staging and production Supabase until explicit human release execution.
2. **External blockers unchanged:** `DRY_RUN=true` remains active; Supabase Free plan HTTP `402 exceed_egress_quota`, off-repo Render poller retirement, Cloudflare cache rule remediation, and independent human PR #194 approval remain external owner actions.

---

## 10. Sixth-Pass Remediation — Legacy Provenance Safety & Backfill Digest Integrity

### Findings Addressed

1. **P1 — No fabricated execution-stage provenance on legacy rows (`20261218210000_fifth_pass_phase6_lifecycle_provenance.sql`, `lib/editorial/gsr-governance.ts`, `services/editorial/gsr-ledger.service.ts`):**
   - `20261218210000` is unapplied on staging and production; updated it so `run_stage_at_execution` (`TEXT`) and `story_content_revision` (`INTEGER CHECK (story_content_revision IS NULL OR story_content_revision >= 1)`) are **nullable with no default**, leaving all pre-existing Phase 6 evidence rows untouched with `NULL` (explicit unknown historical provenance) instead of stamping `'awaiting_human_approval'`.
   - Changed `gsr_phase6_machine_evidence_stage_source_check` to `CHECK (execution_source <> 'server_machine_execution' OR (run_stage_at_execution = 'awaiting_human_approval' AND story_content_revision IS NOT NULL AND story_content_revision >= 1)) NOT VALID` so existing `NULL`-provenance rows are preserved without violating append-only guarantees while every subsequent `INSERT`/`UPDATE` must satisfy full provenance.
   - Removed the fallback coercion `row.run_stage_at_execution ?? 'awaiting_human_approval'` and `row.story_content_revision ?? 1` in `SupabaseGsrLedgerRepository.mapPhase6EvidenceRow()`.
   - Updated `Phase6MachineEvidenceRecord` (`runStageAtExecution: string | null`, `storyContentRevision: number | null`) and `verifyPhase6MachineEvidence()` to fail closed whenever `runStageAtExecution` or `storyContentRevision` is `null` or invalid.

2. **P2 — Authoritative `historical_backfill` `outputDigest` & SQL metadata validation:**
   - Added `createHistoricalBackfillPhase6Evidence()` in `lib/editorial/gsr-governance.ts` and updated `stableDigestPayload()` so `historical_backfill` records hash `executionSource: 'historical_backfill'`, `jobRunId`, locked `productionRunVersion`, actual recorded `runStageAtExecution`, locked `storyVersion`, locked `storyContentRevision`, `contentFingerprint`, `rulesetVersion`, `executedAt`, `passed`, `recordedByUserId`, `backfillActorUserId`, `backfillReason`, `metrics`, and `thresholds`.
   - Updated both `InMemoryGsrLedgerRepository.backfillServerPhase6MachineEvidence()` and `SupabaseGsrLedgerRepository.backfillServerPhase6MachineEvidence()` to query actual run and story metadata first, compute the backfill digest from those final backfill fields, and pass expected metadata (`p_expected_run_version`, `p_expected_run_stage`, `p_expected_story_version`, `p_expected_story_content_revision`) to `newsroom.fn_gsr_backfill_phase6_machine_evidence()`.
   - Dropped the legacy 11-argument overload of `newsroom.fn_gsr_backfill_phase6_machine_evidence` and hardened the canonical 15-argument `SECURITY DEFINER` RPC (executable only by `service_role`) to lock `v_run` and `v_story` `FOR SHARE` and reject missing or mismatched expected digest metadata with SQLSTATE `23514` while preserving duplicate backfill rejection (`23505`).

### Sixth-Pass Verification Results (After Final Code & Test Edits)

| Check | Result | Details |
|---|---|---|
| `npm run check:type` | **PASSED** (`exit 0`) | Zero TypeScript errors |
| `npm run check:lint` | **PASSED** (`exit 0`) | `0` ESLint errors (pre-existing warnings only) |
| Targeted Vitest (4 suites) | **PASSED** (`62/62`) | `gsr-governance` (`14`), `gsr-ledger-service` (`17`), `topic-autopilot` (`18`), `scheduled-publish-polling-resilience` (`13`) |
| `npm run test:security` | **PASSED** (`exit 0`) | `43/43` static migrations, auth/redirect, RLS, `api-security`, `intel-auth`, `SEC-003/004` (`78 passed, 0 failed`) |
| `npm run test:migration` | **PASSED** (`exit 0`) | `43/43` static migrations + `Direct Database Tests Completed: 181 passed, 0 failed` (`embedded-postgres`) |
| `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED** (`exit 0`) | `12 passed, 0 failed` across Path A (Prod), Path B (Staging), and legacy pre-chronology Phase 6 migration preserving `NULL` provenance & append-only integrity |
| `npm run test` | **PASSED** (`exit 0`) | Complete core `npx tsx` test chain |
| `npm run build:scheduled-worker` | **PASSED** (`exit 0`) | Built `workers/scheduled-publish/dist/index.js` (`23.0kb`) |
| `npm run build` | **PASSED** (`exit 0`) | Production Next.js build succeeded |
| `npm run test:vitest` | **160 passed, 5 failed, 1 skipped (166 files); 1,672 passed, 12 failed, 5 skipped (1,689 tests)** | Exact same 12 baseline failures across the same 5 baseline files as `65569205` (`cloudflare-cache-rules-draft` [1], `editorial-remediation-quality` [2], `phase2b1-reconciliation` [4], `story-image-context-gate` [3], `image-contract-regression` [2]); `+2` new passing tests (`1,670 -> 1,672`), `0` new failures |

### Remaining Unresolved Operational Limitations

1. **Pending remote migrations (6 forward migrations):** `20261216161710`, `20261216161804`, `20261218090000`, `20261218140000`, `20261218180000`, and `20261218210000` remain verified only in isolated PostgreSQL clusters (`embedded-postgres`) and are not applied to staging or production Supabase.
2. **External blockers unchanged:** `DRY_RUN=true` remains active; Supabase Free plan HTTP `402 exceed_egress_quota`, off-repo Render poller retirement, Cloudflare cache rule remediation, and independent human PR #194 approval remain external owner actions.
