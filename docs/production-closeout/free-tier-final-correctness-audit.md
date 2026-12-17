# THE BREAKDOWN OS — FINAL FREE-TIER CORRECTNESS AUDIT (PR #194 CLOSEOUT)

**Date:** `2026-12-17`  
**Repository:** `thebreakdowndaily/thebreakdown-os`  
**Branch:** `fix/production-closeout-20261216`  
**Pull Request:** `https://github.com/thebreakdowndaily/thebreakdown-os/pull/194`  
**Supabase Constraint:** Free Plan Only (`pwfzmsccchpaqwwimoih`: `mskyhaunnlwtwvsqcmav` Prod, `lvfovvidtowadmnggzzf` Staging — zero upgrades, zero paid add-ons, zero billing changes)

---

## 1. Phase 1 — Recorded Review Findings Resolution

### Finding 1: Build-Time Supabase Error Classification (`safeBuildStaticParams`)
- **Code Audited:** `lib/isr/static-params.ts`, `lib/resilience/db-circuit-breaker.ts` (`classifySupabaseError`, `classifyBuildStaticParamsError`, `safeBuildStaticParams`).
- **Confirmed Behavior:**
  - Fallback `[]` (delegating to `dynamicParams = true` on-demand ISR) occurs **ONLY** in `DATA_PROVIDER=supabase` builds for explicitly classified transient upstream/network states: HTTP `402` (`exceed_egress_quota`, `quota_restricted`), HTTP `429` (`over_request_rate_limit`), HTTP `5xx` (`500`–`599`), transient PG connection/shutdown SQLSTATEs (`08*`, `53300`, `57P01`–`57P03`), and network errors (`ECONNRESET`, `ETIMEDOUT`, `fetch failed`, `TimeoutError`, `AbortError`).
  - Permanent errors **always fail closed and rethrow**: HTTP `400`/`401`/`403`/`404`, PostgREST/PG schema/query/permission codes (`42P01`, `42703`, `42501`, `PGRST*`, `22*`, `23*`, `28*`), missing Supabase configuration, and JS programming errors (`TypeError`, `ReferenceError`, `SyntaxError`, etc.).
  - Warnings log **only** route label and classified reason (`[build] Skipping generateStaticParams pre-warm for <route>: <reason>`), never credentials or request headers.
  - All dynamic SSR routes (`/story/[slug]`, `/topic/[slug]`, `/entity/[slug]`, `/fix/[slug]`, `/investigation/[slug]`, `/series/...`) use `safeBuildStaticParams`.
- **Test Proof:** `tests/build-static-params.test.ts` (`10/10` passed).

### Finding 2: Outbox Fencing Integrity Across All Three Stores
- **Code Audited:** `services/editorial/topic-autopilot.ts` (`canMutateClaimedOutboxEntry`, `InMemoryTopicAutopilotStore`, `FileTopicAutopilotStore`, `SupabaseTopicAutopilotStore`), `supabase/migrations/20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (`fn_autopilot_complete_outbox_effect`, `fn_autopilot_fail_outbox_effect`).
- **Confirmed Parity Across PostgreSQL, In-Memory, and File Stores:**
  - Supplied fencing token is rejected (`returns undefined` / SQL `NULL`, row left unmutated) whenever:
    1. `fencing?.leaseToken` is missing, null, or whitespace.
    2. Stored `entry.leaseToken` / `lease_token` is `null`/`undefined`/empty.
    3. Supplied token differs from stored token.
    4. Stored `status !== 'claimed'` (unclaimed, completed, failed, dead-lettered).
    5. `leaseExpiresAt <= now` / expired.
    6. `expectedAttempts` or `expectedGeneration` does not match (rejects stale or superseded claim generations).
- **Test Proof:** `tests/topic-autopilot.test.ts` (`15/15` passed, including legacy null-token persisted rows and multi-generation reclaim races) + `npm run test:migration` (`117/117` isolated PG assertions, verifying SQL RPC token/expiry fencing cleanly).

---

## 2. Phase 2 — Shared Cache Isolation & CDN Correctness

- **Audited All `Cache-Control` Emitters Across `app/`:**
  - **Defect Fixed in This Audit Pass:** Previously, public collection routes set `Cache-Control: public, s-maxage=3600, ...` without inspecting incoming credentials, `app/api/entities/route.ts` bypassed `!params.search` on `?type=...`, and `x-api-key`-authenticated `/api/*` paths plus `/api/v2/explorer` & `/api/graph/evidence` did not explicitly emit `Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key`.
  - **Shared Helper Fix (`lib/infrastructure/cache-policy.ts`):** Added `requestHasCredentials()` + `applyPublicApiCacheHeaders(request, response, options)`:
    - Any request carrying `Authorization`, `x-api-key`, or session/auth cookies (`sb-*`, `session`, `token`, `auth`, `next-auth`, `tb_*`) receives `Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key` — **never** `public`.
    - Anonymous unauthenticated non-search public GETs (`/api/{stories,topics,fixes,entities}`, `/api/v1/{stories,topics,fixes,entities}`, `/api/v2/{stories,stories/[slug],topics,fixes,entities}`, `/api/v2/search`) receive `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400` (`300s` on search) + `Vary: Accept-Encoding`.
  - **Middleware Enforcement (`middleware.ts`):** Enforces `PRIVATE_NO_STORE_HEADER` + `Vary` on `x-api-key`-authenticated API responses, webhook/cron boundaries, and authenticated pages (`/cms`, `/newsroom`, `/intel`, `/explorer`, `/graph`, etc.).
  - **Direct Measurement Scope Note:** Live production CDN cache-hit ratios (`cf-cache-status` on `https://thebreakdown.in`) **cannot** yet be measured on PR #194 code in production because `https://thebreakdown.in` currently serves pre-PR-#193 commit `9a2e36ac`. Header isolation and deterministic repository cache hit/invalidation behavior are verified in automated unit tests (`tests/free-tier-resilience.test.ts`, `tests/supabase-egress-optimization.test.ts`).

---

## 3. Phase 3 — Progressive 402 Recovery & Serverless Storm Prevention

Upgraded `DbCircuitBreaker` in `lib/resilience/db-circuit-breaker.ts` from a flat 60-second cooldown to monthly-quota-aware recovery with zero paid shared state:
1. **Zero Retries on HTTP `402`:** `withBoundedBackoff()` and `publishDueStories()` exit immediately on `402` without retrying.
2. **Progressive Exponential Cooldown (`1m -> 2m -> 4m -> ... -> 60m` max):** Each failed half-open `402` probe increments `quotaFailures` and doubles `activeCooldownMs` up to `maxQuotaCooldownMs = 3_600_000` (`60` minutes).
3. **Anti-Thundering-Herd Jitter (`±15%` default):** Prevents multiple Vercel serverless / Cloudflare Worker isolates from probing simultaneously.
4. **Strict Single-Probe Half-Open Recovery:** `halfOpenProbeInFlight` permits **at most 1 concurrent recovery probe** per runtime instance; competing concurrent callers fail fast with `CircuitBreakerOpenError` until the probe resolves/rejects.
5. **Verified Billing-Cycle Reset Hook:** `quotaResetAtMs` / `SUPABASE_QUOTA_RESET_AT` unlocks an immediate single probe as soon as the verified billing-cycle timestamp passes; probe success resets `failures = 0` and `quotaFailures = 0`.

---

## 4. Phase 4 — Resource & Egress Optimization Verification (Measured)

Direct measurement on canonical fixture (`REMEDIATED_SEMICONDUCTOR_STORY`) via `MemoryStoryService`:
- **Full Story JSON:** `32,010` bytes (`blocks`, `claims`, `sources`, `timeline`, `faq`, `charts` included).
- **Public Summary Projection (`STORY_SUMMARY_COLUMNS`):** `2,016` bytes — **`93.70%` payload reduction**.
- **Public Timeline Projection (`STORY_TIMELINE_COLUMNS`):** `3,954` bytes — **`87.65%` payload reduction**.
- **Added 1h ISR + On-Demand Fallback:** Added `export const dynamicParams = true; export const revalidate = 3600;` to `/entity/[slug]`, `/fix/[slug]`, and `/investigation/[slug]` alongside `/`, `/stories`, `/story/[slug]`, `/topics`, `/topic/[slug]`, `/timeline`, `/transparency/corrections`. Next.js build verified `1,104` static paths cleanly (`1h` ISR / `1y` expire).
- **Deduplication & Bounding:** `cache(resolveStory)` deduplicates `generateMetadata` + `StoryPage`; redundant `getTopicBySlug || getTopic` and `getEntityBySlug || getEntity` double calls removed; `explorer` and `graph/evidence` bounded from `1000 -> 100`.
- **External Poller Status (Honest Boundary):** External Render service (`74.220.49.18`) querying Staging `stories.publish_at` every 60s **remains active until retired in Render Dashboard** by the owner (no Render credentials exist in this workspace).

---

## 5. Phase 5 — Security Audit & Password Validation Accuracy

- **Weak-Password Validation vs. Breached-Password Detection:**
  - `lib/security/password-policy.ts` enforces length (`10–128` chars), rejects repeated-character trivial strings and email local-part reuse, and checks a static list of top common default passwords (`password123`, `12345678`, etc.).
  - Updated comment and error wording (`"Choose a stronger password that is not a common default."`) to explicitly clarify this is **weak-password validation**, **NOT** HaveIBeenPwned (HIBP) leaked-password detection. Full HIBP checking in Supabase Auth remains gated to Pro+ plans (`auth_leaked_password_protection`).
- **Intact Safeguards Verified:** Privilege boundaries (`app_metadata` + DB `user_roles`), RLS (`75/75` assertions), RPC auth (`78/78` `sec-003` assertions), direct DB triggers/outbox fencing (`117/117`), fail-closed `auth` rate limits, `fn_publish_story_fenced`, `/api/health` readiness fail-closed checks, and `DRY_RUN=true` remain untouched and passing.

---

## 6. Phase 6 — Complete Verification Matrix (`2026-12-17`)

| Check / Suite | Command | Exit | Observed Result |
|---|---|---|---|
| TypeScript | `npm run check:type` | `0` | `0` errors |
| ESLint | `npm run check:lint` | `0` | `0` errors (`514` pre-existing warnings) |
| Migration Safety & Isolated PG | `npm run test:migration` | `0` | `39/39` migrations; `117/117` isolated PG assertions passed |
| Dual-Path Reconciliation | `npx tsx tests/security/migration-reconciliation.test.ts` | `0` | `6/6` passed |
| Security Regression Suite | `npm run test:security` | `0` | `verify-migrations` `39/39`, `auth-regression` `30/30`, `auth-redirect` `9/9`, `rls` `75/75`, `api-security` `45/45`, `intel-auth` `1222/1222`, `sec-003` `78/78` |
| Targeted Closeout & Resilience Vitest | `npx vitest run tests/free-tier-resilience.test.ts tests/topic-autopilot.test.ts tests/build-static-params.test.ts tests/supabase-egress-optimization.test.ts tests/scheduled-publish-dispatch.test.ts` | `0` | `5/5` files, `64/64` tests passed (`free-tier-resilience` `13`, `topic-autopilot` `15`, `build-static-params` `10`, `supabase-egress-optimization` `10`, `scheduled-publish-dispatch` `16`) |
| Core Test Chain | `npm run test` | `0` | All `35` script suites passed |
| Full Vitest Suite | `npm run test:vitest` | `1` | `157` files passed (`1,612` tests), `4` baseline files failed (`11` tests: `image-contract-regression` `[2]`, `story-image-context-gate` `[3]`, `editorial-remediation-quality` `[2]`, live-DB `phase2b1-reconciliation` `[4]`), `1` skipped (`5` tests) — **0 new regressions** |
| Production Build | `npm run build` | `0` | `1,104` static paths built cleanly |
| Playwright WCAG AA (Desktop & Mobile) | `npx playwright test tests/e2e/accessibility.spec.ts --project=chromium --project="Mobile Chrome" --workers=1` | `0` | `10/10` passed (`chromium` `5/5`, `Mobile Chrome` `5/5`) |
| Playwright Journeys (Desktop & Mobile) | `npx playwright test tests/e2e/homepage.spec.ts tests/e2e/story.spec.ts --project=chromium --project="Mobile Chrome" --workers=1` | `0` | `16/16` passed (`chromium` `8/8`, `Mobile Chrome` `8/8`) |

---

## 7. Remaining External Blockers (Outside Repository Execution)

1. **Supabase Free Org Quota (`402 exceed_egress_quota`):** Org `pwfzmsccchpaqwwimoih` (`free`) awaits its monthly billing-cycle egress reset.
2. **External Render Staging Poller (`74.220.49.18`):** Must be decommissioned or repointed by the Render owner (`lvfovvidtowadmnggzzf` still receives `stories.publish_at` polls).
3. **Production Deployment Parity:** `https://thebreakdown.in` currently runs pre-PR-#193 commit `9a2e36ac` (`select('*')`) until PR #194 is approved & merged.
4. **Authorized Forward DDL Execution & Post-DDL Staging Verification:** Migrations `20261216161710` & `20261216161804` remain intentionally unapplied until explicit owner authorization + `402` cycle reset.
5. **Independent PR #194 Approval:** `main` branch protection enforces `REVIEW_REQUIRED` (`1` approving human review).

---

## Verdict

**`CONDITIONALLY READY — EXTERNAL BLOCKERS`**
