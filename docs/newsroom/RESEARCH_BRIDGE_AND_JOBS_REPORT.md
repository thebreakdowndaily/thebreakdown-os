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

### Real Job Scheduling Verification

- **Current Architecture:** `services/bootstrap.ts` (`bootstrapServices()`) calls `registerNewsroomJobs()` to register the 5 `JobDefinition`s in `JobRegistry` (in-memory), and `JobScheduler` + `JobRunner` (`lib/jobs/scheduler.ts`, `lib/jobs/runner.ts`) provide single-threaded in-memory queue execution, `correlationId`-based duplicate prevention, and up to 3 in-memory retries.
- **Honest Gap:** No Next.js API route or `vercel.json` cron currently instantiates `JobScheduler` / `JobRunner` to run these 5 background jobs on a schedule, and `JobScheduler` is in-memory only (not persisted across serverless cold starts). Production signal/alert generation currently happens inline during `/api/v2/newsroom/observations/pull` and `/api/v2/radar/poll`.
