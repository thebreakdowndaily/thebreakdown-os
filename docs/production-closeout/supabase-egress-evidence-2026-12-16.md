# Supabase Egress Audit & Billing Owner Evidence Report

**Date:** 2026-12-16  
**Organization:** `pwfzmsccchpaqwwimoih` (`free` plan)  
**Production Project:** `mskyhaunnlwtwvsqcmav` (`thebreakdown-production`, `ap-south-1`)  
**Staging Project:** `lvfovvidtowadmnggzzf` (`the-breakdown-fact-check`, `ap-northeast-2`)

---

## 1. Current Platform Restriction & Live Log Counts (24h Window)

Both Supabase projects report `ACTIVE_HEALTHY` at the Postgres layer, while PostgREST and Storage HTTP gateways are restricted with:

- **HTTP Status:** `402 Payment Required`
- **Error Code / Message:** `exceed_egress_quota` — *"Service for this project is restricted due to the following violations: exceed_egress_quota. The project owner must upgrade their plan or remove spend caps to restore service."*

### Observed 24h `edge_logs` Breakdown — Production (`mskyhaunnlwtwvsqcmav`)

| Endpoint | HTTP Status | 24h Count | Notes |
|---|---|---|---|
| `/rest/v1/stories` | `402` | `1,620` | Blocked quota requests (plus `458` HTTP `200`, `2` HTTP `406`) |
| `/rest/v1/topics` | `200` / `402` | `380` / `83` | `469` total (incl. `6` HTTP `406`) |
| `/rest/v1/rpc/increment_rate_limit` | `402` | `54` | Middleware `/api/*` rate-limiter RPC calls |
| `/rest/v1/` | `402` / `401` | `50` / `2` | `/api/health` readiness probes |
| `/rest/v1/fixes` | `200` / `402` | `46` / `39` | Taxonomy / fixes queries |
| `/rest/v1/entities` | `200` / `402` / `406` | `11` / `5` / `3` | Entity queries |

---

## 2. Historical Egress Drivers (`pg_stat_statements` Cumulative Evidence)

Before PR #193 (`2bcbd88d`, `9a2e36ac`) and the billing restriction, the dominant production queries were:

1. `SELECT "public"."topics".* FROM "public"."topics" ORDER BY name ASC` — **57,680** calls (+ **38,992** `topics WHERE slug = $1` lookups)
2. `SELECT "public"."stories".* FROM "public"."stories" WHERE status = $1 AND is_test_artifact = $2 ...` — **42,811** + **13,641** = **56,452** calls (`avg_row_bytes: 5,158.5`, `max_row_bytes: 27,495`, transferring full JSONB `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts` across list/directory pages)
3. `SELECT "public"."stories".* FROM "public"."stories" ORDER BY published_at DESC` — **39,285** + **12,619** = **51,904** calls
4. `SELECT "public"."entities".* WHERE slug = $1` — **31,085** calls
5. `SELECT "public"."fixes".* ORDER BY created_at DESC` — **10,408** calls

### Why the Running Deployment Had NOT Received PR #193 Yet
Production deployment `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` (commit `f8c5f21` on `main`, which includes PR #193 + PR #192) **failed at build time** during `Collecting page data for /country/[slug]` with HTTP `402 exceed_egress_quota`. Therefore, the live site on `https://thebreakdown.in` is still running the **pre-PR #193** deployment (still executing unprojected `select('*')` and `revalidate = 60`!).

---

## 3. Code-Level Egress Remediations Completed

1. **PR #193 (already merged into `main`):**
   - `SupabaseStoryRepository.getStorySummaries()` and `getPublicStorySummaries()` project `STORY_SUMMARY_COLUMNS` (excluding heavy JSONB columns `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`, `gold_standard_audit`), reducing average list payload transfer cleanly by >85%.
   - `app/api/v1/stories/route.ts`, `app/api/v2/stories/route.ts`, `/stories`, `/topics`, `/topic/[slug]`, `sitemap.ts`, and `lib/story/resolver.ts` use summary projections and `revalidate = 3600`.
   - `SupabaseTopicRepository` and `SupabaseFixRepository` wrap public reads in `withPublicCache` (1h TTL) + `invalidateTaxonomyCacheBestEffort`.
2. **This Closeout Branch (`fix/production-closeout-20261216`):**
   - `app/country/[slug]/page.tsx` and `app/organization/[slug]/page.tsx`: converted pure redirect routes to `export const dynamic = 'force-dynamic'`, eliminating build-time `entities` table fetches on redirect paths.
   - Added `safeBuildStaticParams()` in `lib/isr/static-params.ts` across `entity/[slug]`, `fix/[slug]`, `topic/[slug]`, `investigation/[slug]`, and `getAllStoryAndChapterSlugs()` so transient Supabase errors during `next build` fall back cleanly to on-demand ISR (`dynamicParams = true`) without runtime degradation.
   - `app/timeline/page.tsx`: added `export const revalidate = 3600;` (previously missing ISR caching).

---

## 4. Staging Poller Investigation (`lvfovvidtowadmnggzzf`)

Staging `edge_logs` and `pg_stat_statements` (`3,829` cumulative calls) show a recurring request every **exact 60.00 seconds** at `:02.6xx`:

- **Request:** `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled&publish_at=lte.<ISO>`
- **User-Agent:** `node`
- **Status:** HTTP `400 Bad Request` (`column stories.publish_at does not exist` — `public.stories` uses `published_at` and `scheduled_at`), currently HTTP `402` due to org quota.
- **Repository Check:** `git grep -n "publish_at"` across `thebreakdowndaily/thebreakdown-os` returns **0 matches**. The poller does **not** live in this repository or Vercel crons (`vercel.json` has daily crons at `06:00` and `18:00` UTC; Cloudflare worker `workers/scheduled-publish` polls `APP_URL/api/editorial/publish-due/preflight` hourly).
- **Owner Action:** Inspect external Render services (or any Node cron service holding staging Supabase credentials) and either point it to `/api/editorial/publish-due/preflight` with `CRON_SECRET` + `DRY_RUN=true` or decommission the orphaned legacy poller.

---

## 5. Required Owner Action (Billing / Quota Clearance)

Because Supabase billing/plan upgrades require account-owner authorization (strictly prohibited for autonomous execution):

1. Open Supabase Organization `pwfzmsccchpaqwwimoih` -> **Settings -> Usage & Billing**.
2. Record exact billing cycle reset date and egress overage metrics.
3. Choose either:
   - **Pro Plan Upgrade** (immediate restoration of REST/Auth/Storage gateway across both projects; covers deployment of PR #193 optimizations so monthly egress drops sharply thereafter), **or**
   - Wait for Free-plan monthly billing cycle reset (gateway remains locked until reset).
4. Once `402` is cleared:
   - Merge the closeout PR so Vercel deploys PR #193 + this branch's build fix to `https://thebreakdown.in`.
   - Run a **30-minute observation check** confirming `/api/health` returns `200`, zero `402` responses appear in `edge_logs`, and run live authenticated GSR + outbox smoke tests.
