import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RadarPipeline } from '@/services/radar/pipeline';
import { MemoryRadarRepository } from '@/services/radar/persistence/memory';
import { HtmlCollector } from '@/services/radar/collectors/html';
import type { RadarSourceDefinition } from '@/services/radar/types';
import { newsroomIntelligenceCore, NewsroomIntelligenceCore } from '@/services/intelligence/newsroom';
import { VerificationPreconditionError } from '@/services/intelligence/newsroom/workflow-service';
import { NewsroomAuditService } from '@/services/intelligence/newsroom/audit-service';
import { ensureNewsroomResearchBridgeInitialized } from '@/services/intelligence/newsroom/research-wiring';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { MemoryStateRepository } from '@/services/intelligence/research/persistence';
import { ResearchSourceRegistry } from '@/services/intelligence/research/source-registry';
import {
  pullPibObservations,
  recoverPibCoverageGaps,
  PibFeedError,
} from '@/lib/intelligence/pib-adapter';
import {
  IntelligenceSignalGenerationJob,
  IntelligencePriorityRecalculationJob,
  IntelligenceAlertEvaluationJob,
  IntelligenceVelocityUpdateJob,
  IntelligenceCoverageGapCheckJob,
} from '@/lib/jobs/jobs/newsroom-jobs';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import type { JobContext } from '@/types/jobs';

function makeJobContext(executionId: string, cancelled = false): JobContext {
  return {
    executionId,
    correlationId: `corr-${executionId}`,
    clock: { now: () => new Date().toISOString() },
    logger: { info: () => {}, error: () => {} },
    configuration: {},
    cancellationToken: { isCancelled: cancelled },
  };
}

function makeMockVault(shouldFail = false): EvidenceVaultService {
  let seq = 0;
  return {
    archiveArtifact: vi.fn(async (artifact: { url: string; contentHash: string }) => {
      if (shouldFail) {
        throw new Error('Storage backend unavailable');
      }
      seq += 1;
      return {
        id: `vault-rec-${seq}`,
        sourceId: 'test',
        url: artifact.url,
        contentHash: artifact.contentHash,
        storagePath: `evidence/${seq}.bin`,
        archivedAt: new Date().toISOString(),
        retentionLocked: false,
      };
    }),
    lockRetention: vi.fn(async () => undefined),
  } as unknown as EvidenceVaultService;
}

function makeRadarSource(
  id: string,
  approvalStatus: RadarSourceDefinition['approvalStatus']
): RadarSourceDefinition {
  return {
    id,
    name: `Source ${id}`,
    url: `https://example.gov.in/${id}.html`,
    adapter: 'rss',
    authorityClass: 'MINISTRY_DEPARTMENT',
    primarySource: true,
    enabled: true,
    approvalStatus,
    approvedBy: approvalStatus === 'APPROVED' || approvalStatus === 'ACTIVE' ? 'editor-1' : undefined,
    approvedAt: approvalStatus === 'APPROVED' || approvalStatus === 'ACTIVE' ? '2026-12-01T00:00:00Z' : undefined,
    country: 'IN',
    state: 'MP',
    beat: 'government',
    officialStatus: 'official_primary',
    pollIntervalMinutes: 30,
    collectorType: 'html',
  };
}

describe('Newsroom Full Production-Readiness E2E Workflow', () => {
  beforeEach(async () => {
    await newsroomIntelligenceCore.ensureLoaded();
    newsroomIntelligenceCore.clear();
    newsroomIntelligenceCore.setResearchBridge(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    newsroomIntelligenceCore.setResearchBridge(null);
    newsroomIntelligenceCore.clear();
  });

  it('enforces Radar source approval gating and skips PROPOSED sources by default', async () => {
    const proposed = makeRadarSource('mp-proposed', 'PROPOSED');
    const approved = makeRadarSource('mp-approved', 'APPROVED');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response('<html><head><title>MP Govt Order</title></head><body><p>Sanction order issued.</p></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      )
    );

    const vault = makeMockVault();
    const pipeline = new RadarPipeline([proposed, approved], {
      repository: new MemoryRadarRepository(),
      customCore: newsroomIntelligenceCore,
      evidenceVault: vault,
      forceAllSources: true,
    });

    const metrics = await pipeline.poll({ forceAll: true });
    expect(metrics.sourcesConsidered).toBe(2);
    expect(metrics.skippedUnapproved).toBe(1);
    expect(metrics.sourcesPolled).toBe(1);
    expect(metrics.successful).toBe(1);
    expect(metrics.newArtifacts).toBe(1);
    expect(metrics.archiveFailures).toBe(0);
    expect((vault.archiveArtifact as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it('retries transient HTTP 503 collector failures boundedly and succeeds without manual intervention', async () => {
    const collector = new HtmlCollector({
      timeoutMs: 5000,
      maxResponseBytes: 1024 * 1024,
      userAgent: 'TestRadar/1.0',
      maxRetries: 2,
      allowPrivateIps: false,
    });

    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls < 3) {
          return new Response('Service Unavailable', { status: 503, statusText: 'Service Unavailable' });
        }
        return new Response('<html><head><title>Recovered</title></head><body>Recovered body</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      })
    );

    const res = await collector.collect(makeRadarSource('retry-src', 'APPROVED'));
    expect(calls).toBe(3);
    expect(res.errors).toHaveLength(0);
    expect(res.artifacts).toHaveLength(1);
    expect(res.httpStatus).toBe(200);
  });

  it('does not retry non-retryable HTTP 404 or SSRF blocks', async () => {
    const collector = new HtmlCollector({
      timeoutMs: 5000,
      maxResponseBytes: 1024 * 1024,
      userAgent: 'TestRadar/1.0',
      maxRetries: 2,
      allowPrivateIps: false,
    });

    const fetchMock = vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' }));
    vi.stubGlobal('fetch', fetchMock);

    const res404 = await collector.collect(makeRadarSource('not-found-src', 'APPROVED'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res404.httpStatus).toBe(404);
    expect(res404.errors[0]).toContain('404');

    const ssrfSource = makeRadarSource('ssrf-src', 'APPROVED');
    ssrfSource.url = 'http://169.254.169.254/latest/meta-data/';
    const resSsrf = await collector.collect(ssrfSource);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resSsrf.errors[0]).toContain('SSRF blocked');
  });

  it('connects PIB ingestion to Evidence Vault, tracks archival failure safely, and recovers fetch-failed gaps', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>PIB</title>
        <item>
          <guid>PRID-1001</guid>
          <link>https://pib.gov.in/PressReleasePage.aspx?PRID=1001</link>
          <title>Cabinet approves RBI digital infrastructure audit framework</title>
          <description>Primary release on RBI and SEBI oversight.</description>
          <pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    // 1. Simulate failed fetch -> registers fetch-failed gap
    await expect(
      pullPibObservations(newsroomIntelligenceCore, {
        retries: 0,
        fetcher: async () => ({ ok: false, text: async () => '' }),
      })
    ).rejects.toThrow(PibFeedError);

    expect(
      newsroomIntelligenceCore.getCoverageGaps().some((g) => g.id.startsWith('gap-source-pib-fetch-failed-') && g.status === 'open')
    ).toBe(true);

    // 2. Recover gap with working feed + Evidence Vault
    const vault = makeMockVault(false);
    const recovery = await recoverPibCoverageGaps(newsroomIntelligenceCore, {
      retries: 0,
      evidenceVault: vault,
      fetcher: async () => ({ ok: true, text: async () => rssXml }),
    });

    expect(recovery.resolvedGapIds.length).toBeGreaterThanOrEqual(1);
    expect(recovery.pullResult?.ingested).toBe(1);
    expect(recovery.pullResult?.observations[0]?.archiveId).toBe('vault-rec-1');
    expect(recovery.pullResult?.observations[0]?.archivalState).toBe('staged');

    // 3. Fail-safe archival failure rejects signal verification gate
    const failingVault = makeMockVault(true);
    const rssXml2 = rssXml.replace(/1001/g, '1002').replace('Cabinet approves', 'Supreme Court issues notice on');
    const pull2 = await pullPibObservations(newsroomIntelligenceCore, {
      retries: 0,
      evidenceVault: failingVault,
      fetcher: async () => ({ ok: true, text: async () => rssXml2 }),
    });
    expect(pull2.archiveFailures).toBe(1);
    expect(pull2.observations[0]?.archivalState).toBe('archive_failed');

    const signals = newsroomIntelligenceCore.getSignals();
    const failedObsSignal = signals.find((s) =>
      newsroomIntelligenceCore.getClusters().find((c) => c.id === s.clusterId)?.observationIds.includes(pull2.observations[0]!.id)
    );
    expect(failedObsSignal).toBeDefined();

    await expect(
      newsroomIntelligenceCore.executeActionAsync(
        {
          signalId: failedObsSignal!.id,
          action: 'VERIFY',
          actorId: 'editor-1',
          actorName: 'Chief Editor',
          notes: 'Verify attempt',
        },
        'managing_editor'
      )
    ).rejects.toThrow(VerificationPreconditionError);
  });

  it('wires research bridge deterministically without LLM keys and runs all 5 newsroom jobs', async () => {
    const researchCore = new ResearchIntelligenceCore(new MemoryStateRepository());
    await researchCore.ensureLoaded();

    const registry = new ResearchSourceRegistry([
      {
        id: 'approved-pib-src',
        name: 'PIB Approved Feed',
        url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
        adapter: 'rss',
        authorityClass: 'OFFICIAL',
        primarySource: true,
        enabled: true,
        approvalStatus: 'APPROVED',
        approvedBy: 'editor-1',
        approvedAt: '2026-12-01T00:00:00Z',
        rationale: 'Official PIB releases',
      },
    ]);

    const firstInit = ensureNewsroomResearchBridgeInitialized({
      core: newsroomIntelligenceCore,
      researchCore,
      registry,
    });
    expect(firstInit.initialized).toBe(true);
    expect(firstInit.alreadyWired).toBe(false);
    expect(firstInit.eligibleSourcesCount).toBe(1);

    // Idempotent second call
    const secondInit = ensureNewsroomResearchBridgeInitialized({
      core: newsroomIntelligenceCore,
      researchCore,
      registry,
    });
    expect(secondInit.alreadyWired).toBe(true);

    // Seed observation + cluster and run all 5 jobs
    newsroomIntelligenceCore.ingestObservation({
      id: 'obs-e2e-1',
      sourceId: 'pib',
      canonicalUrl: 'https://pib.gov.in/PressReleasePage.aspx?PRID=9001',
      title: 'Parliament passes Banking Regulation Amendment Bill',
      snippet: 'Key statutory changes affecting cooperative banks.',
      contentHash: 'hash-e2e-9001',
      publicationTimestamp: new Date().toISOString(),
      ingestionTimestamp: new Date().toISOString(),
      sourceTier: 't1',
      isPrimarySource: true,
      duplicateState: 'unique',
      entities: ['Parliament', 'RBI'],
      archiveId: 'vault-e2e-1',
      archivalState: 'staged',
    });

    // Insert cluster directly via internal map? Use upsertCluster via SignalGenerationJob after setting up cluster,
    // or call upsertCluster once and reprocess in jobs.
    newsroomIntelligenceCore.upsertCluster({
      id: 'cl-obs-e2e-1',
      title: 'Parliament passes Banking Regulation Amendment Bill',
      summary: 'Key statutory changes affecting cooperative banks.',
      firstDetectedAt: new Date().toISOString(),
      lastUpdatedAt: new Date().toISOString(),
      observationIds: ['obs-e2e-1'],
      sourceIds: ['pib'],
      claimIds: [],
      entities: ['Parliament', 'RBI'],
      primarySourceCount: 99, // Intentionally stale to verify IntelligenceVelocityUpdateJob corrects it
      independentSourceCount: 99,
      geographicSpread: ['National'],
      status: 'active',
    });

    const sigRes = await IntelligenceSignalGenerationJob.execute(makeJobContext('exec-1'), { reprocessAll: true });
    expect(sigRes.status).toBe('COMPLETED');
    expect((sigRes.metadata?.clustersEvaluated as number)).toBeGreaterThanOrEqual(1);

    const prioRes = await IntelligencePriorityRecalculationJob.execute(makeJobContext('exec-2'));
    expect(prioRes.status).toBe('COMPLETED');
    expect((prioRes.metadata?.signalsRecalculated as number)).toBeGreaterThanOrEqual(1);

    const alertRes = await IntelligenceAlertEvaluationJob.execute(makeJobContext('exec-3'));
    expect(alertRes.status).toBe('COMPLETED');

    const velRes = await IntelligenceVelocityUpdateJob.execute(makeJobContext('exec-4'));
    expect(velRes.status).toBe('COMPLETED');
    expect(velRes.metadata?.clustersUpdated).toBe(1);
    const updatedCluster = newsroomIntelligenceCore.getClusters().find((c) => c.id === 'cl-obs-e2e-1');
    expect(updatedCluster?.primarySourceCount).toBe(1);
    expect(updatedCluster?.independentSourceCount).toBe(1);

    const gapRes = await IntelligenceCoverageGapCheckJob.execute(makeJobContext('exec-5'), {
      expectations: [
        {
          entityOrTopicId: 'unobserved-ministry',
          name: 'Unobserved Ministry',
          expectedIntervalHours: 1,
          gapType: 'source_gap',
          expectedDevelopmentDescription: 'Monthly fiscal bulletin',
          recommendedAction: 'Poll ministry RSS endpoint',
        },
      ],
    });
    expect(gapRes.status).toBe('COMPLETED');
    expect(gapRes.metadata?.newlyDetectedGaps).toBe(1);

    // Invalid payload fails cleanly
    const badGapRes = await IntelligenceCoverageGapCheckJob.execute(makeJobContext('exec-6'), {
      expectations: 'invalid' as unknown as [],
    });
    expect(badGapRes.status).toBe('FAILED');
  });

  it('exercises Source -> Evidence -> Observation -> Cluster -> Signal -> Research -> Verification -> Editorial Review -> Human Approval', async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>PIB</title>
        <item>
          <guid>PRID-E2E-FULL-1</guid>
          <link>https://pib.gov.in/PressReleasePage.aspx?PRID=9901</link>
          <title>Cabinet approves RBI digital payments oversight policy</title>
          <description>The Ministry of Finance and RBI notified the regulatory policy framework.</description>
          <pubDate>Wed, 09 Dec 2026 09:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    const researchCore = new ResearchIntelligenceCore(new MemoryStateRepository());
    await researchCore.ensureLoaded();

    const registry = new ResearchSourceRegistry([
      {
        id: 'approved-pib-e2e',
        name: 'PIB Approved Feed',
        url: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
        adapter: 'rss',
        authorityClass: 'OFFICIAL',
        primarySource: true,
        enabled: true,
        approvalStatus: 'APPROVED',
        approvedBy: 'editor-chief',
        approvedAt: '2026-12-01T00:00:00Z',
        rationale: 'Official PIB releases',
      },
    ]);

    // 1. Wire Research Bridge
    ensureNewsroomResearchBridgeInitialized({
      core: newsroomIntelligenceCore,
      researchCore,
      registry,
      force: true,
    });

    // 2. Source -> Evidence -> Observation -> Cluster -> Signal
    const vault = makeMockVault(false);
    newsroomIntelligenceCore.setEvidenceVault(vault);
    const pull = await pullPibObservations(newsroomIntelligenceCore, {
      retries: 0,
      evidenceVault: vault,
      fetcher: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/rss+xml' }),
        text: async () => rssXml,
        arrayBuffer: async () => {
          const b = Buffer.from(rssXml, 'utf8');
          return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
      }),
    });
    expect(pull.ingested).toBe(1);
    expect(pull.observations[0]?.archiveId).toBe('vault-rec-1');

    const signals = newsroomIntelligenceCore.getSignals();
    expect(signals.length).toBeGreaterThanOrEqual(1);
    const signal = signals[0]!;

    // 3. Flush durable Research handoff -> Research Project / Claims
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(rssXml, { status: 200, headers: { 'content-type': 'application/rss+xml' } })
    );
    const handoffs = await newsroomIntelligenceCore.flushResearchHandoffsAsync();
    expect(handoffs.length).toBeGreaterThanOrEqual(1);
    expect(['completed', 'filtered']).toContain(handoffs[0]!.status);

    // 4. Verification (locks retention on Evidence Vault) -> Editorial Review -> Human Approval
    const verified = await newsroomIntelligenceCore.executeActionAsync(
      {
        signalId: signal.id,
        action: 'VERIFY',
        actorId: 'editor-1',
        actorName: 'Managing Editor',
        notes: 'Verified against archived PIB RSS bytes.',
      },
      'managing_editor'
    );
    expect(verified?.lifecycleState).toBe('confirmed');
    expect(vault.lockRetention).toHaveBeenCalledTimes(1);

    const reviewed = await newsroomIntelligenceCore.executeActionAsync(
      {
        signalId: signal.id,
        action: 'REVIEW',
        actorId: 'editor-2',
        actorName: 'Senior Reviewer',
        notes: 'Independent editorial review passed.',
      },
      'managing_editor'
    );
    expect(reviewed).not.toBeNull();

    const approved = await newsroomIntelligenceCore.executeActionAsync(
      {
        signalId: signal.id,
        action: 'PROMOTE_TO_RESEARCH',
        actorId: 'editor-chief',
        actorName: 'Editor in Chief',
        notes: 'Human approval for full research & publication authorization.',
      },
      'managing_editor'
    );
    expect(approved).not.toBeNull();
    expect(NewsroomAuditService.getAllRecords().length).toBeGreaterThanOrEqual(3);
  });
});
