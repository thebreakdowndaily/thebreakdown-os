# Production Closeout Report — The Breakdown OS

**Date:** 2026-12-16  
**Branch:** `fix/production-closeout-20261216`  
**Follow-up PR:** [#194](https://github.com/thebreakdowndaily/thebreakdown-os/pull/194) (`OPEN`, base `main`)  
**Verified Code, Test & Migration Commit SHA:** `4628eba7dca924ab5485bbc851072f0cc6603777`  
**Baseline `main` Merge Commit:** `f8c5f218f8a75dda0872523ba0e04968e95d02b9` (PR #192 + PR #193)  
**Production Domain:** `https://thebreakdown.in`  
**Vercel Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, team `bholebababhakti108-makers-projects`)  
**Vercel Preview Deployment (`4628eba7`):** `dpl_5Y67eSGLx6Mp3Bs3459wpa5hxs7E` (`Ready`, `https://thebreakdown-2gs3e4tro-bholebababhakti108-makers-projects.vercel.app`)  
**Supabase Projects:** Production `mskyhaunnlwtwvsqcmav` (`ap-south-1`), Staging `lvfovvidtowadmnggzzf` (`ap-northeast-2`) under Free-plan Org `pwfzmsccchpaqwwimoih`

---

## 1. Executive Summary & Production Readiness Verdict

**Verdict:** **BLOCKED (External Quota Restriction & Pending Authorized Migration Promotion)**

Repository-side engineering, build fixes, health diagnostics, outbox-fencing parity, forward-only database reconciliation migrations, and local PostgreSQL/unit/security/accessibility gates are complete and verified. Live promotion remains blocked strictly by external owner actions that require explicit human authorization:
1. Clearing the Supabase Organization `pwfzmsccchpaqwwimoih` `402 exceed_egress_quota` gateway restriction (`GET /api/health` on `https://thebreakdown.in` currently returns HTTP `503 unhealthy` while `GET /api/health?type=liveness` returns HTTP `200`).
2. Approving execution of the two verified forward-only migrations (`20261216161710` and `20261216161804`) first against Staging (followed by live authenticated GSR/outbox verification once HTTP `402` clears) and then against Production.
3. Merging the follow-up PR after CI checks & human review so Vercel promotes the PR #193 egress optimizations and the closeout build fix to `https://thebreakdown.in`.

**Scheduler Safety Confirmed:** `DRY_RUN = "true"` remains enforced across `workers/scheduled-publish/wrangler.toml`, `workers/scheduled-publish/index.ts`, `.github/workflows/reconcile-cloudflare.yml`, `services/notifications/transports/webhook.ts`, and `services/editorial/schedule-cf.ts`. Zero stories were published or unquarantined.

---

## 2. Vercel Deployment Failure (`dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx`)

- **Observed Failure:** Build `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` (Production target, commit `f8c5f21` on `main`) passed Next.js `15.5.31` webpack compilation and TypeScript validation, then crashed in `Collecting page data for /country/[slug]` when `bootstrapServices({ publicOnly: true })` triggered `SupabaseEntityRepository.getEntitiesByType('country')` under `DATA_PROVIDER=supabase`, hitting Supabase's `402 exceed_egress_quota` response.
- **Root Cause & Fix:**
  - `app/country/[slug]/page.tsx` and `app/organization/[slug]/page.tsx` were pure 1-line `redirect('/entity/' + slug)` routes that needlessly ran `generateStaticParams()` against Supabase. Both were converted to `export const dynamic = 'force-dynamic'`.
  - Added `classifyBuildStaticParamsError()` and `safeBuildStaticParams()` in `lib/isr/static-params.ts` across `app/entity/[slug]/page.tsx`, `app/fix/[slug]/page.tsx`, `app/topic/[slug]/page.tsx`, `app/investigation/[slug]/page.tsx`, and `lib/story/resolver.ts` (`getAllStoryAndChapterSlugs`).
  - **PR #194 Review Fix — Fail-Closed Transient Build Error Classification:** Initial `safeBuildStaticParams()` caught every exception under `DATA_PROVIDER=supabase`, which could mask missing tables (`42P01`/`PGRST205`), invalid queries (`400`/`42703`/`PGRST100`), auth/permission failures (`401`/`403`/`42501`), or programming errors (`TypeError`, etc.). Updated `classifyBuildStaticParamsError()` in `lib/isr/static-params.ts` to allow `[]` fallback with a sanitized `[build]` reason (`routeLabel` + classified reason only, no credentials/URLs/headers) **strictly** for HTTP `402` (`exceed_egress_quota`), HTTP `429`, HTTP `5xx`, transient PostgreSQL connection codes (`08*`/`53300`/`57P01..03`), and recognized network connection/timeout failures (`ECONNRESET`, `ETIMEDOUT`, `fetch failed`, `AbortError`/`TimeoutError`), while rethrowing all schema, auth, query, programming, unrecognized, and `memory`-provider errors.
- **Live Vercel Checks Preserved:** Production `/api/health` readiness remains fail-closed (requires Supabase REST root HTTP `200`). Enhanced `lib/health/checker.ts` with `probePersistenceDiagnostics()` reporting sanitized `diagnostics.persistence` (`verified`, `quota_restricted`, `unauthorized`, `unavailable`, `not_configured`, `cross_environment_mismatch`, `unexpected_response`) only to authorized monitoring callers. Stopped partial bypass-token / service-key prefix logging in `scripts/verify-deployment-health.ts` and `scripts/verify-staging-corrections-smoke.ts` (`configured` / `not configured` only).

---

## 3. Database Forensic Inventory & Forward Reconciliation

Read-only inspection documented in:
- `docs/database/production-closeout/production-inventory.md`
- `docs/database/production-closeout/staging-inventory.md`
- `docs/database/production-closeout/migration-drift-report.md`
- `docs/database/production-closeout/remote-migration-provenance.json`
- `docs/database/production-closeout/migration-promotion-plan.md`

### Key Drift & Remediation
- **Production (`mskyhaunnlwtwvsqcmav`):** Tracks `001`–`033`, plus `20261213085931` (`034_sec003`, `11,912` bytes, exact SHA-256 match), `20261213090105` (`035_sec004_sec006`, `2,783` bytes, exact SHA-256 match), and `20261213090153` (`btree_gist`). Lacks all `story_production_*` tables/RPCs and all `gsr_*` tables/triggers.
- **Staging (`lvfovvidtowadmnggzzf`):** Tracks `001`, stubs `030`–`035`, `036_story_production_runs`, `037_story_production_runs_auth_hardening` (**collides on version `037`** with repo `037_gsr_authenticated_reviewer_ledger.sql`), `038_autopilot_outbox_fencing` (**later fenced outbox RPCs absent from `main`**), plus 26 timestamped entries. Lacks `gsr_*` tables/triggers.
- **Blind `supabase db push` Blocked Safely:** `npx supabase db push --dry-run` on both remotes stops cleanly with `DbPushMissingLocalError` rather than replaying `002`–`029` or `034`/`035`.
- **Forward-Only Migrations Created (via `supabase migration new`):**
  1. `supabase/migrations/20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql` (`22,932` bytes, `sha256: cf19d3f9684a091c33f93efed6f76a4d847560311046726a82bc0702533d0c6e`)
  2. `supabase/migrations/20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql` (`13,251` bytes, `sha256: 9ec71bca9d26a2a381ede8590a12cb3bc0fc52589d997684c3f10b44927ea956`)
- **Application Outbox Fencing Parity & PR #194 Fail-Closed Fix:**
  - Updated `services/editorial/topic-autopilot.ts` so `dispatchDurableOutboxEffects()` and `recoverPendingAutopilotOutbox()` capture and pass `leaseToken`, `claimGeneration`, and `attempts` (`OutboxFencingOptions`) to `completeOutboxEffect()` / `failOutboxEffect()`.
  - **Root Cause & Fix:** Initial in-memory and file-backed fencing checks used `fencing?.leaseToken && entry.leaseToken && ...`, which allowed mutation when either the supplied token or stored token was absent, did not check `status === 'claimed'` or non-expired `leaseExpiresAt`, allowed `SupabaseTopicAutopilotStore` to forward empty strings toward UUID RPC params, and silently ignored `undefined` returns in `dispatchDurableOutboxEffects()` / `recoverPendingAutopilotOutbox()`.
  - Added shared `canMutateClaimedOutboxEntry()` across `InMemoryTopicAutopilotStore` and `FileTopicAutopilotStore` requiring non-empty matching `leaseToken`, `status === 'claimed'`, unexpired `leaseExpiresAt > now`, and matching `expectedAttempts` / `expectedGeneration` without mutating rejected entries; made `SupabaseTopicAutopilotStore` fail closed locally when `leaseToken` is missing/blank; updated `dispatchDurableOutboxEffects()` to throw `AutopilotPersistenceError` on rejected completion and `recoverPendingAutopilotOutbox()` to record `staleRejected` instead of counting rejected stale completions/failures as `completed` or `failed`; cleared `leaseToken` on `requeueOutboxEffect()`; and updated `tests/topic-autopilot.test.ts` (`killSecondEffectStore` + full fencing regression matrix).
- **Migration Verifier Updated:** `scripts/verify-migrations.ts` validates legacy `001`–`037` plus strictly ordered 14-digit timestamped forward migrations (`39/39` files pass) and requires `ENABLE ROW LEVEL SECURITY` on every new forward table.

### Advisor Baselines (`get_advisors`)
- **Production (`mskyhaunnlwtwvsqcmav`):** `WARN` on `public.current_app_role()` (intentional `SECURITY DEFINER` used by `authenticated` RLS) and `WARN` on `auth_leaked_password_protection` (disabled in Supabase Auth settings; requires owner dashboard enablement).
- **Staging (`lvfovvidtowadmnggzzf`):** 15 `INFO` `rls_enabled_no_policy` on legacy/archived tables, 3 `WARN` `authenticated_security_definer_function_executable` (`append_evidence_checkpoint`, `is_active_editor_in_chief`, `current_app_role`), 1 `WARN` `auth_leaked_password_protection`.

---

## 4. Supabase Egress & Poller Evidence

Full breakdown recorded in `docs/production-closeout/supabase-egress-evidence-2026-12-16.md`:
- Production `edge_logs` (24h): `1,620` HTTP `402` on `/rest/v1/stories`, `83` HTTP `402` on `/rest/v1/topics`, `54` HTTP `402` on `/rest/v1/rpc/increment_rate_limit`, `50` HTTP `402` on `/rest/v1/`, `39` HTTP `402` on `/rest/v1/fixes`, `5` HTTP `402` on `/rest/v1/entities`.
- Because `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` failed, live `https://thebreakdown.in` is still serving commit `9a2e36ac3e600f575126ab781226911be91e3bed` (confirmed via `/api/health?type=liveness`), so PR #193's `STORY_SUMMARY_COLUMNS` and 1h ISR savings (`revalidate = 3600`) have not yet reached production traffic. Added missing `export const revalidate = 3600;` to `app/timeline/page.tsx`.
- Staging `edge_logs` & `pg_stat_statements` (`3,829` calls): External `User-Agent: node` service polling `/rest/v1/stories?select=id%2Ctitle%2Cpublish_at&status=eq.scheduled&publish_at=lte.*` every `60.0s` at `:02.6xx`; `publish_at` column does not exist (`public.stories` uses `scheduled_at` / `published_at`) and zero references exist in this repo. Owner must inspect/update or retire the external Node/Render poller.

---

## 5. Verification Results Run on Closeout Branch (`4628eba7`)

| Check / Suite | Command | Outcome | Notes |
|---|---|---|---|
| TypeScript strict | `npm run check:type` | **PASSED (0 errors)** | Clean on `4628eba7` |
| ESLint | `npm run check:lint` | **PASSED (0 errors)** | Pre-existing warnings only |
| Migration Safety & Embedded PG Enforcement | `npm run test:migration` | **PASSED (39/39 migrations, 117/117 PG assertions)** | Verifies `001`..`037` + `20261216161710` + `20261216161804`, RLS, F-03 direct write block, F-06 `lease_token` / missing-token / expired-lease fencing, GSR anti-self-approval |
| Dual-Path Reconciliation | `npx tsx tests/security/migration-reconciliation.test.ts` | **PASSED (6/6 assertions)** | Proves clean convergence on both Prod-like (`001..035`) and Staging-like (`001..036 + 037_auth_hardening + 038_outbox_fencing`) schemas |
| Security Suite | `npm run test:security` | **PASSED (exit 0)** | Includes `verify-migrations` (39/39), `auth-regression` (30/30), `auth-redirect` (9/9), `rls` (75/75), `api-security` (45/45; live DB check skipped without remote credentials), `intel-auth` (1222/1222), `sec-003` (78/78) |
| Core Test Chain | `npm run test` | **PASSED (exit 0)** | All 35 chained script suites passed |
| Focused Review Regression Vitest | `npx vitest run tests/build-static-params.test.ts tests/topic-autopilot.test.ts tests/editorial/gsr-ledger-service.test.ts tests/health-contract.test.ts tests/supabase-egress-optimization.test.ts` | **PASSED (5/5 files, 55/55 tests)** | Covers `safeBuildStaticParams` transient allowlist (10 tests), InMemory/File/Supabase outbox fencing & caller rejection (15 tests), GSR ledger (6), health contract (14), egress cache (10) |
| Full Vitest Suite | `npm run test:vitest` | **156/161 files passed (1599/1615 tests); 4 pre-existing baseline files failed, 1 skipped** | Zero new failures. Pre-existing failures untouched from `origin/main` (`f8c5f218`): 3 image-manifest tests affected by `main` commit `9bb03787` (`tests/editorial-remediation-quality.test.ts`, `tests/story-image-context-gate.test.ts`, `tests/image-intelligence/image-contract-regression.test.ts`) + live Supabase `tests/phase2b1-reconciliation.test.ts` (`fetch failed`) |
| Production Build | `npm run build` | **PASSED (`exit 0`)** | `/country/[slug]` and `/organization/[slug]` dynamic; `/timeline` 1h ISR |
| Playwright WCAG AA (`15ee100a`) | `npx playwright test tests/e2e/accessibility.spec.ts --project=chromium --project="Mobile Chrome" --workers=1` | **PASSED (10/10)** | Desktop Chromium + Mobile Chrome across `/`, `/search`, `/topic/economy`, `/entity/un`, `/story/mgnrega-reform` |
| Live `https://thebreakdown.in` Probe (`15ee100a`) | `node` HTTP check (`2026-12-16T16:29:40Z`) | Liveness `200`, Readiness `503` | Homepage `200`, `/newsroom` `307 -> /login?redirect=%2Fnewsroom`, running SHA `9a2e36ac3e600f575126ab781226911be91e3bed` |
| PR #194 CI & Security Checks (`4628eba7`) | `gh pr checks 194` | **PASSED (all active)** | Passed: `1. Validate & Test (CI)` (`5m36s`), `Continuous Integration & Release Gates` (`7m13s` & `5m9s`), `Gitleaks` (`9s`), `OSV — block newly introduced dependency vulnerabilities / osv-scan` (`40s`), `verify` (`1m1s`), `Vercel`, `Vercel Preview Comments`. Skipped (event/schedule gated): `2. Verify Staging Deployment Health`, `3. Verify Production Edge Health & Canary Gate`, `OSV — scheduled/current dependency inventory`. |
| Vercel Preview Deployment (`4628eba7`) | `dpl_5Y67eSGLx6Mp3Bs3459wpa5hxs7E` | **Ready** | URL `https://thebreakdown-2gs3e4tro-bholebababhakti108-makers-projects.vercel.app` |

---

## 6. Unresolved External Dependencies / Next Actions

1. **Billing Owner (Supabase Org `pwfzmsccchpaqwwimoih`):** Clear `402 exceed_egress_quota` (upgrade to Pro or await cycle reset) and enable Auth Leaked Password Protection on `mskyhaunnlwtwvsqcmav` & `lvfovvidtowadmnggzzf`.
2. **External Render / Node Poller Owner:** Locate the Node job hitting staging `/rest/v1/stories?select=id,title,publish_at&status=eq.scheduled` every 60s and retire or migrate it.
3. **Database Promotion Authorization:** Explicitly approve running `20261216161710` and `20261216161804` on Staging first, run live authenticated GSR/outbox verification tests, then approve Promotion to Production.
4. **PR Merge & Verification:** Review and merge [PR #194](https://github.com/thebreakdowndaily/thebreakdown-os/pull/194) into `main`, verify Vercel Production deployment status `READY` for exact commit parity, and observe `https://thebreakdown.in/api/health` returning `200` with zero `402` logs for 30 minutes.
