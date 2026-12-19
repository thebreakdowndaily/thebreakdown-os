# Supabase Free-Tier Recovery Status (Phase 2)

**Inspected:** 2026-12-17T09:05–09:10Z (Live MCP & SQL read-only diagnostics)  
**Organization:** `pwfzmsccchpaqwwimoih` (`free` / `tier_free`)  
**Policy:** STRICT FREE PLAN ONLY — no paid upgrade, compute add-on, paid cache, or duplicate projects.

---

## 1. Live Infrastructure State

| Environment | Project Ref | Region | PostgreSQL | Platform Status | REST Gateway HTTP Status (Live) | DB Size |
|---|---|---|---|---|---|---|
| **Production** | `mskyhaunnlwtwvsqcmav` (`thebreakdown-production`) | `ap-south-1` | `17.11.0.002` | `ACTIVE_HEALTHY` | **HTTP `402` (`exceed_egress_quota`)** | ~23 MB (`60` stories; `45` published/corrected/archived) |
| **Staging** | `lvfovvidtowadmnggzzf` (`the-breakdown-fact-check`) | `ap-northeast-2` | `17.6.1.127` | `ACTIVE_HEALTHY` | **HTTP `402` (`exceed_egress_quota`)** | ~27 MB (`344` stories; `65` public) |

**Exact Restriction Cause:** Org-wide Supabase Free-plan **egress quota exceeded** (`exceed_egress_quota`). Both Production (`https://thebreakdown.in/api/health` -> `503`) and Preview (`dpl_AnfAxAS2aAd2dvz2Kr5C81zHEuhz` -> `/api/health` -> `503`) confirm persistence readiness remains blocked by HTTP `402`.

**Billing Reset Date:** Not exposed by Supabase MCP tools (`get_organization` / `get_project` return plan `free` without cycle dates or byte counters). Owner must read `Dashboard -> Organization (pwfzmsccchpaqwwimoih) -> Billing -> Usage` to record the exact monthly UTC reset date and configure `SUPABASE_QUOTA_RESET_AT` in Vercel if temporary circuit-breaker pinning is desired.

---

## 2. Live 24-Hour REST / Storage Egress Telemetry (`2026-12-16T09:10Z`–`2026-12-17T09:10Z`)

Queried directly from Supabase `edge_logs` (bounded 24h window, grouped counts):

### Production (`mskyhaunnlwtwvsqcmav`)
| Endpoint Path | HTTP `402` Hits (24h) | Notes |
|---|---:|---|
| `/rest/v1/stories` | **1,838** | Latest observed hit: `2026-12-17T09:06:07.364Z` (driven by live Production still serving pre-PR-#193 commit `9a2e36ac` without 1h ISR, summary projection, or circuit breaker) |
| `/rest/v1/topics` | **77** | Uncached taxonomy lookups on pre-PR-#193 Production |
| `/rest/v1/rpc/increment_rate_limit` | **51** | Per-request RPC calls on uncached Production endpoints |
| `/rest/v1/` | **47** | Readiness health probes |
| `/rest/v1/fixes` | **44** | Uncached fix lookups |
| `/rest/v1/entities` | **5** | Uncached entity lookups |
| **Total Observed Top Endpoints (`402`)** | **2,062** | Confirms quota restriction has **NOT** reset yet |

### Staging (`lvfovvidtowadmnggzzf`)
- **51** HTTP `402` hits on `/rest/v1/stories` (latest: `2026-12-17T03:22:18.882Z`) originating from Render IP `74.220.49.18` (`User-Agent: node`).
- **2** HTTP `402` hits and **2** HTTP `200` hits on `/storage/v1/bucket` (latest: `2026-12-17T03:07:19.339Z`).

---

## 3. Free-Tier Architecture Egress Controls Implemented (PR #193 + PR #194)

1. **Story Summary vs. Full Detail Separation:** List views (`getPublicStories`, `getStorySummaries`, homepage, `/stories`, topic pages, public API list routes) exclude `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts` (~90%+ payload reduction per list fetch vs. full `select('*')` ~443 KB observed response on pre-PR-#193 `main`).
2. **1-Hour ISR + On-Demand Tag Revalidation:** Public content routes moved from `revalidate = 60` to `revalidate = 3600` (`app/page.tsx`, `app/stories/page.tsx`, `app/topic/[slug]/page.tsx`) with fail-loud cache invalidation via `lib/cache/revalidation.ts`.
3. **CDN Shared Cache Isolation:** 28 public GET API routes apply `public, s-maxage=3600, stale-while-revalidate` for unauthenticated list/item reads (`applyPublicApiCacheHeaders`), isolating authenticated (`Cookie`/`Authorization`/`x-api-key`) and filtered search requests strictly to `private, no-cache, no-store, must-revalidate`.
4. **Database Circuit Breaker (`DbCircuitBreaker`):** Zero retries on HTTP `402`; progressive capped cooldown (`60s -> 60m`) per isolate; strict ISO reset window support; static-params SSG build fallback limited to `402`/`429`/gateway `502–524`/network transients (failing closed on `500`/schema/auth errors).
5. **Graceful `503` Public API Degradation:** `/api/stories` and sibling public JSON routes return controlled `503` (`Cache-Control: private, no-cache, no-store, must-revalidate`) instead of unhandled `500` when `402` trips.

---

## 4. Recovery Requirements on Free Plan

To recover cleanly without upgrading Supabase:
1. **Wait for Supabase Free monthly billing-cycle reset** (owner verification required in Dashboard).
2. **Retire or fix the external Render service (`74.220.49.18`)** before quota reset so staging background polling stops hitting `/rest/v1/stories` and `/storage/v1/bucket`.
3. **Merge PR #194 & deploy to Vercel Production (`https://thebreakdown.in`)** immediately after review approval so Production leaves pre-PR-#193 `9a2e36ac` (which still sends ~1,900 full-row hits/day to `/rest/v1/stories`).
4. **Budget Target on Free Tier:** With `revalidate = 3600` + `s-maxage=3600` CDN absorption + summary projections (~<5 KB/story summary vs. 5.1 KB avg / 27.5 KB max DB row + JSON blobs) + retired Render poller, normal editorial & read traffic remains well within Supabase Free monthly egress limits.
