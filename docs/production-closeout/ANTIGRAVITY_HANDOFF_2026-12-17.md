# Antigravity Execution Handoff — The Breakdown OS
**Date:** 2026-12-17  
**Repository:** thebreakdowndaily/thebreakdown-os  
**Base:** fix/production-closeout-20261216 @ 28ca0733c6a2733f648b182d43ccf470e91d71dd  
**Production:** https://thebreakdown.in  
**Hard constraint:** Supabase Free only. No paid services, add-ons, Redis, or plan upgrades.

## Mission
Complete the remaining engineering and operational release gates locally in Antigravity. Preserve canonical story identity, evidence/audit history, RLS, rate limiting, human editorial approval, and RADAR_ALERT_DRY_RUN=true. Do not delete stories or reset databases to solve quota.

## Read-only findings (2026-12-17)
1. Supabase org pwfzmsccchpaqwwimoih is Free. Production mskyhaunnlwtwvsqcmav and staging lvfovvidtowadmnggzzf report ACTIVE_HEALTHY, but both REST gateways still return HTTP 402 exceed_egress_quota.
2. Latest sampled production logs: /rest/v1/stories 1,885 HTTP 402s (latest 15:26:59 UTC); topics 109; fixes 46; increment_rate_limit 35. No quota recovery yet.
3. Latest sampled staging logs: old Render-origin /rest/v1/stories polling (68 requests; latest 09:57:55 UTC); 8 HTTP 401s on /rest/v1/rpc/increment_rate_limit (latest 14:47:29 UTC). Supabase identifies these as UNAUTHORIZED_INVALID_API_KEY. Requests are from Vercel Edge Functions; supplied JWT claims service_role. This is likely wrong/stale project key or signing-key mismatch. Do not log/expose any key.
4. Cloudflare zone thebreakdown.in is active, Free Website plan, cache level aggressive, development mode off. Read-only API inspection found no http_request_cache_settings entrypoint ruleset and no legacy Page Rules. This does not mean static assets are uncached; it means no custom cache ruleset was present.
5. PR #194 is open/unmerged, head 28ca0733c6a2733f648b182d43ccf470e91d71dd, 146 changed files. Three review threads remain marked unresolved although current source appears to contain fixes. Formal review is COMMENTED, not APPROVED. Production/staging health checks were skipped, not passed.
6. Vercel connector did not expose a linked project/deployment for this repository. Do not create a replacement project or alter DNS to work around this.

## Execute in Antigravity

### A. Reconcile staging Vercel credentials (never expose secrets)
- Identify actual Vercel project/deployment via local .vercel/project.json, Vercel CLI, GitHub deployment checks, and team dashboard.
- Inspect environment variable names and targets first; do not print decrypted values.
- Confirm Preview/staging SUPABASE_URL is https://lvfovvidtowadmnggzzf.supabase.co and its paired API key belongs to that exact project and is valid.
- Trace how the app sets apikey and Authorization. Do not mix production/staging keys, expose service_role to browser bundles, or use anon for service-role-only RPCs.
- If rotation is needed, owner generates a current key from the correct Supabase project and updates only intended Vercel Preview/staging target. Never put the value in source, logs, PR comments, or this file.
- Redeploy Preview only after owner-controlled correction. Verify 401 disappears; 402 may remain until quota reset.

### B. Decommission or repair external Render poller
- Locate Render service owned by project owner; telemetry fingerprint was Render/AWS origin 74.220.49.18, user-agent node, polling staging stories and storage.
- Confirm it is obsolete and not the only publisher before suspending. Inspect schedule, environment, owner, and dependencies.
- Disable its one-minute schedule or suspend service; do not delete until no dependency is confirmed.
- Recheck staging Supabase logs for zero new poller requests for 30–60 minutes.
- If needed, repair its schema contract: current repository has no publish_at field. Use the canonical scheduling field and approved publication pipeline; do not invent a parallel publisher.

### C. Prepare public-read Cloudflare caching
- Preserve existing application cache helper and ISR. Audit all public page/API routes.
- Draft allowlisted Cache Rules for anonymous public HTML and explicitly public GET APIs only.
- Bypass requests containing Authorization, Cookie, apikey, x-api-key, session/auth cookies; bypass CMS/newsroom/intel/admin, preview, webhook, cron, mutation, personalized search, and all non-GET requests.
- Do not cache the whole hostname. Respect origin TTLs; use conservative edge TTLs.
- Ensure publish, correction, unpublish, and story/topic changes invalidate Next.js tags/paths and CDN cache.
- Validate rules with Cloudflare dry_run/staging where possible. Do not activate live rules until expressions, auth isolation, tests, and rollback plan are reviewed.
- Measure CF-Cache-Status, Age, origin request volume, and Supabase egress. Cache-Control alone is not proof of CDN HIT.

### D. Complete PR #194 code and CI review
- Re-read three review threads in lib/isr/static-params.ts and services/editorial/topic-autopilot.ts. Verify current implementation/tests resolve each. Resolve threads only after evidence.
- Run npm ci; npm run check:type; npm run check:lint; npm run test:security; npm run test:migration; npx tsx tests/security/migration-reconciliation.test.ts; targeted closeout Vitest tests; npm run build; relevant Playwright desktop/mobile journeys.
- Record exact commands, exit codes, counts. Distinguish baseline failures from regressions; never report a failing suite as passed.
- Confirm current PR head and all required checks. Obtain independent non-author APPROVED review; never self-approve.
- Keep PR #194 unmerged until every release gate is met.

### E. Supabase backup/migration gate
- No remote DDL while either REST gateway is restricted or before explicit owner authorization.
- After quota reset, verify both projects return HTTP 200 on minimal authenticated probes and inspect actual Supabase Billing > Usage.
- Create and verify manual schema + data dumps for staging and production. Free tier has no PITR; verify dump integrity and secure storage.
- Apply forward migrations 20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql and 20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql to staging first, only after backup and explicit owner approval. Validate migration, RLS, auth, editorial and publication workflows.
- No database reset, story deletion, truncation of audit/evidence, or wholesale staging/production sync. Production DDL needs separate explicit approval.

## Acceptance criteria
- No new staging UNAUTHORIZED_INVALID_API_KEY after Preview credential correction.
- No Render poller requests after safe disable/repair.
- Anonymous public routes cacheable; authenticated/personalized routes always private/no-store.
- Story publication, corrections, unpublishing and editorial review remain human-gated.
- Supabase Free remains in force; no paid dependency.
- CI/build/security/migration/browser evidence attached to PR #194.
- Independent approval exists. Deployment, remote migrations, and merge only after owner authorization.

## Prohibited without owner approval
Production deploy/merge; live Cloudflare rule activation; DNS change; Supabase migration; key rotation; database reset/story deletion; paid plan change. Never expose secrets, service-role keys, JWTs, private user data, or full environment values. Never weaken RLS, rate limiting, authentication, editorial approval, or RADAR_ALERT_DRY_RUN=true.

## Deliverables
1. Blocker matrix with owner/action/evidence.
2. Vercel Preview variable names/targets (not values) and correction proof.
3. Render service disposition plus post-change log evidence.
4. Cloudflare rule draft, expressions, bypass conditions, dry-run result, rollback.
5. PR #194 test report, review-thread disposition, release verdict.
6. Explicit remaining owner approvals.
