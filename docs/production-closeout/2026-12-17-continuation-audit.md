# The Breakdown OS — Continuation Audit

**Observed:** 2026-12-17 16:15 UTC  
**PR:** #194 — `fix/production-closeout-20261216 -> main`  
**Audited head:** `c4d2589ef6a8c2b96af421a8b0186ad551f89a58`  
**Disposition:** `BLOCKED — SUPABASE EGRESS RESTRICTION + EXTERNAL POLLER + HUMAN RELEASE GATES`

## 1. Supabase live telemetry (read-only)

Queried the one-hour window `2026-12-17T15:15:00Z` through `2026-12-17T16:15:00Z`, using `edge_logs` and `response.status_code = 402`.

### Production — `mskyhaunnlwtwvsqcmav`

| Endpoint | Method | 402 responses | Latest |
|---|---:|---:|---|
| `/rest/v1/stories` | GET | 65 | 16:14:09Z |
| `/rest/v1/fixes` | GET | 3 | 15:30:12Z |
| `/rest/v1/rpc/increment_rate_limit` | POST | 2 | 15:41:04Z |
| `/rest/v1/topics` | GET | 1 | 15:30:06Z |
| `/rest/v1/` | GET | 1 | 15:41:04Z |

The repeated production story request uses `select=*`, is issued by a Node runtime, and originates from AWS/IAD. It continued through the end of the observation window at approximately one-minute intervals. This is consistent with the legacy production reader path identified in earlier reports; PR #194's code fix is not yet serving production.

### Staging — `lvfovvidtowadmnggzzf`

- 10 HTTP 402 responses from Render to `GET /rest/v1/stories?select=id,title,publish_at&status=eq.scheduled...`.
- First observed: 16:06:37Z; latest: 16:14:36Z.
- Source IP observed: `74.220.49.18`; user agent: `node`.
- Requests continue at roughly one-minute intervals. The Render poller is **not confirmed retired** and appears active again.
- One Vercel Edge Functions rate-limit RPC request also returned 402 at 15:50:16Z.

Both Supabase projects still report `ACTIVE_HEALTHY`, but this does not mean the REST gateway is recovered. These logged 402s confirm the egress restriction remains active in both environments.

## 2. Cloudflare live configuration

Read-only lookup of the active `thebreakdown.in` zone found no entrypoint ruleset for `http_request_cache_settings` (Cloudflare API returned 404: no entrypoint ruleset). No live rules, DNS, Worker or cache settings were changed.

## 3. Cache-rule draft hardening

The three-rule draft remains unapplied. The allowlist JSON now excludes requests with `Authorization`, `x-api-key`, `apikey`, any `Cookie` header, and search/preview/draft query parameters. This is required because Cloudflare Cache Rules are stackable and the last matching rule wins for conflicting settings.

The test evaluator was updated to:
- evaluate the last matching rule rather than returning at the first match;
- parse unary `not`;
- test `apikey`, arbitrary cookies, and authenticated requests against the later allowlist.

The Markdown runbook now documents last-match semantics and the duplicated exclusions. Rule expressions are 2,998, 2,414 and 3,445 characters, respectively (under the 4,096-character expression ceiling). The corrected tests have been committed, but the CI run for this exact head was still in progress at audit time; no test pass is claimed here.

## 4. PR and CI state at audit time

- PR #194 remains open and unmerged.
- The current head is `c4d2589ef6a8c2b96af421a8b0186ad551f89a58`.
- Security Scans and Audit Framework Verification completed successfully.
- CI Pipeline and POP-1.0 Production Infrastructure Pipeline were still in progress.
- The Vercel status context was successful for the Preview deployment; this is not evidence of production deployment.
- The formal PR review remains `COMMENTED`; no independent `APPROVED` review is recorded.
- Staging/production health checks, remote migrations, and production deployment are not considered passed.

## 5. Required next actions

1. Permanently suspend or delete the Render cron/worker that polls staging; verify no more requests from `74.220.49.18`.
2. Stop the legacy production poller / old deployment generating one-minute `select=*` requests; deploy only after PR #194 passes all release gates and is independently approved.
3. Wait for and verify Supabase REST quota recovery in both projects; `ACTIVE_HEALTHY` alone is insufficient.
4. Obtain an independent human approval on PR #194.
5. Back up staging, apply forward migrations to staging, validate, then separately back up and authorize production migrations.
6. Verify production deployment and public/private cache behavior after release.
7. Keep Cloudflare rules unapplied until the corrected exact-head CI tests pass and the owner explicitly approves activation.

## Safety

No merge, production deployment, Supabase migration, quota/plan change, Cloudflare rule activation, DNS change, or data deletion was performed in this continuation.
