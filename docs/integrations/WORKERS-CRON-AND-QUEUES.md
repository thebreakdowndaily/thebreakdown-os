# Workers, Cron Jobs & Queue Processing

**Last Revalidated:** 2026-12-29

## 1. Scheduled Jobs & Worker Inventory

| Component | Schedule | Trigger / Entry Point | Auth / Security | Idempotency & Concurrency | Persistence / State | Status |
|---|---|---|---|---|---|---|
| **PIB Official Feed Pull** | `0 6 * * *` (Vercel Cron) | `/api/v2/newsroom/observations/pull` (`GET`/`POST`, `maxDuration=60`) | `isValidCronRequest(req)` (`CRON_SECRET` Bearer) | Deduplicates on `canonicalUrl` SHA-256 (`pullPibObservations`), detects feed rotation gaps | `NewsroomIntelligenceCore` + Postgres/file state | `CONFIGURED` (Auth `401` tested; live Staging run `BLOCKED`) |
| **MP Radar Discovery Poll** | `0 18 * * *` (Vercel Cron) | `/api/v2/radar/poll` (`GET`/`POST`, `maxDuration=60`) | `CRON_SECRET` Bearer **OR** `requireApiPermission('intel.newsroom')` *(fixed from any-API-key bug)* | PostgreSQL concurrency lock `409 Conflict`, SSRF check on source URLs | `radar_pipeline_runs`, `radar_poll_locks`, `radar_source_health`, `radar_content_fingerprints`, `radar_latency_records` | `CONFIGURED` (RBAC fix + `401`/`403`/`200`/`409` unit tests `VERIFIED`; live Staging `BLOCKED`) |
| **Scheduled Publish Cloudflare Worker** | `0 * * * *` (CF Cron) | `workers/scheduled-publish/` -> `services/editorial/schedule-cf.ts` -> `/api/editorial/publish-due(/preflight)` | Bearer `CRON_SECRET` to HTTPS `https://thebreakdown.in` only | Defaults `DRY_RUN="true"` -> read-only `/preflight`; rejects non-`thebreakdown.in` `APP_URL`; editorial gates enforced server-side | `editorial_schedule`, `publication_gate_log`, fenced publish SQL | `CONFIGURED` (Build & fail-closed tests `VERIFIED`; CF dashboard `BLOCKED`) |
| **Topic Autopilot Outbox** | API `/api/v2/newsroom/autopilot/*` | `services/editorial/topic-autopilot.ts` | Session + `can(principal, 'story.create' / 'intel.newsroom')` | Transactional outbox + concurrency run claim (`fn_autopilot_claim_or_create_run`, `fn_autopilot_claim_outbox_effects`, `fn_autopilot_record_consumer_receipt`) | `newsroom.*` Postgres tables (`SECURITY DEFINER` RPCs) | `CONFIGURED` (Code `VERIFIED`; live Staging run `BLOCKED` pending `040`) |
| **Webhook Alert Dispatcher** | Outbox / Alert events | `services/notifications/transports/webhook.ts` | HMAC-SHA256 signature (`RADAR_ALERT_WEBHOOK_SECRET`) | Bounded 3 retries with exponential backoff (`100ms–1000ms`), `5s` timeout, SSRF guard, `DRY_RUN=true` default | `radar_notification_deliveries` | `CONFIGURED` (`SSRF` `VERIFIED`; live target delivery `BLOCKED`) |
