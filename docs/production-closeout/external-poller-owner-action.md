# External Staging Poller Evidence & Owner Action Plan (2026-12-17)

**Affected Supabase Project:** Staging `lvfovvidtowadmnggzzf` (`the-breakdown-fact-check`)  
**Repository Search Status:** Zero matches in `thebreakdowndaily/thebreakdown-os` (`git grep -n "publish_at"` = empty)  
**Render Account Access:** Unavailable locally (no Render CLI/MCP credentials present); network origin established strictly from Supabase Edge telemetry.

---

## 1. Forensic Evidence Observed in Staging (`lvfovvidtowadmnggzzf`)

### A. Supabase `edge_logs` (`2026-12-16T15:51Z` – `2026-12-17T06:16Z`)
- **Origin ASN Organization:** `Render`
- **Source IP / Region:** `74.220.49.18` (`Ashburn`, `Virginia`, `US`)
- **User-Agent:** `node`
- **Observed Cadence:** Exact `60.00`-second intervals around `:18.8xx` seconds during active bursts (latest observed burst: `2026-12-17T03:13:18.882Z` through `2026-12-17T03:22:18.882Z`; `51` HTTP `402` calls on `/rest/v1/stories` in the trailing 24h window).
- **Queried Endpoint & Parameters:**
  `GET /rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled&publish_at=lte.<UTC_ISO>`
- **Correlated Storage Probe from Same Render IP (`74.220.49.18`):**
  `GET /storage/v1/bucket` returned HTTP `200` at `2026-12-16T22:56:29.131Z` and `2026-12-17T03:07:19.339Z` (and `402` twice at `2026-12-16T15:51:03Z`). This strongly indicates an external Render-hosted legacy Node worker/service configured with Staging Supabase credentials that checks storage on wake and runs a 1-minute scheduler loop querying `stories.publish_at`.

### B. Staging `pg_stat_statements` Cumulative Impact
- `3,829` cumulative calls:
  `WITH pgrst_source AS ( SELECT "public"."stories"."id", "public"."stories"."title", "public"."stories"."publish_at" FROM "public"."stories" WHERE "public"."stories"."status" = $1 ...`
- When REST gateway is unblocked (`!= 402`), every query returns **HTTP `400 Bad Request`** because `public.stories` uses `scheduled_at` / `published_at` — column `publish_at` does not exist.

---

## 2. Repository Scheduler Architecture Comparison

In-repo scheduled publishing already runs without polling `stories.publish_at`:
- **Cloudflare Worker (`workers/scheduled-publish/`):** Cron `0 * * * *` (hourly) calls `APP_URL/api/editorial/publish-due/preflight` with `Authorization: Bearer <CRON_SECRET>` while `DRY_RUN = "true"` (`workers/scheduled-publish/wrangler.toml`, `services/editorial/schedule-cf.ts`).
- **Database RPC (`public.fn_claim_due_schedule_entry` & `public.fn_publish_story_with_audit`):** Claims due entries from `editorial_schedule` atomically with `SECURITY DEFINER` and release authorization enforcement.
- **Autopilot Outbox Recovery (`/api/v2/newsroom/autopilot/outbox/recover`):** Protected by `CRON_SECRET` Bearer auth and lease-fenced `fn_autopilot_claim_pending_outbox_batch`.

---

## 3. Application-Side Query & Polling Efficiency Review

1. **Completed via PR #193 + PR #194:**
   - Public story listings use `STORY_SUMMARY_COLUMNS` (excludes `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`, `gold_standard_audit`).
   - Core public routes (`/`, `/stories`, `/story/[slug]`, `/topics`, `/topic/[slug]`, `/timeline`, `/entities`, `/series`, `/transparency/corrections`) use `revalidate = 3600` (1h ISR) + on-demand tag/path invalidation (`invalidatePublicStoryCaches`).
   - `SupabaseTopicRepository` & `SupabaseFixRepository` cache non-search reads for 3600s via `withPublicCache`.
   - `country/[slug]` and `organization/[slug]` redirect pages switched to `force-dynamic` to prevent build-time `entities` table queries.
   - Edge rate limiting (`/rest/v1/rpc/increment_rate_limit`) currently accounts for `58` requests/24h across Vercel Edge nodes (bounded).
2. **Additional Observation for Future Backlog (Non-Blocking):**
   - `app/entity/[slug]/page.tsx`, `app/fix/[slug]/page.tsx`, `app/investigation/[slug]/page.tsx` invoke `services.entities.getEntitiesByType` / `getFixes` / `getInvestigations` in `generateStaticParams()` without `export const revalidate = 3600` on the route segment; Post-launch traffic should prefer adding `revalidate = 3600` consistently if dynamic entities/fixes are updated frequently via webhooks.

---

## 4. Exact Required Owner Action

1. Log in to **Render Dashboard** and search all Web Services, Background Workers, and Cron Jobs holding Staging Supabase URL `https://lvfovvidtowadmnggzzf.supabase.co` or egressing from Ashburn (`74.220.49.18`).
2. Identify the legacy service executing `/storage/v1/bucket` and 60-second `SELECT id,title,publish_at FROM stories WHERE status=scheduled`.
3. **Retire** that external poller (recommended, since `workers/scheduled-publish` + `editorial_schedule` is the canonical gated path) **or** reconfigure it to call `GET /api/editorial/publish-due/preflight` (read-only) with `CRON_SECRET` at an hourly interval, keeping `DRY_RUN=true`.
4. Rotate any legacy `lvfovvidtowadmnggzzf` key configured inside that external Render service after retiring it.
