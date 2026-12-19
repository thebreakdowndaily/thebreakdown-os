# System Architecture Audit — The Breakdown OS

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216`

---

## 1. End-to-End Topology & Request Flow

```
Client / Crawler -> Cloudflare Edge (CDN, DNS, HTTPS)
                         |
                         v
               Vercel Next.js 15 App Router (thebreakdown-os)
                ├── Public Pages (/, /stories, /story/[slug], /topic/[slug], /timeline, /search)
                │     └── 1h ISR (revalidate=3600) + summary projections + withPublicCache()
                ├── Public Feeds & Sitemaps (/rss, /feed.xml, /api/feed, /sitemap.xml, /news-sitemap.xml)
                │     └── 503 + private, no-store on Supabase 402/circuit-breaker trip
                ├── Public APIs (/api/*, /api/v1/*, /api/v2/* GET)
                │     └── applyPublicApiCacheHeaders(): s-maxage=3600 anon; private no-store authed
                ├── Protected APIs (POST/PUT/DELETE + /api/editorial/* + /api/v2/newsroom/*)
                │     └── middleware.ts (API key/session) + requireApiPermission() (RBAC + key scopes)
                ├── Protected UI (/newsroom, /editorial, /cms, /admin, /intel, /workspace)
                │     └── middleware.ts getClaims() + user_roles fail-closed + page guards
                └── Scheduled Worker (workers/scheduled-publish -> /api/editorial/publish-due/preflight)
                      └── DRY_RUN="true" (preflight check only unless explicitly authorized)
                         |
                         v
         Supabase Free Plan (mskyhaunnlwtwvsqcmav Prod / lvfovvidtowadmnggzzf Staging)
          ├── Postgres 17 (RLS + SECURITY DEFINER RPCs + immutable audit/GSR ledgers)
          ├── Supabase Auth (server-verified getUser / getClaims + user_roles)
          └── DbCircuitBreaker (0 retries on 402; per-isolate epoch-fenced progressive cooldown)
```

---

## 2. Subsystem Evaluation

| Subsystem | Owner / Entry Points | Verified Health / Status | Key Improvements & Remaining Constraints |
|---|---|---|---|
| **Public Web & Story Presentation** | `app/page.tsx`, `app/story/[slug]`, `app/topic/[slug]`, `app/timeline`, `app/search` | Working; `next build` builds 1,104 static pages; Playwright `26/26` | Consolidated PR #195 cached `SupabaseStoryRepository` projections & simplified timeline mapping (`lib/timeline/story-events.ts`) |
| **Feeds & SEO Discovery** | `app/api/feed`, `app/rss`, `app/feed.xml`, `app/sitemap.ts`, `app/news-sitemap.xml`, `app/robots.ts` | Live `api/feed` & `news-sitemap.xml` failed `500` on Prod (`9a2e36ac`); **fixed in branch** | Added `serverError()` `503` + `PRIVATE_NO_STORE_HEADER` handling on `api/feed`, `news-sitemap.xml`, and `lib/rss/generator.ts` |
| **Auth, Middleware & API RBAC** | `middleware.ts`, `features/auth/require-role.ts`, `features/auth/demo.ts`, `app/api/v1/*`, `app/api/v2/*` | **Critical RBAC gaps closed in this pass** | Fixed `x-api-key` precedence, enforced scoped `permissions`, tightened `isDemoMode()`, and added `requireApiPermission` to 15+ mutation routes |
| **Resilience & Circuit Breaker** | `lib/resilience/db-circuit-breaker.ts`, `lib/isr/static-params.ts`, `lib/api-v2/index.ts` | Working; `15/15` + `11/11` tests passing | Consolidated PR #196 stale-epoch guard; bare HTTP `500` fails closed; gateway `502–524`/`429`/`402` handled cleanly |
| **AI Providers & Copilot** | `services/ai/providers/{factory,gemini,mock}.ts`, `app/api/ai/copilot/route.ts` | Adapter complete (`MockProvider` locked to tests; Gemini returns explicit `503` when key absent) | `GEMINI_API_KEY` present in Vercel Prod (`vercel env ls`); `TAVILY_API_KEY` not required for core website, optional for live web discovery |
| **Editorial GSR & Autopilot** | `services/editorial/gsr-ledger.service.ts`, `services/editorial/topic-autopilot.ts`, `supabase/migrations/20261216*` | Verified locally (`39/39` migrations, `117/117` PG assertions, `15/15` autopilot tests, `12/12` GSR tests) | Remote Staging/Production DDL execution remains blocked on Supabase `402` reset + owner authorization |
| **Cloudflare Scheduled Worker** | `workers/scheduled-publish/{index.ts,wrangler.toml}`, `services/editorial/schedule-cf.ts` | Bundle builds (`22.1kb`); `16/16` dispatch contract tests pass | `DRY_RUN="true"`; live Wrangler token resides in GitHub Secrets (`CLOUDFLARE_API_TOKEN`) |
