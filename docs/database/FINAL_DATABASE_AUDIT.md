# Final Database Audit & Supabase Free-Tier Integrity Report

**Date:** 2026-12-17  
**Organization:** `pwfzmsccchpaqwwimoih` (`free` / `tier_free` ONLY)  
**Projects Inspected:** Production `mskyhaunnlwtwvsqcmav` (`ap-south-1`, PG `17.11.0.002`) | Staging `lvfovvidtowadmnggzzf` (`ap-northeast-2`, PG `17.6.1.127`)

---

## 1. Live Database & Quota Reality (2026-12-17T14:15Z)

- Both projects report control-plane status `ACTIVE_HEALTHY`, but REST/Storage HTTP gateways remain actively restricted by **`402 exceed_egress_quota`** under the Free-plan org quota:
  - **Production (`mskyhaunnlwtwvsqcmav`):** `2,051` HTTP `402` hits out of `2,056` logged requests (`99.76%`), latest hit `2026-12-17T14:15:59.709Z`. Database size ~`23 MB` (`60` stories; `45` public). Driven primarily by live Production (`https://thebreakdown.in`) still serving stale pre-PR-#193 code (`9a2e36ac`).
  - **Staging (`lvfovvidtowadmnggzzf`):** `74` HTTP `402` hits out of `84` logged requests, latest hit `2026-12-17T14:15:20.861Z`, driven primarily by external Render worker `74.220.49.18` (`ua: node`). Database size ~`27 MB` (`344` stories; `65` public).
- **Direct Gateway Check:** `GET https://mskyhaunnlwtwvsqcmav.supabase.co/rest/v1/` and Staging root without `apikey` return gateway `401 UNAUTHORIZED_MISSING_API_KEY`; authenticated REST queries return `402 exceed_egress_quota` (`edge_logs` + `/api/health` -> `503 unhealthy`).

---

## 2. Schema Drift & Authoritative Reconciliation Plan

| Object Group | Production (`mskyhaunnlwtwvsqcmav`) | Staging (`lvfovvidtowadmnggzzf`) | Repo Target (`39` migrations) |
|---|---|---|---|
| **Baseline `001`–`035` + SEC-003/004/006** | Applied (`001`–`033`, plus `20261213*` exact SHA matches for `034`/`035` & `btree_gist`) | Branched history (`001`, stubs `030`–`035`, `26` ad-hoc timestamps) | Verified sequential `001`–`037` + 2 monotonic forward migrations |
| **`newsroom.story_production_*` & 8 fenced RPCs** | **MISSING** | **PRESENT** (`036` + `037_auth_hardening` + `038_outbox_fencing`) | Converged idempotently by `20261216161710` (`CF19D3F9684A091C33F93EFED6F76A4D847560311046726A82BC0702533D0C6E`) |
| **`newsroom.gsr_reviewer_profiles`, `assignments`, `events`, triggers** | **MISSING** | **MISSING** | Converged idempotently by `20261216161804` (`9EC71BCA9D26A2A381EDE8590A12CB3BC0FC52589D997684C3F10B44927EA956`) |
| **Collision Warning** | None applied on `036`/`037` | Staging `037` = `story_production_runs_auth_hardening` (collides with Repo `037` GSR) | Resolved strictly via forward-only timestamps (`20261216*`); zero history deletion or blind replay |

**Reconciliation Safety Proven Locally:** `npm run test:migration` (`39/39` migrations + `117/117` PG enforcement assertions) and `npx tsx tests/security/migration-reconciliation.test.ts` (`6/6` simulation paths across Staging-shaped and Production-shaped states) **PASSED**.

---

## 3. Free-Tier Architecture Optimization Controls

1. **Narrow Projections (`STORY_SUMMARY_COLUMNS`, `ENTITY_SUMMARY_COLUMNS`):** Excludes full JSONB blobs (`blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`) on all list surfaces, homepage, topics, feeds, sitemaps, and summary APIs.
2. **PR #195 Repository & Write Invalidation Caching:** `SupabaseStoryRepository` wraps stable unsearched public list/detail/timeline/topic reads in tagged 1-hour Next.js cache (`withPublicCache`, tag invalidation on save/publish/delete).
3. **1-Hour ISR & Public CDN `s-maxage=3600`:** Applied across public content pages and `29+` public GET API/feed routes with strict auth credential isolation (`Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key`).
4. **Circuit Breaker (`DbCircuitBreaker` + PR #196 Epoch Guard):** Zero retries on HTTP `402`, progressive capped per-isolate cooldown (`60s -> 60m`), strict ISO reset timestamp support (`SUPABASE_QUOTA_RESET_AT`), and stale-epoch failure/success protection across `open`, `half_open`, and `closed` states.
5. **Quota Budget Fit:** Once live `https://thebreakdown.in` deploys PR #194 + external Render poller `74.220.49.18` is stopped + billing quota resets, DB size (`23–27 MB` vs `500 MB` Free cap) and cached summary traffic fit cleanly within Supabase Free plan quotas with zero paid dependencies.
