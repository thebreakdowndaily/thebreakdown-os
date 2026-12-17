# Phase 8 — Supabase Free-Tier Production Readiness & Acceptance Checklist

**Organization:** `pwfzmsccchpaqwwimoih` (`free` plan ONLY — non-negotiable)  
**Production Deployment Constraint:** Do NOT deploy paid upgrades or alter production schema without explicit approval.

---

## 1. Free-Tier Architecture Acceptance Checklist

| Criterion | Status | Evidence / File |
|---|---|---|
| Zero paid Supabase plan upgrade, add-ons, or new paid SaaS introduced | **PASS** | Org `pwfzmsccchpaqwwimoih` remains `free`; Redis/Upstash optional only if pre-configured |
| Narrow story projections exclude heavy JSONB across lists (`STORY_SUMMARY_COLUMNS`, `STORY_TIMELINE_COLUMNS`) | **PASS** | `services/repositories/supabase/story.ts`, `app/timeline/page.tsx`, `app/cms/page.tsx`, `app/cms/stories/page.tsx` |
| Narrow entity projections (`ENTITY_SUMMARY_COLUMNS`) exclude `timeline`, `faq`, `statistics` on list views | **PASS** | `services/repositories/supabase/entity.ts`, `app/api/v2/entities/route.ts` |
| Public read APIs emit Cloudflare CDN headers (`s-maxage=3600, stale-while-revalidate=86400`) | **PASS** | `/api/{stories,topics,fixes,entities}`, `/api/v1/{stories,topics,fixes,entities}`, `/api/v2/{stories,stories/[slug],entities,topics,fixes}` |
| Public SSR deduplication (`cache(resolveStory)`) & single-call UUID/slug topic/entity resolution | **PASS** | `lib/story/resolver.ts`, `app/story/[slug]/page.tsx` |
| HTTP `402` zero-retry circuit breaker in data helpers, rate limiter, and CF scheduler | **PASS** | `lib/resilience/db-circuit-breaker.ts`, `features/rate-limiting/limiter.ts`, `services/editorial/schedule-cf.ts` |
| `/api/health` GET/HEAD bypasses `rpc/increment_rate_limit` while readiness remains fail-closed | **PASS** | `middleware.ts`, `tests/health-contract.test.ts` |
| Bounded Last-Known-Good fallback for public reads during transient `402`/`5xx` only | **PASS** | `lib/cache/revalidation.ts`, `tests/free-tier-resilience.test.ts` |
| Pagination bounded `<= 100` (`<= 50` on search); explorer/graph capped at `100` | **PASS** | `app/api/v2/explorer/route.ts`, `app/api/graph/evidence/route.ts`, public v1/v2 API routes |
| Zero private/draft/auth data enters public caches or LKG fallback | **PASS** | Public queries enforce `.eq('status','published').eq('is_test_artifact',false)`; private routes excluded |
| App-layer weak/breached password check added to registration | **PASS** | `lib/security/password-policy.ts`, `app/api/v1/auth/register/route.ts` |
| `DRY_RUN=true` enforced for scheduled publishing | **PASS** | `services/editorial/schedule-cf.ts`, `workers/scheduled-publish/` |
| External Render `publish_at` poller (`74.220.49.18`) stopped | **EXTERNAL OWNER ACTION** | Not in this repo; requires Render Dashboard access (`docs/production-closeout/external-poller-owner-action.md`) |
| Supabase Free org `pwfzmsccchpaqwwimoih` `402 exceed_egress_quota` cleared & PR #194 merged to `main` | **EXTERNAL OWNER ACTION** | Awaits cycle reset in Billing Dashboard, PR #194 approval + merge, and authorized DDL promotion (`20261216161710`, `20261216161804`) |

---

## 2. Final Free-Tier Verdict

**Repository & Application Readiness:** **`READY TO DEPLOY ON FREE TIER`** (after PR #194 review approval + merge)  
**Current Live Infrastructure Verdict:** **`WAITING FOR QUOTA RESET + OWNER ACTIONS`**

Once (1) org `pwfzmsccchpaqwwimoih` egress resets on its monthly cycle (or is unlocked), (2) the legacy Render `74.220.49.18` `publish_at` poller is shut down, (3) migrations `20261216161710` & `20261216161804` are promoted with explicit authorization, and (4) PR #194 merges to replace legacy commit `9a2e36ac` on `https://thebreakdown.in`, the optimized architecture operates comfortably inside Supabase Free quotas (`~0.37–1.20 GB/mo` expected vs. `5 GB` uncached limit).
