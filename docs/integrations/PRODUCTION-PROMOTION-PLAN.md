# Production Promotion Plan (Gated — Approval Required)

**Last Revalidated:** 2026-12-29  
**Constraint:** Do NOT execute any step below without explicit human owner approval. Merging any PR to `main` automatically triggers a Vercel Production deployment and `.github/workflows/production-deploy.yml`.

## Stage 1 — Pre-Merge Staging Acceptance Gate
1. **Vercel Preview Env Alignment:** Update all 6 `Preview` variables (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_DATABASE_URL`) atomically to Staging `dsqlehdkyzfscrhfzfjv`.
2. **Staging Database Migrations (`038`–`040`):** With DB Owner approval, confirm WAL archive currency and apply `038` -> `039` -> `040` on `dsqlehdkyzfscrhfzfjv`; verify `supabase/get_advisors` (`0` lints) and live RLS matrix (owner, editor, guest, revoked, suspended, stale JWT).
3. **Cloudflare Read-Only Audit:** Authenticate with scoped `CLOUDFLARE_API_TOKEN` and verify `Full (strict)` TLS, WAF rules, cache bypass for `/api/*` and authenticated paths, and Worker `thebreakdown-scheduled-publish`.
4. **Live Preview Verification:** Redeploy/verify integrated Preview (with fixed `scripts/vercel-ignore-build.js` & `PR #219`), confirm `/api/health` returns HTTP `200`, run live Playwright E2E (`cms.spec.ts`, `accessibility.spec.ts` desktop/mobile), and measure Preview Story LCP/CLS/INP.

## Stage 2 — Sequential Controlled PR Promotion to `main`
1. Close superseded **PR #213**; merge **PR #215** (Gitleaks allowlist & test secrets).
2. Rebase & merge **PR #216** (dependency overrides & `audit/` lockfile).
3. Rebase & merge **PR #218** (`038`–`040` migrations SQL).
4. **Coordinated Production DB Window (DB Owner Approval):**
   - Take full Production snapshot / PITR restore point on `mskyhaunnlwtwvsqcmav`.
   - Reconcile missing `036_story_production_runs`, `037_gsr_authenticated_reviewer_ledger`, and `post_rls_least_privilege_grants` (verifying idempotency vs Production `001`–`035` schema), then apply `038` -> `039` -> `040`.
   - Enable **Leaked Password Protection** in Production Supabase Auth Dashboard.
   - Verify `supabase/get_advisors` (`0` security lints).
5. Rebase & merge **PR #217** (Auth/RBAC, closing #214) **immediately alongside DB readiness**.
6. Rebase & merge **PR #219** (Story CWV/A11y/Health/Docs).
7. Push (with `workflow` OAuth scope) & merge **PR-6** (`security/pr6-ci-workflow-hardening-20261229`).
8. Merge integration fixes PR (`scripts/vercel-ignore-build.js`, `app/api/v2/radar/poll/route.ts`, `tests/integrations/`, `docs/integrations/`).
9. Rebase **PR #212** onto updated `main`.
10. Optionally configure `SENTRY_DSN` & `NEXT_PUBLIC_SENTRY_DSN` in Vercel Production & Preview.

## Stage 3 — Post-Promotion Verification & Rollback Triggers
- Verify `https://thebreakdown.in/api/health` returns `200 OK` with expected `commitSha`, `Cache-Control: private, no-store` on `/admin` & `/cms` redirects, live Story CLS `<= 0.1`, and `401`/`403` denial checks.
- **Immediate Rollback Triggers:** `/api/health` returns `503` > 2m, unintended 5xx spike on public stories/APIs, broken staff login for active `owner`/`editor`, or any leaked/unauthorized access.
