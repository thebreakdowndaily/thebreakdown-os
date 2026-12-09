# Wave 12 — Staging Schedule Validation & Activation Gate (Issue #156)

## 1. Schedule Configuration Validation

- [vercel.json](../../../vercel.json) defines `schedules["autopilot-outbox-recover"]` with:
  - `"path": "/api/v2/newsroom/autopilot/outbox/recover"`
  - `"requestMethod": "GET"` (explicitly overriding Schedules' `POST` default to match `route.ts`)
  - `"schedule": "*/15 * * * *"`
- Legacy `"crons"` contains zero `/api/v2/newsroom/autopilot/outbox/recover` entry (eliminating duplicate triggers).
- **Monthly Usage Budget Calculation:**
  - `*/15 * * * *` = 4 runs/hr × 24 hr × 30 days = **2,880 runs/month** per active environment.
  - Running **1** active environment (e.g. Production alone) = **2,880 runs/month** (within Hobby's 5,000 runs/billing-period limit).
  - Running both Production + continuous Staging Preview simultaneously = **5,760 runs/month** (exceeds Hobby 5,000 cap). Therefore, Staging Preview schedule must be **disabled after controlled validation** unless on Pro/Enterprise with explicit approval.

---

## 2. Staging Activation & Reliability Gate Status

- **Reliability Mechanisms Verified Locally:** SQL-fenced outbox leases (`038_autopilot_outbox_fencing.sql`), duplicate/concurrent batch claims, consumer receipt idempotency (`fn_autopilot_record_consumer_receipt`), dead-lettering after 5 failures, manual DLQ requeue (`POST /api/v2/newsroom/autopilot/outbox/[id]/requeue`), and subsequent `*/15` runs compensate for Vercel path schedules' lack of automatic retries.
- **Staging Activation Status:** **BLOCKED** — `CRON_SECRET` is missing from Vercel `Preview` scope, and staging DB credentials (`STAGING_DATABASE_URL`, etc.) are not loaded locally for Migration `036`–`038` inspection/application before deploying Preview.

---

## 3. Production Safety Gate & Rollback Plan

- **Production Safety:** `fix/issue-156-wave11-vercel-schedules` has **not** been merged to `main`, promoted to Production, or activated on Production (`thebreakdown.in`).
- **Rollback Plan:** If Preview validation fails, deactivate the Preview schedule in Vercel Dashboard/CLI, remove Preview `CRON_SECRET` if needed, and restore pre-`037`/`038` staging DB snapshot.
