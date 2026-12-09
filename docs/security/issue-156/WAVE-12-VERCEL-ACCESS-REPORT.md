# Wave 12 — Vercel Account Recovery & Project Identification Report (Issue #156)

## 1. Authentication Investigation

- **Root Cause of `VERCEL_TOKEN` Rejection:** Process environment variable `VERCEL_TOKEN` (length 60, untrimmed diff `false`) is stale/revoked and rejected by Vercel API (`Error: The token provided via VERCEL_TOKEN environment variable is not valid.`). Because `VERCEL_TOKEN` takes precedence over CLI auth config, `npx vercel whoami` failed while `VERCEL_TOKEN` was set.
- **CLI Session Recovery (Read-Only Verified):** Clearing `VERCEL_TOKEN` in an isolated subshell revealed an active local CLI login:
  - **Authenticated User:** `bholebababhakti108-maker`
  - **Team Scope:** `bholebababhakti108-makers-projects` (`bholebababhakti108-maker's projects`)
- **Action for Stale `VERCEL_TOKEN`:** Operator should unset stale `VERCEL_TOKEN` or regenerate a scoped token in Vercel Dashboard (`Account Settings -> Tokens`) scoped to `bholebababhakti108-makers-projects` (never paste secrets into chat or commit them).

---

## 2. Verified TB-NOS Vercel Project Identity

| Attribute | Observed Value |
| :--- | :--- |
| **Project Name** | `thebreakdown-os` |
| **Project ID** | `prj_WcVDpSso6PPWWOPKwoBRC9lm0huO` |
| **Owning Team** | `bholebababhakti108-maker's projects` (`bholebababhakti108-makers-projects`) |
| **Git Repository (`origin`)** | `https://github.com/thebreakdowndaily/thebreakdown-os.git` |
| **Root Directory** | `.` |
| **Framework / Node** | Next.js / Node.js `24.x` |
| **Production Domain** | `thebreakdown.in` (Third Party, 151d old) |
| **Latest Deployments** | Ready Production (`21h` ago) & Ready Preview (`21h` ago) |
| **Active Legacy Crons (`vercel crons ls`)** | `/api/v2/newsroom/observations/pull` (`0 6 * * *`), `/api/v2/radar/poll` (`0 18 * * *`) |

---

## 3. Remote Environment Variable Availability (Names & Scopes Only)

- **`Preview` Environment Present:** `STAGING_DATABASE_URL` (`Preview, Development`), `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`.
- **Critical Staging Gap Found (`Preview` Missing):**
  - `CRON_SECRET` is configured **only in `Production`**, **NOT in `Preview`**. Calling `/api/v2/newsroom/autopilot/outbox/recover` on a Preview deployment will fail closed (`500 Server misconfiguration: CRON_SECRET not set`) until an operator adds a Preview-only `CRON_SECRET`.
  - `DATA_PROVIDER`, `AUTOPILOT_STATE_PROVIDER`, and `RESEARCH_STATE_PROVIDER` are absent from `Preview` (note `RepositoryFactory` now defaults to `'supabase'` in production runtime; `AUTOPILOT_STATE_PROVIDER` / `RESEARCH_STATE_PROVIDER` must be verified/set to `'supabase'` for Preview staging).
