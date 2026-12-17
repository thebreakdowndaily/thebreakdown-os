# Final Production Baseline — The Breakdown OS

**Captured:** 2026-12-17T14:13Z  
**Repository:** `thebreakdowndaily/thebreakdown-os`  
**Worktree:** `C:\newsjack-content\tbos-production-closeout`  
**Branch:** `fix/production-closeout-20261216` (PR #194 targeting `main`, consolidated with stacked PRs #195 & #196)  
**Main Baseline Commit:** `f8c5f218f8a75dda0872523ba0e04968e95d02b9`

---

## 1. Repository & GitHub State

- **Open Pull Requests Inspected:**
  - **PR #194** (`fix/production-closeout-20261216` -> `main`): Production closeout, database reconciliation, egress/circuit-breaker hardening (`OPEN`, `MERGEABLE`, `REVIEW_REQUIRED`).
  - **PR #195** (`fix/public-story-cache-coverage-20261217-release` -> `fix/production-closeout-20261216`, `5eacf18d`): Repository tagged cache + write invalidation + lightweight timeline mapping (CI passed -> integrated onto `fix/production-closeout-20261216`).
  - **PR #196** (`fix/circuit-breaker-stale-epoch-guard-20261217` -> `fix/production-closeout-20261216`, `08967bd7`): Stale-epoch guard across all `DbCircuitBreaker` states (CI passed -> integrated onto `fix/production-closeout-20261216`).
  - Older open PRs (`#190`, `#188`, `#183`, `#179`) predate PR #192/#193/`main` merges.
- **Branch Protection (`main`):** Strict status checks (`Continuous Integration & Release Gates`, `1. Validate & Test (CI)`, `Gitleaks`, `OSV`, `verify`) and `required_approving_review_count: 1` (`dismiss_stale_reviews: true`). Sole GitHub collaborator: `thebreakdowndaily`.
- **Main Workspace Note:** `C:\newsjack-content\thebreakdown-os` sits on an unrelated local branch (`feature/ce-live-001-acceptance`); preserved untouched. All remediation work is strictly isolated in `C:\newsjack-content\tbos-production-closeout`.

## 2. Live Vercel & Cloudflare Baseline (`https://thebreakdown.in`)

- **Vercel Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, team `bholebababhakti108-makers-projects`).
- **Live Production Deployment (`https://thebreakdown.in`):** Still serving stale pre-PR-#193 deployment (`commitSha: 9a2e36ac3e600f575126ab781226911be91e3bed`, `dpl_HXHpc4wrALPU4vuoF76jccGhV8AH`), routing through **Cloudflare CDN/Proxy** (`Server: cloudflare`, `CF-RAY`).
- **Verified Live Production Probe Results (`2026-12-17T14:13Z`):**
  - `GET /api/health?type=liveness` -> `HTTP 200` (`commitSha: 9a2e36ac...`)
  - `GET /api/health` -> `HTTP 503` (`status: unhealthy`, fail-closed due to active Supabase `402`)
  - `GET /api/stories` -> **`HTTP 500`** (pre-PR-#193 unhandled error)
  - `GET /api/feed` -> **`HTTP 500`** (lacked error/quota boundary)
  - `GET /news-sitemap.xml` -> **`HTTP 500`** (lacked error/quota boundary)
  - `GET /api/v2/stories` -> `HTTP 401` (pre-PR-#193 middleware mismatch)
  - `GET /`, `/topic/economy`, `/search?q=india`, `/robots.txt`, `/sitemap.xml`, `/rss`, `/feed.xml`, `/login` -> `HTTP 200`
  - `GET https://www.thebreakdown.in/` -> `HTTP 307` -> `https://thebreakdown.in/`
  - `GET https://thebreakdown.in/newsroom` -> `HTTP 307` -> `/login?redirect=%2Fnewsroom`
- **Cloudflare Workers:**
  - Obsolete Pages project `thebreakdown-website` was already deleted in workflow `feat/cf-reconcile` (`38034455793`).
  - Active cron worker source in repo: `workers/scheduled-publish/` (`thebreakdown-scheduled-publish`, `APP_URL = "https://thebreakdown.in"`, `DRY_RUN = "true"`, cron `"0 * * * *"`). Local shell lacks `CLOUDFLARE_API_TOKEN` (stored in GitHub Secrets).
- **Live Production Lighthouse Baseline (`https://thebreakdown.in/`, 2026-12-17T14:17Z):**
  - Desktop: Performance `90`, Accessibility `95`, Best Practices `73` (GA4 CSP console errors + CF challenge JS deprecations), SEO `100`, LCP `1.5 s`, CLS `0.001`, TBT `0 ms`.
  - Mobile: Performance `87`, Accessibility `95`, Best Practices `73`, SEO `100`, LCP `3.2 s`, CLS `0`, TBT `190 ms`.

## 3. Supabase Live Baseline (`tier_free` Org `pwfzmsccchpaqwwimoih`)

- **Production (`mskyhaunnlwtwvsqcmav`, `ap-south-1`, PG `17.11.0.002`):** `ACTIVE_HEALTHY`, ~`23 MB`, `60` stories; `edge_logs` recorded `2,051` HTTP `402` hits out of `2,056` total (`latest_ts: 2026-12-17T14:15:59.709Z`). Missing `story_production_*` and `gsr_*` tables.
- **Staging (`lvfovvidtowadmnggzzf`, `ap-northeast-2`, PG `17.6.1.127`):** `ACTIVE_HEALTHY`, ~`27 MB`, `344` stories; `edge_logs` recorded `74` HTTP `402` hits out of `84` total (`latest_ts: 2026-12-17T14:15:20.861Z`) from Render poller `74.220.49.18`. Has fenced Autopilot (`036`/`037_auth_hardening`/`038`), missing `gsr_*` tables.
