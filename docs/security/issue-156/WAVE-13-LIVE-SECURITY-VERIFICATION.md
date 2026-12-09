# Wave 13 — Live Security Verification Status (Issue #156)

| Verification Area | Local / EmbeddedPostgres Status | Live Staging Preview Status | Blocking Dependency |
| :--- | :---: | :---: | :--- |
| SSRF & DNS-Rebinding Connection Pinning (`wave8-ssrf-security.test.ts` + `core.test.ts`) | **PASS** (109 tests) | **NOT TESTED** | Deployed Preview URL + Staging env |
| Autopilot, Draft Recovery, Outbox Fencing & RBAC (Vitest 4 suites) | **PASS** (30 tests) | **BLOCKED** | Staging Supabase & `STAGING_DATABASE_URL` (`""` in Preview) |
| TypeScript (`tsc --noEmit`) & ESLint (`check:lint`) | **PASS** (0 errors) | N/A | — |
| Security Regression & Auth/RLS/API Suites (`test:security`) | **PASS** (`38/38` migrations, `1209` intel-auth, `45` API, `30` auth, `9/9` redirect) | **BLOCKED** | Staging Supabase Auth / PostgREST credentials |
| Database Enforcement & Migration Safety (`test:migration`) | **PASS** (`38/38` migrations, `116` EmbeddedPG tests) | **BLOCKED** | Populated `STAGING_DATABASE_URL` for `036`–`038` |
| `evidence-vault` Storage Privacy & Upload/Download Auth | **NOT TESTED** (mock vault in local unit tests) | **BLOCKED** | Populated `STAGING_SUPABASE_URL` & service key |
| `CRON_SECRET` Recovery Schedule (`autopilot-outbox-recover`) | **PASS** (handler unit tests & `vercel.json` check) | **BLOCKED** | Preview-scoped `CRON_SECRET` & Preview deploy |
| Production Next.js Build (`npm run build`) | **PASS** (1,142 routes/pages) | N/A | — |
