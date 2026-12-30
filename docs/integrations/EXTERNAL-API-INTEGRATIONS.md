# External API & Provider Integrations

**Last Revalidated:** 2026-12-29

Every external provider below was discovered directly from `app/`, `components/`, `features/`, `lib/`, `services/`, and Vercel environment inventory.

## 1. Provider Matrix

| Provider | Code Consumer | Required Env Vars | Vercel Prod | Vercel Preview | Failure Mode | Current Status |
|---|---|---|---|---|---|---|
| **Google Gemini AI** | `services/ai/providers/{gemini,factory}.ts`, `app/api/ai/copilot/route.ts` | `GEMINI_API_KEY`, `AI_PROVIDER` (`GEMINI_MODEL`, `GEMINI_TIMEOUT_MS`) | **Configured** | **Not Set** | Throws `AiProviderConfigError` -> HTTP `503` `AI_PROVIDER_UNCONFIGURED`; redacts `AIza...` / `?key=` | `CONFIGURED` (Fail-closed `VERIFIED`; live Edge test `BLOCKED`) |
| **Beehiiv API v2** | `lib/newsletter/provider.ts`, `app/api/newsletter/route.ts` | `BEEHIIV_API_KEY`, `BEEHIIV_PUB_ID` | **Not Set** | **Not Set** | `StubProvider` returns `status: 'unavailable'` -> HTTP `503`; never fakes opt-in | `BLOCKED` (Intentionally Disabled) |
| **Upstash / Redis** | `features/rate-limiting/limiter.ts`, `stores/redis-store.ts` | `UPSTASH_REDIS_REST_URL`/`TOKEN` (or `REDIS_REST_*`) | **Not Set** | **Not Set** | Falls back to `PostgresRateLimitStore`; if both absent in Prod, throws `FATAL_SECURITY_CONFIG` | `NOT_CONFIGURED` (Postgres primary active in Prod) |
| **Google Analytics 4** | `next.config.js` CSP, Vercel Prod env | `NEXT_PUBLIC_GA_MEASUREMENT_ID` | **Configured** | **Not Set** | CSP allows `googletagmanager.com` / `google-analytics.com` | `CONFIGURED` (Live client capture unverified in Preview) |
| **Sentry** | `sentry.{server,edge}.config.ts`, `instrumentation*.ts` | `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT` | **`AUTH_TOKEN` only — DSNs MISSING** | **Not Set** | Telemetry no-ops without runtime DSN | **`FAILED` (Runtime DSN missing)** |
| **Google AdSense** | `components/monetization/AdSlot.tsx` | `NEXT_PUBLIC_ADSENSE_CLIENT` | **Not Set** | **Not Set** | Renders nothing / no script injected when unset | `NOT_CONFIGURED` |
| **PIB Official RSS Feed** | `lib/intelligence/pib-adapter.ts`, `app/api/v2/newsroom/observations/pull` | `PIB_FEED_URL` (defaults to `pib.gov.in`) | Default URL | Default URL | Bounded retries (2), throws `PibFeedError` -> HTTP `502` | `CONFIGURED` (Live pull untested on Staging) |
| **MP Radar Government Sources** | `services/radar/pipeline.ts`, `collectors/security.ts`, `app/api/v2/radar/poll` | `CRON_SECRET` | **Configured** | **Not Set** | SSRF check blocks private/link-local IPs; concurrency lock `409`; PR-fix blocks `reader` API key | `CONFIGURED` (Auth fix `VERIFIED`) |
| **Outbound Alert Webhook** | `services/notifications/transports/webhook.ts` | `RADAR_ALERT_WEBHOOK_URL`, `RADAR_ALERT_WEBHOOK_SECRET`, `RADAR_ALERT_NOTIFICATIONS_ENABLED`, `RADAR_ALERT_DRY_RUN` | **Configured** | **Not Set** | Defaults `DRY_RUN=true`; blocks SSRF IPs; HMAC-SHA256 signed; max 3 retries | `CONFIGURED` (SSRF/fail-closed `VERIFIED`) |
| **GSC / Bing / Edge Logs / OpenAlex** | `lib/seo/external-evidence-providers.ts` | `GOOGLE_SEARCH_CONSOLE_*`, `BING_WEBMASTER_API_KEY`, `CLOUDFLARE_LOGS_API_KEY`, `AUTHORITY_DATA_API_KEY`/`OPENALEX_API_KEY` | **Not Set** | **Not Set** | Returns `NOT_CONFIGURED` / `NOT_TESTED` when keys absent | **`FAILED` Defect:** `lines 88–303` return hardcoded placeholders if env vars are ever set! |

## 2. Critical Remediation Required Before Enabling `lib/seo/external-evidence-providers.ts`

Inspection of `lib/seo/external-evidence-providers.ts` (`lines 88–101`, `155–169`, `240–250`, `290–303`) revealed that `GoogleSearchConsoleProvider`, `BingWebmasterProvider`, `CrawlerTelemetryProvider`, and `AuthorityDataProvider` return hardcoded `INDEXED_CONFIRMED` / `crawler_bot_access: true` / `{ backlinkCount: 15, referringDomains: 4 }` objects whenever credentials are supplied, rather than calling external HTTP endpoints. While currently safe because none of those API keys exist in Vercel (so all four return `NOT_CONFIGURED` / `NOT_TESTED`), **do not provision credentials for those four providers until real API HTTP clients replace the placeholder blocks.**
