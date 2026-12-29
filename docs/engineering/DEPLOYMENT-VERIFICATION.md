# Deployment & Infrastructure Verification

**Date:** 2026-12-29  
**Vercel Team:** `bholebababhakti108-makers-projects` (`team_tbFilNFb4UMox6A5vKhdBngZ`)  
**Vercel Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, Node `24.x`, Next.js, linked repo `thebreakdowndaily/thebreakdown-os`, production branch `main`)  
**Production Domain:** `https://thebreakdown.in`

---

## 1. Vercel Verification

- **CLI Authentication Resolution:** Initial `vercel whoami` failed due to a stale `VERCEL_TOKEN` environment variable; unsetting `VERCEL_TOKEN` resolved to the authenticated `bholebababhakti108-maker` session and verified `thebreakdown-os`.
- **Active Production Deployment:**
  - Deployment ID: `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb` (aliases `https://thebreakdown.in`, `https://thebreakdown-os.vercel.app`)
  - Reported Commit (`GET /api/health`): `3d92c345e1aa26fa056bfb9e96c8a37a976425c4` (matches `origin/main`)
  - Scheduled Crons (`definitions: 2`): `/api/v2/newsroom/observations/pull` (`0 6 * * *`) and `/api/v2/radar/poll` (`0 18 * * *`)
- **Deployment Protection Bypass Verification (Closed Gitleaks Follow-Up):**
  - `GET /v9/projects/thebreakdown-os` returned `ssoProtection: { deploymentType: "all_except_custom_domains" }` and **one** active `protectionBypass` key (`prefix: zjma...3cF2`, length `32`, `createdAt: 1791696442514`, `scope: "automation-bypass"`). The historical bypass secret committed in `cb98a013` is confirmed rotated / absent.
- **Environment Variable Inventory (Metadata Only — ZERO Secrets Exposed):**
  - Production keys: `NEXT_PUBLIC_GA_MEASUREMENT_ID`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_*`, `POSTGRES_*`, `DATABASE_URL`, `GEMINI_API_KEY`, `AI_PROVIDER`, `CRON_SECRET`, `DATA_PROVIDER`, `CANONICAL_READ_PATH`, `RADAR_ALERT_*`, `SENTRY_*`.
  - Preview keys (`sensitive`):
    - `NEXT_PUBLIC_SUPABASE_URL` (updated `2026-10-10T05:16:04Z`)
    - `NEXT_PUBLIC_SUPABASE_ANON_KEY` (updated `2026-10-10T05:16:07Z`)
    - `STAGING_SUPABASE_URL` (updated `2026-10-10T05:16:12Z`)
    - `STAGING_SUPABASE_SERVICE_ROLE_KEY` (updated `2026-10-10T05:16:14Z`)
    - `SUPABASE_SERVICE_ROLE_KEY` (updated `2026-10-25T06:20:50Z`)
    - `STAGING_DATABASE_URL` (`preview, development`, updated `2026-10-25T06:32:41Z`)
- **Preview `/api/health` 503 Root Cause (VERIFIED):**
  - Latest ready Preview deployment (`dpl_GAS657DZX1rKCt2Qjm9c79kv3QTh`, `thebreakdown-6p981p6it-...vercel.app`, `commitSha: 810ce696`) returned **`HTTP 503`** (`{"status":"unhealthy","check":"readiness","commitSha":"810ce696091390cadd664033cddd4f1134fd0a77"}`) via authenticated `vercel curl /api/health`.
  - Two causes confirmed:
    1. `lib/health/checker.ts` on `810ce696` only recognized legacy `lvfovvidtowadmnggzzf` (`INACTIVE`) as staging; **Fixed in `security/master-recovery-20261229`** (`KNOWN_STAGING_SUPABASE_REFS` now includes `dsqlehdkyzfscrhfzfjv`).
    2. All 6 Preview Supabase env vars were last updated `2026-10-10` / `2026-10-25` — **two months BEFORE active Staging project `dsqlehdkyzfscrhfzfjv` was created (`2026-12-26T07:44:55Z`)**, proving Preview env vars still point to an older/inactive project and must be rotated by a Vercel Admin to point to `dsqlehdkyzfscrhfzfjv`.

---

## 2. Cloudflare & DNS Verification

- **DNS (`Resolve-DnsName thebreakdown.in`):** Proxied via Cloudflare (`104.21.57.160`, `172.67.164.229`; NS `ishaan.ns.cloudflare.com`, `jewel.ns.cloudflare.com`).
- **Externally Observable Edge Headers (`curl.exe -sSI https://thebreakdown.in/api/health`):**
  - `Server: cloudflare`, `CF-RAY: ...-SIN`, `cf-cache-status: DYNAMIC`, `alt-svc: h3=":443"; ma=86400`
  - `x-vercel-cache: MISS`, `Cache-Control: no-store, max-age=0` on `/api/health`, `strict-transport-security: max-age=2592000`, `x-frame-options: DENY`, `x-content-type-options: nosniff`, `referrer-policy: strict-origin-when-cross-origin`, `permissions-policy: camera=(), microphone=(), geolocation=()`, full `content-security-policy`.
  - Hardened `loginRedirect()` in `middleware.ts` with `AUTHENTICATED_HEADER_POLICY` (`private, no-cache, no-store, must-revalidate`) so unauthenticated redirects from `/admin`, `/radar`, `/preview/*` cannot be cached.
- **Authenticated Dashboard Blocker (`BLOCKED`):** `wrangler whoami` failed (`Not logged in` — expired auth token, `CLOUDFLARE_API_TOKEN` absent). Internal Cloudflare WAF rules, SSL/TLS `Full (strict)` mode, cache rules, and Workers dashboard settings could not be audited directly and require a scoped Cloudflare API token / human login.
