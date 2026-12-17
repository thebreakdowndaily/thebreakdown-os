# Master Remediation Tracker — The Breakdown OS

**Last Updated:** 2026-12-17  
**Active PR / Branch:** `https://github.com/thebreakdowndaily/thebreakdown-os/pull/194` (`fix/production-closeout-20261216`)

---

| ID | Severity | Component | Defect / Finding | Resolution / Action | Status |
|---|---|---|---|---|---|
| **REM-001** | **P0** | Supabase Free-Plan Egress (`402`) | Live `402 exceed_egress_quota` actively blocking REST gateways on Prod (`mskyhaunnlwtwvsqcmav`) & Staging (`lvfovvidtowadmnggzzf`); live `/api/health` returns `503` | Application egress reduced (~90% list payload reduction, 1h ISR, CDN `s-maxage=3600`, PR #195 repo cache, `DbCircuitBreaker`). **Requires owner Dashboard billing reset check** | **Blocked (External Quota Reset)** |
| **REM-002** | **P0** | External Staging Poller (`74.220.49.18`) | External Render `node` worker still polling Staging `/rest/v1/stories` & `/storage/v1/bucket` (`74` `402` hits observed) | Confirmed `0` occurrences in Git; requires owner action on Render dashboard + key rotation | **Blocked (Owner External Action)** |
| **REM-003** | **P0** | DB Migration Drift (`036`–`038`, GSR) | Production lacks Autopilot + GSR tables; Staging lacks GSR tables and collides on `037` | Forward migrations `20261216161710` & `20261216161804` validated locally (`39/39`, `117/117` PG assertions, `6/6` reconciliation). Awaiting owner authorization after `402` clears | **Blocked (Owner DDL Auth)** |
| **REM-004** | **P0** | Production Deployment Staleness | `https://thebreakdown.in` still serves `9a2e36ac` (`dpl_HXHpc4wrALPU4vuoF76jccGhV8AH`), missing PR #193/#194/#195/#196 fixes | Consolidated branch builds cleanly; requires independent GitHub `APPROVED` review & merge on PR #194 | **Blocked (PR Approval)** |
| **REM-005** | **P1** | API Write RBAC (`v1`/`v2` routes) | 15+ taxonomy, dataset, media, graph write routes accepted any valid `x-api-key` without role/permission enforcement | Enforced `requireApiPermission('story.update'/'story.delete', request)` + fixed `x-api-key` precedence & explicit scoped key permissions | **Fixed & Verified** |
| **REM-006** | **P1** | `isDemoMode()` Elevation Boundary | Auto-enabled `DEMO_USER` whenever Supabase public URL missing outside `NODE_ENV=production` | Restricted strictly to `NODE_ENV === 'development' && !VERCEL_ENV && APP_ENV !== 'staging'` | **Fixed & Verified** |
| **REM-007** | **P1** | Live `HTTP 500` on Feeds & News Sitemap | `https://thebreakdown.in/api/feed` & `/news-sitemap.xml` (plus cold `/rss`, `/feed.xml`) crashed `500` on `402` | Wrapped `/api/feed`, `/news-sitemap.xml`, `lib/rss/generator.ts`, and 7 single-item GET routes with `serverError()` (`503` + `PRIVATE_NO_STORE_HEADER`) & CDN cache headers | **Fixed & Verified** |
| **REM-008** | **P1** | PR #195 & PR #196 Integration | Improvements in stacked PRs #195 (repo cache/timeline) & #196 (breaker all-state stale epoch) were unmerged into #194 | Merged cleanly into `fix/production-closeout-20261216`; verified with Vitest | **Fixed & Verified** |
| **REM-009** | **P2** | Lighthouse Best Practices (`73`) / GA4 CSP | Missing `analytics.google.com` in `connect-src` + Google Signals triggered browser CSP console errors on `https://thebreakdown.in/` | Updated `next.config.js` `connect-src` and disabled Google Signals in `app/layout.tsx`; Cloudflare `challenge-platform` JS deprecations noted at edge | **Fixed in Code (Verify Post-Deploy)** |
| **REM-010** | **P2** | Baseline Image/Live DB Vitest Failures | `4` files (`11` tests) fail without weakening image approval governance or adding `.env.local` live DB creds | Diagnosed exact root causes; preserved image safety gates (`check:images` `56/56` passed); documented baseline failures transparently | **Classified (Governance Preserved)** |
