# Rollback & Disaster Recovery Procedures

**Last Revalidated:** 2026-12-29

## 1. Application Rollback (Vercel)

- **Instant Vercel Promotion Rollback (No Rebuild):** Promote known-good Production deployment `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb` (`main` @ `3d92c345`) via Vercel Dashboard or `vercel rollback` (requires explicit owner approval).
- **Git Revert:** Revert the offending merge commit on `main` rather than rewriting Git history.
- **PR-6 Workflow Rollback:** Revert `a78e100f` without removing `permissions: contents: read` or restoring `lvfovvidtowadmnggzzf`.

## 2. Database Migration Rollback (`038`–`040`)

Exact tested SQL rollback steps are staged at `staging-db-execution-and-rollback.sql` in session evidence:
- **Rolling back `040`:** Restore `app_metadata ->> 'research_role'` JWT policies only during an emergency compatibility incident and immediately `DROP FUNCTION IF EXISTS public.has_active_research_role(TEXT[])` / `private.has_active_research_role(TEXT[])`; never leave suspended users active in `auth.users` during rollback.
- **Rolling back `039`:** Never restore `USING (true)` on `geo_evidence_assessments` or `radar_*` for general `authenticated`; instead revoke `authenticated` table grants temporarily so only `service_role` operates Radar/GEO until patched.
- **Rolling back `038`:** Restore from Staging/Production PITR snapshot if schema ownership dependencies break, rather than weakening `search_path`.

## 3. Credential Incident Response

- If `CRON_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `RADAR_ALERT_WEBHOOK_SECRET`, or `VERCEL_AUTOMATION_BYPASS_SECRET` is suspected exposed:
  1. Generate a replacement key in the target control plane (Supabase / Google AI / Vercel / Cloudflare Worker secret).
  2. Update Vercel environment variables and GitHub/Cloudflare secrets atomically.
  3. Trigger a fresh deployment/worker secret push before revoking the legacy key if zero-downtime overlap is required (or revoke immediately for active compromise).
  4. Never run `git filter-repo` or force-push `main` without explicit team-wide GitHub coordination.
