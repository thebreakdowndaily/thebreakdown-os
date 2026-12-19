# Vercel Deployment & Live Edge Verification (Phase 6)

**Date:** 2026-12-17  
**Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, team `team_tbFilNFb4UMox6A5vKhdBngZ` / `bholebababhakti108-makers-projects`)  
**Production Domain:** `https://thebreakdown.in`

---

## 1. Deployment Parity Matrix (Observed Baseline Prior to Final Closeout Push)

| Deployment Target | Deployment ID | Status | Commit SHA | Notes |
|---|---|---|---|---|
| **Live Production** (`https://thebreakdown.in`) | `dpl_HXHpc4wrALPU4vuoF76jccGhV8AH` | `● Ready` (created 2026-12-13) | `9a2e36ac3e600f575126ab781226911be91e3bed` | **STALE:** Serves pre-PR-#193 code; accounts for remaining ~1,838 `/rest/v1/stories` `402` calls/day & unhandled `/api/stories` `500` errors |
| **Latest `main` Prod Build** | `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` | `● Error` (2026-12-16) | `f8c5f218...` (`main`) | Previously failed before PR #194 build fallback remediation |
| **PR #194 Preview** (`thebreakdown-6u5qcx4n8-...vercel.app`) | `dpl_AnfAxAS2aAd2dvz2Kr5C81zHEuhz` | `● Ready` | `2ef8dc8b32e38c6584d68f289e8547b95aeeceb2` | Validated via authenticated `vercel curl` prior to closeout push; post-push Preview verification executed separately upon CI completion |

---

## 2. Live HTTP Probe Comparison

### Production (`https://thebreakdown.in` — serving `9a2e36ac`)
| Endpoint | HTTP Status | Observed Headers / Response | Diagnosis |
|---|---:|---|---|
| `GET /api/health?type=liveness` | **200** | `commitSha: 9a2e36ac...`, `Cache-Control: no-store, max-age=0` | Process alive on old release |
| `GET /api/health` | **503** | `status: unhealthy`, `commitSha: 9a2e36ac...` | Fail-closed due to active Supabase `402` |
| `GET /` | **200** | `Cache-Control: public, max-age=0, must-revalidate` | Served via ISR/cached HTML |
| `GET /story/mgnrega-reform` | **200** | Content rendered | Served cleanly |
| `GET /api/stories` | **500** | Unhandled server error | Pre-PR-#193 route lacks `serverError()` 503 degradation |

### PR #194 Preview (`dpl_AnfAxAS2aAd2dvz2Kr5C81zHEuhz` — serving `2ef8dc8b`, via `vercel curl --yes`)
| Endpoint | Auth Context | HTTP Status | Observed Headers / Behavior |
|---|---|---:|---|
| `GET /api/health?type=liveness` | Preview SSO | **200** | `commitSha: 2ef8dc8b...`, `X-Vercel-Cache: MISS`, zero rate-limit headers |
| `GET /api/health` | Preview SSO | **503** | `status: unhealthy` (correctly fails closed under Supabase `402`) |
| `GET /` | Preview SSO | **200** | `X-Vercel-Cache: PRERENDER` (`127,915` B) |
| `GET /story/mgnrega-reform` | Preview SSO | **200** | `X-Vercel-Cache: PRERENDER` (`93,596` B) |
| `GET /api/stories` | Anonymous (`vercel curl`) | **200** | `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, `Vary: Accept-Encoding`, `X-Ratelimit-Limit: 60` |
| `GET /api/stories` | `Authorization: Bearer test` | **200** | `Cache-Control: private, no-cache, no-store, must-revalidate`, `Vary: Cookie, Authorization, x-api-key`, **`X-Vercel-Cache: BYPASS`** |

---

## 3. Environment Variable Parity Audit (`vercel env ls`, Names Only)

Verified required environment variables without reading values:
- `Production`: `DATA_PROVIDER`, `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `GEMINI_API_KEY`, `AI_PROVIDER`, `CRON_SECRET`, `RADAR_ALERT_DRY_RUN` present (`DRY_RUN` mode preserved).
- `Preview`: `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_DATABASE_URL`, `SUPABASE_*` present (`DATA_PROVIDER` scoped to Production only).

*Deployment Restriction:* Production deployment must NOT be promoted until Supabase Free-plan `402` clears, external Render poller `74.220.49.18` stops, pending Staging & Production migrations are authorized and applied, and PR #194 receives independent `APPROVED` review.
