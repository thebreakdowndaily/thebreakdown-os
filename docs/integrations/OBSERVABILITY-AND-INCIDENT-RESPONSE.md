# Observability & Incident Response

**Last Revalidated:** 2026-12-29

## 1. Current Operational Visibility Matrix

| Signal | Mechanism Verified in Code & Live Env | Live Status | Gap / Action |
|---|---|---|---|
| **Application Uptime & Readiness** | `GET /api/health` ([lib/health/checker.ts](../../lib/health/checker.ts)) — supports `?type=liveness` and `?type=readiness`; validates same-env Supabase REST root HTTP `200`; public payload limited to `{status, check, commitSha, timestamp}` | `VERIFIED` on Prod (`200 OK`, `3d92c345`); `BLOCKED` on Preview | Update Preview env vars + merge PR #219 (`dsqlehdkyzfscrhfzfjv` recognition) |
| **Detailed Diagnostics** | Gated via `HEALTH_CHECK_SECRET`, `CRON_SECRET`, or service-role bearer (`isAuthorizedMonitoring`) | `CONFIGURED` | Provision monitoring secret in CI/ops alerting |
| **Request Traceability** | `lib/infrastructure/observability.ts` (`X-Request-Id`, `durationMs`, structured JSON `traceLog`) | `CONFIGURED` in code | Ensure routes consistently attach correlation IDs |
| **Error Tracking (`Sentry`)** | `sentry.{server,edge}.config.ts`, `instrumentation.ts`, `instrumentation-client.ts`, `next.config.js` `withSentryConfig` | **`FAILED` at runtime on Vercel** | `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` exist in Prod, **but `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN` are missing**! |
| **Web Analytics (`GA4`)** | `NEXT_PUBLIC_GA_MEASUREMENT_ID` (`production` Vercel env), CSP `connect-src` / `script-src` | `CONFIGURED` (Prod) | Verify consent & event delivery in Preview once promoted |
| **Cron & Worker Records** | Structured JSON logs in `workers/scheduled-publish/index.ts`; DB `radar_pipeline_runs`, `publication_gate_log`, `newsroom.*` | `CONFIGURED` | Live Staging cron execution unrun |
| **Alerting (`WebhookTransport`)** | `RADAR_ALERT_WEBHOOK_*` configured in Prod; HMAC-SHA256 signed + SSRF guard | `CONFIGURED` (`DRY_RUN=true` safe default) | Confirm destination endpoint & live delivery in Staging |
| **Auth / Security Audit** | `logSecurityEvent`, `rateLimiter.applyHeaders` (`x-ratelimit-*` observed on `/api/health`) | `VERIFIED` (headers live) | Centralize alert thresholds for sustained 401/403/429/503 spikes |

## 2. Secret-Logging Hygiene

Verified in source:
- `/api/health` never leaks database URLs or secrets to unauthenticated callers.
- `services/ai/providers/gemini.ts` `sanitizeErrorMessage()` strips `AIza...`, `?key=`, and `apiKey`.
- `WebhookTransport` signs payloads via HMAC-SHA256 without embedding `signingSecret`.
- `scripts/verify-deployment-health.ts` & CI never print `CRON_SECRET` or service-role keys.
