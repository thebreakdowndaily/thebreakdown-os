# The Breakdown OS — Release-Gate Handoff Execution Report

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216`  
**PR:** `#194` (`https://github.com/thebreakdowndaily/thebreakdown-os/pull/194`)  
**Verdict:** `CONDITIONALLY READY FOR MERGE TO main — PRODUCTION LAUNCH HELD ON EXTERNAL OWNER APPROVALS & SUPABASE FREE-PLAN QUOTA RESET`

---

## 1. Updated Release-Gate Blocker Matrix

| Blocker / Workstream | Status Before Handoff | Action Taken in This Session | Current Status | Owner / Next Gate |
|---|---|---|---|---|
| **Handoff Fast-Forward Sync** | `origin/handoff/antigravity-release-gates-20261217` (`a57701f2`) unmerged | Fast-forward merged onto `fix/production-closeout-20261216` | **RESOLVED** | — |
| **Task A: Vercel Preview `401 UNAUTHORIZED_INVALID_API_KEY`** | Middleware `/rest/v1/rpc/increment_rate_limit` failing with 401 on Preview despite valid `STAGING_SUPABASE_SERVICE_ROLE_KEY` | Fixed `supabase/client.ts` (`resolveServerSupabaseConfig()`, `hasServerSupabaseConfig()`) + 7 server callers (`limiter.ts`, `gsr-ledger`, `topic-autopilot`, `notifications`, `radar`, `api-keys`) to prefer `STAGING_SUPABASE_URL` / `STAGING_SUPABASE_SERVICE_ROLE_KEY` in `VERCEL_ENV === 'preview'` & reject JWT `ref` mismatch fail-closed without logging secrets; added 9 Vitest regression tests | **CODE FIXED — PENDING PREVIEW CI RE-VERIFY** (+ owner verify/sync `SUPABASE_SERVICE_ROLE_KEY` on Preview target) | Push & re-verify Preview Edge logs; owner optionally updates Preview `SUPABASE_SERVICE_ROLE_KEY` |
| **Task B: Render `publish_at` Poller (`74.220.49.18`)** | Poll loops spamming staging `lvfovvidtowadmnggzzf` | Re-queried `lvfovvidtowadmnggzzf` API logs: 64 `402` hits observed through `2026-12-17T09:57:55.928Z`; 0 hits observed between `09:58Z` and `14:47Z` | **NO HITS AFTER 09:57:55Z — OWNER CONFIRMATION REQUIRED** | Owner confirm Render cron/worker is permanently paused/deleted |
| **Task C: Cloudflare Public-Read Edge Caching** | Free-plan zone `thebreakdown.in` had no `http_request_cache_settings` rules | Audited full `app/` route tree (`middleware.ts`, `cache-policy.ts`, `revalidate = 3600`); authored 3-rule Free-plan draft (`<= 4,096` chars/rule, bypass-before-allowlist, `respect_origin` TTLs), purge/rollback runbook, and automated 5-test wirefilter verifier (`tests/cloudflare-cache-rules-draft.test.ts`). **Zero live Cloudflare changes applied.** | **DRAFT & VALIDATION COMPLETE — HELD ON APPROVAL** | Owner approval + Cloudflare Ruleset deploy |
| **Task D: Validation & Review Threads** | Stale code checks; PR #194 review-thread verification needed | Verified via GitHub GraphQL that all 3 inline review threads are `isResolved: true`; ran full local validation suite (`check:type`, `check:lint`, `test:security`, `test:migration`, `migration-reconciliation`, `test`, `test:vitest`, `build`, Desktop+Mobile Playwright) | **LOCAL VERIFICATION COMPLETE** | Push branch, monitor CI + Preview, independent human PR approval |
| **Supabase Free-Plan Quota (`402 exceed_egress_quota`)** | Prod `mskyhaunnlwtwvsqcmav` & Staging `lvfovvidtowadmnggzzf` returning 402 | Both projects remain `ACTIVE_HEALTHY` on Free plan; `thebreakdown.in/api/health` returns `503` (readiness), `liveness` returns `200`; old prod commit `9a2e36ac` still hitting `select=*` every 60s (`15:39:59Z`) | **EXTERNAL QUOTA RESTRICTION ACTIVE** | Wait for billing-cycle reset **and** deploy PR #194 (`select` projection + 1h ISR) |
| **Pending Forward DB Migrations (`20261216161710`, `20261216161804`)** | Validated locally in isolated PostgreSQL (`6/6` dual-path checks) | Re-verified in this run (`39/39` static, `117/117` DB security, `6/6` reconciliation) | **READY TO APPLY ONCE 402 CLEARS & AUTHORIZED** | Owner SQL/migration authorization after 402 clears |

---

## 2. Deliverable 2 — Vercel Preview Env Inventory, `401` Root Cause & Fix

### Observed Vercel Preview Env Variable Names & Targets (No Secret Values Exposed)
- **Preview & Development:** `STAGING_DATABASE_URL`
- **Preview:** `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- **Production:** `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_SECRET`, `DATA_PROVIDER`, `GEMINI_API_KEY`, `AI_PROVIDER`, `CRON_SECRET`, `RADAR_ALERT_DRY_RUN`, `RADAR_ALERT_NOTIFICATIONS_ENABLED`

### Root Cause Proof (`lvfovvidtowadmnggzzf` `edge_logs`)
1. `lib/health/checker.ts` called `https://lvfovvidtowadmnggzzf.supabase.co/rest/v1/` with `STAGING_SUPABASE_SERVICE_ROLE_KEY` (`2026-12-17T14:47:15.852Z`) and received HTTP **`402`** — proving `STAGING_SUPABASE_SERVICE_ROLE_KEY` passed Kong authentication for `lvfovvidtowadmnggzzf`.
2. Four Vercel Edge Function middleware requests (`14:38:26Z` – `14:47:29Z`) called `POST /rest/v1/rpc/increment_rate_limit` via `middleware.ts` -> `DistributedRateLimiter` -> `PostgresRateLimitStore` -> `supabase/client.ts:getServiceClient()` using Preview's mismatched `SUPABASE_SERVICE_ROLE_KEY` against `NEXT_PUBLIC_SUPABASE_URL` (`lvfovvidtowadmnggzzf`), triggering HTTP **`401 UNAUTHORIZED_INVALID_API_KEY`**.

### Code Fix Implemented
- **`supabase/client.ts`:** Added Edge-safe `resolveServerSupabaseConfig()`, `hasServerSupabaseConfig()`, `extractSupabaseProjectRef()`, and `decodeJwtProjectRef()` (`atob`, no Node `Buffer` dependency).
  - In `VERCEL_ENV === 'preview' || APP_ENV === 'staging' || TARGET_ENV === 'staging'`, prefers `STAGING_SUPABASE_URL` + `STAGING_SUPABASE_SERVICE_ROLE_KEY`, blocks production `mskyhaunnlwtwvsqcmav` hosts/JWT refs, and rejects any JWT whose `ref` mismatches the resolved URL project ref without leaking tokens.
  - In `VERCEL_ENV === 'production' || APP_ENV === 'production'`, strictly ignores `STAGING_*` variables and blocks staging `lvfovvidtowadmnggzzf` hosts/JWT refs.
- **Updated Callers:** `features/rate-limiting/limiter.ts`, `services/editorial/gsr-ledger.service.ts`, `services/editorial/topic-autopilot.ts`, `services/notifications/dispatcher.ts`, `services/notifications/durable-store.ts`, `services/radar/persistence/supabase.ts`, `features/auth/api-keys/service.ts`.
- **Regression Suite:** `tests/supabase-server-credentials.test.ts` (**9/9 tests passed**).
- **Owner Housekeeping Note:** Because Preview `SUPABASE_SERVICE_ROLE_KEY` was mismatched against `lvfovvidtowadmnggzzf`, direct readers (`app/api/v1/media/**`, `services/intelligence/*`, `services/editorial/corrections-service.ts`) will benefit from syncing/updating `SUPABASE_SERVICE_ROLE_KEY` on Vercel Preview target to match `lvfovvidtowadmnggzzf` alongside `STAGING_SUPABASE_SERVICE_ROLE_KEY`.

---

## 3. Deliverable 3 — Render Poller & Live Origin Traffic Status

- **Staging (`lvfovvidtowadmnggzzf`) `api` Logs:**
  - `64` `402` hits matching `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled...`, with the last recorded timestamp at **`2026-12-17T09:57:55.928000Z`**.
  - Zero `publish_at` requests appeared between `09:58Z` and `14:47:29Z`.
  - **Disposition:** Unconfirmed whether the external Render service (`74.220.49.18`) was explicitly suspended/deleted or merely paused by Render free-tier sleep; **owner confirmation in Render dashboard is still required** to ensure it cannot resume and re-exhaust staging quota.
- **Production (`mskyhaunnlwtwvsqcmav`) `api` Logs:**
  - Live production site `https://thebreakdown.in` still serves legacy commit `9a2e36ac3e600f575126ab781226911be91e3bed` (`/api/health` -> `503`, `?type=liveness` -> `200`).
  - Prod logs show recurring `GET 402 /rest/v1/stories?select=*&status=eq.published...` every ~60s up through `2026-12-17T15:39:59.344Z`. Deploying PR #194 eliminates `select=*` on public lists and increases public ISR `revalidate` from `60s` to `3600s`.

---

## 4. Deliverable 4 — Cloudflare Cache Rules Draft (Task C)

- **Artifacts Created (NOT Activated):**
  - `docs/production-closeout/cloudflare-public-cache-rules-draft-2026-12-17.json`
  - `docs/production-closeout/cloudflare-public-cache-rules-draft-2026-12-17.md`
  - `tests/cloudflare-cache-rules-draft.test.ts` (**5/5 passed** against all routes discovered under `app/`)
- **Key Safeguards Verified:**
  - Uses 3 of 10 allowed Free-plan Cache Rules (`tbos_bypass_methods_headers_cookies_params_and_apis`, `tbos_bypass_private_editorial_and_user_pages`, `tbos_allowlist_public_editorial_reads`), each strictly `<= 4,096` characters.
  - Strict origin-respecting TTLs (`edge_ttl.mode = "respect_origin"`, `browser_ttl.mode = "respect_origin"`) + full query-string cache key so `?page=2` never collides with `?page=1` and error/auth responses (`private, no-store`, `401`, `403`, `5xx`) never cache.
  - Exact boundary matching avoids misclassifying `/editorial-constitution` as `/editorial/*` or `/api/stories` as `/api/story`.
  - Documented URL purge list & <30s rollback procedure included.

---

## 5. Deliverable 5 — PR #194 Verification Report & Thread Disposition

### Review Threads (GitHub GraphQL)
All 3 review threads on PR #194 remain **`isResolved: true`** (verified prior to commit).

### Local Verification Results (Latest Edit Head)
| Check Command | Scope | Result | Notes |
|---|---|---|---|
| `npm run check:type` | Full repo TypeScript | **PASS** (exit 0) | Zero errors |
| `npm run check:lint` | `app components providers styles hooks types features` | **PASS** (exit 0) | 0 errors, 511 pre-existing warnings |
| `npm run test:security` | Migration gate + auth, redirect, RLS, API, intel-auth, SEC-003 RPC | **PASS** (exit 0) | 39/39 migrations, 75/75 RLS, 78/78 RPC |
| `npm run test:migration` | Static audit + isolated PostgreSQL 17 cluster tests | **PASS** (exit 0) | 39/39 migrations, 117/117 DB enforcement tests |
| `npx tsx tests/security/migration-reconciliation.test.ts` | Dual-path Prod/Staging reconciliation | **PASS** (exit 0) | 6/6 assertions passed |
| `npx vitest run tests/supabase-server-credentials.test.ts` | New Preview/Prod credential isolation tests | **PASS** (exit 0) | 9/9 passed |
| `npx vitest run tests/cloudflare-cache-rules-draft.test.ts` | Cloudflare Free-plan ruleset wirefilter + `app/` coverage | **PASS** (exit 0) | 5/5 passed |
| `npm run test` | Chained `tsx` core functional & SEO/RSS suite | **PASS** (exit 0) | All chained suites passed |
| `npm run test:vitest` | 165 Vitest files (1,653 tests) | **160 files / 1,637 tests PASS; 4 files / 11 tests FAIL; 1 file / 5 tests SKIPPED** | Identical 4 pre-existing baseline files/11 tests (`editorial-remediation-quality.test.ts` [2], `phase2b1-reconciliation.test.ts` [4], `story-image-context-gate.test.ts` [3], `image-contract-regression.test.ts` [2]); **0 new regressions** |
| `npm run build` | Production `next build` | **PASS** (exit 0) | 1,104 static pages; Edge middleware `172 kB` |
| `npx playwright test accessibility.spec.ts homepage.spec.ts story.spec.ts --project=chromium --project="Mobile Chrome" --reporter=list` | Desktop Chrome + Mobile Chrome (Pixel 5) E2E & WCAG AA | **PASS** (26/26 in 17.4s) | Zero accessibility or critical-journey failures |

---

## 6. Deliverable 6 — Explicit Remaining Owner Approvals & Actions

Nothing below has been executed by automation and each requires explicit owner approval or action:
1. **Confirm Render Poller Retirement:** Verify in the Render dashboard that the external cron/service calling `lvfovvidtowadmnggzzf` (`74.220.49.18`, `stories?select=id,title,publish_at&status=eq.scheduled`) is permanently stopped/deleted (so it cannot wake and drain staging egress again).
2. **Sync Vercel Preview `SUPABASE_SERVICE_ROLE_KEY` (Recommended Defense-in-Depth):** In Vercel Project Settings (`bholebababhakti108-makers-projects/thebreakdown-os`), verify/update `SUPABASE_SERVICE_ROLE_KEY` on the `Preview` target to match `lvfovvidtowadmnggzzf` (matching `STAGING_SUPABASE_SERVICE_ROLE_KEY`) so even direct service-role callers outside `supabase/client.ts` cannot hit 401.
3. **Wait for Supabase Free-Plan Egress Quota Reset (or Inspect Usage Dashboard):** Confirm billing-cycle quota reset on org `pwfzmsccchpaqwwimoih` (`mskyhaunnlwtwvsqcmav` and `lvfovvidtowadmnggzzf` Free plans remain untouched).
4. **Independent Human PR Approval & Merge:** Independently review and approve PR `#194` (`fix/production-closeout-20261216 -> main`) and authorize merge to `main`.
5. **Authorize Production Deploy (`thebreakdown.in`):** Deploy merged `main` (carrying PR `#192`, `#193`, and `#194` fixes) so production stops running legacy `9a2e36ac` (`select=*` every 60s).
6. **Authorize Remote Forward DB Migrations:** After the `402` quota restriction clears, authorize applying `20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` and `20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` to Staging first, verifying telemetry, and then applying to Production.
7. **Authorize Cloudflare Cache Rules Activation:** Approve applying the 3-rule ruleset in `docs/production-closeout/cloudflare-public-cache-rules-draft-2026-12-17.json` on zone `thebreakdown.in` and verify `cf-cache-status` (`BYPASS` on `/api/health`, `/newsroom`, authenticated cookies; `HIT` on anonymous `/api/stories`, `/story/*`).
8. **Enable Supabase Leaked Password Protection (HIBP):** Enable Auth password leak protection in Supabase Dashboard for both projects if available on plan, or track alongside future Auth upgrades. *(Note: `RADAR_ALERT_DRY_RUN=true` remains enforced until all post-deploy gates pass.)*
