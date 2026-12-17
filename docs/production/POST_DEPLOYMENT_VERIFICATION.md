# Post-Deployment Verification Ledger — The Breakdown OS

**Updated:** 2026-12-17T14:29Z  
**Live Production URL:** `https://thebreakdown.in` (currently serving pre-PR-#193 commit `9a2e36ac`)  
**PR #194 Branch Preview (Prior Tested):** `https://thebreakdown-58ek53zq0-bholebababhakti108-makers-projects.vercel.app` (`fb216330`)

---

## 1. Live Production Domain Probes (`https://thebreakdown.in` @ `9a2e36ac`)

| Endpoint | HTTP Status | Cache / Security Headers Observed | Assessment |
|---|---:|---|---|
| `GET /api/health?type=liveness` | **200** | `Cache-Control: no-store, max-age=0`, `Server: cloudflare` | Process live on stale SHA `9a2e36ac3e600f575126ab781226911be91e3bed` |
| `GET /api/health` | **503** | `Cache-Control: no-store, max-age=0` | Fail-closed `status: "unhealthy"` due to active Supabase `402` |
| `GET /` | **200** | `x-vercel-cache: STALE`, `cf-cache-status: DYNAMIC`, `Server: cloudflare` | Served cleanly (`129,378` B) |
| `GET https://www.thebreakdown.in/` | **307** | `location: https://thebreakdown.in/` | Domain canonical redirect verified |
| `GET /topic/economy` | **200** | `x-vercel-cache: STALE` | Served cleanly |
| `GET /search?q=india` | **200** | `Cache-Control: private, no-cache, no-store, max-age=0, must-revalidate` | Served cleanly |
| `GET /robots.txt` | **200** | `X-Vercel-Cache: HIT`, `Cf-Cache-Status: REVALIDATED` | Canonical directives intact (`3,671` B) |
| `GET /sitemap.xml` | **200** | `x-vercel-cache: HIT`, `application/xml` | Canonical sitemap intact (`23,965` B) |
| `GET /rss`, `GET /feed.xml` | **200** | `s-maxage=3600, stale-while-revalidate=86400` (`STALE` / `PRERENDER`) | Served cleanly |
| `GET /newsroom` | **307** | `location: /login?redirect=%2Fnewsroom` | Unauthenticated editorial route blocked cleanly |
| `GET /api/stories` | **500** | Unhandled on `9a2e36ac` | Fixed in PR #193/#194 (`200` cached / `503` degraded in Preview) |
| `GET /api/feed` | **500** | Unhandled on `9a2e36ac` | **Fixed on `fix/production-closeout-20261216`** (`503` + `PRIVATE_NO_STORE_HEADER`) |
| `GET /news-sitemap.xml` | **500** | Unhandled on `9a2e36ac` | **Fixed on `fix/production-closeout-20261216`** (`503` + `PRIVATE_NO_STORE_HEADER`) |

---

## 2. Live Vercel Preview Probes (`fb216330`, `dpl_GDsXsUjL8ET531BtGZMxygNpMnMQ`)

Verified via authenticated `npx vercel curl` on `https://thebreakdown-58ek53zq0-bholebababhakti108-makers-projects.vercel.app`:
- `GET /api/health?type=liveness` -> **200** (`commitSha: fb21633013dc1dff5366eee88745e99e0b2e72cd`)
- `GET /api/health` -> **503** (`status: unhealthy`, fail-closed during `402`)
- `GET /api/stories` (anonymous) -> **200** (`Cache-Control: public`, `Vary: Accept-Encoding`, `X-Ratelimit-Limit: 60`)
- `GET /api/stories` (`Authorization: Bearer test`) -> **200** (`Cache-Control: private, no-cache, no-store, must-revalidate`, `Vary: Cookie, Authorization, x-api-key`, **`X-Vercel-Cache: BYPASS`**)
- `GET /` -> **200** (`X-Vercel-Cache: PRERENDER`, `127,915` B)
- `GET /story/mgnrega-reform` -> **200** (`X-Vercel-Cache: PRERENDER`, `93,596` B)

---

## 3. Mandatory Post-Merge Production Acceptance Gate (Unexecuted — Awaits Merge & 402 Reset)

After PR #194 is approved/merged, Staging+Prod migrations applied, and `402` cleared:
1. Confirm `GET https://thebreakdown.in/api/health?type=liveness` matches merged `main` SHA.
2. Confirm `GET https://thebreakdown.in/api/health` returns **`HTTP 200` (`healthy`)**.
3. Confirm `/api/stories`, `/api/feed`, `/news-sitemap.xml`, `/api/v2/stories` return **`HTTP 200`** with zero `500` errors and isolated CDN/private headers.
4. Re-run `npx lighthouse https://thebreakdown.in/` (Desktop & Mobile) to verify updated GA4 CSP eliminates console errors (`best-practices >= 95` target).
