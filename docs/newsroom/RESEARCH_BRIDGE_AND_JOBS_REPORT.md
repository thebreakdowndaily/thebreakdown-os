# Research Bridge Wiring & Newsroom Jobs Remediation

**Branch:** `fix/newsroom-production-readiness`

## 1. Explicit Production Research Bridge Initialization

- **Module:** `services/intelligence/newsroom/research-wiring.ts` (`ensureNewsroomResearchBridgeInitialized`)
- **Behavior:**
  - Idempotently attaches `createNewsroomResearchBridge()` to `NewsroomIntelligenceCore.setResearchBridge()` when no bridge is registered yet (`core.getResearchBridge() === null`).
  - Operates deterministically without requiring `GEMINI_API_KEY` or `TAVILY_API_KEY`.
  - Respects `ResearchSourceRegistry.getEligible()` so unapproved research sources never participate.
- **Call Sites Wired:**
  - `services/bootstrap.ts` (`bootstrapServices()`): initializes both `ensureNewsroomResearchBridgeInitialized()` and `registerNewsroomJobs()`.
  - `app/api/v2/radar/poll/route.ts` and `app/api/v2/newsroom/observations/pull/route.ts`: call `ensureNewsroomResearchBridgeInitialized()` on serverless route invocation so cold-started lambdas also have the bridge wired.

## 2. Replacement of Placeholder Newsroom Jobs (`lib/jobs/jobs/newsroom-jobs.ts`)

All 5 jobs previously returned hardcoded durations and read-only counts. Each job now calls `await newsroomIntelligenceCore.ensureLoaded()`, honors `context.cancellationToken.isCancelled`, computes real `durationMs`, and performs idempotent deterministic state work:

1. **`IntelligenceSignalGenerationJob`:** Evaluates clusters lacking a signal (or all clusters when `payload.reprocessAll` is true) via `upsertCluster()`, ensuring the research bridge is wired and persisting when clusters are processed.
2. **`IntelligencePriorityRecalculationJob`:** Re-evaluates non-resolved clusters via `upsertCluster()`, tracking actual `priorityTransitions` and persisting updates.
3. **`IntelligenceAlertEvaluationJob`:** Evaluates non-resolved `P0`, `P1`, or contradicted signals lacking an alert via `upsertCluster()`, persisting newly triggered alerts.
4. **`IntelligenceVelocityUpdateJob`:** Recomputes each cluster's `primarySourceCount` and `independentSourceCount` from its linked `NewsroomObservation`s and calls `upsertCluster()` only when values drifted, refreshing `SignalEngine` velocity scores.
5. **`IntelligenceCoverageGapCheckJob`:** Validates `payload.expectations` (returning `status: 'FAILED'` on invalid non-array input), runs `newsroomIntelligenceCore.runCoverageGapCheck(expectations)`, and persists newly detected gaps.
