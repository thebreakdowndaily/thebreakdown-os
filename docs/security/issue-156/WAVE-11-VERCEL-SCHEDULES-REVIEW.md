# Wave 11 — Vercel Schedules Architecture Review (Issue #156)

**Branch:** `fix/issue-156-wave11-vercel-schedules`  
**Vercel Auth Check Result:** `npx vercel whoami --token "$env:VERCEL_TOKEN"` returned `Error: The token provided via --token argument is not valid. Please provide a valid token.`, and `.vercel/project.json` is absent locally. Project identity, team, plan, and remote Vercel env vars remain **BLOCKED** pending valid Vercel authentication.

---

## 1. Legacy `crons` vs. Vercel `schedules` Assessment

| Criterion | Legacy `vercel.json` `crons` | Vercel `schedules` (`vercel.json` `schedules`) | Wave 11 Decision |
| :--- | :--- | :--- | :--- |
| Config shape & default HTTP method | Array under `"crons"`, defaults to `GET` | Map under `"schedules"`, defaults to **`POST`** unless `"requestMethod"` is set | Configured `schedules["autopilot-outbox-recover"]` with **`"requestMethod": "GET"`** matching `route.ts` |
| Duplicate execution prevention | Having both `crons` and `schedules` for `/outbox/recover` triggers duplicates | Single schedule declaration under `schedules` | Removed `/api/v2/newsroom/autopilot/outbox/recover` from `crons` (kept existing unrelated `observations/pull` & `radar/poll` in `crons`) |
| Plan interval constraint | Hobby limits `crons` to 1/day (sub-daily fails build/deploy) | Hobby enforces **15-min** minimum; Pro/Enterprise allow 1-min/5-min | Set `"*/15 * * * *"` (compatible with **all** Vercel plans; Pro teams can tighten to `"*/5 * * * *"`) |
| Environment isolation | Production-only triggers | Independent schedules per Production, Custom Env, and Preview branches (Preview starts inactive) | Isolates staging schedule activation without mutating Production |
| Automatic failure retries | No automatic retry | Path & private-function targets do **not** retry automatically; Queue targets do | Existing SQL outbox lease expiry (`038` fencing + `fn_autopilot_claim_pending_outbox_batch`) + recurring `*/15` runs provide durable cross-run retries without extra queue infra |

---

## 2. Scheduler Reliability & Auth Verification

- `/api/v2/newsroom/autopilot/outbox/recover/route.ts` exports `GET`, `dynamic = 'force-dynamic'`, `maxDuration = 30`.
- `handleAutopilotOutboxRecoverGet()` enforces missing `CRON_SECRET` fail-closed (`500`), constant-time `crypto.timingSafeEqual` `.trim()` `Bearer` verification (`401`), redacted `500` unexpected error handling, and SQL-fenced idempotent outbox recovery (`038_autopilot_outbox_fencing.sql`).
