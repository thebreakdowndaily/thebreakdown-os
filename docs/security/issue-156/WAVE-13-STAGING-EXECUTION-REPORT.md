# Wave 13 — Controlled Staging Deployment & Live Validation Report (Issue #156)

**Branch:** `fix/issue-156-wave11-vercel-schedules`  
**Vercel Project:** `thebreakdown-os` (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, Team `bholebababhakti108-makers-projects`, Account `bholebababhakti108-maker`)  
**Git Remote (`origin`):** `https://github.com/thebreakdowndaily/thebreakdown-os.git`  
**Verdict:** **BLOCKED** — Vercel `Preview` environment variables for staging Supabase/PostgreSQL exist only as **empty placeholders (`""`)** and `CRON_SECRET` / state providers are absent from `Preview`. Per safety rules, no Production credentials were substituted and Preview deployment / schedule activation / DB migrations were halted.

---

## 1. Phase 1 & Phase 2 Evidence — Repository, Account & Preview Environment Discovery

- **Vercel CLI Auth:** Unsetting the stale `VERCEL_TOKEN` env var restored read-only CLI access as `bholebababhakti108-maker` (`bholebababhakti108-makers-projects/thebreakdown-os`).
- **Source-Verified Provider Variables:**
  - `RepositoryFactory`: `DATA_PROVIDER` (`'supabase'` default in production runtime; `'memory'` forbidden in production runtime).
  - `createTopicAutopilotStore()`: `AUTOPILOT_STATE_PROVIDER` (`'supabase'` | `'memory'` | `'file'`).
  - `createResearchStateRepository()`: `RESEARCH_STATE_PROVIDER` (`'supabase'` | `'memory'` | `'file'`).
- **Vercel `Preview` Env Inspection (`vercel env pull --environment=preview` & `--git-branch=staging`, values never printed):**
  - `NEXT_PUBLIC_SUPABASE_URL`: **Empty string (`""`, length 2)**
  - `NEXT_PUBLIC_SUPABASE_ANON_KEY`: **Empty string (`""`, length 2)**
  - `SUPABASE_SERVICE_ROLE_KEY`: **Empty string (`""`, length 2)**
  - `STAGING_SUPABASE_URL`: **Empty string (`""`, length 2)**
  - `STAGING_SUPABASE_SERVICE_ROLE_KEY`: **Empty string (`""`, length 2)**
  - `STAGING_DATABASE_URL`: **Empty string (`""`, length 2)**
  - `CRON_SECRET`, `AUTOPILOT_STATE_PROVIDER`, `RESEARCH_STATE_PROVIDER`, `STAGING_SUPABASE_PROJECT_REF`: **ABSENT in `Preview`**
- **Production Isolation Confirmed:** `Production` `NEXT_PUBLIC_SUPABASE_URL` resolves to project ref `mskyhaunnlwtwvsqcmav` (`thebreakdown.in` / `Production` crons untouched).

---

## 2. Gated / Skipped Live Staging Phases

Because no valid staging Supabase URL, service-role key, or `STAGING_DATABASE_URL` exists in Vercel `Preview` or locally:
- **Phase 3 (Live Staging Migration `036` Diagnostics & Rollout):** **BLOCKED** (`STAGING_DATABASE_URL` is `""`).
- **Phase 4 (Controlled Preview Deployment):** **BLOCKED** (deploying Preview with empty Supabase env vars would fail runtime initialization).
- **Phase 5–7 (Live Staging Preflight, `autopilot-outbox-recover` Schedule Activation, & End-to-End Staging Workflows):** **BLOCKED** pending valid Preview staging credentials.

---

## 3. Rollback & Deactivation Notes

- Zero changes were made to Vercel remote env vars, Vercel schedules, Preview deployments, Production deployments, or staging/production databases.
- Local worktree changes remain strictly isolated on `fix/issue-156-wave11-vercel-schedules`.
