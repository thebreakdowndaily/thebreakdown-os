/**
 * ─── Newsroom Intelligence Jobs (Registration & Definitions) ─────────────────
 *
 * Deterministic, idempotent operational jobs for NewsroomIntelligenceCore:
 *   1. IntelligenceSignalGeneration: evaluates un-signaled (or all) clusters into signals.
 *   2. IntelligencePriorityRecalculation: re-evaluates active clusters and tracks priority shifts.
 *   3. IntelligenceAlertEvaluation: evaluates high-priority / contradicted clusters for alerts.
 *   4. IntelligenceVelocityUpdate: recomputes cluster primary-source & corroborated independent counts.
 *   5. IntelligenceCoverageGapCheck: runs CoverageGapEngine against monitored expectations.
 */

import { JobDefinition, JobResult } from '@/types/jobs';
import { JobRegistry } from '@/lib/jobs/registry';
import { newsroomIntelligenceCore } from '@/services/intelligence/newsroom';
import type { MonitoredTopicExpectation } from '@/services/intelligence/newsroom/coverage-gap-engine';
import { ensureNewsroomResearchBridgeInitialized } from '@/services/intelligence/newsroom/research-wiring';
import {
  evaluateClusterCorroboration,
  type SourceCorroborationInput,
} from '@/services/radar/corroboration';

function cancelledResult(
  jobId: string,
  executionId: string,
  startedAt: string,
  completedAt: string,
  startedMs: number,
  opts?: {
    processedCount?: number;
    totalItems?: number;
    metadata?: Record<string, unknown>;
  }
): JobResult {
  const processedCount = opts?.processedCount ?? 0;
  const totalItems = opts?.totalItems ?? 0;
  return {
    jobId,
    executionId,
    status: 'CANCELLED',
    startedAt,
    completedAt,
    durationMs: Math.max(0, Date.now() - startedMs),
    attemptsUsed: 1,
    outputSummary:
      processedCount > 0
        ? `${jobId} cancelled after processing ${processedCount} of ${totalItems} item(s).`
        : `${jobId} cancelled before execution.`,
    metadata: {
      processedCount,
      totalItems,
      partialProgress: processedCount > 0,
      ...(opts?.metadata ?? {}),
    },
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

    let evaluatedCount = 0;
    let alertsTriggered = 0;
    let cancelled = false;

    for (const cluster of targetClusters) {
      if (context.cancellationToken.isCancelled) {
        cancelled = true;
        break;
      }
      const { alert } = newsroomIntelligenceCore.upsertCluster(cluster);
      evaluatedCount++;
      if (alert) alertsTriggered++;
    }

    if (evaluatedCount > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const totalSignals = newsroomIntelligenceCore.getSignals().length;
    if (cancelled) {
      return cancelledResult('job-signal-gen', context.executionId, startedAt, context.clock.now(), startedMs, {
        processedCount: evaluatedCount,
        totalItems: targetClusters.length,
        metadata: {
          clustersTotal: clusters.length,
          clustersEvaluated: evaluatedCount,
          alertsTriggered,
          signalCount: totalSignals,
        },
      });
    }

    return {
      jobId: 'job-signal-gen',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Evaluated ${evaluatedCount} clusters (${totalSignals} total active signals).`,
      metadata: {
        clustersTotal: clusters.length,
        clustersEvaluated: evaluatedCount,
        processedCount: evaluatedCount,
        totalItems: targetClusters.length,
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

    const activeClusters = clusters.filter((c) => {
      const prior = priorByCluster.get(c.id);
      return !(prior && prior.lifecycleState === 'resolved');
    });

    let recalculated = 0;
    let priorityTransitions = 0;
    let cancelled = false;

    for (const cluster of activeClusters) {
      if (context.cancellationToken.isCancelled) {
        cancelled = true;
        break;
      }
      const prior = priorByCluster.get(cluster.id);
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
    if (cancelled) {
      return cancelledResult('job-priority-recalc', context.executionId, startedAt, context.clock.now(), startedMs, {
        processedCount: recalculated,
        totalItems: activeClusters.length,
        metadata: {
          signalsRecalculated: recalculated,
          priorityTransitions,
          p0: metrics.p0Count,
          p1: metrics.p1Count,
          p2: metrics.p2Count,
          p3: metrics.p3Count,
        },
      });
    }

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
        processedCount: recalculated,
        totalItems: activeClusters.length,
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

    const candidateSignals = signals.filter(
      (signal) =>
        signal.lifecycleState !== 'resolved' &&
        !existingAlertSignalIds.has(signal.id) &&
        (signal.priority === 'P0' || signal.priority === 'P1' || signal.contradictionIds.length > 0) &&
        clustersById.has(signal.clusterId)
    );

    let evaluated = 0;
    let newAlertsTriggered = 0;
    let cancelled = false;

    for (const signal of candidateSignals) {
      if (context.cancellationToken.isCancelled) {
        cancelled = true;
        break;
      }
      const cluster = clustersById.get(signal.clusterId)!;
      evaluated++;
      const { alert } = newsroomIntelligenceCore.upsertCluster(cluster);
      if (alert) newAlertsTriggered++;
    }

    if (evaluated > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const alerts = newsroomIntelligenceCore.getAlerts();
    const unacknowledgedAlerts = alerts.filter((a) => !a.acknowledged).length;

    if (cancelled) {
      return cancelledResult('job-alert-eval', context.executionId, startedAt, context.clock.now(), startedMs, {
        processedCount: evaluated,
        totalItems: candidateSignals.length,
        metadata: {
          evaluatedSignals: evaluated,
          newAlertsTriggered,
          totalAlerts: alerts.length,
          unacknowledgedAlerts,
        },
      });
    }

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
        processedCount: evaluated,
        totalItems: candidateSignals.length,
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
  description: 'Updates observation velocity, corroborated independent counts, and primary source emergence across clusters.',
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

    let clustersScanned = 0;
    let clustersUpdated = 0;
    let cancelled = false;

    for (const cluster of clusters) {
      if (context.cancellationToken.isCancelled) {
        cancelled = true;
        break;
      }
      clustersScanned++;

      const linkedObs = cluster.observationIds
        .map((id) => obsById.get(id))
        .filter((o): o is NonNullable<typeof o> => Boolean(o));

      if (linkedObs.length === 0) continue;

      const corroborationInputs: SourceCorroborationInput[] = linkedObs.map((o) => ({
        sourceId: o.sourceId,
        publisher:
          (o.metadata?.publisher as string | undefined) ||
          (o.metadata?.outlet as string | undefined) ||
          (o.metadata?.sourceName as string | undefined),
        sourceTier: o.sourceTier,
        isPrimary: o.isPrimarySource,
        syndicatedFrom: o.metadata?.syndicatedFrom as string | undefined,
        contentSnippet: `${o.title} ${o.snippet}`,
      }));

      const corroboration = evaluateClusterCorroboration(corroborationInputs);
      const actualPrimaryCount = corroboration.primarySourceCount;
      const actualIndependentCount = corroboration.independentSourceCount;

      const needsRefresh =
        cluster.primarySourceCount !== actualPrimaryCount ||
        cluster.independentSourceCount !== actualIndependentCount;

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
    if (cancelled) {
      return cancelledResult('job-velocity-update', context.executionId, startedAt, context.clock.now(), startedMs, {
        processedCount: clustersScanned,
        totalItems: clusters.length,
        metadata: {
          clustersScanned,
          clustersUpdated,
          observationsPerMinute: metrics.observationsPerMinute,
        },
      });
    }

    return {
      jobId: 'job-velocity-update',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Scanned ${clustersScanned} clusters; updated ${clustersUpdated} with refreshed corroborated source/velocity telemetry.`,
      metadata: {
        clustersScanned,
        clustersUpdated,
        processedCount: clustersScanned,
        totalItems: clusters.length,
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

    let expectationsChecked = 0;
    let newlyDetectedCount = 0;
    let cancelled = false;

    for (const expectation of expectations) {
      if (context.cancellationToken.isCancelled) {
        cancelled = true;
        break;
      }
      const detected = newsroomIntelligenceCore.runCoverageGapCheck([expectation]);
      expectationsChecked++;
      newlyDetectedCount += detected.length;
    }

    if (newlyDetectedCount > 0) {
      await newsroomIntelligenceCore.persistAsync();
    }

    const allGaps = newsroomIntelligenceCore.getCoverageGaps();
    const openGaps = allGaps.filter((g) => g.status === 'open').length;

    if (cancelled) {
      return cancelledResult('job-coverage-gap-check', context.executionId, startedAt, context.clock.now(), startedMs, {
        processedCount: expectationsChecked,
        totalItems: expectations.length,
        metadata: {
          expectationsChecked,
          newlyDetectedGaps: newlyDetectedCount,
          openGaps,
          gapCount: allGaps.length,
        },
      });
    }

    return {
      jobId: 'job-coverage-gap-check',
      executionId: context.executionId,
      status: 'COMPLETED',
      startedAt,
      completedAt: context.clock.now(),
      durationMs: Math.max(0, Date.now() - startedMs),
      attemptsUsed: 1,
      outputSummary: `Checked ${expectationsChecked} expectations; detected ${newlyDetectedCount} new gaps (${openGaps} open / ${allGaps.length} total).`,
      metadata: {
        expectationsChecked,
        processedCount: expectationsChecked,
        totalItems: expectations.length,
        newlyDetectedGaps: newlyDetectedCount,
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
    if (!JobRegistry.get(job.type)) {
      JobRegistry.register(job);
    }
  }
}
