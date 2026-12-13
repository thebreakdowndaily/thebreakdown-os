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

1. **Shared Safe Fetcher & SSRF Guard (`services/radar/collectors/security.ts`, `services/radar/collectors/interface.ts`):**
   - Hardened `isSafeExternalUrl()` and `isPrivateOrReservedIp()` to block IPv6 loopback (`::1`), link-local (`fe80::/10`), unique-local (`fc00::/7`), zone IDs, CGNAT (`100.64.0.0/10`), and IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:7f00:1`, `::ffff:169.254.169.254`, NAT64).
   - Added `validateExternalUrlWithDns()` to block private/reserved DNS resolutions and detect DNS-rebinding flips before initial requests and every redirect hop.
   - `fetchWithSafeRedirectsAndRetries()` cancels 3xx redirect response bodies before following the next hop, cancels response bodies on `Content-Length` or streaming size-limit violations, cleans up `AbortController` timers and `reader` streams in `finally`, and respects valid `Retry-After` headers on `429`/`503`.
   - Fails fast without retry on SSRF blocks, invalid redirect protocols, size limit violations, and non-retryable 4xx (`400`, `401`, `403`, `404`, `410`), propagating `CollectorHttpError.httpStatus` to `RadarSourceHealthMonitor`.
2. **Failure Classification Fix (`services/radar/pipeline.ts`):**
   - Stopped coercing `undefined` `result.httpStatus` to `500` in `recordFailure()`, allowing `RadarSourceHealthMonitor.classifyFailure()` to accurately classify transport failures as `DNS_NETWORK_ERROR` / `NETWORK_TIMEOUT` instead of `HTTP_ERROR`.
3. **Editorial Source Approval Enforcement & Zero-Source Operational Blocker (`services/radar/pipeline.ts`, `services/radar/types.ts`, `app/api/v2/radar/poll/route.ts`):**
   - `RadarPipeline.poll()` filters enabled sources to `approvalStatus === 'APPROVED' || approvalStatus === 'ACTIVE'` by default.
   - Reports `totalConfiguredSources`, `enabledSources`, `approvedAndActiveSources`, `skippedProposedSources`, `sourcesRequiringEditorialApproval`, `sourcesPolled`, `successfulContentExtractions`, and `archiveFailures`.
   - When `approvedAndActiveSources === 0`, `RadarPipeline.poll()` returns `status: 'blocked'` with `operationalBlocker: 'ZERO_ELIGIBLE_SOURCES: ...'` and `/api/v2/radar/poll` returns HTTP `503` instead of silently appearing healthy.
   - **No `PROPOSED` sources were auto-approved.** Editorial review is required before approving any of the 17 `MP_RADAR_SOURCES`.
