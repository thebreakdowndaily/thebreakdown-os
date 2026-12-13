# Research Bridge Wiring & Newsroom Jobs Remediation

**Branch:** `fix/newsroom-production-readiness`

## 1. Durable Production Research Bridge (`research-wiring.ts`, `newsroom-bridge.ts`, `newsroom/index.ts`)

- **Module:** `services/intelligence/newsroom/research-wiring.ts` (`ensureNewsroomResearchBridgeInitialized`)
- **Durable Handoff Design (Zero-Fire-and-Forget):**
  - `NewsroomIntelligenceCore.upsertCluster()` and `executeActionAsync('PROMOTE_TO_RESEARCH')` enqueue a durable `ResearchHandoffRecord` into `NewsroomPersistedState.researchHandoffs` keyed by `idempotencyKey = ${signalId}::${clusterVersion}` (persisted via `SupabaseStateRepository` / `MemoryStateRepository` without requiring a new DB migration).
  - Duplicate deliveries for the same `(signalId, clusterVersion)` are idempotent no-ops once `completed`, `filtered`, or `blocked_no_sources`.
  - `executeActionAsync('PROMOTE_TO_RESEARCH')`, `POST /api/v2/newsroom/observations/pull`, and `POST /api/v2/radar/poll` `await newsroomIntelligenceCore.flushResearchHandoffsAsync()` before returning so serverless invocations cannot exit before research finishes; interrupted `pending` or `failed` handoffs remain persisted and are recoverable via `flushResearchHandoffsAsync({ includeFailed: true })`.
  - `createNewsroomResearchBridge()` returns a structured `ResearchBridgeOutcome` (`completed` | `filtered` | `blocked_no_sources` | `failed`), explicitly surfacing zero-approved-source conditions (`blocked_no_sources`), `projectId`, `runId`, `claimsGenerated`, and `evidenceLinksCount` (claims linked to `sourceId`, `documentId`, and `evidenceSpan`).

## 2. Newsroom Jobs & Honest Execution Architecture (`lib/jobs/jobs/newsroom-jobs.ts`)

All 5 jobs call `await newsroomIntelligenceCore.ensureLoaded()`, honor `context.cancellationToken.isCancelled` mid-loop (persisting intentional partial progress and returning `status: 'CANCELLED'` with `processedCount`, `totalItems`, `partialProgress: true`, and `durationMs`), and perform idempotent deterministic state work:

1. **`IntelligenceSignalGenerationJob`:** Evaluates clusters lacking a signal (or all clusters when `payload.reprocessAll` is true) via `upsertCluster()`, ensuring the research bridge is wired and persisting when clusters are processed.
2. **`IntelligencePriorityRecalculationJob`:** Re-evaluates non-resolved clusters via `upsertCluster()`, tracking actual `priorityTransitions` and persisting updates.
3. **`IntelligenceAlertEvaluationJob`:** Evaluates non-resolved `P0`, `P1`, or contradicted signals lacking an alert via `upsertCluster()`, persisting newly triggered alerts.
4. **`IntelligenceVelocityUpdateJob`:** Recomputes each cluster's `primarySourceCount` and `independentSourceCount` using the canonical `evaluateClusterCorroboration()` from `services/radar/corroboration.ts` (collapsing PTI/ANI/wire syndications and same-publisher feeds) and calls `upsertCluster()` only when values drifted.
5. **`IntelligenceCoverageGapCheckJob`:** Validates `payload.expectations` (returning `status: 'FAILED'` on invalid non-array input), runs `newsroomIntelligenceCore.runCoverageGapCheck()` per expectation with mid-loop cancellation support, and persists newly detected gaps.

### Real Job Scheduling & 6-Dimension Audit

All 5 jobs (`IntelligenceSignalGeneration`, `IntelligencePriorityRecalculation`, `IntelligenceAlertEvaluation`, `IntelligenceVelocityUpdate`, `IntelligenceCoverageGapCheck`) were audited across:

1. **Execution Entry Point:** Registered into `JobRegistry` by `registerNewsroomJobs()` (called from `services/bootstrap.ts:bootstrapServices()`), executed via `JobScheduler.enqueue()` + `JobRunner.executeNext()`/`executeAll()`. **No Next.js API route or `vercel.json` cron currently invokes `JobScheduler`/`JobRunner`.**
2. **Scheduling Mechanism:** Priority-ranked in-memory FIFO (`JobScheduler.sortQueue()`: `CRITICAL` -> `HIGH` -> `MEDIUM` -> `LOW`, then `scheduledAt`). Not wired to `vercel.json`.
3. **Persistence & Recovery:** Each job calls `newsroomIntelligenceCore.ensureLoaded()` and `persistAsync()` for domain state, **but `JobScheduler`'s queue, active map, and completed history are in-memory only** and do not survive serverless restarts.
4. **Cancellation Behavior:** All 5 jobs check `context.cancellationToken.isCancelled` before execution and mid-loop, persist intentional partial progress (`if (processed > 0) await persistAsync()`), and return `status: 'CANCELLED'` with `processedCount`, `totalItems`, `partialProgress`, and `durationMs`.
5. **Duplicate Execution Protection:** `JobScheduler.enqueue()` enforces a `Duplicate Prevention Guard` on `(type, correlationId)` across `queue` and `activeJobs`.
6. **Monitoring & Failure Alerting:** `JobRunner` retries thrown errors up to `retryPolicy.maxAttempts` (`3`, exponential backoff `100ms..1000ms`), records `FAILED` with `errorMessage`, and emits `TelemetryEventBuilder` events (`BuildCompleted` / `APIError`) when a `TelemetryCollector` is provided; no production alert webhook is wired to `JobRunner` yet.

**Minimum Production Infrastructure Required:** An authenticated cron/worker route (e.g. `POST /api/v2/newsroom/jobs/run` gated by `CRON_SECRET` + Postgres advisory/lease lock) that calls `bootstrapServices()`, enqueues due jobs with deterministic `correlationId`s, runs `JobRunner.executeAll()`, and persists job run telemetry.
