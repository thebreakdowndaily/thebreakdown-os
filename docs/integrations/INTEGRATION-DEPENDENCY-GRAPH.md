# Integration Dependency & Merge Graph

**Last Revalidated:** 2026-12-29

```mermaid
flowchart TD
    M["origin/main (3d92c345)"] --> PR1["#215 Gitleaks & Test Secrets (de0a386a)"]
    PR1 --> PR2["#216 Dependency Overrides (9f5716a4)"]
    PR2 --> PR4["#218 Supabase Migrations 038-040 (e731e24c)"]
    PR4 --> SDB["Staging DB Apply 038-040 (dsqlehdkyzfscrhfzfjv) + Vercel Preview Env Update"]
    SDB --> PDB["Production DB Window 036-040 + HIBP (mskyhaunnlwtwvsqcmav)"]
    PDB --> PR3["#217 Auth, Session & API RBAC (5b5d9cc4)"]
    PR3 --> PR5["#219 Story SSR CLS, A11y & Staging Health (6ac5bc65)"]
    M --> PR6["PR-6 Workflows SHA Pinning (a78e100f - Needs workflow scope)"]
    PR5 --> PR7["PR-7 Integration Fixes & docs/integrations/* (vercel-ignore-build + radar/poll RBAC)"]
    PR6 --> PR7
    PR7 --> PR212["Rebase PR #212 onto main"]
```

## Shared-File & Contract Dependencies

- **Database <-> Auth Coupling (`#218` before `#217`):** PR #217 enforces live `public.user_roles` status checks in middleware and Server Components; `#218` (`038`–`040`) aligns PostgreSQL RLS and `private.current_app_role()` with the same `user_roles.status` invariant.
- **Preview Health Coupling (`#219` + Vercel Preview Envs):** PR #219 adds `dsqlehdkyzfscrhfzfjv` to `KNOWN_STAGING_SUPABASE_REFS` in `lib/health/checker.ts`. Preview `/api/health` remains unhealthy until all 6 `Preview` env vars on Vercel point to `dsqlehdkyzfscrhfzfjv`.
- **CI Preview Build Filter (`PR-7` `scripts/vercel-ignore-build.js`):** Prevents Vercel from canceling multi-commit PR Preview deployments (such as PR #217) when the top commit modifies only `tests/` or `docs/`.
- **Legacy PRs:** Close **PR #213** (superseded by #216) and **PR #214** (superseded by #217); rebase **PR #212** after **PR #219**.
