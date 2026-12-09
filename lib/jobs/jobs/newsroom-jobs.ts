/**
 * ─── Newsroom Intelligence Jobs (Registration & Definitions) ─────────────────
 *
 * Deterministic, idempotent operational jobs for NewsroomIntelligenceCore:
 *   1. IntelligenceSignalGeneration: evaluates un-signaled (or all) clusters into signals.
 *   2. IntelligencePriorityRecalculation: re-evaluates active clusters and tracks priority shifts.
 *   3. IntelligenceAlertEvaluation: evaluates high-priority / contradicted clusters for alerts.
 *   4. IntelligenceVelocityUpdate: recomputes cluster primary-source counts & velocity scores.
 *   5. IntelligenceCoverageGapCheck: runs CoverageGapEngine against monitored expectations.
 */

import { JobDefinition, JobResult } from '@/types/jobs';
import { JobRegistry } from '@/lib/jobs/registry';
import { newsroomIntelligenceCore } from '@/services/intelligence/newsroom';
import type { MonitoredTopicExpectation } from '@/services/intelligence/newsroom/coverage-gap-engine';
import { ensureNewsroomResearchBridgeInitialized } from '@/services/intelligence/newsroom/research-wiring';

function cancelledResult(
  jobId: string,
  executionId: string,
  startedAt: string,
  completedAt: string,
  startedMs: number
): JobResult {
  return {
    jobId,
    executionId,
    status: 'CANCELLED',
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.now() - startedMs),
    attemptsUsed: 1,
    outputSummary: `${jobId} cancelled before execution.`,
  };
}

export const IntelligenceSignalGenerationJob: JobDefinition = {
  type: 'IntelligenceSignalGeneration',
  category: 'MONITORING',
  name: 'Intelligence Signal Generation Job',
  description: 'Evaluates story clusters into deterministic newsroom signals.',
  defaultPriority: 'HIGH',
  retryPolicy: {
    maxAttempts: 3,
    strategy: { type: 'EXPONENTIAL', initialDelayMs: 100, maxDelayMs: 1000 },
  },
  async execute(context, payload?: { reprocessAll?: boolean }) {
    const startedMs = Date.now();
    const startedAt = context.clock.now();

    if (context.cancellationToken.isCancelled) {
      return cancelledResult('job-signal-gen', context.executionId, startedAt, context.clock.now(), startedMs);
    }

    await newsroomIntelligenceCore.ensureLoaded();
    ensureNewsroomResearchBridgeInitialized();

    const clusters = newsroomIntelligenceCore.getClusters();
    const existingSignals = newsroomIntelligenceCore.getSignals();
    const existingByCluster = new Set(existingSignals.map((s) => s.clusterId));

    const targetClusters = payload?.reprocessAll
      ? clusters
      : clusters.filter((c) => !existingByCluster.has(c.id));

    let alertsTriggered = 0;
    for (const cluster of targetClusters) {
      if (context.cancellationToken.isCancelled) break;
      const { alert } = newsroomIntelligenceCore.upsertCluster(cluster);
      if (alert) alertsTriggered++;
    }

    if (targetClusters.length > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const totalSignals = newsroomIntelligenceCore.getSignals().length;
    return {
      jobId: 'job-signal-gen',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Evaluated ${targetClusters.length} clusters (${totalSignals} total active signals).`,
      metadata: {
        clustersTotal: clusters.length,
        clustersEvaluated: targetClusters.length,
        alertsTriggered,
        signalCount: totalSignals,
      },
    };
  },
};

export const IntelligencePriorityRecalculationJob: JobDefinition = {
  type: 'IntelligencePriorityRecalculation',
  category: 'MONITORING',
  name: 'Intelligence Priority Recalculation Job',
  description: 'Recalculates priority tiers for active signals on state changes.',
  defaultPriority: 'HIGH',
  retryPolicy: {
    maxAttempts: 3,
    strategy: { type: 'EXPONENTIAL', initialDelayMs: 100, maxDelayMs: 1000 },
  },
  async execute(context) {
    const startedMs = Date.now();
    const startedAt = context.clock.now();

    if (context.cancellationToken.isCancelled) {
      return cancelledResult('job-priority-recalc', context.executionId, startedAt, context.clock.now(), startedMs);
    }

    await newsroomIntelligenceCore.ensureLoaded();
    const clusters = newsroomIntelligenceCore.getClusters();
    const priorByCluster = new Map(
      newsroomIntelligenceCore.getSignals().map((s) => [s.clusterId, s])
    );

    let recalculated = 0;
    let priorityTransitions = 0;

    for (const cluster of clusters) {
      if (context.cancellationToken.isCancelled) break;
      const prior = priorByCluster.get(cluster.id);
      if (prior && prior.lifecycleState === 'resolved') continue;

      const { signal } = newsroomIntelligenceCore.upsertCluster(cluster);
      recalculated++;
      if (prior && prior.priority !== signal.priority) {
        priorityTransitions++;
      }
    }

    if (recalculated > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const metrics = newsroomIntelligenceCore.getMetrics();
    return {
      jobId: 'job-priority-recalc',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Recalculated ${recalculated} active signals (${priorityTransitions} priority transitions).`,
      metadata: {
        signalsRecalculated: recalculated,
        priorityTransitions,
        p0: metrics.p0Count,
        p1: metrics.p1Count,
        p2: metrics.p2Count,
        p3: metrics.p3Count,
      },
    };
  },
};

export const IntelligenceAlertEvaluationJob: JobDefinition = {
  type: 'IntelligenceAlertEvaluation',
  category: 'MONITORING',
  name: 'Intelligence Alert Evaluation Job',
  description: 'Checks for meaningful state transitions and evaluates alerts.',
  defaultPriority: 'CRITICAL',
  retryPolicy: {
    maxAttempts: 3,
    strategy: { type: 'EXPONENTIAL', initialDelayMs: 100, maxDelayMs: 1000 },
  },
  async execute(context) {
    const startedMs = Date.now();
    const startedAt = context.clock.now();

    if (context.cancellationToken.isCancelled) {
      return cancelledResult('job-alert-eval', context.executionId, startedAt, context.clock.now(), startedMs);
    }

    await newsroomIntelligenceCore.ensureLoaded();
    const clustersById = new Map(newsroomIntelligenceCore.getClusters().map((c) => [c.id, c]));
    const signals = newsroomIntelligenceCore.getSignals();
    const existingAlertSignalIds = new Set(newsroomIntelligenceCore.getAlerts().map((a) => a.signalId));

    let evaluated = 0;
    let newAlertsTriggered = 0;

    for (const signal of signals) {
      if (context.cancellationToken.isCancelled) break;
      if (signal.lifecycleState === 'resolved') continue;

      const needsEvaluation =
        !existingAlertSignalIds.has(signal.id) &&
        (signal.priority === 'P0' || signal.priority === 'P1' || signal.contradictionIds.length > 0);

      if (!needsEvaluation) continue;

      const cluster = clustersById.get(signal.clusterId);
      if (!cluster) continue;

      evaluated++;
      const { alert } = newsroomIntelligenceCore.upsertCluster(cluster);
      if (alert) newAlertsTriggered++;
    }

    if (evaluated > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const alerts = newsroomIntelligenceCore.getAlerts();
    const unacknowledgedAlerts = alerts.filter((a) => !a.acknowledged).length;

    return {
      jobId: 'job-alert-eval',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Evaluated ${evaluated} candidate signals; total alerts: ${alerts.length} (${unacknowledgedAlerts} unacknowledged).`,
      metadata: {
        evaluatedSignals: evaluated,
        newAlertsTriggered,
        totalAlerts: alerts.length,
        unacknowledgedAlerts,
      },
    };
  },
};

export const IntelligenceVelocityUpdateJob: JobDefinition = {
  type: 'IntelligenceVelocityUpdate',
  category: 'MONITORING',
  name: 'Intelligence Velocity Update Job',
  description: 'Updates observation velocity and primary source emergence across clusters.',
  defaultPriority: 'MEDIUM',
  retryPolicy: {
    maxAttempts: 3,
    strategy: { type: 'EXPONENTIAL', initialDelayMs: 100, maxDelayMs: 1000 },
  },
  async execute(context) {
    const startedMs = Date.now();
    const startedAt = context.clock.now();

    if (context.cancellationToken.isCancelled) {
      return cancelledResult('job-velocity-update', context.executionId, startedAt, context.clock.now(), startedMs);
    }

    await newsroomIntelligenceCore.ensureLoaded();
    const clusters = newsroomIntelligenceCore.getClusters();
    const obsById = new Map(newsroomIntelligenceCore.getObservations().map((o) => [o.id, o]));

    let clustersUpdated = 0;

    for (const cluster of clusters) {
      if (context.cancellationToken.isCancelled) break;

      const linkedObs = cluster.observationIds
        .map((id) => obsById.get(id))
        .filter((o): o is NonNullable<typeof o> => Boolean(o));

      const actualPrimaryCount = linkedObs.filter((o) => o.isPrimarySource).length;
      const actualIndependentCount = new Set(linkedObs.map((o) => o.sourceId)).size;

      const needsRefresh =
        linkedObs.length > 0 &&
        (cluster.primarySourceCount !== actualPrimaryCount ||
          cluster.independentSourceCount !== actualIndependentCount);

      if (needsRefresh) {
        newsroomIntelligenceCore.upsertCluster({
          ...cluster,
          primarySourceCount: actualPrimaryCount,
          independentSourceCount: actualIndependentCount,
        });
        clustersUpdated++;
      }
    }

    if (clustersUpdated > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const metrics = newsroomIntelligenceCore.getMetrics();
    return {
      jobId: 'job-velocity-update',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Scanned ${clusters.length} clusters; updated ${clustersUpdated} with refreshed source/velocity telemetry.`,
      metadata: {
        clustersScanned: clusters.length,
        clustersUpdated,
        observationsPerMinute: metrics.observationsPerMinute,
      },
    };
  },
};

export const IntelligenceCoverageGapCheckJob: JobDefinition = {
  type: 'IntelligenceCoverageGapCheck',
  category: 'INTEGRITY',
  name: 'Intelligence Coverage Gap Check Job',
  description: 'Runs scheduled scan of monitored topics against active observation coverage.',
  defaultPriority: 'MEDIUM',
  retryPolicy: {
    maxAttempts: 3,
    strategy: { type: 'EXPONENTIAL', initialDelayMs: 100, maxDelayMs: 1000 },
  },
  async execute(context, payload?: { expectations?: MonitoredTopicExpectation[] }) {
    const startedMs = Date.now();
    const startedAt = context.clock.now();

    if (context.cancellationToken.isCancelled) {
      return cancelledResult('job-coverage-gap-check', context.executionId, startedAt, context.clock.now(), startedMs);
    }

    if (payload?.expectations !== undefined && !Array.isArray(payload.expectations)) {
      return {
        jobId: 'job-coverage-gap-check',
        executionId: context.executionId,
        status: 'FAILED',
        startedAt,
        completedAt: context.clock.now(),
        durationMs: Math.max(0, Date.now() - startedMs),
        attemptsUsed: 1,
        outputSummary: 'Invalid expectations payload: expected array.',
        errorMessage: 'payload.expectations must be an array of MonitoredTopicExpectation',
      };
    }

    await newsroomIntelligenceCore.ensureLoaded();

    const expectations: MonitoredTopicExpectation[] =
      payload?.expectations ?? [
        {
          entityOrTopicId: 'pib',
          name: 'PIB',
          expectedIntervalHours: 3,
          gapType: 'source_gap',
          expectedDevelopmentDescription: 'Continuous primary government press-release monitoring',
          recommendedAction: 'Check PIB RSS ingestion cron and recover missed feed window.',
        },
      ];

    const newlyDetected = newsroomIntelligenceCore.runCoverageGapCheck(expectations);
    if (newlyDetected.length > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const allGaps = newsroomIntelligenceCore.getCoverageGaps();
    const openGaps = allGaps.filter((g) => g.status === 'open').length;

    return {
      jobId: 'job-coverage-gap-check',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Checked ${expectations.length} expectations; detected ${newlyDetected.length} new gaps (${openGaps} open / ${allGaps.length} total).`,
      metadata: {
        expectationsChecked: expectations.length,
        newlyDetectedGaps: newlyDetected.length,
        openGaps,
        gapCount: allGaps.length,
      },
    };
  },
};

export function registerNewsroomJobs(): void {
  const jobs = [
    IntelligenceSignalGenerationJob,
    IntelligencePriorityRecalculationJob,
    IntelligenceAlertEvaluationJob,
    IntelligenceVelocityUpdateJob,
    IntelligenceCoverageGapCheckJob,
  ];

  for (const job of jobs) {
    try {
      JobRegistry.register(job);
    } catch {
      // Ignore if already registered in test runtime
    }
  }
}
