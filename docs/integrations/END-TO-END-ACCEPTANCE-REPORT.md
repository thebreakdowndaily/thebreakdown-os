# End-to-End Integration & Acceptance Report

**Last Revalidated:** 2026-12-29

## 1. Executed Local & CI Verification (Real Command Results Only)

- **GitHub Actions (Live CI on Draft PRs #215–#219):** All `5` required checks (`Continuous Integration & Release Gates`, `1. Validate & Test (CI)`, `Gitleaks`, `OSV`, `verify`) **PASSED** on `#215` (`de0a386a`), `#216` (`9f5716a4`), `#217` (`5b5d9cc4`), `#218` (`e731e24c`), and `#219` (`6ac5bc65`).
- **PR #218 Migration Suite (`embedded-postgres`):** `tests/security/private-role-lookup-migration.test.ts` (`17/17`) passed locally (in `163`-file Vitest baseline prior to latest PR-7 commit; `1,608` passed, `11` `.env.local`-dependent failures matching clean `origin/main` `3d92c345`, `5` skipped).
- **TypeScript & Lint after Integration Fixes (`scripts/vercel-ignore-build.js`, `app/api/v2/radar/poll/route.ts`):**
  - `npm run check:type`: `0` errors.
  - `npm run check:lint`: `0` errors (`513` pre-existing warnings).
  - `npm run check:registry`: `8/8` stories passed (`0` failures).
  - Focused Vitest Acceptance Suites (`integration-acceptance.test.ts`, `poll-route.test.ts`, `health-contract.test.ts`, `api-mutation-and-session-fail-closed.test.ts`, `staging-auth-consistency.test.ts`): **5/5 files, 36/36 tests passed**.
  - `npm run test:security` & `npm run test:migration` (`verify-migrations.ts` `40/40`): exited `0`.
- **Live Production HTTP / DNS Probes (`thebreakdown.in`, `main` @ `3d92c345`):**
  - `https://thebreakdown.in/api/health` -> `200 OK` (`{"status":"healthy","check":"readiness","commitSha":"3d92c345e1aa26fa056bfb9e96c8a37a976425c4"}`).
  - `http://thebreakdown.in/` -> `301` HTTPS; `https://www.thebreakdown.in/` -> `307` apex.
  - `https://thebreakdown.in/api/v2/radar/poll` & `/api/editorial/publish-due` -> `401 Unauthorized` (`cf-cache-status: DYNAMIC`).

## 2. Live End-to-End Acceptance Paths Blocked Pending Operator Actions

| E2E Path | Status | Exact Blocking Reason |
|---|---|---|
| `Vercel Preview -> dsqlehdkyzfscrhfzfjv -> /api/health` | `BLOCKED` | All 6 `Preview` Supabase env vars on Vercel `prj_WcVDpSso6PPWWOPKwoBRC9lm0huO` still date from Oct 2026 |
| `Preview Login -> DB Role Lookup -> /cms -> Revocation -> 403` | `BLOCKED` | Requires Preview env update + DB Owner applying `038`–`040` on `dsqlehdkyzfscrhfzfjv` + Preview `VERCEL_PROTECTION_BYPASS` & `CMS_TEST_USER_*` |
| `Staging Playwright WCAG AA & Live Story CLS/LCP` | `BLOCKED` | PR #219 Preview `dpl_AgWHxPH1gD37du9qfzyBYfm6AaJi` reached `READY`, but SSO Protection blocks unauthenticated headless Playwright runs |
| `Cloudflare Full (strict), WAF & Cache Bypass Audit` | `BLOCKED` | `wrangler` OAuth token expired; `CLOUDFLARE_API_TOKEN` unset locally |
| `Staging Live Cron / Worker Execution` | `BLOCKED` | Preview lacks `CRON_SECRET`; Cloudflare Worker control plane inaccessible |
