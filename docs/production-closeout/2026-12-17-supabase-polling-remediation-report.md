# The Breakdown OS — Root-Cause & Remediation Report: Eliminating Unnecessary Supabase Polling

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216` (`C:/newsjack-content/tbos-production-closeout`)  
**Policy Constraints Preserved:** No secrets exposed, no production data modified, no destructive migrations, no DNS/Cloudflare changes, no auto-merge or deployment, human editorial approval & publication gates preserved.

---

## 1. Root-Cause Findings (Exact Paths & Evidence)

### Finding 1 — Staging 60s `publish_at` Poller (`lvfovvidtowadmnggzzf`): External Legacy Render Worker
- **Observed Traffic (`lvfovvidtowadmnggzzf` `api` logs):**
  - `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled&publish_at=lte.<ISO>` (`User-Agent: node`) recurring every ~60s (`64` `402` hits in the sampled window, last observed hit `2026-12-17T09:57:55.928000Z`, `0` hits `09:58Z–15:50Z`), plus `/storage/v1/bucket` probes.
- **Repository Audit:**
  - Zero code, cron, or config references to `stories.publish_at` or `onrender.com` / `render.yaml` exist anywhere in `thebreakdowndaily/thebreakdown-os` (canonical schema in [supabase/schema.ts](file:///C:/newsjack-content/tbos-production-closeout/supabase/schema.ts) and [supabase/migrations/014_editorial_calendar.sql](file:///C:/newsjack-content/tbos-production-closeout/supabase/migrations/014_editorial_calendar.sql) uses `scheduled_at` and table `editorial_schedule`).
  - Scheduled publishing is owned canonically by the Cloudflare Cron Worker ([workers/scheduled-publish/index.ts](file:///C:/newsjack-content/tbos-production-closeout/workers/scheduled-publish/index.ts), `0 * * * *`, `DRY_RUN = "true"`) dispatching via [services/editorial/schedule-cf.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule-cf.ts) to [app/api/editorial/publish-due/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/editorial/publish-due/route.ts) and [services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts).
- **Render Retirement Determination:** **Confirmed — the Render worker can safely be retired permanently.** It is off-repo, redundant with the canonical Cloudflare/Next.js publisher, queries a non-existent column (`publish_at`), and bypasses `editorial_schedule` atomic claims and all 13 editorial publication gates.

### Finding 2 — Production 60s `select=*` Requests (`mskyhaunnlwtwvsqcmav`): Legacy Deployment + Missing Runtime Breaker Integration
- **Observed Traffic (`mskyhaunnlwtwvsqcmav` `api` logs):**
  - `GET /rest/v1/stories?select=*&status=eq.published&is_test_artifact=eq.false&published_at=lte.<ISO>&order=published_at.desc` (`User-Agent: node`) firing at `:59` every 60s (`15:21:59Z–15:39:59Z`), alongside `GET /rest/v1/fixes?select=*` and `GET /rest/v1/topics?select=*` (`15:30:06Z–15:30:12Z`).
- **Root Causes in Code:**
  1. **Stale Production Build (`9a2e36ac` live on `https://thebreakdown.in`):** On `9a2e36ac`, [app/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/page.tsx), [app/stories/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/stories/page.tsx), [app/story/[slug]/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/story/%5Bslug%5D/page.tsx), [app/topic/[slug]/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/topic/%5Bslug%5D/page.tsx), [app/topics/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/topics/page.tsx), and [app/entities/page.tsx](file:///C:/newsjack-content/tbos-production-closeout/app/entities/page.tsx) still used `export const revalidate = 60` paired with `select('*')` and no `withPublicCache`. Any 1-minute monitor or crawler hitting the site re-triggered full-row Supabase queries every minute.
  2. **Unwired Shared Circuit Breaker:** Although [lib/resilience/db-circuit-breaker.ts](file:///C:/newsjack-content/tbos-production-closeout/lib/resilience/db-circuit-breaker.ts) defined `supabaseDbCircuitBreaker`, none of the public Supabase repositories ([story.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/story.ts), [topic.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/topic.ts), [fix.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/fix.ts), [entity.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/entity.ts), [timeline.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/timeline.ts)) or [services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts) consulted it — so repeated requests kept hitting Supabase even after `402`.
  3. **Scheduler `402 -> 500` Retry Amplification:** [app/api/editorial/publish-due/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/editorial/publish-due/route.ts) previously converted upstream `402` errors into HTTP `500`, which caused [services/editorial/schedule-cf.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule-cf.ts) to treat `402` as retryable `5xx`. Meanwhile [services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts) treated non-`PGRST116` claim errors as `already_claimed` and issued recovery writes + kept looping over remaining due entries after a `402`.
  4. **Remaining `select('*')` Projections:** Still present in `schedule.ts`, `topic.ts`, `fix.ts`, `entity.ts`, `timeline.ts`, `dataset.ts`, `analytics/canonical-repository.ts`, `stories/canonical-repository.ts`, `radar/persistence/supabase.ts`, and `app/api/v2/*/[slug]/route.ts`.

---

## 2. Proposed Architecture & Operational Changes

1. **Scheduled Publishing Architecture (Already Canonical — Hardened):**
   - Keep Cloudflare Cron ([workers/scheduled-publish/index.ts](file:///C:/newsjack-content/tbos-production-closeout/workers/scheduled-publish/index.ts)) at hourly `0 * * * *` (with `DRY_RUN="true"` default) dispatching to `/api/editorial/publish-due`.
   - Enforce HTTP `402` preservation end-to-end (`schedule.ts` -> `/api/editorial/publish-due` `402` + `Retry-After` -> `schedule-cf.ts` immediate circuit break without retry).
   - Protect due-entry batch loops with `AbortSignal` clean shutdown handling and `recoverStaleScheduleClaims()` for orphaned `in_progress` rows.
2. **Operational Actions Required:**
   - Permanently suspend/delete the legacy off-repo Render service (`74.220.49.18`) in the Render Dashboard and rotate its standalone Staging credential.
   - Wait for Supabase Free-plan billing-cycle quota reset on org `pwfzmsccchpaqwwimoih`, then deploy `main` / PR #194 to replace `9a2e36ac` on `https://thebreakdown.in`.
   - Identify any external 60s monitor/crawler pinging `/` at `:59` (e.g., uptime check) so it hits cached edge responses (`revalidate = 3600` + Cloudflare rules once approved) rather than uncached origin SSR.

---

## 3. Implemented Changes

- **[lib/resilience/db-circuit-breaker.ts](file:///C:/newsjack-content/tbos-production-closeout/lib/resilience/db-circuit-breaker.ts):** Added `signal?: AbortSignal` support to `withBoundedBackoff()` and exported `withSupabaseBreaker()` wrapping single-attempt Supabase calls cleanly with `supabaseDbCircuitBreaker`.
- **[services/editorial/schedule.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule.ts):** Replaced all `select('*')` with `EDITORIAL_SCHEDULE_COLUMNS` & `STORY_DETAIL_COLUMNS`; guarded queries/claims with `withBoundedBackoff` & `supabaseDbCircuitBreaker` (zero `402` retries); halted remaining batch loop immediately on `402`/`CircuitBreakerOpenError` without recovery write amplification; distinguished CAS misses (`PGRST116` -> `already_claimed`) from real DB errors; added `AbortSignal` shutdown exit with claim rollback and exported `recoverStaleScheduleClaims()`.
- **[app/api/editorial/publish-due/route.ts](file:///C:/newsjack-content/tbos-production-closeout/app/api/editorial/publish-due/route.ts):** Classified errors via `classifySupabaseError()`, returning HTTP `402` (with `Retry-After: 60`, `private, no-store`) on quota restriction and `503` on transient failures.
- **[services/editorial/schedule-cf.ts](file:///C:/newsjack-content/tbos-production-closeout/services/editorial/schedule-cf.ts):** Upgraded circuit state transitions to epoch-fenced `beginAttempt()` / `recordSuccess(epoch)` / `recordFailure(..., epoch)` and restricted retryable `5xx` statuses to gateway codes (`502, 503, 504, 520–524`, `429`), zero retries on `402`.
- **Repositories & v2 Routes (Explicit Columns + `402` Breaker):**
  - Replaced unnecessary `select('*')` queries across [story.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/story.ts) (`STORY_DETAIL_COLUMNS` on `getStories`/`getStory`), [canonical-repository.ts](file:///C:/newsjack-content/tbos-production-closeout/services/stories/canonical-repository.ts), [topic.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/topic.ts) (`TOPIC_COLUMNS`), [fix.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/fix.ts) (`FIX_COLUMNS`), [entity.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/entity.ts) (`ENTITY_DETAIL_COLUMNS`), [timeline.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/timeline.ts) (`TIMELINE_COLUMNS`), [dataset.ts](file:///C:/newsjack-content/tbos-production-closeout/services/repositories/supabase/dataset.ts) (`DATASET_COLUMNS`), [analytics/canonical-repository.ts](file:///C:/newsjack-content/tbos-production-closeout/services/analytics/canonical-repository.ts), [radar/persistence/supabase.ts](file:///C:/newsjack-content/tbos-production-closeout/services/radar/persistence/supabase.ts), and `app/api/v2/{stories,topics,fixes,entities,timelines}/[slug]/route.ts`.
  - Wrapped public read queries in `story.ts`, `topic.ts`, `fix.ts`, `entity.ts`, and `timeline.ts` with `withSupabaseBreaker()` so HTTP `402` halts follow-up Supabase REST requests during cooldown.
- **Regression Suite ([tests/scheduled-publish-polling-resilience.test.ts](file:///C:/newsjack-content/tbos-production-closeout/tests/scheduled-publish-polling-resilience.test.ts), registered in [vitest.config.js](file:///C:/newsjack-content/tbos-production-closeout/vitest.config.js)):** Added 8 tests covering explicit column projections, HTTP `402` fast-fail (`0` retries), mid-batch `402` halt, `/api/editorial/publish-due` `402 -> schedule-cf` stop, bounded Full Jitter retry/backoff recovery, duplicate publish CAS protection + gate enforcement, `AbortSignal` worker shutdown + stale claim recovery, and cross-repository `402` circuit-breaker isolation.

---

## 4. Verification Results & Remaining Blockers

| Check | Result | Scope / Notes |
|---|---|---|
| Targeted Polling & Resilience Vitest (`scheduled-publish-polling-resilience`, `scheduled-publish-dispatch`, `supabase-egress-optimization`, `free-tier-resilience`) | **PASS (4/4 files, 53/53 tests)** | Verified HTTP `402`, backoff, CAS dedup, gates, shutdown & recovery |
| `npm run check:type` | **PASS (exit 0)** | Re-run after final edit |
| `npm run check:lint` | **PASS (exit 0)** | `0` errors, `511` baseline warnings |
| `npm run test:security` | **PASS (exit 0)** | `39/39` migrations, auth/RLS/RPC/API security gates |
| `npm run test` | **PASS (exit 0)** | Chained core functional, SEO, RSS, sitemap & tracker suite |
| `npm run test:vitest` | **161 files / 1,645 tests PASS; 4 baseline files / 11 tests FAIL; 1 skipped / 5 tests** | `0` new regressions; same 4 baseline files (`editorial-remediation-quality.test.ts` [2], `phase2b1-reconciliation.test.ts` [4], `story-image-context-gate.test.ts` [3], `image-contract-regression.test.ts` [2]) |
| `npm run build` | **PASS (exit 0)** | `1,104` static pages; Edge middleware `172 kB` |

*(Note: legacy standalone script `tests/editorial-calendar-worker.test.ts` — outside CI/`npm run test`/`vitest.config.js` — reported 44 passed / 5 pre-existing stale failures expecting legacy `SUPABASE_URL` inside the Cloudflare bundle and fixtures without `goldStandardAudit`; `tests/evidence-vault/publication-guard-unification.test.ts` could not connect to remote Staging PG due to missing `.env.staging` credentials.)*

### Remaining External Blockers (Owner Action Required)
1. Confirm permanent deletion/suspension of external Render worker (`74.220.49.18`) in the Render Dashboard and rotate its exposed Staging credential.
2. Wait for Supabase Free-plan egress quota (`402 exceed_egress_quota`) reset on org `pwfzmsccchpaqwwimoih`.
3. Authorize PR #194 review/merge and Production deployment to replace legacy `9a2e36ac` on `https://thebreakdown.in`.
