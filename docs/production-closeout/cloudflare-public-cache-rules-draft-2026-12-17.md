# Cloudflare Public-Read Edge Cache Rules Draft (Task C)

**Status:** `DRAFT — NOT APPLIED TO LIVE ZONE`  
**Date:** 2026-12-17  
**Target Zone:** `thebreakdown.in` (`Free` plan)  
**Machine-Readable Specification:** `docs/production-closeout/cloudflare-public-cache-rules-draft-2026-12-17.json`  
**Automated Validation Suite:** `tests/cloudflare-cache-rules-draft.test.ts`

> **Safety Constraint:** No live Cloudflare zone rules, DNS records, or Worker deployments were modified. Activation requires explicit owner approval and an account-scoped `CLOUDFLARE_API_TOKEN` with `Zone:Cache Rules:Edit` + `Zone:Cache Purge` permissions.

---

## 1. Design Goals & Origin Alignment

Under Supabase Free-plan egress constraints, Cloudflare edge caching absorbs repeat anonymous read traffic **before** requests hit Vercel Origin / `middleware.ts` (`DistributedRateLimiter`) or Next.js ISR/API origin handlers — while enforcing fail-closed isolation so private, authenticated, health, search, or error responses can **never** enter a shared edge cache:

1. **Respect Origin TTLs Only (`edge_ttl.mode = "respect_origin"`):** Never override origin `Cache-Control`. Any origin response returning `private, no-cache, no-store, must-revalidate` (e.g., `/api/health`, `/api/stories?search=...`, `401`, `403`, `500`, `503`) is never cached at the Cloudflare edge.
2. **Preserve Query-String Cache Keys:** Public list endpoints (`/api/stories?page=2&limit=20`, `/api/topics?limit=50`) include full query strings in the Cloudflare cache key so paginated/filtered slices never collide.
3. **Cloudflare last-match semantics:** Cache Rules are stackable; the last matching rule wins for conflicting settings. Rule 2 therefore repeats credential, cookie, and sensitive-query exclusions in its own expression. Bypass ordering alone is not a security boundary.

---

## 2. Rule Inventory (3 of 10 Free-Plan Cache Rules)

### Rule 1a (Priority 1a) — `tbos_bypass_methods_headers_cookies_params_and_apis`
- **Action:** `Bypass cache` (`cache: false`)
- **Bypass Conditions:**
  - **Methods:** Anything other than `GET` or `HEAD`.
  - **Auth Headers:** Any request carrying `Authorization`, `x-api-key`, or `apikey`.
  - **Cookies:** Any request carrying a `Cookie` header is bypassed, not merely cookies with known prefixes.
  - **Sensitive Query Parameters:** `search=`, `q=`, `preview=`, or `draft=`.
  - **Private / Auth / Editorial / Health / Search APIs (exact or prefix `/<path>/`):**
    `/api/health`, `/api/auth`, `/api/editorial`, `/api/ai`, `/api/analytics`, `/api/checkout`, `/api/corrections`, `/api/data`, `/api/graph`, `/api/institution`, `/api/intelligence`, `/api/newsletter`, `/api/search`, `/api/statistics`, `/api/story`, `/api/up403`, `/api/v1/auth`, `/api/v1/analytics`, `/api/v1/datasets`, `/api/v1/editorial`, `/api/v1/media`, `/api/v1/search`, `/api/v2/*`

### Rule 1b (Priority 1b) — `tbos_bypass_private_editorial_and_user_pages`
- **Action:** `Bypass cache` (`cache: false`)
- **Bypass Conditions (App Pages, exact or prefix `/<path>/`):**
  `/newsroom`, `/cms`, `/intel`, `/admin`, `/editor`, `/editorial`, `/research`, `/workspace`, `/dashboard`, `/graph`, `/explorer`, `/operations`, `/performance`, `/settings`, `/radar`, `/preview`, `/login`, `/reset-password`, `/auth`, `/membership`, `/subscribe`, `/newsletter`, `/reader`, `/rss`, `/search`, `/up403/search`
- **Wirefilter Ceiling Check:** Splitting bypass across 1a + 1b keeps every rule well under Cloudflare's 4,096-character per-rule expression limit.

### Rule 2 (Priority 2) — `tbos_allowlist_public_editorial_reads`

Its expression independently excludes `Authorization`, `x-api-key`, `apikey`, all `Cookie` headers, and `search=`, `q=`, `preview=`, and `draft=` query parameters. This prevents this later rule from overriding an earlier bypass.

Its expression independently excludes `Authorization`, `x-api-key`, `apikey`, all `Cookie` headers, and `search=`, `q=`, `preview=`, and `draft=` query parameters. This prevents this later rule from overriding an earlier bypass.
- **Action:** `Eligible for cache` (`cache: true`, `edge_ttl.mode = "respect_origin"`, `browser_ttl.mode = "respect_origin"`, full query-string key, `serve_stale` enabled)
- **Host Scope:** `thebreakdown.in` and `www.thebreakdown.in` only.
- **Explicit Allowlist:**
  - **HTML Surfaces (ISR `revalidate = 3600` or static public pages):** `/`, `/stories`, `/story/*`, `/topics`, `/topic/*`, `/entities`, `/entity/*`, `/fix`, `/fix/*`, `/series`, `/series/*`, `/investigations`, `/investigation/*`, `/timeline`, `/trackers`, `/trackers/*`, `/countries`, `/country/*`, `/organizations`, `/organization/*`, `/methodology`, `/about`, `/about/*`, `/trust`, `/accessibility`, `/editorial-constitution`, `/founding-edition`, `/founding-edition/*`, `/transparency/corrections`, `/data`, `/datasets`, `/dataset/*`, `/datasets/*`
  - **Public Feeds / Docs / Metadata:** `/feed.xml`, `/news-sitemap.xml`, `/llms.txt`, `/api/docs`, `/api/feed`
  - **Anonymous Public Read APIs (`middleware.ts` public allowlist + `applyPublicApiCacheHeaders`):** `/api/stories`, `/api/topics`, `/api/entities`, `/api/fixes`, `/api/timelines`, `/api/countries`, `/api/organizations`, `/api/v1/stories`, `/api/v1/topics`, `/api/v1/entities`, `/api/v1/fixes`, `/api/v1/timelines` (and `/*` slug subroutes)

> **Path Boundary Note:** Exact boundary guards (`path eq "/editorial" or starts_with(path, "/editorial/")`) ensure `/editorial/*` is bypassed while public `/editorial-constitution` remains cache-eligible. Likewise `/api/story` bypass does not suppress public `/api/stories`.

---

## 3. Purge & Publication Invalidation Strategy

When an approved story is published, corrected, or archived (after PR #194 deploy and explicit `DRY_RUN` / Supabase authorization):
1. Vercel Next.js On-Demand Revalidation (`lib/cache/revalidation.ts`) invalidates `revalidateTag` / `revalidatePath` at origin.
2. Because Cloudflare HTML pages currently use `PUBLIC_CACHE_POLICY` (`s-maxage=300`) and public APIs use `s-maxage=3600`, publish/correction workflows **must** issue a zone purge-by-URL call to Cloudflare (`POST /zones/{zone_id}/purge_cache`) for affected canonical URLs:
   - `https://thebreakdown.in/`
   - `https://thebreakdown.in/stories`
   - `https://thebreakdown.in/story/<slug>`
   - `https://thebreakdown.in/topic/<topic-slug>` (for affected topics)
   - `https://thebreakdown.in/api/stories` and `/api/stories/<slug>`
   - `https://thebreakdown.in/api/v1/stories` and `/api/v1/stories/<slug>`
   - `https://thebreakdown.in/feed.xml` and `/news-sitemap.xml`
   *(Available on Cloudflare Free plan: up to 30 URLs per `purge_cache` call, 1,000 API purge requests/day.)*

---

## 4. Dry-Run Preview & Rollback Procedure

### Dry-Run Application (When Owner Approves)
1. Validate ruleset JSON expression lengths (`<= 4096`) and schema via `npx vitest run tests/cloudflare-cache-rules-draft.test.ts`.
2. In Cloudflare Dashboard -> `thebreakdown.in` -> **Caching -> Cache Rules**, create the two rules in exact priority order (`1: tbos_bypass_authenticated_editorial_and_private`, `2: tbos_allowlist_public_editorial_reads`), OR deploy via Rulesets API `PUT /zones/{zone_id}/rulesets/phases/http_request_cache_settings/entrypoint`.
3. Immediately verify via `curl -sI`:
   - `https://thebreakdown.in/api/health` -> `cf-cache-status: BYPASS`, `cache-control: private, no-store...`
   - `https://thebreakdown.in/newsroom` -> `cf-cache-status: BYPASS`
   - `https://thebreakdown.in/api/stories` (unauthenticated) -> `cf-cache-status: MISS` then `HIT` on 2nd request
   - `https://thebreakdown.in/api/stories` with `-H "Cookie: sb-access-token=test"` -> `cf-cache-status: BYPASS`

### Instant Rollback (< 30 Seconds)
1. Disable Rule 2 (`tbos_allowlist_public_editorial_reads`) in Cloudflare Dashboard **Caching -> Cache Rules** (or set `"enabled": false` via `PATCH /zones/{zone_id}/rulesets/{ruleset_id}/rules/{rule_id}`), **leaving Rule 1 active** or removing the ruleset entirely.
2. Issue **Purge Everything** (`POST /zones/{zone_id}/purge_cache` with `{"purge_everything": true}`) to evict any cached edge objects immediately.
3. Re-verify `cf-cache-status: DYNAMIC` / `BYPASS` on `/` and `/api/stories`.
