# Radar Source Reliability & Approval Enforcement Report

**Branch:** `fix/newsroom-production-readiness`  
**Observed Baseline (`mskyhaunnlwtwvsqcmav`):** `public.radar_source_health` (17 sources: 8 healthy, 9 failing); `public.radar_pipeline_runs` (26 total runs, 5 in last 7 days).

## 1. Live 17-Source Probe Findings

A live read-only probe across all 17 configured MP Radar sources (`MP_RADAR_SOURCES`) observed:

- **8 HTML sources returned `200` with `artifacts=1`:** `radar-mpinfo-html`, `radar-rewa-nic`, `radar-rewa-police`, `radar-indore-admin`, `radar-jabalpur-admin`, `radar-gwalior-admin`, `radar-sagar-admin`, `radar-satna-admin`.
- **1 RSS source returned `200` with `artifacts=0`:** `radar-pti-mp-wire` (`ptinews.com/rss/mp.xml`, empty/parser mismatch).
- **2 RSS sources returned `403`:** `radar-pib-national` (`pib.gov.in/RssMain.aspx`), `radar-ani-mp-wire` (`aninews.in/rss/feed/category/national/mp/`).
- **1 RSS source returned `404`:** `radar-naidunia-rss` (`naidunia.com/madhya-pradesh/rss`).
- **1 RSS source returned `500`:** `radar-bhaskar-mp-rss` (`bhaskar.com/rss-feed/2014/`).
- **4 sources failed at transport (`fetch failed`):** `radar-mp-gazette-pdf`, `radar-mp-police-hq`, `radar-indore-police`, `radar-mphc-principal-pdf`.

## 2. Implemented Collector & Pipeline Remediations

1. **Shared Safe Fetcher (`services/radar/collectors/interface.ts`):**
   - Added `fetchWithSafeRedirectsAndRetries()` used by `HtmlCollector`, `RssCollector`, and `PdfCollector`.
   - Enforces `isSafeExternalUrl()` on the initial URL and every manual redirect (`MAX_REDIRECTS = 5`).
   - Wraps the entire fetch + body stream read in `AbortController` with `clearTimeout` in `finally` to prevent timer leaks.
   - Performs bounded retries (`config.maxRetries`, default `2`, capped exponential backoff) ONLY on transient network/timeout errors and HTTP `408`, `429`, `500`, `502`, `503`, `504`.
   - Fails fast without retry on SSRF blocks, invalid redirect protocols, size limit violations, and non-retryable 4xx (`400`, `401`, `403`, `404`, `410`), propagating `CollectorHttpError.httpStatus` to `RadarSourceHealthMonitor`.
2. **Failure Classification Fix (`services/radar/pipeline.ts`):**
   - Stopped coercing `undefined` `result.httpStatus` to `500` in `recordFailure()`, allowing `RadarSourceHealthMonitor.classifyFailure()` to accurately classify transport failures as `DNS_NETWORK_ERROR` / `NETWORK_TIMEOUT` instead of `HTTP_ERROR`.
3. **Editorial Source Approval Enforcement (`services/radar/pipeline.ts`, `services/radar/types.ts`):**
   - `RadarPipeline.poll()` now filters enabled sources to `approvalStatus === 'APPROVED' || approvalStatus === 'ACTIVE'` by default.
   - `PROPOSED`, `PAUSED`, and `RETIRED` sources are skipped and counted in `skippedUnapproved` (with structured `radar_unapproved_sources_skipped` warning log).
   - Added `allowUnapprovedSources?: boolean` in `RadarPipelineOptions` strictly for explicit test/sandbox fixtures.
   - **No `PROPOSED` sources were auto-approved.** Editorial review is required before approving any of the 17 `MP_RADAR_SOURCES`.
