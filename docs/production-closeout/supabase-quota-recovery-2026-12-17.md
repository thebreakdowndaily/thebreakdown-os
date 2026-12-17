# Supabase Quota Recovery Assessment (2026-12-17)

**Organization:** `pwfzmsccchpaqwwimoih` (`hello@thebreakdown.in's Org`)  
**Current Plan:** `free` (`tier_free`)  
**Production Project:** `mskyhaunnlwtwvsqcmav` (`thebreakdown-production`, `ap-south-1`, `ACTIVE_HEALTHY`)  
**Staging Project:** `lvfovvidtowadmnggzzf` (`the-breakdown-fact-check`, `ap-northeast-2`, `ACTIVE_HEALTHY`)

---

## 1. Current Restriction Status (Freshly Verified 2026-12-17)

The HTTP `402 exceed_egress_quota` restriction is **still actively enforced**.

- Live Production `/api/health` at `2026-12-17T06:15:11Z` returned HTTP `503 unhealthy`.
- Production `edge_logs` confirmed live REST `402` responses continuing up to `2026-12-17T06:15:59.494Z`:
  `GET | 402 | /rest/v1/stories?select=*&status=eq.published&is_test_artifact=eq.false... | node`.
- Staging `edge_logs` confirmed `402` responses across both PostgREST (`/rest/v1/stories`, `/rest/v1/`) and Storage (`/storage/v1/status`, `/storage/v1/bucket`). Note: `/storage/v1/bucket` intermittently returned `200` (`2` hits) while REST endpoints remained blocked with `402`.

---

## 2. Available Resource & 24-Hour Log Breakdown

### Physical Database & Storage Footprint (Not Exceeded)

| Project | Postgres DB Size | Total Stories / Public | Topics / Fixes / Entities | Storage Objects / Size |
|---|---|---|---|---|
| Production (`mskyhaunnlwtwvsqcmav`) | `23 MB` (`24,065,715` bytes) | `60` / `45` | `15` / `6` / `42` | `7` / `480,725` bytes (`0.46 MB`) |
| Staging (`lvfovvidtowadmnggzzf`) | `27 MB` (`28,789,907` bytes) | `344` / `65` | `15` / `6` / `42` | `142` / `67,579,043` bytes (`64.45 MB`) |

Both database storage (Free limit: 500 MB) and file storage (Free limit: 1 GB) are well below limits.

### Production `edge_logs` (Trailing 24h ending `2026-12-17T06:16Z`)

| Endpoint | HTTP Status | 24h Request Count | User-Agent | Notes |
|---|---|---|---|---|
| `/rest/v1/stories` | `402` | `1,901` | `node` | Top `select=*` ISR / route queries (up from `1,620` on Dec 16) |
| `/rest/v1/topics` | `402` | `80` | `node` | Uncached topic directory/detail scans |
| `/rest/v1/rpc/increment_rate_limit` | `402` | `58` | `Vercel Edge Functions` | Edge middleware `/api/*` rate limiting |
| `/rest/v1/` | `402` | `52` | `node` | `/api/health` readiness probes |
| `/rest/v1/fixes` | `402` | `46` | `node` | Uncached fixes directory queries |
| `/rest/v1/entities` | `402` | `5` | `node` | Entity lookups |
| `/rest/v1/pipeline_metrics` | `402` | `2` | `node` | Newsroom metrics read |
| `/rest/v1/radar_content_fingerprints` | `402` | `1` | `node` | Radar fingerprint check |
| `/rest/v1/radar_source_health` | `402` | `1` | `node` | Radar health check |
| `/storage/v1/status` | `402` | `1` | `curl/8.23.0` | Storage probe |

- **HTTP `429` count (24h):** `0` (Prod & Staging).
- **HTTP `5xx` count (24h):** `0` (Prod & Staging).
- **Hourly Production `402` cadence:** `64–257` blocked requests/hour continuously across all 24 hours (`2026-12-16T06:00Z` through `2026-12-17T06:00Z`).
- **Highest-volume origins:** `Amazon Data Services Northern Virginia` (`iad1` Vercel serverless/ISR `node` functions hitting `?select=*`) and `Amazon Technologies Inc.`.

*Important Telemetry Boundary:* Gateway HTTP `402` counts measure rejected requests attempting to query Supabase while restricted, **not** actual billed egress bytes. Exact cached egress GB, uncached egress GB, and billing cycle reset date are exposed only in the Supabase Billing Dashboard (`Organization -> Settings -> Usage`), which is outside read-only SQL/MCP inspection.

---

## 3. Root Cause of Egress Quota Exhaustion

Cumulative `pg_stat_statements` telemetry on Production (`mskyhaunnlwtwvsqcmav`) proves why the Free egress cap was crossed prior to gateway lock:
- `public.topics` full table scans: `57,680` calls (`ORDER BY name ASC`) + `23,229` slug queries
- `public.stories` full-row `select('*')` (including JSONB `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`): `42,811` public queries + `39,285` all-status queries = `82,096` full-row scans
- `public.entities` slug lookups (`select('*')`): `31,085` calls

Although **PR #193** (`STORY_SUMMARY_COLUMNS`, 1-hour ISR, taxonomy `withPublicCache`) merged into `main`, Production `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` failed during `next build` when `/country/[slug]` hit `402`. Consequently, `https://thebreakdown.in` is still serving **pre-PR-#193** commit `9a2e36ac`, continuing to generate unprojected `?select=*` REST requests on every route hit/revalidation (`64–257` req/hr).

---

## 4. Recovery Options, Trade-offs & Cost Uncertainties

| Option | Recovery Time | Trade-offs & Risks | Cost Implications |
|---|---|---|---|
| **Option A — Upgrade Org `pwfzmsccchpaqwwimoih` to Supabase Pro** | **Immediate** gateway restoration once upgraded | Immediate unblocking allows Vercel to deploy PR #193 + PR #194 egress savings (`STORY_SUMMARY_COLUMNS`, `revalidate=3600`), then run Staging & Production GSR/outbox verification. Requires spend-cap review so unexpected spikes do not incur unmanaged overage. | Supabase Pro base fee + compute for active projects beyond plan compute credits + any metered egress overage (exact invoice/cycle amounts must be confirmed by Owner in Dashboard before authorizing). |
| **Option B — Wait for Free Cycle Reset** | Blocked until next monthly reset date (unverified via API) | Production readiness stays `503` and Staging/Prod live auth/GSR tests remain blocked until reset. Risk of immediately burning the new Free cycle if PR #194 isn't deployed to stop `select('*')` on `https://thebreakdown.in` as soon as the gateway opens, or if Render polling isn't stopped. | `\$0` recurring plan fee, but high availability downtime (`503` readiness & failed dynamic DB reads) for the entire wait period. |

---

## 5. Exact Required Owner Action

1. Open Supabase Dashboard -> Organization `pwfzmsccchpaqwwimoih` (`hello@thebreakdown.in's Org`) -> **Settings -> Usage & Billing**.
2. Record exact **Cached Egress**, **Uncached Egress**, and **Billing Cycle Reset Date**.
3. Authorize either:
   - **Pro Plan Upgrade** (recommended if immediate restoration is desired, with spend cap configured), **or**
   - Waiting until the verified billing reset date.
4. Immediately after quota clearance: promote Staging migrations, run live auth GSR tests, merge PR #194 so Vercel deploys `STORY_SUMMARY_COLUMNS` + 1h ISR + build fallback to `https://thebreakdown.in`, and observe zero `402` responses for 30 minutes.
