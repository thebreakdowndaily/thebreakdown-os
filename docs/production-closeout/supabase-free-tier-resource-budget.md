# Phase 6 — Supabase Free-Tier Resource Budget & Sustainability Analysis

**Organization:** `pwfzmsccchpaqwwimoih` (`free` / `tier_free`, `$0/month` Supabase commitment)  
**Projects Covered:** `mskyhaunnlwtwvsqcmav` (Prod) + `lvfovvidtowadmnggzzf` (Staging)

---

## 1. Monthly Free-Tier Budget Envelope vs. Projected Post-Optimization Consumption

**Official Supabase Free Limits (Per Organization / Month):**
- **Uncached Egress:** `5 GB` (`5,120 MB` / month; shared org-wide quota across REST, Auth, Storage, Edge Functions)
- **Cached Egress:** `5 GB` (`5,120 MB` / month)
- **Database Storage:** `500 MB` per project (`2` free active projects max)
- **File Storage:** `1 GB` per project
- **Edge Functions:** `500,000` invocations / month
- **Auth MAUs:** `50,000`

### Traffic & Egress Reduction Math (Observed Schema Sizes -> Post-Optimization Code)

Using our observed codebase payloads (`tests/supabase-egress-optimization.test.ts` + observed 443 KB pre-PR-#193 story list transfer noted in incident telemetry vs. projected summary columns):

1. **Per-Story-List Query Payload (`pageSize = 20` public stories):**
   - **Pre-PR-#193 Production (`9a2e36ac`, `select('*')`):** `~443 KB` per unprojected list query (full JSONB `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`).
   - **Post-Optimization (`STORY_SUMMARY_COLUMNS`, 21 scalar/tag columns):** `~0.6–1.2 KB/row` = **`~15–25 KB` per 20-story list** (~**94–96% payload reduction per query**).
2. **Request Amplification Reduction (Before vs. After):**
   - **ISR Cache Lifetime:** `60s` (`1,440` builds/route/day max under traffic) -> **`3600s`** (`24` builds/route/day max = **`98.3%` fewer scheduled background revalidations**), supplemented by on-demand tag/path invalidation when stories/topics change.
   - **Cloudflare CDN Header Absorption (`s-maxage=3600, stale-while-revalidate=86400`) + Taxonomy `withPublicCache` (`3600s`):** Absorbs repeated `GET /api/{stories,topics,fixes,entities}` and `GET /api/v{1,2}/*` hits at Cloudflare Edge & Next.js Data Cache before hitting Vercel/Supabase.
   - **`/api/health` Rate-Limit Bypass + `402` Circuit Breaker:** Eliminates health-probe `rpc/increment_rate_limit` traffic (`58` hits/24h -> `0`) and halts `402` retry/storm traffic.
   - **`/timeline`, `/cms`, `/cms/stories` & `resolveStory()` Dedup:** `/timeline` drops full JSONB article blobs via `STORY_TIMELINE_COLUMNS`; `/cms` & `/cms/stories` switch to `getStorySummaries`; `/story/[slug]` halves DB reads via `cache(resolveStory)` + single-call `getTopic`/`getEntity`.

### Monthly Budget Allocation Under Typical Operating Load

Assuming `~50,000`–`150,000` monthly public pageviews with `>90%` Cloudflare CDN / 1h ISR hit ratio:

| Budget Bucket | Monthly Budget | Expected Origin Misses / Queries | Est. Monthly Egress | Headroom |
|---|---|---|---|---|
| **Public Story Pages & Listings (ISR `3600s` + Summary Columns)** | `<= 600 MB` | ~`10,000` origin queries (`~20–50 KB` avg) | `200 – 500 MB` | `> 88%` free |
| **Taxonomy (`topics`, `fixes`, `entities`, `timelines`) + Search** | `<= 250 MB` | Cached `3600s` + summary projections (`~10 KB` avg) | `50 – 150 MB` | High |
| **Editorial CMS / Newsroom / Autopilot / GSR / Publishing** | `<= 400 MB` | Low human-editor concurrency | `50 – 200 MB` | High |
| **Middleware Distributed Rate Limiting (`rpc/increment_rate_limit`)** | `<= 150 MB` | Uncached writes/API misses (`~300 B` avg) | `20 – 100 MB` | High |
| **Supabase Storage + Staging (`lvfovvidtowadmnggzzf`)** | `<= 500 MB` | Staging CI/smoke tests only (**after Render poller stopped**) | `50 – 250 MB` | High |
| **Safety Reserve (Traffic Spikes + Bot Crawlers)** | `>= 3,100 MB` | — | Buffered inside `5 GB` uncached pool | Critical safety buffer |
| **Total Expected Monthly Uncached Egress** | **`<= 1,900 MB` (`< 1.9 GB` / `5 GB` limit)** | — | **`~0.37 – 1.20 GB`** | **`> 60%` headroom** |

---

## 2. Hard Honest Feasibility Conditions on the Supabase Free Plan

The application **can** run reliably within the Supabase Free tier **ONLY IF ALL 4 conditions hold**:
1. **Deploy Updated Code to `https://thebreakdown.in`:** Current live production (`9a2e36ac`) still runs pre-PR-#193 `select('*')` and burns ~`1,900+` unprojected `/rest/v1/stories` hits/day. Merging PR #194 so Vercel replaces `9a2e36ac` is mandatory.
2. **Wait for Organization Billing Cycle Egress Reset (or Unblock):** Because Free plan budget policy prohibits upgrading `pwfzmsccchpaqwwimoih`, existing `402 exceed_egress_quota` remains active until Supabase resets the org cycle counter (date visible only in Supabase Billing Dashboard).
3. **Decommission External Render Poller (`74.220.49.18`):** Every external 60s poll (`~43,200` requests/month) consumes shared organization quota on `lvfovvidtowadmnggzzf`.
4. **Cloudflare Caching Operational for Public Assets & APIs:** Any viral traffic spike exceeding `5 GB/month` origin DB egress (e.g., uncached bot scraping of `/api/v2/search` or heavy bypass of CDN `s-maxage=3600`) would exhaust the `5 GB` Free cap if origin SSR misses scale unboundedly.

*Honest Technical Disclosure:* Without paid Supabase features, Free-tier projects also lack Point-in-Time Recovery (only 7-day daily snapshots exist), auto-pause after 7 days of total inactivity (mitigated automatically once normal site/cron health probes run hourly), and lack built-in Supabase HIBP password checking (partially mitigated in app registration code).
