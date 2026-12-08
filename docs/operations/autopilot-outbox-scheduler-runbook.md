# Autopilot Outbox Recovery Scheduler Runbook

**Endpoint:** `GET /api/v2/newsroom/autopilot/outbox/recover`  
**Implementation:** `app/api/v2/newsroom/autopilot/outbox/recover/route.ts` → `recoverPendingAutopilotOutbox()`  
**Current Activation Status:** **NOT ACTIVATED** (must be wired in deployment scheduler when Issue #156 ships).

---

## 1. Authentication & Runtime Contract

- **Auth:** Requires `Authorization: Bearer <CRON_SECRET>`. Fails closed with `500` if `CRON_SECRET` is unset and `401` if the header does not match.
- **Timeout:** `export const maxDuration = 30` (30 seconds).
- **Batch & Lease Defaults:** `limit = 25`, `leaseSeconds = 60`, `maxAttempts = 5`.
- **Persistence:** Uses `SupabaseTopicAutopilotStore` (`service_role` key required; returns `503 persistence_unavailable` if misconfigured).

---

## 2. Recovery, Retry, and Dead-Letter Behavior

- **Automatic Recovery:** Claims `pending`, `failed` (`attempts < max_attempts`), and lease-expired (`status = 'claimed' AND lease_expires_at <= now()`) rows via `newsroom.fn_autopilot_claim_pending_outbox_batch` (`FOR UPDATE SKIP LOCKED`), independent of user approval requests.
- **Dead-Letter Transition:** On the 5th failed attempt (`attempts >= max_attempts`), `newsroom.fn_autopilot_fail_outbox_effect` sets `status = 'dead_letter'` and appends `autopilot.outbox_dead_lettered` to `newsroom.story_production_audit_events`.
- **Observability & Manual Recovery:**
  - Inspect dead-lettered items via `store.listDeadLetterOutboxEffects()` (or `SELECT * FROM newsroom.story_production_outbox WHERE status = 'dead_letter'`).
  - Requeue via `store.requeueOutboxEffect(effectId, actorId)` (`newsroom.fn_autopilot_requeue_outbox_effect`), which resets `status = 'pending'`, `attempts = 0`, and logs `autopilot.outbox_requeued`.

---

## 3. Activation Configuration (Do Not Activate Until Deployment)

### Option A — Vercel Cron (`vercel.json`)
Add to `crons` array (every 5 minutes):
```json
{
  "path": "/api/v2/newsroom/autopilot/outbox/recover",
  "schedule": "*/5 * * * *"
}
```
*Note: Vercel Cron requires `CRON_SECRET` to be configured in Vercel project environment variables.*

### Option B — Cloudflare Cron Worker
Add a `*/5 * * * *` scheduled trigger that calls `GET ${APP_URL}/api/v2/newsroom/autopilot/outbox/recover` with `Authorization: Bearer ${CRON_SECRET}`.
