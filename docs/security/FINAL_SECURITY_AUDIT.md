# Final Security Audit — The Breakdown OS

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216`  
**Audit Scope:** Application code, authentication/RBAC, API surface, CSP/headers, RLS, Cloudflare/Vercel edge configuration, Supabase Free-tier security advisors, dependencies, and secrets scanning.

---

## 1. Executive Security Summary

- **Critical / High Code Vulnerabilities Identified & Resolved in This Pass:** `2`
  1. **P1 — Missing Route-Level RBAC (`requireApiPermission`) on Taxonomy, Dataset, Media, and Graph Mutation Endpoints:** `middleware.ts` validates that an `x-api-key` exists and is unrevoked, but does **not** enforce role or key-scope permissions. Prior to this remediation, 17+ `POST`/`PUT`/`DELETE` handlers (`app/api/v1/{topics,fixes,entities,timelines,datasets,media}/*`, `app/api/v2/{topics,fixes,entities,timelines,graph/nodes}/*`) accepted any valid key (including `reader`/`guest`/`researcher`) or fell back to `DEMO_USER` via `isDemoMode()` and executed service-role database writes.
  2. **P1 — `x-api-key` Precedence & Overbroad `isDemoMode()` Fallback (`features/auth/require-role.ts`, `features/auth/demo.ts`):**
     - `requireApiPermission()` previously called `getCurrentPrincipal()` before checking `request.headers.get('x-api-key')` and dropped `res.key.permissions` (while setting `isSuperAdmin: true` for all `owner` keys even when scoped).
     - `isDemoMode()` returned `true` whenever `NEXT_PUBLIC_SUPABASE_URL` was absent and `NODE_ENV !== 'production'`, exposing Preview/staging/script runtimes to implicit `DEMO_USER` (`editor`) elevation.
- **External / Infrastructure Security Items Remaining (Owner Action Required):**
  1. **`auth_leaked_password_protection` WARN** on both Supabase Production (`mskyhaunnlwtwvsqcmav`) and Staging (`lvfovvidtowadmnggzzf`) Auth configurations.
  2. **Production Migration Promotion Needed (`20261216161710` & `20261216161804`):** Production lacks fenced Autopilot RPCs and authenticated GSR ledger tables/triggers; Staging lacks GSR tables and has RLS disabled on `newsroom.signing_keys` (`15` `rls_enabled_no_policy` INFO notices).
  3. **Production Deployment Staleness:** `https://thebreakdown.in` currently serves pre-PR-#193 commit `9a2e36ac` (exposing `/api/stories`, `/api/feed`, and `/news-sitemap.xml` HTTP `500` errors on Supabase `402`), until PR #194 is approved and merged.
  4. **Staging External Render Poller Key Hygiene:** External Render host `74.220.49.18` holds a legacy Staging credential hitting `/rest/v1/stories` & `/storage/v1/bucket`. Rotate after decommissioning on Render.

---

## 2. Remediations Applied & Verified

| Control Area | Vulnerability / Gap | Fix Implemented | Regression Verification |
|---|---|---|---|
| **API RBAC Enforcement (`Issue #73`)** | `v1`/`v2` taxonomy, fix, entity, timeline, dataset, media, and graph mutation endpoints lacked `requireApiPermission` checks (`401`/`403`) | Enforced `requireApiPermission('story.update', request)` on `POST`/`PUT` and `requireApiPermission('story.delete', request)` on `DELETE` across 15+ route files | `tests/security/api-rbac-and-feed-resilience.test.ts`, `tests/dataset-e2e.test.ts` (`70/70`), `tests/security/api-security.test.ts` (`45/45`) |
| **API Key Scope & Precedence** | Explicit `x-api-key` was shadowed by session/demo fallback; scoped `permissions` were dropped | Verified `x-api-key` first (failing closed `401` on invalid keys), passed `permissions`, and disabled `isSuperAdmin` when explicit permissions are scoped | `tests/security/api-rbac-and-feed-resilience.test.ts` (scoped `owner` key `['story.read']` rejected with `403` on writes) |
| **Demo Mode Containment** | `isDemoMode()` active outside local `development` whenever `NODE_ENV !== 'production'` | Restricted `isDemoMode()` strictly to `noSupabase && NODE_ENV === 'development' && !VERCEL_ENV && APP_ENV !== 'staging'` | `tests/dataset-e2e.test.ts` (`401` unauthenticated), `tests/newsroom-remediation.test.ts` (`13/13`) |
| **Error & CDN Cache Isolation** | Error responses and legacy single-item routes risked caching or leaked `500`s | `serverError()` stamps `Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key`; `/api/feed`, `/news-sitemap.xml`, RSS return `503` + `PRIVATE_NO_STORE_HEADER` on quota/breaker trip | `tests/security/api-rbac-and-feed-resilience.test.ts`, `tests/free-tier-resilience.test.ts` (`15/15`), live Preview `vercel curl` |
| **CSP / Analytics Headers** | Browser console CSP blocked GA4 endpoints (`analytics.google.com`, Google Signals beacons), lowering Lighthouse Best Practices to `73` | Updated `next.config.js` `connect-src` (`https://analytics.google.com https://*.analytics.google.com`) and disabled Google Signals in `app/layout.tsx` (`allow_google_signals: false, allow_ad_personalization_signals: false`) | Verified `tsc`, `eslint`, `next build` |
| **Secrets & Dependency Scans** | Continuous scanning | Gitleaks (`0` leaked secrets) + OSV Scanner (`0` newly introduced dependency vulns) passed in CI on PR #194 | GitHub Actions `Security Scans` (`Gitleaks` + `OSV`) |

---

## 3. OWASP & Supabase Security Verification Matrix

- **RLS & Authorization:** Verified via `npm run test:security` (`rls 75/75`, `sec-003 78/78`, `intel-auth 1222/1222`, `auth-regression 30/30`, `auth-redirect 9/9`) and `npm run test:migration` (`117/117` direct PostgreSQL assertions on isolated container).
- **CSRF / Open Redirect / SSRF:** Protected `app/login` redirects validate same-origin pathname (`loginRedirect()` in `middleware.ts`), server collectors block link-local/private IP SSRF (`services/radar/collectors/security.ts`), cron routes enforce constant-time `CRON_SECRET` Bearer validation + HTTPS `https://thebreakdown.in` origin allowlist (`canonicalPublishEndpoint` in `services/editorial/schedule-cf.ts`), and webhook signatures validate HMAC secrets at route boundaries.
- **Password Policy Honesty (`lib/security/password-policy.ts`):** Local password strength rules are clearly separated (`LOCAL_PASSWORD_POLICY_VERSION = '2026-12-16-local-v1'`) without falsely claiming live HIBP k-anonymity integration.
