# Rollback & Recovery Procedures

**Date:** 2026-12-29  
**Scope:** Application releases (Vercel), Database migrations (`038`–`040`), Dependency overrides, and Edge routing (Cloudflare).

---

## 1. Vercel Application Rollback
- **Known-Good Production Baseline:** Deployment `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb` (commit `3d92c345`).
- **Procedure:**
  1. Promote `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb` in Vercel Dashboard (`thebreakdown-os`) or CLI (`vercel rollback`).
  2. Re-verify health via `curl -s https://thebreakdown.in/api/health` and `npm run test:smoke-prod`.

## 2. Scoped Git Branch / PR Rollback
- Each remediation workstream is isolated cleanly on scoped branches derived from `security/master-recovery-20261229` (`C:\newsjack-content\tbos-master-recovery-20261229`), leaving `C:\newsjack-content\thebreakdown-os` (`feature/ce-live-001-acceptance`) untouched.
- Any merged PR on `main` can be reverted independently with `git revert -m 1 <merge-commit-sha>` without rewriting Git history.

## 3. Supabase Migration Rollback (`038`, `039`, `040`)
- **Mandatory Safeguard:** Capture a full Supabase backup/snapshot before applying `038`, `039`, or `040` to Staging (`dsqlehdkyzfscrhfzfjv`) or Production (`mskyhaunnlwtwvsqcmav`).
- **Migration `038`:** If emergency rollback is required, re-create `public.current_app_role()` with its prior `SECURITY DEFINER` body.
- **Migration `039`:** Do **not** restore `USING (true)` policies; invoke automated background collectors via `service_role` (`BYPASSRLS`) rather than exposing internal telemetry to `guest` accounts.
- **Migration `040`:** `private.has_active_research_role(TEXT[])` / `public.has_active_research_role(TEXT[])` can be updated via `CREATE OR REPLACE FUNCTION` in a forward patch without dropping tables or data. Do not restore `{public}` JWT-only `research_role` policies.

## 4. Credential Incident Response
- **Supabase Account Revocation:** Execute `UPDATE public.user_roles SET status = 'revoked' WHERE user_id = '<uuid>';`, revoke Auth sessions, and clear `app_metadata`. Never delete active `user_roles` rows when immediate revocation is needed.
- **Vercel Protection Bypass / API Keys:** Confirmed active `automation-bypass` key `zjma...3cF2`; revoke/re-issue in Vercel Project Settings -> Deployment Protection if compromised.
