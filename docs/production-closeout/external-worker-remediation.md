# Phase 3 — External Worker Remediation & Polling Elimination

**Target Environments:** Staging (`lvfovvidtowadmnggzzf`) & Production (`mskyhaunnlwtwvsqcmav`)  
**Repository Scheduler:** `workers/scheduled-publish/` + `services/editorial/schedule-cf.ts`

---

## 1. External Poller Forensic Summary (Owner Action Required Externally)

Verified in Staging `edge_logs` (`lvfovvidtowadmnggzzf`) and preserved in `docs/production-closeout/external-poller-owner-action.md`:
- **Host / Network Origin:** Render service (`AS` org `Render`, IP `74.220.49.18`, Ashburn VA, US, `User-Agent: node`).
- **Observed Workload:** Every ~`60.00` seconds queries `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled&publish_at=lte.<ISO>` (`51` HTTP `402` calls in trailing 24h; `3,829` cumulative calls in `pg_stat_statements`), plus `GET /storage/v1/bucket` health probes.
- **Repository Presence:** Zero occurrences of `publish_at` exist in `thebreakdowndaily/thebreakdown-os` (`public.stories` uses `scheduled_at` / `published_at`).
- **Consequence:** Every poll against an active REST gateway returns **HTTP `400 Bad Request`** permanently while wasting DB compute, REST gateway quota, and connection churn.
- **Owner Action (Render Dashboard Access Required):**
  1. Locate the Render service holding `https://lvfovvidtowadmnggzzf.supabase.co` / egressing from `74.220.49.18`.
  2. **Decommission** the external poller (recommended) or switch it to hourly `GET https://thebreakdown.in/api/editorial/publish-due/preflight` (`Authorization: Bearer <CRON_SECRET>`, `DRY_RUN=true`).
  3. Rotate Staging API keys previously configured in that legacy Render service after shutdown.

---

## 2. Internal Request Amplification Fixes Implemented in Code

Even inside this repository, four internal polling/amplification paths were tightened cleanly:

1. **Cloudflare Worker Scheduler (`services/editorial/schedule-cf.ts`):**
   - Added per-isolate `DbCircuitBreaker` protection (`schedulerQuotaCircuitBreaker`) + zero-retry fast fail on HTTP `402` (`failedChecks: ['canonical_quota_restricted']`).
   - Added bounded Full-Jitter retry (`maxAttempts = 2`, `100ms`–`250ms` cap) strictly for transient `5xx` / non-timeout network errors while respecting `10s` `AbortSignal.timeout`.
   - Kept `DRY_RUN` strictly default-on (`const dryRun = env.DRY_RUN !== 'false'`).
2. **Health Probe Middleware Exemption (`middleware.ts`):**
   - Exempted `GET`/`HEAD` requests to `/api/health` from executing `rateLimiter.checkLimit()` -> `rpc/increment_rate_limit`, eliminating `58`+ unnecessary Postgres RPC round-trips/24h triggered by uptime/readiness monitors while preserving `SECURITY_HEADERS`.
3. **Pagination Bounding & Unbounded `1000`-Row Scans Eliminated:**
   - Capped `pageSize` cleanly across `app/api/stories`, `app/api/topics`, `app/api/fixes`, `app/api/entities`, `app/api/v1/stories`, `app/api/v1/topics`, `app/api/v1/fixes`, `app/api/v1/entities`, `app/api/v2/entities` (`<= 100`), and `app/api/v2/search` (`<= 50`).
   - Bounded `app/api/v2/explorer/route.ts` and `app/api/graph/evidence/route.ts` from `pageSize: 1000` down to `pageSize: 100`.
4. **Per-Render Deduplication & Double-Lookup Removal (`lib/story/resolver.ts`, `app/story/[slug]/page.tsx`):**
   - Wrapped `resolveStory(slug)` with React `cache(...)` so `generateMetadata()` and `StoryPage` execute 1 lookup per render instead of 2.
   - Replaced redundant `(getTopicBySlug(id) || getTopic(id))` and `(getEntityBySlug(id) || getEntity(id))` fallback pairs with single UUID/slug-aware `getTopic(id)` / `getEntity(id)` calls backed by `withPublicCache`.
