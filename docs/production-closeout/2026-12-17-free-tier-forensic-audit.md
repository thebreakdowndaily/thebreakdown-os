# Phase 0 — Supabase Free-Tier Forensic Audit (2026-12-17)

**Repository:** `thebreakdowndaily/thebreakdown-os`  
**Worktree / Branch:** `C:\newsjack-content\tbos-production-closeout` / `fix/production-closeout-20261216`  
**Target Environment Policy:** Supabase Free Plan Only (`pwfzmsccchpaqwwimoih`: `mskyhaunnlwtwvsqcmav` Prod, `lvfovvidtowadmnggzzf` Staging)

---

## 1. Confirmed Free-Plan Quotas & Current Resource Utilization

Verified against official Supabase Free-tier documentation and recorded `2026-12-17` project inventories:

| Resource | Official Supabase Free Limit | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) | Status |
|---|---|---|---|---|
| **Database Size** | `500 MB` per project | `23 MB` (`24,065,715` bytes) | `27 MB` (`28,789,907` bytes) | Healthy (`< 6%`) |
| **File Storage Size** | `1 GB` per project | `480,725` bytes (`7` objects) | `67,579,043` bytes (`142` objects) | Healthy (`< 7%`) |
| **Egress Pool** | `5 GB` uncached + `5 GB` cached / billing cycle (`10 GB` combined across Data API, Auth, Edge Functions, Storage) | **Restricted (`HTTP 402 exceed_egress_quota`)** | Shared org restriction (`HTTP 402`) | **EXCEEDED** (by pre-PR-#193 deployment) |
| **Edge Functions** | `500,000` invocations / month | Minimal | Minimal | Healthy |
| **Auth MAUs** | `50,000` monthly active users | Low (`< 1,000`) | Internal / Staging | Healthy |
| **API Request Count** | Unlimited (capped by egress bandwidth) | Restricted by egress gate | Restricted by egress gate | Blocked by egress |
| **Project Inactivity Pause** | Pauses after `7 days` inactivity | Active | Active | Monitor post-recovery |
| **Leaked Password Protection (HIBP)** | **Pro Plan & above only** (disabled on Free) | Disabled (`WARN` in Advisor) | Disabled (`WARN` in Advisor) | App-layer mitigation added |

---

## 2. Observed 24-Hour Incident Telemetry (`2026-12-16` – `2026-12-17`)

Recorded from `supabase-quota-recovery-2026-12-17.md` and `external-poller-owner-action.md`:

- **Production Live Endpoint State:**
  - `https://thebreakdown.in` currently serves **pre-PR-#193** commit `9a2e36ac3e600f575126ab781226911be91e3bed` (`dpl_HXHpc4wrALPU4vuoF76jccGhV8AH`), NOT `main` or PR #194 (`dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` failed during `next build`).
  - Trailing 24h Production `edge_logs` `402` distribution (`0` `429`s, `0` `5xx`s):
    - `/rest/v1/stories`: `1,901` hits (`node` — full `select=*` queries including JSONB blobs).
    - `/rest/v1/topics`: `80` hits (`node`).
    - `/rest/v1/rpc/increment_rate_limit`: `58` hits (`Vercel Edge Functions` middleware).
    - `/rest/v1/`: `52` hits (`node` `/api/health` readiness checks).
    - `/rest/v1/fixes`: `46` hits (`node`).
    - `/rest/v1/entities`: `5` hits (`node`).
    - `/rest/v1/pipeline_metrics` (`2`), `/rest/v1/radar_content_fingerprints` (`1`), `/rest/v1/radar_source_health` (`1`).
- **Cumulative Production `pg_stat_statements` Root Cause:**
  - `public.topics` full table scans: `57,680` calls + `23,229` slug queries.
  - `public.stories` `select('*')` (fetching large `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts` JSONB columns — observed ~443 KB on wide story lists): `42,811` public queries + `39,285` all-status queries = `82,096` full-row queries.
  - `public.entities` slug `select('*')` lookups: `31,085` calls.
- **External Staging Poller (`lvfovvidtowadmnggzzf`):**
  - IP `74.220.49.18` (`Render`, Ashburn VA, `User-Agent: node`) queries `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled` every ~60s (`51` `402` calls in 24h; `3,829` cumulative calls; references non-existent `stories.publish_at`, causing HTTP `400` whenever REST is open) plus `GET /storage/v1/bucket` probes.

---

## 3. Remaining Codebase Waste Identified in Post-PR-#193 Code Audit

Even after PR #193 introduced `STORY_SUMMARY_COLUMNS` and 1h ISR on core pages, code inspection identified nine remaining free-tier amplification and resilience defects:

| ID | Location | Defect | Impact under Free Plan |
|---|---|---|---|
| **FT-01** | `middleware.ts`, `features/rate-limiting/limiter.ts`, `features/rate-limiting/stores/postgres-store.ts` | Every `/api/health` probe executed `rpc/increment_rate_limit`; `DistributedRateLimiter` had no circuit breaker on HTTP `402`/`5xx` and `PostgresRateLimitStore` discarded the underlying error `cause`. | Caused `58` wasted `402` hits/24h from health monitors & unthrottled RPC failures on every API request during quota lock. |
| **FT-02** | `app/timeline/page.tsx` | Called `getPublicStories({ pageSize: 100 })` (`select('*')` including `blocks`, `claims`, `sources`, `faq`, `charts`) only to extract `timeline`, `title`, and `slug`. | Transferred massive full-article JSONB blobs on every `/timeline` ISR rebuild. |
| **FT-03** | `app/cms/page.tsx`, `app/cms/stories/page.tsx`, `components/cms/CMSShell.tsx`, `app/cms/stories/StoryListClient.tsx` | Called `getStories({ pageSize: 100 })` (`select('*')`) just to render title, status, slug, and timestamp/block count. | Wasted DB egress on authenticated dashboard navigation. |
| **FT-04** | `services/repositories/supabase/entity.ts`, `services/repositories/supabase/timeline.ts` | List/by-type queries ran uncached `select('*')` (pulling heavy JSONB `timeline`, `faq`, `statistics` on entities) and lacked cache invalidation tags (`ENTITIES`, `TIMELINES`). | Inflated `entities` and `timelines` read egress (`31,085`+ calls cumulatively). |
| **FT-05** | `app/story/[slug]/page.tsx`, `lib/story/resolver.ts` | `resolveStory(slug)` wasn't wrapped with React `cache()`, running twice per SSR request (`generateMetadata` + page body); topic & entity links performed redundant `getBySlug || getById` double queries per reference. | Multiplied per-story DB reads by ~2x on every cache miss / rebuild. |
| **FT-06** | `app/api/stories`, `app/api/topics`, `app/api/fixes`, `app/api/entities`, `app/api/v1/{stories,topics,fixes,entities}`, `app/api/v2/{stories,stories/[slug],entities,search}` | Public JSON API GET routes lacked `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`; `app/api/v2/entities` selected `'*'` with uncapped `pageSize`; `app/api/v2/explorer` & `app/api/graph/evidence` fetched `{ pageSize: 1000 }`. | Bypassed Cloudflare CDN absorption cleanly and permitted multi-megabyte unbounded list queries. |
| **FT-07** | `lib/cache/revalidation.ts`, `lib/api-v2/index.ts` | Public read helpers had zero Last-Known-Good fallback during transient `402`/`5xx` outages; `serverError()` returned HTTP `500` with raw internal `details: msg`. | Caused hard errors even for recently cached public taxonomy/content and risked leaking SQL internals. |
| **FT-08** | `services/editorial/schedule-cf.ts` | Cloudflare cron dispatcher lacked a `402` circuit breaker / `canonical_quota_restricted` classification and bounded jittered `5xx` retry. | Risked noisy retry ambiguity when upstream Supabase hits `402`. |
| **FT-09** | `app/api/v1/auth/register/route.ts` | No local weak/breached password check when Supabase HIBP protection is Pro-only. | Left sign-up unprotected against trivial breached passwords on Free tier. |

---

## 4. Security & Integrity Verification Notes

- All fixes must preserve **strict non-caching of private/editorial routes** (`/cms`, `/newsroom`, `/intel`, `/api/v2/explorer`, `/api/graph/evidence`, auth endpoints).
- Failed DB queries without valid stale public cache **must never** return fabricated/empty success payloads for operational/detail endpoints — they must fail closed cleanly with `503` (transient/quota) or `500` (sanitized internal error).
- `DRY_RUN=true` remains enforced across all scheduled publishing code and config.
