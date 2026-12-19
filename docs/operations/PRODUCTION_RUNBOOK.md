# Production Operations Runbook — The Breakdown OS

**Applies To:** Production (`https://thebreakdown.in`, Vercel `thebreakdown-os`, Supabase `mskyhaunnlwtwvsqcmav`, Cloudflare Worker `thebreakdown-scheduled-publish`)  
**Safety Policy:** Supabase Free Plan (`tier_free`) | `DRY_RUN="true"` default

---

## 1. Authoritative Production Pre-Flight Checklist

1. Confirm Supabase Org `pwfzmsccchpaqwwimoih` (`free`) quota status via `Dashboard -> Billing -> Usage` and verify `GET /api/health` returns `HTTP 200`.
2. Confirm external legacy Render poller (`74.220.49.18`) is suspended (`0` hits in Staging `edge_logs`).
3. Confirm all CI required gates pass on PR head before merge (`Continuous Integration & Release Gates`, `1. Validate & Test (CI)`, `Gitleaks`, `OSV`, `verify`, `Vercel`).
4. Confirm Cloudflare Worker `workers/scheduled-publish/wrangler.toml` keeps `DRY_RUN = "true"` (`APP_URL = "https://thebreakdown.in"`, hourly cron `0 * * * *`).

## 2. Database Migration & Release Procedure (Authorized Window Only)

1. Take mandatory manual Free-plan `pg_dump` backups before touching Staging or Production (PITR is not available on Free plan):
   ```bash
   npx supabase link --project-ref <project-ref>
   npx supabase db dump --linked --schema-only -f backup-<env>-schema.sql
   npx supabase db dump --linked --data-only -f backup-<env>-data.sql
   ```
2. Promote ONLY Staging -> verified -> Production using forward migrations `20261216161710` & `20261216161804` (never replay `034`/`035`/`036`/`037` on Staging; never truncate `schema_migrations`).
3. Verify Staging row integrity and authenticated GSR/Autopilot invariants (`DRY_RUN=true`) before Production DDL.
4. Merge approved PR to `main`, verify Vercel `production` deployment reaches `● Ready`, and run post-deploy smoke checks.

## 3. Daily Health & Telemetry Verification

- `GET https://thebreakdown.in/api/health?type=liveness` -> expected `200` (`status: "live"`, matches `main` SHA).
- `GET https://thebreakdown.in/api/health` -> expected `200` (`status: "healthy"`, fails closed `503` if persistence degraded/402).
- `GET https://thebreakdown.in/api/stories` -> anonymous returns `200` (`public, s-maxage=3600`); authenticated `Authorization`/`x-api-key`/session cookie returns `private, no-cache, no-store, must-revalidate`.
- `GET https://thebreakdown.in/newsroom` -> unauthenticated redirects `307` -> `/login?redirect=%2Fnewsroom`.
- Cloudflare Worker `thebreakdown-scheduled-publish`: calls `GET https://thebreakdown.in/api/editorial/publish-due/preflight` with Bearer `CRON_SECRET` while `DRY_RUN = "true"`.
