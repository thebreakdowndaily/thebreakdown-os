# External Poller Investigation Report (Phase 3)

**Date:** 2026-12-17  
**Target Environment Affected:** Staging Supabase (`lvfovvidtowadmnggzzf`)  
**Status:** **ACTIVE ON EXTERNAL INFRASTRUCTURE — REQUIRES OWNER ACTION**

---

## 1. Live Edge Log Evidence (`2026-12-16T09:10Z`–`2026-12-17T09:10Z`)

Inspection of Supabase staging `edge_logs` confirmed recurring external traffic NOT triggered by Vercel or GitHub Actions in this repository:

| Metric | Observed Value |
|---|---|
| **Source IP** | `74.220.49.18` (cloud provider AS / Render infrastructure) |
| **User-Agent** | `node` |
| **Endpoint 1** | `/rest/v1/stories` (`stories?select=id,title,publish_at&status=eq.scheduled` per HTTP 400 error signature prior to quota cutoff) |
| **HTTP `402` count (24h)** | **51** requests |
| **Latest `/rest/v1/stories` hit** | `2026-12-17T03:22:18.882Z` |
| **Endpoint 2** | `/storage/v1/bucket` |
| **Storage hits (24h)** | **4** requests (`2` HTTP `200`, `2` HTTP `402`, latest `2026-12-17T03:07:19.339Z`) |

---

## 2. Repository & Infrastructure Attribution

Searched full Git history across all refs (`git log --all -S publish_at`):
- **0 matching commits** found in `thebreakdowndaily/thebreakdown-os`.
- Neither `.github/workflows/`, `vercel.json`, Cloudflare Workers, nor Next.js app routes query `stories.publish_at` (canonical schema column is `scheduled_at`).

**Conclusion:** The worker at `74.220.49.18` (`User-Agent: node`) is an **external Render background service/cron job** holding an older Staging Supabase key/URL and hitting the Supabase REST & Storage APIs outside this codebase.

---

## 3. Why Remediation Must Be Executed by Repository Owner

- Render dashboard credentials and service configuration are outside this workspace's authorized CLI/MCP access.
- Deleting or stopping third-party hosted services without explicit dashboard ownership boundaries is prohibited.

---

## 4. Exact Owner Actions Required

1. **Locate the Render Service:** Log in to Render (`dashboard.render.com`), identify any Background Worker, Cron Job, or Web Service running in Oregon/US-West (`74.220.49.18`) configured with `lvfovvidtowadmnggzzf.supabase.co` credentials.
2. **Pause or Decommission Legacy Poller:** Suspend/delete the stale scheduler querying `stories.publish_at` and `/storage/v1/bucket` (canonical due publishing uses Next.js `/api/editorial/publish-due` with `scheduled_at` and `RADAR_ALERT_DRY_RUN=true`).
3. **Rotate Exposed Staging Key (Defense-in-Depth):** Once stopped, revoke/rotate any legacy key assigned solely to that external Render service if separate from Vercel Preview secrets, or verify `STAGING_SUPABASE_SERVICE_ROLE_KEY` in Vercel Preview remains isolated.
4. **Confirm Zero Residual Traffic:** After stopping the service, inspect Staging `edge_logs` for 15–30 minutes to verify `74.220.49.18` drops to `0` requests before relying on quota recovery.
