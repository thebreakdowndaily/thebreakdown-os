# Production Closeout — Phase 0 State Snapshot (2026-12-17)

**Captured:** `2026-12-17T06:16Z` (`2026-12-17 11:46 IST`)  
**Worktree:** `C:\newsjack-content\tbos-production-closeout` (clean working tree preserved)

---

## 1. Git & Pull Request State

- **Repository:** `thebreakdowndaily/thebreakdown-os` (`origin`)
- **`origin/main` HEAD:** `f8c5f218f8a75dda0872523ba0e04968e95d02b9`
- **Closeout Branch:** `fix/production-closeout-20261216` (4 commits ahead of `origin/main`, 0 behind)
- **Branch Commits:**
  - `21ce7542de65d8533b3fe5a403c051721ccda62e` — `docs(closeout): record PR #194 review remediation, checks, and preview` (Current HEAD)
  - `4628eba7dca924ab5485bbc851072f0cc6603777` — `fix(closeout): fail closed on transient build and stale outbox operations`
  - `2f03f476dd88180b46a6ce68ef3c67407a8ded41` — `docs(closeout): record PR #194 URL, CI checks, and Vercel Preview deployment`
  - `15ee100ad82904a81bda092874223692845beb7b` — `fix(closeout): resolve Vercel build crash, reconcile autopilot/GSR migrations, and harden health diagnostics`
- **PR #194:** `https://github.com/thebreakdowndaily/thebreakdown-os/pull/194`
  - **State / Mergeability:** `OPEN` / `MERGEABLE`
  - **Review Decision:** `REVIEW_REQUIRED` (no independent `APPROVED` review recorded; only review is `COMMENTED` by `thebreakdowndaily` on `2f03f476`)
  - **Review Threads (GraphQL):** All 3 threads (`PRRT_kwDOTLRuA87FHqgv`, `PRRT_kwDOTLRuA87FHqg9`, `PRRT_kwDOTLRuA87FHqhF`) verified `isResolved: true`.
  - **Branch Protection (`main`):** Requires 1 approving review (`dismiss_stale_reviews: true`) and 5 required status checks (`Continuous Integration & Release Gates`, `1. Validate & Test (CI)`, `Gitleaks — scan changed commits and periodically audit history`, `OSV — block newly introduced dependency vulnerabilities / osv-scan`, `verify`).
  - **Checks on `21ce7542`:** All 5 required checks + `Vercel` + `Vercel Preview Comments` are `SUCCESS`. `2. Verify Staging Deployment Health`, `3. Verify Production Edge Health & Canary Gate`, and `OSV — scheduled/current dependency inventory` are `SKIPPED` (event/schedule gated).

---

## 2. Vercel Project & Deployment State

- **Team:** `bholebababhakti108-makers-projects` (`team_tbFilNFb4UMox6A5vKhdBngZ`)
- **Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`), Root Directory `.`, Node `24.x`, Next.js preset
- **Domain:** `thebreakdown.in`
- **Active Production Deployment:** `dpl_HXHpc4wrALPU4vuoF76jccGhV8AH` (`https://thebreakdown-hs6t6g8he-bholebababhakti108-makers-projects.vercel.app`, `● Ready`, created `Sun Dec 13 2026`, aliases `https://thebreakdown.in`, `thebreakdown-os.vercel.app`) — running pre-PR-#193 commit `9a2e36ac3e600f575126ab781226911be91e3bed`.
- **Latest `main` Production Deployment:** `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` (`https://thebreakdown-177krumbi-bholebababhakti108-makers-projects.vercel.app`, `● Error`).
- **PR #194 Latest Code Preview Deployment (`4628eba7`):** `dpl_5Y67eSGLx6Mp3Bs3459wpa5hxs7E` (`https://thebreakdown-2gs3e4tro-bholebababhakti108-makers-projects.vercel.app`, `● Ready`). Subsequent docs-only commit `21ce7542` had a `Canceled` (`Ignored Build Step`) preview with GitHub check `SUCCESS`.
- **Configured Env Var Names (Values Redacted):** `NEXT_PUBLIC_GA_MEASUREMENT_ID`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_URL`, `SUPABASE_JWT_SECRET`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `POSTGRES_*`, `DATABASE_URL`, `GEMINI_API_KEY`, `AI_PROVIDER`, `CRON_SECRET`, `DATA_PROVIDER`, `CANONICAL_READ_PATH`, `RADAR_ALERT_DRY_RUN`, `RADAR_ALERT_NOTIFICATIONS_ENABLED`, `RADAR_ALERT_WEBHOOK_SECRET`, `RADAR_ALERT_WEBHOOK_URL`, `SENTRY_PROJECT`, `SENTRY_ORG`, `SENTRY_AUTH_TOKEN`, plus Preview `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_DATABASE_URL`.

---

## 3. Live `https://thebreakdown.in` Endpoint Probe (`2026-12-17T06:15:11Z`)

| Endpoint | HTTP Status | Observed Response / Behavior |
|---|---|---|
| `GET /` | `200` | Reachable |
| `GET /api/health` | `503` | `{"status":"unhealthy","check":"readiness","commitSha":"9a2e36ac3e600f575126ab781226911be91e3bed"}` |
| `GET /api/health?type=liveness` | `200` | `{"status":"live","check":"liveness","commitSha":"9a2e36ac3e600f575126ab781226911be91e3bed"}` |
| `GET /story/mgnrega-reform` | `200` | Public story renders |
| `GET /sitemap.xml` | `200` | Reachable |
| `GET /robots.txt` | `200` | Reachable |
| `GET /newsroom` | `307` | Redirects to `/login?redirect=%2Fnewsroom` |

---

## 4. Supabase Platform Status

- **Organization:** `pwfzmsccchpaqwwimoih` (`plan: "free"`, `tier: "tier_free"`)
- **Production (`mskyhaunnlwtwvsqcmav`):** `ap-south-1`, PostgreSQL `17.11.0.002`, platform status `ACTIVE_HEALTHY`, REST/Storage HTTP gateway actively returning `402` (`1,901` `/rest/v1/stories` `402` calls in trailing 24h including `2026-12-17T06:15:59.494Z`).
- **Staging (`lvfovvidtowadmnggzzf`):** `ap-northeast-2`, PostgreSQL `17.6.1.127`, platform status `ACTIVE_HEALTHY`, REST HTTP gateway sharing org `402` restriction.
