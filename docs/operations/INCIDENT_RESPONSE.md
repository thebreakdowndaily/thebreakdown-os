# Incident Response Playbook — The Breakdown OS

**Last Updated:** 2026-12-17  
**Primary Escalation Target:** Repository Owner / Managing Editor

---

## Severity Matrix & Immediate Triage

| Incident Class | Symptoms | Immediate Verification | Mitigation |
|---|---|---|---|
| **P0 — Supabase Quota `402` (`exceed_egress_quota`)** | `/api/health` returns `503` (liveness `200`); `edge_logs` show `402` | Query Supabase `logs` (`source = 'edge_logs'`); inspect `Dashboard -> Billing -> Usage` | Do NOT remove `503` fail-closed health check or mock DB. Rely on `DbCircuitBreaker` progressive cooldown + CDN `s-maxage=3600`; stop any unapproved external pollers; record `SUPABASE_QUOTA_RESET_AT` |
| **P0 — Unauthorized Content Mutation / Key Leak** | Unexpected edits in `stories`/`topics`/`api_keys` or leaked secret | Inspect `audit` logs & `SECURITY_AUDIT` stdout; run `Gitleaks` | Revoke API key immediately (`revokeApiKey`); rotate `CRON_SECRET` / Supabase service keys; verify `requireApiPermission` & RLS policies intact |
| **P1 — Public Feed / Sitemap / Route `500`s** | `500` on `/api/stories`, `/api/feed`, `/news-sitemap.xml` | Probe headers/body via `curl`; check Vercel runtime logs | Ensure `serverError(e)` handles `402`/breaker transients as `503` with `PRIVATE_NO_STORE_HEADER` (never cached publicly by CDN/Cloudflare) |
| **P1 — Stale Production Deployment** | `commitSha` in `/api/health?type=liveness` != `main` HEAD | Compare `curl https://thebreakdown.in/api/health?type=liveness` vs `vercel ls` | Inspect latest Vercel build error, fix build blocker on branch, merge reviewed PR, verify `deploy-production` CI job (`scripts/verify-deployment-health.ts`) |
| **P1 — Scheduler / Outbox Stall** | Stuck runs in `newsroom.story_production_outbox` or Worker Cron failures | Inspect Cloudflare Worker logs & `api/v2/newsroom/autopilot/outbox/recover` | Keep `DRY_RUN="true"` during incident; use fenced outbox recovery (`fn_autopilot_requeue_outbox_effect`); never bypass canonical publication gates |
