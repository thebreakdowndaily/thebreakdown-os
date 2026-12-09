# Wave 10 — Final Integration Readiness Summary (Issue #156)

**Branch:** `fix/issue-156-wave9-staging-readiness`  
**Integration Target:** `origin/main` (`ce7f004157a356229fd458cbbb9ae175efafc688`)  
**Merge-Tree Status:** Clean (`git merge-tree --write-tree origin/main HEAD` exited `0`, 0 conflicts)

---

## 1. Completed & Verified Offline / Local Gates

- **Wave 1–10 Engineering & Security Hardening:**
  - `F-01`–`F-07`: Canonical story UUID identity, `RepositoryFactory` fail-closed production default, `CanonicalStoryService` privileged client + `is_test_artifact` filtering, API `RssAdapter` + `resume` schema, `037` direct DB write revocation + `F-05` RBAC/suspension checks in crash recovery, `038` outbox lease-token/generation fencing + consumer receipts + `EventBus`/`ISR` error propagation, and `F-07` empty document rejection.
  - `F-09`–`F-12`: `SupabaseStoryRepository.saveStoryOCC` + 60s `publishing` lease, faithful `sourceType` + ranked claims + `'key-numbers'` block, SSRF redirect + 5 MB cap, `DistributedRateLimiter` on `POST /autopilot`, and RBAC ops routes (`GET /[id]`, `GET /outbox/dlq`, `POST /outbox/[id]/requeue`).
  - **Wave 7–8 DNS-Rebinding & SSRF TOCTOU:** `resolveAndPinOutboundHost()`, `createPinnedLookup()` (Node 24 `{ all: true }` contract), `pinnedNodeHttpFetch()` (`agent: false`, Host/SNI/X.509 validation, deadline timer), production `globalThis.fetch` fallback lock, and full IANA IPv4/IPv6 special-purpose classification (`73` tests in `wave8-ssrf-security.test.ts`).
  - **Wave 9–10 Cron & Outbox Recover Hardening:** Constant-time `.trim()` `CRON_SECRET` check (`F-14`), generic internal 500 error redaction in `outbox/recover/handlers.ts`, and `vercel.json` schedule (`*/5 * * * *`).
- **Executable Staging Preflight Harness:** Added `scripts/staging-issue-156-preflight.ts` (self-cleaning disposable smoke tests covering DB, migrations `036`–`038`, PostgREST RLS, `evidence-vault` Storage privacy, API 401/RBAC, and Cron auth/idempotency).

---

## 2. Cron Deployment Implications (`vercel.json`)

- `vercel.json` configures `GET /api/v2/newsroom/autopilot/outbox/recover` on schedule `"*/5 * * * *"`.
- **Important Vercel Platform Constraints:**
  1. Vercel Cron Jobs defined in `vercel.json` are triggered automatically **only on Production deployments**, not on Preview/Staging branch deployments.
  2. A 5-minute cron schedule (`*/5 * * * *`) requires a Vercel **Pro** or **Enterprise** plan (Vercel Hobby limits cron frequency to once daily).
  3. On Staging/Preview deployments, the authorized operator must invoke `/api/v2/newsroom/autopilot/outbox/recover` manually (or via external cron) with `Authorization: Bearer $CRON_SECRET` during validation.

---

## 3. External Dependencies Blocking Live Staging Sign-Off

1. `STAGING_DATABASE_URL` (`ABSENT` in local environment) — blocks live Migration `036` diagnostic inspection & `036`–`038` apply.
2. `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (`ABSENT`) — block live Supabase GoTrue, PostgREST RLS, and `evidence-vault` Storage verification.
3. `CRON_SECRET` & `STAGING_APP_URL` (`ABSENT`) — block live staging Cron & SSRF/workflow smoke execution.
4. External human security & editorial sign-off prior to merging to `main` and deploying to production.
