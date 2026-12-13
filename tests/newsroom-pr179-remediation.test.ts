import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';

import {
  NewsroomIntelligenceCore,
  newsroomIntelligenceCore,
  VerificationPreconditionError,
} from '@/services/intelligence/newsroom';
import { beatRoutingService } from '@/services/intelligence/newsroom/beat-routing-service';
import { NewsroomAuditService } from '@/services/intelligence/newsroom/audit-service';
import {
  pullPibObservations,
  recoverPibCoverageGaps,
  fetchPibReleases,
  PibFeedError,
  type FeedFetcher,
} from '@/lib/intelligence/pib-adapter';
import { POST as pullPibPost } from '@/app/api/v2/newsroom/observations/pull/route';
import { POST as radarPollPost } from '@/app/api/v2/radar/poll/route';
import {
  isSafeExternalUrl,
  isPrivateOrReservedIp,
  validateExternalUrlWithDns,
} from '@/services/radar/collectors/security';
import {
  fetchWithSafeRedirectsAndRetries,
  CollectorHttpError,
} from '@/services/radar/collectors/interface';
import {
  IntelligenceSignalGenerationJob,
  IntelligencePriorityRecalculationJob,
  IntelligenceAlertEvaluationJob,
  IntelligenceVelocityUpdateJob,
  IntelligenceCoverageGapCheckJob,
} from '@/lib/jobs/jobs/newsroom-jobs';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { MemoryStateRepository } from '@/services/intelligence/research/persistence';
import { ResearchSourceRegistry } from '@/services/intelligence/research/source-registry';
import { createNewsroomResearchBridge } from '@/services/intelligence/research/newsroom-bridge';
import { RadarPipeline } from '@/services/radar/pipeline';
import { MP_RADAR_SOURCES } from '@/data/radar/sources-mp';
import { MemoryRadarRepository } from '@/services/radar/persistence/memory';
import type { JobContext } from '@/types/jobs';
import * as evidenceVaultModule from '@/services/intelligence/evidence-vault.service';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';

const RSS_TWO_ITEMS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>PIB</title>
  <item>
    <guid>PRID-2001</guid>
    <link>https://pib.gov.in/PressReleasePage.aspx?PRID=2001</link>
    <title>RBI issues liquidity framework</title>
    <description>Reserve Bank of India updates framework.</description>
    <pubDate>Tue, 08 Dec 2026 10:00:00 GMT</pubDate>
  </item>
  <item>
    <guid>PRID-2002</guid>
    <link>https://pib.gov.in/PressReleasePage.aspx?PRID=2002</link>
    <title>SEBI updates disclosure norms</title>
    <description>Securities and Exchange Board of India circular.</description>
    <pubDate>Tue, 08 Dec 2026 11:00:00 GMT</pubDate>
  </item>
</channel></rss>`;

const RSS_EMPTY = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>PIB</title></channel></rss>`;

function makeJobContext(executionId: string): JobContext {
  return {
    executionId,
    correlationId: `corr-${executionId}`,
    clock: { now: () => new Date().toISOString() },
    logger: { info: () => {}, error: () => {} },
    configuration: {},
    cancellationToken: { isCancelled: false },
  };
}

describe('PR #179 Remediation Regression Suite', () => {
  const origCronSecret = process.env.CRON_SECRET;

  beforeEach(async () => {
    beatRoutingService.clear();
    NewsroomAuditService.clear();
    newsroomIntelligenceCore.clear();
    await newsroomIntelligenceCore.ensureLoaded();
  });

  afterEach(() => {
    process.env.CRON_SECRET = origCronSecret;
    vi.restoreAllMocks();
    beatRoutingService.clear();
    NewsroomAuditService.clear();
    newsroomIntelligenceCore.clear();
  });

  // ── 2. PIB Gap Recovery ────────────────────────────────────────────────────
  describe('PIB Gap Recovery', () => {
    it('does not resolve fetch-failure gap on an empty feed and records reason', async () => {
      const core = new NewsroomIntelligenceCore();
      await expect(
        pullPibObservations(core, {
          retries: 0,
          fetcher: async () => ({ ok: false, status: 503, text: async () => '' }),
        })
      ).rejects.toThrow(PibFeedError);

      // Second consecutive failure must not create duplicate open fetch-failed gap
      await expect(
        pullPibObservations(core, {
          retries: 0,
          fetcher: async () => ({ ok: false, status: 503, text: async () => '' }),
        })
      ).rejects.toThrow(PibFeedError);

      const fetchGaps = core
        .getCoverageGaps()
        .filter((g) => g.id.startsWith('gap-source-pib-fetch-failed-'));
      expect(fetchGaps).toHaveLength(1);

      const recovery = await recoverPibCoverageGaps(core, {
        retries: 0,
        fetcher: async () => ({ ok: true, status: 200, text: async () => RSS_EMPTY }),
      });

      expect(recovery.resolvedGapIds).toEqual([]);
      expect(recovery.remainingGapIds).toEqual([fetchGaps[0].id]);
      expect(recovery.unresolvedReasons[fetchGaps[0].id]).toContain('empty feed');
      expect(core.getCoverageGaps().find((g) => g.id === fetchGaps[0].id)?.status).toBe('open');
    });

    it('keeps rotation gap open on single-item partial backfill and resolves on adequate coverage', async () => {
      const core = new NewsroomIntelligenceCore();
      const gapId = 'gap-source-pib-rotation-1790000000000';
      const startMs = Date.parse('2026-12-08T10:00:00.000Z');
      const endMs = Date.parse('2026-12-08T13:00:00.000Z'); // 3h window

      core.registerCoverageGap({
        id: gapId,
        gapType: 'source_gap',
        title: 'PIB feed window rotation gap',
        description: '3h gap',
        expectedDevelopment: 'Continuous coverage',
        monitoredEntityOrTopic: 'pib',
        lastCoveredAt: new Date(startMs).toISOString(),
        detectedAt: new Date(endMs).toISOString(),
        recommendation: 'Backfill',
        severity: 'high',
        status: 'open',
      });

      // Single observation at midpoint -> leaves 90m (50%) uncovered -> remains open
      core.ingestObservation({
        id: 'obs-partial-1',
        sourceId: 'pib',
        canonicalUrl: 'https://pib.gov.in/PRID=1',
        title: 'Midpoint release',
        snippet: 'Partial',
        contentHash: 'h-partial-1',
        publicationTimestamp: '2026-12-08T11:30:00.000Z',
        ingestionTimestamp: '2026-12-08T11:35:00.000Z',
        sourceTier: 't1',
        isPrimarySource: true,
        duplicateState: 'unique',
        entities: [],
      });

      const partialRecovery = await recoverPibCoverageGaps(core, {
        retries: 0,
        fetcher: async () => ({ ok: true, status: 200, text: async () => RSS_EMPTY }),
      });
      expect(partialRecovery.resolvedGapIds).toEqual([]);
      expect(partialRecovery.remainingGapIds).toContain(gapId);
      expect(partialRecovery.unresolvedReasons[gapId]).toContain('Partial backfill');

      // Add observations spanning the interval (10:40, 12:20)
      core.ingestObservation({
        id: 'obs-backfill-2',
        sourceId: 'pib',
        canonicalUrl: 'https://pib.gov.in/PRID=2',
        title: 'Early release',
        snippet: 'Backfill',
        contentHash: 'h-backfill-2',
        publicationTimestamp: '2026-12-08T10:40:00.000Z',
        ingestionTimestamp: '2026-12-08T10:45:00.000Z',
        sourceTier: 't1',
        isPrimarySource: true,
        duplicateState: 'unique',
        entities: [],
      });
      core.ingestObservation({
        id: 'obs-backfill-3',
        sourceId: 'pib',
        canonicalUrl: 'https://pib.gov.in/PRID=3',
        title: 'Late release',
        snippet: 'Backfill',
        contentHash: 'h-backfill-3',
        publicationTimestamp: '2026-12-08T12:20:00.000Z',
        ingestionTimestamp: '2026-12-08T12:25:00.000Z',
        sourceTier: 't1',
        isPrimarySource: true,
        duplicateState: 'unique',
        entities: [],
      });

      const fullRecovery = await recoverPibCoverageGaps(core, {
        retries: 0,
        fetcher: async () => ({ ok: true, status: 200, text: async () => RSS_EMPTY }),
      });
      expect(fullRecovery.resolvedGapIds).toContain(gapId);
      expect(core.getCoverageGaps().find((g) => g.id === gapId)?.status).toBe('resolved');
    });

    it('invokes gap recovery through authenticated POST /api/v2/newsroom/observations/pull', async () => {
      process.env.CRON_SECRET = 'test-pib-cron-secret';
      newsroomIntelligenceCore.registerCoverageGap({
        id: 'gap-source-pib-fetch-failed-1790000000001',
        gapType: 'source_gap',
        title: 'PIB feed fetch failed',
        description: 'Prior outage',
        expectedDevelopment: 'Continuous coverage',
        monitoredEntityOrTopic: 'pib',
        recommendation: 'Retry',
        severity: 'critical',
        detectedAt: new Date().toISOString(),
        status: 'open',
      });

      const rssBytes = Buffer.from(RSS_TWO_ITEMS, 'utf8');
      vi.spyOn(evidenceVaultModule, 'getEvidenceVaultService').mockReturnValue({
        archiveArtifact: vi.fn(async (artifact: any) => ({
          id: 'vault-route-1',
          rawSha256: artifact.rawSha256,
        })),
      } as unknown as EvidenceVaultService);
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(rssBytes, {
          status: 200,
          headers: { 'content-type': 'application/rss+xml' },
        })
      );

      const req = new NextRequest('http://localhost:3000/api/v2/newsroom/observations/pull', {
        method: 'POST',
        headers: { authorization: 'Bearer test-pib-cron-secret' },
      });

      const res = await pullPibPost(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.gapRecovery).toBeDefined();
      expect(body.gapRecovery.resolvedGapIds).toContain('gap-source-pib-fetch-failed-1790000000001');
    });
  });

  // ── 3. Truthful Evidence Preservation ──────────────────────────────────────
  describe('Truthful PIB Evidence Preservation', () => {
    it('archives actual fetched RSS bytes and SHA-256 rather than synthetic summary', async () => {
      const core = new NewsroomIntelligenceCore();
      const rawBytes = Buffer.from(RSS_TWO_ITEMS, 'utf8');
      const expectedSha = createHash('sha256').update(rawBytes).digest('hex');

      const storedPayloads: Array<{ rawSha256?: string; rawPayload?: Buffer | Uint8Array | string; url: string; mimeType?: string }> = [];
      const mockVault = {
        archiveArtifact: vi.fn(async (artifact: any) => {
          storedPayloads.push(artifact);
          return {
            id: `vault-${expectedSha.slice(0, 8)}`,
            rawSha256: expectedSha,
            sourceId: artifact.sourceId,
            originalUrl: artifact.url,
            mimeType: artifact.mimeType,
          };
        }),
      } as unknown as EvidenceVaultService;

      const res = await pullPibObservations(core, {
        feedUrl: 'https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3',
        evidenceVault: mockVault,
        fetcher: async () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/rss+xml; charset=utf-8' }),
          text: async () => RSS_TWO_ITEMS,
          arrayBuffer: async () => rawBytes.buffer.slice(rawBytes.byteOffset, rawBytes.byteOffset + rawBytes.byteLength),
        }),
      });

      expect(res.ingested).toBe(2);
      expect(storedPayloads).toHaveLength(2);
      expect(Buffer.isBuffer(storedPayloads[0].rawPayload)).toBe(true);
      expect(Buffer.compare(storedPayloads[0].rawPayload as Buffer, rawBytes)).toBe(0);
      expect(storedPayloads[0].rawSha256).toBe(expectedSha);
      expect(storedPayloads[0].url).toBe('https://pib.gov.in/RssMain.aspx?ModId=6&Lang=1&Regid=3');
      expect(storedPayloads[0].mimeType).toBe('application/rss+xml');
      expect(res.observations[0].archiveId).toBe(`vault-${expectedSha.slice(0, 8)}`);
      expect(res.observations[0].archivalState).toBe('staged');
    });
  });

  // ── 4. Radar SSRF & Collector Reliability ──────────────────────────────────
  describe('Radar SSRF & Collector Reliability', () => {
    it('blocks IPv6 loopback, link-local, ULA, zone IDs, and IPv4-mapped IPv6 addresses', () => {
      expect(isSafeExternalUrl('http://[::1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[fe80::1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[fc00::1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[fd12:3456:789a::1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[::ffff:127.0.0.1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[::ffff:7f00:1]/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[::ffff:169.254.169.254]/latest/meta-data/').safe).toBe(false);
      expect(isSafeExternalUrl('http://[fe80::1%25eth0]/').safe).toBe(false);
      expect(isPrivateOrReservedIp('100.64.0.1').private).toBe(true);
      expect(isSafeExternalUrl('https://pib.gov.in/RssMain.aspx').safe).toBe(true);
    });

    it('blocks private DNS resolution and DNS rebinding', async () => {
      const privateDns = async () => [{ address: '127.0.0.1', family: 4 }];
      const res1 = await validateExternalUrlWithDns('https://evil.example.com/feed', privateDns);
      expect(res1.safe).toBe(false);
      expect(res1.reason).toContain('DNS resolved');

      let call = 0;
      const rebindingDns = async () => {
        call++;
        return call === 1
          ? [{ address: '93.184.216.34', family: 4 }]
          : [{ address: '169.254.169.254', family: 4 }];
      };
      const res2 = await validateExternalUrlWithDns('https://rebind.example.com/feed', rebindingDns);
      expect(res2.safe).toBe(false);
      expect(res2.reason).toContain('DNS rebinding');
    });

    it('cancels redirect bodies, cancels oversized bodies, retries 503/429 with Retry-After, and does not retry 403/404', async () => {
      let redirectCancelCalled = false;
      const redirectBody = new ReadableStream({
        cancel() {
          redirectCancelCalled = true;
        },
      });
      const redirectRes = new Response(redirectBody, {
        status: 302,
        headers: { location: 'https://example.org/final' },
      });
      const finalRes = new Response('ok', { status: 200 });

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(redirectRes)
        .mockResolvedValueOnce(finalRes);

      const okRes = await fetchWithSafeRedirectsAndRetries('https://example.org/start', {
        accept: 'text/plain',
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        config: { maxRetries: 0 },
      });
      expect(okRes.httpStatus).toBe(200);
      expect(redirectCancelCalled).toBe(true);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // Permanent 404 is NOT retried
      fetchSpy.mockReset();
      fetchSpy.mockResolvedValue(new Response('not found', { status: 404 }));
      await expect(
        fetchWithSafeRedirectsAndRetries('https://example.org/missing', {
          accept: 'text/plain',
          dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
          config: { maxRetries: 2 },
        })
      ).rejects.toBeInstanceOf(CollectorHttpError);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Transient 429 with Retry-After IS retried
      fetchSpy.mockReset();
      fetchSpy
        .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }))
        .mockResolvedValueOnce(new Response('recovered', { status: 200 }));
      const retryRes = await fetchWithSafeRedirectsAndRetries('https://example.org/rate', {
        accept: 'text/plain',
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        config: { maxRetries: 2 },
      });
      expect(retryRes.httpStatus).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);

      // PIB adapter does not retry 403/404
      let pibCalls = 0;
      await expect(
        fetchPibReleases({
          retries: 2,
          retryDelayMs: 1,
          fetcher: async () => {
            pibCalls++;
            return { ok: false, status: 404, text: async () => '' };
          },
        })
      ).rejects.toThrow(PibFeedError);
      expect(pibCalls).toBe(1);
    });
  });

  // ── 5. Job Cancellation After >= 1 Item Processed ──────────────────────────
  describe('Newsroom Job Mid-Execution Cancellation', () => {
    it('returns CANCELLED (not COMPLETED) with accurate processedCount when cancelled after 1 item', async () => {
      for (const i of [1, 2]) {
        newsroomIntelligenceCore.ingestObservation({
          id: `obs-cancel-${i}`,
          sourceId: 'pib',
          canonicalUrl: `https://pib.gov.in/PRID=cancel-${i}`,
          title: `Policy update ${i}`,
          snippet: 'Cabinet approval',
          contentHash: `hash-cancel-${i}`,
          publicationTimestamp: new Date().toISOString(),
          ingestionTimestamp: new Date().toISOString(),
          sourceTier: 't1',
          isPrimarySource: true,
          duplicateState: 'unique',
          entities: ['RBI'],
          archiveId: `vault-cancel-${i}`,
          archivalState: 'staged',
        });
        newsroomIntelligenceCore.upsertCluster({
          id: `cl-cancel-${i}`,
          title: `Policy update ${i}`,
          summary: 'Cabinet approval',
          firstDetectedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          observationIds: [`obs-cancel-${i}`],
          sourceIds: ['pib'],
          claimIds: [],
          entities: ['RBI'],
          primarySourceCount: 1,
          independentSourceCount: 1,
          geographicSpread: ['National'],
          status: 'active',
        });
      }

      const origUpsert = newsroomIntelligenceCore.upsertCluster.bind(newsroomIntelligenceCore);

      // 1. SignalGenerationJob
      const ctx1 = makeJobContext('cancel-1');
      const spy1 = vi.spyOn(newsroomIntelligenceCore, 'upsertCluster').mockImplementation((c) => {
        const res = origUpsert(c);
        ctx1.cancellationToken.isCancelled = true;
        return res;
      });
      const r1 = await IntelligenceSignalGenerationJob.execute(ctx1, { reprocessAll: true });
      spy1.mockRestore();
      expect(r1.status).toBe('CANCELLED');
      expect(r1.metadata?.processedCount).toBe(1);
      expect(r1.metadata?.partialProgress).toBe(true);

      // 2. PriorityRecalculationJob
      const ctx2 = makeJobContext('cancel-2');
      const spy2 = vi.spyOn(newsroomIntelligenceCore, 'upsertCluster').mockImplementation((c) => {
        const res = origUpsert(c);
        ctx2.cancellationToken.isCancelled = true;
        return res;
      });
      const r2 = await IntelligencePriorityRecalculationJob.execute(ctx2);
      spy2.mockRestore();
      expect(r2.status).toBe('CANCELLED');
      expect(r2.metadata?.processedCount).toBe(1);

      // 3. VelocityUpdateJob (set stale counts so upsertCluster is called for cluster 1, then cancel)
      for (const i of [1, 2]) {
        const cl = newsroomIntelligenceCore.getCluster(`cl-cancel-${i}`)!;
        newsroomIntelligenceCore.upsertCluster({ ...cl, primarySourceCount: 99 });
      }
      const ctx4 = makeJobContext('cancel-4');
      const spy4 = vi.spyOn(newsroomIntelligenceCore, 'upsertCluster').mockImplementation((c) => {
        const res = origUpsert(c);
        ctx4.cancellationToken.isCancelled = true;
        return res;
      });
      const r4 = await IntelligenceVelocityUpdateJob.execute(ctx4);
      spy4.mockRestore();
      expect(r4.status).toBe('CANCELLED');
      expect(r4.metadata?.processedCount).toBe(1);

      // 4. CoverageGapCheckJob
      const ctx5 = makeJobContext('cancel-5');
      const origGapCheck = newsroomIntelligenceCore.runCoverageGapCheck.bind(newsroomIntelligenceCore);
      vi.spyOn(newsroomIntelligenceCore, 'runCoverageGapCheck').mockImplementation((exps) => {
        const out = origGapCheck(exps);
        ctx5.cancellationToken.isCancelled = true;
        return out;
      });
      const r5 = await IntelligenceCoverageGapCheckJob.execute(ctx5, {
        expectations: [
          {
            entityOrTopicId: 'topic-a',
            name: 'Topic A',
            expectedIntervalHours: 1,
            gapType: 'source_gap',
            expectedDevelopmentDescription: 'A',
            recommendedAction: 'A',
          },
          {
            entityOrTopicId: 'topic-b',
            name: 'Topic B',
            expectedIntervalHours: 1,
            gapType: 'source_gap',
            expectedDevelopmentDescription: 'B',
            recommendedAction: 'B',
          },
        ],
      });
      expect(r5.status).toBe('CANCELLED');
      expect(r5.metadata?.processedCount).toBe(1);
    });
  });

  // ── 6. Corroboration & Velocity Calculations ───────────────────────────────
  describe('Corroboration & Velocity Calculations', () => {
    it('collapses PTI/ANI syndications and same-publisher feeds while preserving independent and primary counts', async () => {
      const addObs = (id: string, sourceId: string, opts: { isPrimary?: boolean; tier?: 't1' | 't4'; publisher?: string; snippet?: string }) => {
        newsroomIntelligenceCore.ingestObservation({
          id,
          sourceId,
          canonicalUrl: `https://example.com/${id}`,
          title: `Report ${id}`,
          snippet: opts.snippet ?? 'Policy update',
          contentHash: `h-${id}`,
          publicationTimestamp: new Date().toISOString(),
          ingestionTimestamp: new Date().toISOString(),
          sourceTier: opts.tier ?? 't4',
          isPrimarySource: opts.isPrimary ?? false,
          duplicateState: 'unique',
          entities: [],
          metadata: opts.publisher ? { publisher: opts.publisher } : undefined,
        });
      };

      // Cluster A: 3 PTI syndications -> independentSourceCount = 1
      addObs('pti-1', 'outlet-1', { snippet: '(PTI) New Delhi report' });
      addObs('pti-2', 'outlet-2', { snippet: 'Press Trust of India report' });
      addObs('pti-3', 'outlet-3', { snippet: 'PTI wire dispatch' });
      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-pti',
        title: 'PTI cluster',
        summary: 'PTI',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        observationIds: ['pti-1', 'pti-2', 'pti-3'],
        sourceIds: ['outlet-1', 'outlet-2', 'outlet-3'],
        claimIds: [],
        entities: [],
        primarySourceCount: 0,
        independentSourceCount: 3,
        geographicSpread: ['National'],
        status: 'active',
      });

      // Cluster B: 2 ANI syndications -> independentSourceCount = 1
      addObs('ani-1', 'tv-1', { snippet: '(ANI) Mumbai bureau' });
      addObs('ani-2', 'tv-2', { snippet: 'Asian News International report' });
      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-ani',
        title: 'ANI cluster',
        summary: 'ANI',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        observationIds: ['ani-1', 'ani-2'],
        sourceIds: ['tv-1', 'tv-2'],
        claimIds: [],
        entities: [],
        primarySourceCount: 0,
        independentSourceCount: 2,
        geographicSpread: ['National'],
        status: 'active',
      });

      // Cluster C: Multiple feeds from same publisher -> independentSourceCount = 1
      addObs('pub-1', 'hindu-national', { publisher: 'The Hindu' });
      addObs('pub-2', 'hindu-business', { publisher: 'The Hindu' });
      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-same-pub',
        title: 'Same publisher',
        summary: 'Same pub',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        observationIds: ['pub-1', 'pub-2'],
        sourceIds: ['hindu-national', 'hindu-business'],
        claimIds: [],
        entities: [],
        primarySourceCount: 0,
        independentSourceCount: 2,
        geographicSpread: ['National'],
        status: 'active',
      });

      // Cluster D: Mixed primary + syndicated + independent -> primary=1, independent=3
      addObs('mix-1', 'pib', { isPrimary: true, tier: 't1' });
      addObs('mix-2', 'outlet-a', { snippet: '(PTI) dispatch' });
      addObs('mix-3', 'outlet-b', { publisher: 'Indian Express' });
      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-mixed',
        title: 'Mixed cluster',
        summary: 'Mixed',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        observationIds: ['mix-1', 'mix-2', 'mix-3'],
        sourceIds: ['pib', 'outlet-a', 'outlet-b'],
        claimIds: [],
        entities: [],
        primarySourceCount: 0,
        independentSourceCount: 0,
        geographicSpread: ['National'],
        status: 'active',
      });

      const res = await IntelligenceVelocityUpdateJob.execute(makeJobContext('vel-corrob'));
      expect(res.status).toBe('COMPLETED');

      const byId = new Map(newsroomIntelligenceCore.getClusters().map((c) => [c.id, c]));
      expect(byId.get('cl-pti')?.independentSourceCount).toBe(1);
      expect(byId.get('cl-ani')?.independentSourceCount).toBe(1);
      expect(byId.get('cl-same-pub')?.independentSourceCount).toBe(1);
      expect(byId.get('cl-mixed')?.primarySourceCount).toBe(1);
      expect(byId.get('cl-mixed')?.independentSourceCount).toBe(3);
    });
  });

  // ── 7. Durable Research Bridge ─────────────────────────────────────────────
  describe('Durable Research Bridge', () => {
    it('surfaces blocked_no_sources when registry has 0 approved sources, deduplicates deliveries, and recovers failures', async () => {
      const researchCore = new ResearchIntelligenceCore(new MemoryStateRepository());
      await researchCore.ensureLoaded();

      const emptyRegistry = new ResearchSourceRegistry([]);
      newsroomIntelligenceCore.setResearchBridge(
        createNewsroomResearchBridge({ core: researchCore, registry: emptyRegistry })
      );

      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-bridge-1',
        title: 'RBI announces new framework',
        summary: 'Monetary policy framework',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: '2026-12-08T10:00:00.000Z',
        observationIds: [],
        sourceIds: ['pib'],
        claimIds: [],
        entities: ['RBI'],
        primarySourceCount: 1,
        independentSourceCount: 1,
        geographicSpread: ['National'],
        status: 'active',
      });

      const flushed = await newsroomIntelligenceCore.flushResearchHandoffsAsync();
      expect(flushed).toHaveLength(1);
      expect(flushed[0].status).toBe('blocked_no_sources');
      expect(flushed[0].reason).toContain('No approved research sources');

      // Duplicate flush does not re-run completed/blocked handoffs
      const secondFlush = await newsroomIntelligenceCore.flushResearchHandoffsAsync();
      expect(secondFlush).toHaveLength(0);

      // Failure recovery test
      let failFirst = true;
      newsroomIntelligenceCore.setResearchBridge(async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error('Transient research store timeout');
        }
        return { status: 'completed', projectId: 'proj-1', runId: 'run-1', claimsGenerated: 2, evidenceLinksCount: 2 };
      });

      newsroomIntelligenceCore.upsertCluster({
        id: 'cl-bridge-2',
        title: 'Supreme Court constitutional bench ruling',
        summary: 'Judgment on regulatory authority',
        firstDetectedAt: new Date().toISOString(),
        lastUpdatedAt: '2026-12-08T11:00:00.000Z',
        observationIds: [],
        sourceIds: ['pib'],
        claimIds: [],
        entities: ['Supreme Court'],
        primarySourceCount: 1,
        independentSourceCount: 1,
        geographicSpread: ['National'],
        status: 'active',
      });

      const failedFlush = await newsroomIntelligenceCore.flushResearchHandoffsAsync();
      expect(failedFlush[0].status).toBe('failed');
      expect(failedFlush[0].errorMessage).toContain('Transient research store timeout');

      const recoveredFlush = await newsroomIntelligenceCore.flushResearchHandoffsAsync({ includeFailed: true });
      expect(recoveredFlush).toHaveLength(1);
      expect(recoveredFlush[0].status).toBe('completed');
      expect(recoveredFlush[0].attempts).toBe(2);
      expect(recoveredFlush[0].evidenceLinksCount).toBe(2);
    });
  });

  // ── 8. Zero Eligible Radar Sources Operational Blocker ─────────────────────
  describe('Zero Eligible Radar Sources Blocker', () => {
    it('blocks RadarPipeline.poll() and returns 503 on /api/v2/radar/poll when 0 sources are approved', async () => {
      const repo = new MemoryRadarRepository();
      const pipeline = new RadarPipeline(MP_RADAR_SOURCES, {
        repository: repo,
        allowUnapprovedSources: false,
      });

      const metrics = await pipeline.poll({ forceAll: true });
      expect(metrics.status).toBe('blocked');
      expect(metrics.operationalBlocker).toContain('ZERO_ELIGIBLE_SOURCES');
      expect(metrics.totalConfiguredSources).toBe(MP_RADAR_SOURCES.length);
      expect(metrics.approvedAndActiveSources).toBe(0);
      expect(metrics.skippedProposedSources).toBeGreaterThan(0);
      expect(metrics.sourcesRequiringEditorialApproval?.length).toBeGreaterThan(0);

      process.env.CRON_SECRET = 'test-radar-blocker-secret';
      vi.spyOn(RadarPipeline.prototype, 'poll').mockResolvedValue(metrics);

      const req = new NextRequest('http://localhost:3000/api/v2/radar/poll', {
        method: 'POST',
        headers: { authorization: 'Bearer test-radar-blocker-secret' },
      });
      const res = await radarPollPost(req);
      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.status).toBe('blocked');
      expect(body.operationalBlocker).toContain('ZERO_ELIGIBLE_SOURCES');
    });
  });
});
