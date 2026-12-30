# Vercel Platform Integration

**Last Revalidated:** 2026-12-29  
**Team:** `bholebababhakti108-makers-projects` (`team_tbFilNFb4UMox6A5vKhdBngZ`)  
**Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`)  
**Git Linkage:** `thebreakdowndaily/thebreakdown-os` (`productionBranch: main`)  
**Runtime:** Next.js (`framework: nextjs`), Node.js `24.x` (`package.json` `engines.node >= 22.0.0`), `ignoreCommand: node scripts/vercel-ignore-build.js` (`vercel.json`).

## 1. Custom Domains & Production State

- `thebreakdown.in` (`verified: true`, redirects `http://` -> `https://` `301`, `www.` -> apex `307`)
- `thebreakdown-os.vercel.app` (`verified: true`)
- Current Production deployment: `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb` (`READY`, `main` @ `3d92c345`)
- Deployment protection: `ssoProtection: { deploymentType: 'all_except_custom_domains' }` (blocks anonymous access to `*.vercel.app` Previews with HTTP `302` -> `/sso-api`).

## 2. Cron Configuration (`vercel.json`)

| Path | Schedule | Auth | Source |
|---|---|---|---|
| `/api/v2/newsroom/observations/pull` | `0 6 * * *` | `isValidCronRequest` (`Authorization: Bearer $CRON_SECRET`) | [route.ts](../../app/api/v2/newsroom/observations/pull/route.ts) |
| `/api/v2/radar/poll` | `0 18 * * *` | `CRON_SECRET` OR `requireApiPermission('intel.newsroom')` (remediated) | [route.ts](../../app/api/v2/radar/poll/route.ts) |

## 3. Environment Inventory (`36` Configured Variables — Names & Scopes Only)

- **`Production` (`30` variables):** `CANONICAL_READ_PATH`, `DATA_PROVIDER`, `CRON_SECRET`, `AI_PROVIDER`, `GEMINI_API_KEY`, `NEXT_PUBLIC_GA_MEASUREMENT_ID`, `SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, `SENTRY_PROJECT`, `RADAR_ALERT_WEBHOOK_URL`, `RADAR_ALERT_WEBHOOK_SECRET`, `RADAR_ALERT_NOTIFICATIONS_ENABLED`, `RADAR_ALERT_DRY_RUN`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_SECRET`, `DATABASE_URL`, `POSTGRES_URL`, `POSTGRES_PRISMA_URL`, `POSTGRES_URL_NON_POOLING`, `POSTGRES_USER`, `POSTGRES_HOST`, `POSTGRES_PASSWORD`, `POSTGRES_DATABASE`.
  - **Missing in Production:** `SENTRY_DSN` and `NEXT_PUBLIC_SENTRY_DSN` (build-time upload token exists, runtime DSN is unconfigured).
- **`Preview` (`6` variables — all stale from `2026-10-10` / `2026-10-25`):** `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `STAGING_DATABASE_URL` (`preview,development`).
  - **Blocked Defect (`INT-VC-02`):** Preview Supabase variables predate active Staging `dsqlehdkyzfscrhfzfjv` (created `2026-12-26`). `getServiceClient()` combines `NEXT_PUBLIC_SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`, while `probePersistenceReadiness('staging')` uses `STAGING_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_URL` + `STAGING_SUPABASE_SERVICE_ROLE_KEY`. All 6 Preview variables must be atomically updated to `dsqlehdkyzfscrhfzfjv`.

## 4. `scripts/vercel-ignore-build.js` Defect & Remediation

- **Defect:** On PR #217 (`5b5d9cc4`), `vercel-ignore-build.js` ran `git diff HEAD~1 HEAD`, observed only a `tests/` file in commit 2, and exited `0` (`Canceled by Ignored Build Step`), skipping 68 changed application files from commit 1 (`6e51fed2`).
- **Fix implemented:** `resolveDiffCommand()` now checks `git diff origin/main...HEAD --name-only` whenever `origin/main` is present before falling back to validated `VERCEL_GIT_PREVIOUS_SHA` or `HEAD~1`, covered in [integration-acceptance.test.ts](../../tests/integrations/integration-acceptance.test.ts).
