/**
 * ─── Research Intelligence Engine — Core Facade + Persistence ────────────────
 * Governing document: docs/research/RESEARCH_INTELLIGENCE_OPERATING_STANDARD.md
 *
 * Tests the ResearchIntelligenceCore facade contract independently of the
 * pipeline: project lifecycle, overview accounting, deterministic adapters,
 * persistence round-trips (memory + file providers), and idempotent bootstrap.
 */

import { ResearchIntelligenceCore } from '../../services/intelligence/research/core';
import {
  assertSafeOutboundUrl,
  isProhibitedIp,
  pinnedNodeHttpFetch,
  resolveAndPinOutboundHost,
  runResearchPipeline,
  safeOutboundFetch,
} from '../../services/intelligence/research/pipeline';
import * as http from 'node:http';
import { fixtureAdapter } from '../../services/intelligence/research/adapters/fixture';
import {
  MemoryStateRepository,
  ResearchFileStateRepository,
  ResearchSupabaseStateRepository,
  createResearchStateRepository,
} from '../../services/intelligence/research/persistence';
import { ensureResearchRuntime } from '../../lib/intelligence/research-bootstrap';
import type { ResearchPersistedState } from '../../services/intelligence/research/persistence';
import { emptyPersistedState } from '../../services/intelligence/research/persistence/state';
import * as os from 'node:os';
import * as path from 'node:path';

const FIXED_NOW = new Date('2026-08-15T12:00:00.000Z');

describe('Research Intelligence Core — facade', () => {
  beforeEach(async () => {
    ResearchIntelligenceCore.resetInstance();
  });

  it('is a process-wide singleton that survives getInstance calls', async () => {
    const a = ResearchIntelligenceCore.getInstance();
    const b = ResearchIntelligenceCore.getInstance();
    expect(a).toBe(b);
    await a.ensureLoaded();
    expect(a.getProjects()).toEqual([]);
  });

  it('creates and updates projects with lifecycle timestamps', async () => {
    const core = ResearchIntelligenceCore.getInstance();
    await core.ensureLoaded();

    const project = core.createProject({
      title: 'India-US trade tariffs',
      researchQuestion: 'India-US trade tariffs',
      description: 'Acceptance topic',
      priority: 'P1',
      createdBy: 'core-test',
    });

    expect(project.id).toMatch(/^rp_/);
    expect(project.slug).toBe('india-us-trade-tariffs');
    expect(project.status).toBe('DRAFT');
    expect(project.version).toBe(1);

    const bySlug = core.getProjectBySlug('india-us-trade-tariffs');
    expect(bySlug?.id).toBe(project.id);

    core.setProjectStatus(project.id, 'ACTIVE');
    const active = core.getProject(project.id);
    expect(active?.status).toBe('ACTIVE');
    expect(active?.startedAt).toBeTruthy();

    core.setProjectStatus(project.id, 'COMPLETED');
    const completed = core.getProject(project.id);
    expect(completed?.status).toBe('COMPLETED');
    expect(completed?.completedAt).toBeTruthy();
    expect(completed?.version).toBeGreaterThan(1);
  });

  it('exposes an accurate overview for a project with no runs yet', async () => {
    const core = ResearchIntelligenceCore.getInstance();
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India-US trade tariffs',
      researchQuestion: 'India-US trade tariffs',
      description: 'Acceptance topic',
      priority: 'P1',
      createdBy: 'core-test',
    });

    const overview = core.getProjectOverview(project.id);
    expect(overview?.sourceCount).toBe(0);
    expect(overview?.latestRun).toBeNull();
    expect(overview?.openResearchGaps).toBe(0);
    expect(core.getProjectOverview('proj_missing')).toBeNull();
  });

  it('registers adapters and resolves them through getAdapters', async () => {
    const core = ResearchIntelligenceCore.getInstance();
    await core.ensureLoaded();
    core.registerAdapter(fixtureAdapter);
    const ids = core.getAdapters().map((a) => a.id);
    expect(ids).toContain('fixture');
  });
});

describe('Research Intelligence Core — persistence round-trips', () => {
  beforeEach(async () => {
    ResearchIntelligenceCore.resetInstance();
  });

  it('restores full state from a memory repository across instances', async () => {
    const repository = new MemoryStateRepository();
    const core = ResearchIntelligenceCore.getInstance(repository, [fixtureAdapter]);
    await core.ensureLoaded();

    const project = core.createProject({
      title: 'India-US trade tariffs',
      researchQuestion: 'India-US trade tariffs',
      description: 'Acceptance topic',
      priority: 'P1',
      createdBy: 'persistence-test',
    });
    await runResearchPipeline(core, project.id, {
      triggeredBy: 'persistence-test',
      adapters: [fixtureAdapter],
      now: () => FIXED_NOW,
    });

    const claimCount = core.getClaims(project.id).length;
    expect(claimCount).toBeGreaterThan(0);

    // A fresh instance over the same repository must observe the same state.
    ResearchIntelligenceCore.resetInstance();
    const restored = ResearchIntelligenceCore.getInstance(repository, []);
    await restored.ensureLoaded();
    expect(restored.getProjects()).toHaveLength(1);
    const restoredProject = restored.getProject(project.id);
    expect(restoredProject).toBeDefined();
    expect(restored.getClaims(restoredProject!.id)).toHaveLength(claimCount);
    expect(restored.getRuns(restoredProject!.id)).toHaveLength(1);
  });

  it('round-trips a serializable snapshot through the file provider', async () => {
    const dir = await (async () => {
      const d = path.join(os.tmpdir(), `rie-test-${Date.now()}`);
      const fs = await import('node:fs/promises');
      await fs.mkdir(d, { recursive: true });
      return d;
    })();
    const filePath = path.join(dir, 'research-state.json');
    const repository = new ResearchFileStateRepository(filePath);

    const core = ResearchIntelligenceCore.getInstance(repository, []);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India-US trade tariffs',
      researchQuestion: 'India-US trade tariffs',
      description: 'Acceptance topic',
      priority: 'P1',
      createdBy: 'file-test',
    });

    // File saves are async fire-and-forget; flush deterministically here.
    await repository.save(core.snapshot());

    const reloaded = new ResearchFileStateRepository(filePath);
    const persisted = await reloaded.load();
    expect(persisted).not.toBeNull();
    expect(persisted!.version).toBe(1);
    expect(persisted!.projects).toHaveLength(1);
    expect(persisted!.projects[0].id).toBe(project.id);

    const fs = await import('node:fs/promises');
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('coalesces concurrent ensureLoaded calls and retries cleanly after a load failure', async () => {
    let loadAttempts = 0;
    let shouldFail = true;
    const state = emptyPersistedState();
    const flakyRepo = {
      kind: 'memory' as const,
      async load() {
        loadAttempts += 1;
        await new Promise((r) => setTimeout(r, 15));
        if (shouldFail) {
          throw new Error('transient load failure');
        }
        return state;
      },
      async save() {},
    };

    const core = ResearchIntelligenceCore.getInstance(flakyRepo, []);
    await expect(Promise.all([core.ensureLoaded(), core.ensureLoaded()])).rejects.toThrow(
      'transient load failure'
    );
    expect(loadAttempts).toBe(1);

    shouldFail = false;
    await Promise.all([core.ensureLoaded(), core.ensureLoaded()]);
    expect(loadAttempts).toBe(2);

    // Subsequent calls after successful load do not hit repository.load() again
    await core.ensureLoaded();
    expect(loadAttempts).toBe(2);
  });

  it('serializes overlapping flush/persistAsync calls to prevent stale overwrites', async () => {
    const savedSnapshots: ResearchPersistedState[] = [];
    let activeSaves = 0;
    let maxConcurrentSaves = 0;
    const slowRepo = {
      kind: 'memory' as const,
      load: () => null,
      async save(snapshot: ResearchPersistedState) {
        activeSaves += 1;
        maxConcurrentSaves = Math.max(maxConcurrentSaves, activeSaves);
        try {
          // First save is slower than subsequent saves if unserialized
          const delay = savedSnapshots.length === 0 ? 30 : 5;
          await new Promise((r) => setTimeout(r, delay));
          savedSnapshots.push(structuredClone(snapshot));
        } finally {
          activeSaves -= 1;
        }
      },
    };

    const core = ResearchIntelligenceCore.getInstance(slowRepo, []);
    await core.ensureLoaded();

    const p1 = core.createProject({
      title: 'First Project',
      description: 'First',
      createdBy: 'test',
    });
    const firstWrite = core.flush();

    const p2 = core.createProject({
      title: 'Second Project',
      description: 'Second',
      createdBy: 'test',
    });
    const secondWrite = core.flush();

    await Promise.all([firstWrite, secondWrite]);
    expect(maxConcurrentSaves).toBe(1);
    expect(savedSnapshots.length).toBeGreaterThanOrEqual(2);
    expect(savedSnapshots[savedSnapshots.length - 1].projects.map((p) => p.id)).toEqual([
      p1.id,
      p2.id,
    ]);
  });

  it('propagates write errors without poisoning persistQueue so subsequent writes succeed', async () => {
    let shouldFailSave = false;
    const savedProjects: string[][] = [];
    const flakyWriteRepo = {
      kind: 'memory' as const,
      load: () => null,
      async save(snapshot: ResearchPersistedState) {
        if (shouldFailSave) {
          throw new Error('disk write failed');
        }
        savedProjects.push(snapshot.projects.map((p) => p.id));
      },
    };

    const core = ResearchIntelligenceCore.getInstance(flakyWriteRepo, []);
    await core.ensureLoaded();

    const p1 = core.createProject({
      title: 'Before Write Failure',
      description: 'First',
      createdBy: 'test',
    });
    await core.flush();

    shouldFailSave = true;
    await expect(core.flush()).rejects.toThrow('disk write failed');

    shouldFailSave = false;
    const p2 = core.createProject({
      title: 'After Write Failure',
      description: 'Second',
      createdBy: 'test',
    });
    await expect(core.flush()).resolves.toBeUndefined();
    expect(savedProjects.at(-1)).toEqual([p1.id, p2.id]);
  });

  it('rehydrates nested sources, claims, and evidence via ResearchSupabaseStateRepository and merges concurrent OCC writes', async () => {
    const { ResearchSupabaseStateRepository, RESEARCH_SNAPSHOT_ROW_ID } = await import(
      '../../services/intelligence/research/persistence/supabase'
    );

    let remoteRow: { id: string; metric_value: number; metadata: ResearchPersistedState } | null = null;
    let failLoad = false;

    const createMockClient = () => ({
      from: (_table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (failLoad) return { data: null, error: { message: 'mock load error' } };
              return { data: remoteRow ? structuredClone(remoteRow) : null, error: null };
            },
          }),
        }),
        insert: (row: { id: string; metric_value: number; metadata: ResearchPersistedState }) => ({
          select: async () => {
            if (remoteRow) return { data: [], error: null };
            remoteRow = structuredClone(row);
            return { data: [remoteRow], error: null };
          },
        }),
        update: (patch: { metric_value: number; metadata: ResearchPersistedState }) => ({
          eq: (_col1: string, idVal: string) => ({
            eq: (_col2: string, expectedVer: number) => ({
              select: async () => {
                if (!remoteRow || remoteRow.id !== idVal || remoteRow.metric_value !== expectedVer) {
                  return { data: [], error: null };
                }
                remoteRow = { id: idVal, ...structuredClone(patch) };
                return { data: [remoteRow], error: null };
              },
            }),
          }),
        }),
      }),
    });

    const repo1 = new ResearchSupabaseStateRepository();
    (repo1 as unknown as { client: unknown }).client = createMockClient();
    const core1 = ResearchIntelligenceCore.getInstance(repo1, [fixtureAdapter]);
    await core1.ensureLoaded();
    const project = core1.createProject({
      title: 'India-US trade tariffs',
      description: 'Supabase mock test',
      createdBy: 'supa-test',
    });
    await runResearchPipeline(core1, project.id, {
      triggeredBy: 'supa-test',
      adapters: [fixtureAdapter],
      now: () => FIXED_NOW,
    });
    expect(remoteRow?.id).toBe(RESEARCH_SNAPSHOT_ROW_ID);
    expect(remoteRow?.metric_value).toBeGreaterThanOrEqual(1);

    const sourcesBefore = core1.getSources(project.id).length;
    const claimsBefore = core1.getClaims(project.id).length;
    const evidenceBefore = core1.snapshot().evidence.filter((e) => e.projectId === project.id).length;
    expect(sourcesBefore).toBeGreaterThan(0);
    expect(claimsBefore).toBeGreaterThan(0);
    expect(evidenceBefore).toBeGreaterThan(0);

    // Simulate process restart with a fresh ResearchSupabaseStateRepository instance
    ResearchIntelligenceCore.resetInstance();
    const repo2 = new ResearchSupabaseStateRepository();
    (repo2 as unknown as { client: unknown }).client = createMockClient();
    const core2 = ResearchIntelligenceCore.getInstance(repo2, []);
    await core2.ensureLoaded();
    expect(core2.getProject(project.id)).toBeDefined();
    expect(core2.getSources(project.id)).toHaveLength(sourcesBefore);
    expect(core2.getClaims(project.id)).toHaveLength(claimsBefore);
    expect(core2.snapshot().evidence.filter((e) => e.projectId === project.id)).toHaveLength(evidenceBefore);

    // Simulate concurrent remote write advancing metric_value, then verify repo2 merges by id
    const concurrentState = structuredClone(remoteRow!.metadata);
    concurrentState.projects.push({
      ...structuredClone(core2.getProject(project.id)!),
      id: 'rp_concurrent_remote',
      title: 'Concurrent Remote Project',
      slug: 'concurrent-remote-project',
    });
    remoteRow = {
      id: RESEARCH_SNAPSHOT_ROW_ID,
      metric_value: remoteRow!.metric_value + 1,
      metadata: concurrentState,
    };

    const localExtra = core2.createProject({
      title: 'Local Concurrent Project',
      description: 'Merged with remote',
      createdBy: 'supa-test',
    });
    await core2.flush();
    expect(remoteRow.metadata.projects.map((p) => p.id)).toContain('rp_concurrent_remote');
    expect(remoteRow.metadata.projects.map((p) => p.id)).toContain(localExtra.id);

    // Verify load error propagation
    ResearchIntelligenceCore.resetInstance();
    failLoad = true;
    const repo3 = new ResearchSupabaseStateRepository();
    (repo3 as unknown as { client: unknown }).client = createMockClient();
    const core3 = ResearchIntelligenceCore.getInstance(repo3, []);
    await expect(core3.ensureLoaded()).rejects.toThrow('Research state load failed: mock load error');
  });

  it('rejects snapshot versions that do not match the canonical version', async () => {
    const state: ResearchPersistedState = { ...emptyPersistedState(), version: 999 };
    const repository = new MemoryStateRepository(state);
    const core = ResearchIntelligenceCore.getInstance(repository, []);
    await core.ensureLoaded();
    expect(core.getProjects()).toHaveLength(0);
  });
});

describe('ResearchSupabaseStateRepository — concurrency and merge hardening', () => {
  beforeEach(() => {
    ResearchIntelligenceCore.resetInstance();
  });

  function createSupabaseMockHarness(options?: { failUpdatesCount?: number }) {
    let remoteRow: { id: string; metric_value: number; metadata: ResearchPersistedState } | null = null;
    let remainingUpdateConflicts = options?.failUpdatesCount ?? 0;

    const createMockClient = () => ({
      from: (_table: string) => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: remoteRow ? structuredClone(remoteRow) : null,
              error: null,
            }),
          }),
        }),
        insert: (row: { id: string; metric_value: number; metadata: ResearchPersistedState }) => ({
          select: async () => {
            if (remoteRow) return { data: [], error: null };
            remoteRow = structuredClone(row);
            return { data: [structuredClone(remoteRow)], error: null };
          },
        }),
        update: (patch: { metric_value: number; metadata: ResearchPersistedState }) => ({
          eq: (_col1: string, idVal: string) => ({
            eq: (_col2: string, expectedVer: number) => ({
              select: async () => {
                if (remainingUpdateConflicts > 0) {
                  remainingUpdateConflicts -= 1;
                  return { data: [], error: null };
                }
                if (!remoteRow || remoteRow.id !== idVal || remoteRow.metric_value !== expectedVer) {
                  return { data: [], error: null };
                }
                remoteRow = { id: idVal, ...structuredClone(patch) };
                return { data: [structuredClone(remoteRow)], error: null };
              },
            }),
          }),
        }),
      }),
    });

    const makeRepo = async () => {
      const { ResearchSupabaseStateRepository } = await import(
        '../../services/intelligence/research/persistence/supabase'
      );
      const repo = new ResearchSupabaseStateRepository();
      (repo as unknown as { client: unknown }).client = createMockClient();
      return repo;
    };

    return {
      makeRepo,
      getRemoteRow: () => remoteRow,
      setRemoteConflicts: (count: number) => {
        remainingUpdateConflicts = count;
      },
    };
  }

  it('preserves both sources and project relationship IDs when two workers concurrently save to the same project, and survives a second local save', async () => {
    const harness = createSupabaseMockHarness();

    // Seed initial shared project
    const seedRepo = await harness.makeRepo();
    const seedCore = ResearchIntelligenceCore.getInstance(seedRepo, []);
    await seedCore.ensureLoaded();
    const seededProject = seedCore.createProject({
      id: 'rp_shared_156',
      title: 'Shared Project',
      description: 'Concurrency test',
      createdBy: 'seed',
    });
    await seedCore.flush();

    // Worker A loads initial state
    ResearchIntelligenceCore.resetInstance();
    const repoA = await harness.makeRepo();
    const coreA = ResearchIntelligenceCore.getInstance(repoA, []);
    await coreA.ensureLoaded();

    // Worker B loads initial state independently
    ResearchIntelligenceCore.resetInstance();
    const repoB = await harness.makeRepo();
    const coreB = ResearchIntelligenceCore.getInstance(repoB, []);
    await coreB.ensureLoaded();

    // Worker A adds source A and updates project A
    const projA = coreA.getProject(seededProject.id)!;
    coreA.addSource({
      id: 'src_worker_a',
      projectId: projA.id,
      title: 'Source A',
      discoveredAt: '2026-12-08T10:00:00.000Z',
      url: 'https://example.org/a',
      canonicalUrl: 'https://example.org/a',
      sourceType: 'GOVERNMENT',
      sourceClass: 'OFFICIAL',
      adapter: 'fixture',
      relevanceScore: 0.9,
      authorityScore: 0.9,
      freshnessScore: 0.9,
      status: 'VERIFIED',
      syndicatedCopies: [],
    });
    projA.sourceIds.push('src_worker_a');
    projA.runIds.push('run_a');
    projA.updatedAt = '2026-12-08T10:00:01.000Z';

    // Worker B adds source B independently using its stale snapshot
    const projB = coreB.getProject(seededProject.id)!;
    coreB.addSource({
      id: 'src_worker_b',
      projectId: projB.id,
      title: 'Source B',
      discoveredAt: '2026-12-08T10:00:02.000Z',
      url: 'https://example.org/b',
      canonicalUrl: 'https://example.org/b',
      sourceType: 'NEWS',
      sourceClass: 'HIGH_QUALITY_SECONDARY',
      adapter: 'fixture',
      relevanceScore: 0.8,
      authorityScore: 0.7,
      freshnessScore: 0.9,
      status: 'VERIFIED',
      syndicatedCopies: [],
    });
    projB.sourceIds.push('src_worker_b');
    projB.runIds.push('run_b');
    projB.updatedAt = '2026-12-08T10:00:03.000Z';

    // Worker A saves first, then Worker B saves with its stale snapshot
    await coreA.flush();
    await coreB.flush();

    // Subsequent second save by Worker B (reproduces 991a633e path where remoteVersion === lastLoadedVersion)
    projB.updatedAt = '2026-12-08T10:00:04.000Z';
    await coreB.flush();

    // Reload through a third fresh repository instance (no cache)
    ResearchIntelligenceCore.resetInstance();
    const repoC = await harness.makeRepo();
    const coreC = ResearchIntelligenceCore.getInstance(repoC, []);
    await coreC.ensureLoaded();

    const reloadedProj = coreC.getProject(seededProject.id)!;
    expect(coreC.getSources(seededProject.id).map((s) => s.id)).toEqual(
      expect.arrayContaining(['src_worker_a', 'src_worker_b']),
    );
    expect(reloadedProj.sourceIds).toEqual(expect.arrayContaining(['src_worker_a', 'src_worker_b']));
    expect(reloadedProj.runIds).toEqual(expect.arrayContaining(['run_a', 'run_b']));
  });

  it('merges concurrent updates to the same ResearchClaim, ResearchSource, and CorroborationCluster without losing evidence or membership', async () => {
    const harness = createSupabaseMockHarness();

    const seedState: ResearchPersistedState = {
      ...emptyPersistedState(),
      sources: [
        {
          id: 'src_shared',
          projectId: 'rp_1',
          title: 'Shared Source',
          discoveredAt: '2026-12-08T10:00:00.000Z',
          url: 'https://commerce.gov.in/release',
          canonicalUrl: 'https://commerce.gov.in/release',
          sourceType: 'GOVERNMENT',
          sourceClass: 'OFFICIAL',
          adapter: 'fixture',
          relevanceScore: 0.8,
          authorityScore: 0.9,
          freshnessScore: 0.9,
          status: 'DISCOVERED',
          syndicatedCopies: [],
        },
      ],
      claims: [
        {
          id: 'clm_shared',
          projectId: 'rp_1',
          claimText: 'Tariffs reduced by 10%.',
          normalizedClaim: 'tariffs reduced by 10%',
          documentId: 'doc_1',
          sourceId: 'src_shared',
          evidenceSpan: 'Tariffs reduced by 10%.',
          claimType: 'FACT',
          entityMentions: ['India'],
          extractionConfidence: 0.85,
          attribution: { isAttributed: true, attributionSource: 'Ministry', statement: 'Tariffs reduced by 10%.' },
          verificationState: 'UNVERIFIED',
          contradictionIds: [],
          firstSeenAt: '2026-12-08T10:00:00.000Z',
        },
      ],
      clusters: [
        {
          id: 'clu_tariffs_reduced',
          projectId: 'rp_1',
          claimIds: ['clm_shared'],
          proposition: 'tariffs reduced by 10%',
          status: 'UNVERIFIED',
          sourceCount: 1,
          independentSourceCount: 1,
          primarySourceCount: 1,
          hasPrimarySource: true,
          firstSeenAt: '2026-12-08T10:00:00.000Z',
        },
      ],
    };

    const seedRepo = await harness.makeRepo();
    await seedRepo.save(seedState);

    // Worker A verifies source, corroborates claim, adds contradiction c_a and cluster claim clm_a
    const stateA = structuredClone(seedState);
    stateA.sources[0].status = 'VERIFIED';
    stateA.sources[0].contentHash = 'sha256_abc';
    stateA.sources[0].syndicatedCopies.push('src_copy_a');
    stateA.claims[0].verificationState = 'PRIMARY_SOURCE_CONFIRMED';
    stateA.claims[0].lastVerifiedAt = '2026-12-08T10:05:00.000Z';
    stateA.claims[0].contradictionIds.push('ctr_a');
    stateA.claims[0].entityMentions.push('US');
    stateA.clusters[0].claimIds.push('clm_a');
    stateA.clusters[0].sourceCount = 2;
    stateA.clusters[0].independentSourceCount = 2;
    stateA.clusters[0].status = 'PRIMARY_SOURCE_CONFIRMED';

    // Worker B has stale source status DISCOVERED, adds copy_b, contradiction ctr_b, cluster claim clm_b
    const stateB = structuredClone(seedState);
    stateB.sources[0].syndicatedCopies.push('src_copy_b');
    stateB.claims[0].contradictionIds.push('ctr_b');
    stateB.claims[0].lastVerifiedAt = '2026-12-08T10:01:00.000Z';
    stateB.clusters[0].claimIds.push('clm_b');
    stateB.clusters[0].sourceCount = 2;

    const repoA = await harness.makeRepo();
    const repoB = await harness.makeRepo();
    await repoA.load();
    await repoB.load();
    await repoA.save(stateA);
    await repoB.save(stateB);

    // Verify through a fresh repository instance
    const repoVerify = await harness.makeRepo();
    const loaded = await repoVerify.load();
    expect(loaded).not.toBeNull();
    expect(loaded!.sources[0].status).toBe('VERIFIED');
    expect(loaded!.sources[0].contentHash).toBe('sha256_abc');
    expect(loaded!.sources[0].syndicatedCopies).toEqual(expect.arrayContaining(['src_copy_a', 'src_copy_b']));
    expect(loaded!.claims[0].verificationState).toBe('PRIMARY_SOURCE_CONFIRMED');
    expect(loaded!.claims[0].contradictionIds).toEqual(expect.arrayContaining(['ctr_a', 'ctr_b']));
    expect(loaded!.claims[0].entityMentions).toEqual(expect.arrayContaining(['India', 'US']));
    expect(loaded!.clusters[0].claimIds).toEqual(expect.arrayContaining(['clm_shared', 'clm_a', 'clm_b']));
    expect(loaded!.clusters[0].sourceCount).toBe(3);
    expect(loaded!.clusters[0].independentSourceCount).toBe(2);
    expect(loaded!.clusters[0].status).toBe('PRIMARY_SOURCE_CONFIRMED');
  });

  it('retries on CAS conflict, and does not poison cachedState when retries are exhausted', async () => {
    const harness = createSupabaseMockHarness();
    const repo = await harness.makeRepo();

    const initialState: ResearchPersistedState = {
      ...emptyPersistedState(),
      projects: [
        {
          id: 'rp_cas_1',
          title: 'Initial',
          slug: 'initial',
          description: 'Initial',
          status: 'DRAFT',
          priority: 'P2',
          createdBy: 'test',
          createdAt: '2026-12-08T10:00:00.000Z',
          updatedAt: '2026-12-08T10:00:00.000Z',
          monitoringEnabled: false,
          monitoringFrequency: 'DAILY',
          scope: { geographicScope: [], languages: ['en'] },
          sourcePolicy: { allowSocial: true, sourceClasses: ['OFFICIAL'] },
          topics: null,
          queries: [],
          sourceIds: [],
          documentIds: [],
          claimIds: [],
          evidenceIds: [],
          entityIds: [],
          contradictionIds: [],
          gapIds: [],
          timelineEventIds: [],
          questionIds: [],
          socialSignalIds: [],
          clusterIds: [],
          runIds: [],
          version: 1,
        },
      ],
    };
    await repo.save(initialState);

    // 1 CAS conflict followed by retry success
    harness.setRemoteConflicts(1);
    const updatedState = structuredClone(initialState);
    updatedState.projects[0].title = 'After Retry';
    updatedState.projects[0].updatedAt = '2026-12-08T10:01:00.000Z';
    await expect(repo.save(updatedState)).resolves.toBeUndefined();
    expect(harness.getRemoteRow()?.metadata.projects[0].title).toBe('After Retry');

    // Exhaust all 3 retries: must throw and NOT poison cachedState
    harness.setRemoteConflicts(5);
    const failedState = structuredClone(updatedState);
    failedState.projects[0].title = 'Unsaved Poison';
    failedState.projects[0].updatedAt = '2026-12-08T10:02:00.000Z';
    await expect(repo.save(failedState)).rejects.toThrow('Database write concurrency limit exceeded');

    const cachedAfterFailure = await repo.load();
    expect(cachedAfterFailure?.projects[0].title).toBe('After Retry');

    // Subsequent recovery save succeeds and persists cleanly for a fresh reader
    harness.setRemoteConflicts(0);
    const recoveredState = structuredClone(updatedState);
    recoveredState.projects[0].title = 'Recovered';
    recoveredState.projects[0].updatedAt = '2026-12-08T10:03:00.000Z';
    await expect(repo.save(recoveredState)).resolves.toBeUndefined();

    const freshRepo = await harness.makeRepo();
    const freshLoaded = await freshRepo.load();
    expect(freshLoaded?.projects[0].title).toBe('Recovered');
  });
});

describe('Research Pipeline — source retry and corroboration cluster updates', () => {
  beforeEach(() => {
    ResearchIntelligenceCore.resetInstance();
  });

  it('retries previously ACCESS_UNAVAILABLE sources on a subsequent run without duplicating source records', async () => {
    let shouldFailFetch = true;
    const transientAdapter = {
      id: 'transient-test',
      name: 'Transient Test Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => ({
        items: [
          {
            title: 'India-US Tariff Circular',
            publisher: 'Ministry of Commerce',
            publishedAt: '2026-12-01T00:00:00.000Z',
            url: 'https://commerce.gov.in/tariff-circular-2026',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'Ministry of Commerce announced a 15% tariff quota exemption on specialty steel in 2026.',
            adapter: 'transient-test',
            relevanceScore: 0.95,
          },
        ],
        errors: [],
      }),
      fetch: async (url: string) => {
        if (shouldFailFetch) {
          throw new Error('503 Service Unavailable');
        }
        return {
          url,
          format: 'HTML' as const,
          title: 'India-US Tariff Circular',
          publishedAt: '2026-12-01T00:00:00.000Z',
          text: 'Ministry of Commerce announced a 15% tariff quota exemption on specialty steel in 2026. The Ministry of Commerce notification applies to bilateral trade.',
        };
      },
    };

    const repository = new MemoryStateRepository();
    const core = ResearchIntelligenceCore.getInstance(repository, [transientAdapter as never]);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India-US trade tariffs',
      description: 'Transient source retry test',
      createdBy: 'retry-test',
    });

    const run1 = await runResearchPipeline(core, project.id, {
      triggeredBy: 'retry-test',
      adapters: [transientAdapter as never],
      now: () => FIXED_NOW,
    });
    expect(run1.status).toBe('PARTIAL');
    expect(core.getSources(project.id)).toHaveLength(1);
    const failedSource = core.getSources(project.id)[0];
    expect(failedSource.status).toBe('ACCESS_UNAVAILABLE');
    expect(failedSource.failureReason).toContain('503 Service Unavailable');
    expect(core.getDocuments(project.id)).toHaveLength(0);

    // Run 2: transient failure resolves
    shouldFailFetch = false;
    const run2 = await runResearchPipeline(core, project.id, {
      triggeredBy: 'retry-test',
      adapters: [transientAdapter as never],
      now: () => new Date('2026-08-15T13:00:00.000Z'),
    });
    expect(run2.status).toBe('COMPLETED');
    expect(core.getSources(project.id)).toHaveLength(1);
    const retriedSource = core.getSources(project.id)[0];
    expect(retriedSource.id).toBe(failedSource.id);
    expect(retriedSource.status).toBe('VERIFIED');
    expect(retriedSource.failureReason).toBeUndefined();
    expect(core.getDocuments(project.id)).toHaveLength(1);
    expect(core.getClaims(project.id).length).toBeGreaterThan(0);
  });

  it('updates existing CorroborationCluster membership and status when a new source corroborates a claim in a later run', async () => {
    let phase = 1;
    const phasedAdapter = {
      id: 'phased-cluster',
      name: 'Phased Cluster Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => {
        if (phase === 1) {
          return {
            items: [
              {
                title: 'Business Daily Steel Report',
                publisher: 'Business Daily',
                publishedAt: '2026-12-01T00:00:00.000Z',
                url: 'https://businessdaily.example.com/steel-tariff',
                sourceType: 'NEWS' as const,
                sourceClass: 'HIGH_QUALITY_SECONDARY' as const,
                snippet: 'India-US steel tariff quota exemption covers 15% of specialty steel imports in 2026.',
                adapter: 'phased-cluster',
                relevanceScore: 0.9,
              },
            ],
            errors: [],
          };
        }
        return {
          items: [
            {
              title: 'Ministry of Commerce Gazette',
              publisher: 'Ministry of Commerce',
              publishedAt: '2026-12-02T00:00:00.000Z',
              url: 'https://commerce.gov.in/steel-tariff-gazette',
              sourceType: 'GOVERNMENT' as const,
              sourceClass: 'OFFICIAL' as const,
              snippet: 'India-US steel tariff quota exemption covers 15% of specialty steel imports in 2026.',
              adapter: 'phased-cluster',
              relevanceScore: 0.95,
            },
          ],
          errors: [],
        };
      },
      fetch: async (url: string) => ({
        url,
        format: 'HTML' as const,
        title: url.includes('commerce.gov.in') ? 'Ministry of Commerce Gazette' : 'Business Daily Steel Report',
        publishedAt: '2026-12-01T00:00:00.000Z',
        text: url.includes('commerce.gov.in')
          ? 'India-US steel tariff quota exemption covers 15% of specialty steel imports in 2026. Official gazette issued by Ministry of Commerce.'
          : 'India-US steel tariff quota exemption covers 15% of specialty steel imports in 2026.',
      }),
    };

    const repository = new MemoryStateRepository();
    const core = ResearchIntelligenceCore.getInstance(repository, [phasedAdapter as never]);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India-US steel tariff',
      description: 'Cluster update across runs',
      createdBy: 'cluster-test',
    });

    await runResearchPipeline(core, project.id, {
      triggeredBy: 'cluster-test',
      adapters: [phasedAdapter as never],
      now: () => FIXED_NOW,
    });

    const clustersAfterRun1 = core.getClusters(project.id);
    expect(clustersAfterRun1.length).toBeGreaterThan(0);
    const initialCluster = clustersAfterRun1[0];
    expect(initialCluster.sourceCount).toBe(1);
    expect(initialCluster.hasPrimarySource).toBe(false);
    expect(initialCluster.status).toBe('PARTIALLY_CORROBORATED');

    // Run 2 introduces an independent OFFICIAL source making the exact same claim
    phase = 2;
    await runResearchPipeline(core, project.id, {
      triggeredBy: 'cluster-test',
      adapters: [phasedAdapter as never],
      now: () => new Date('2026-08-15T14:00:00.000Z'),
    });

    const clustersAfterRun2 = core.getClusters(project.id);
    expect(clustersAfterRun2.filter((c) => c.id === initialCluster.id)).toHaveLength(1);
    const updatedCluster = core.getCluster(initialCluster.id)!;
    expect(updatedCluster.claimIds).toHaveLength(2);
    expect(updatedCluster.sourceCount).toBe(2);
    expect(updatedCluster.independentSourceCount).toBe(2);
    expect(updatedCluster.primarySourceCount).toBe(1);
    expect(updatedCluster.hasPrimarySource).toBe(true);
    expect(updatedCluster.status).toBe('PRIMARY_SOURCE_CONFIRMED');
  });
});

describe('Research Intelligence Runtime — bootstrap', () => {
  beforeEach(async () => {
    ResearchIntelligenceCore.resetInstance();
  });

  it('provisions adapters idempotently and restores state', async () => {
    const result = await ensureResearchRuntime();
    expect(result.stateRestored).toBe(true);
    expect(result.adaptersProvisioned).toBeGreaterThanOrEqual(2);

    const second = await ensureResearchRuntime();
    expect(second.adaptersProvisioned).toBe(result.adaptersProvisioned);
  });
});

describe('Wave 3 (F-04): Warm-worker consistency, merge sync, and fail-closed persistence', () => {
  function createSharedMockSupabaseHarness() {
    let remoteRow: { id: string; metric_name: string; metric_value: number; metadata: ResearchPersistedState } | null = null;
    let failNextLoad = false;
    let failNextSave = false;

    const createClient = () => ({
      from: () => ({
        select: () => ({
          eq: (_col: string, idVal: string) => ({
            maybeSingle: async () => {
              if (failNextLoad) {
                failNextLoad = false;
                return { data: null, error: { message: 'simulated load failure' } };
              }
              if (remoteRow && remoteRow.id === idVal) {
                return { data: structuredClone(remoteRow), error: null };
              }
              return { data: null, error: null };
            },
          }),
        }),
        insert: (row: { id: string; metric_name: string; metric_value: number; metadata: ResearchPersistedState }) => ({
          select: async () => {
            if (failNextSave) {
              failNextSave = false;
              return { data: null, error: { message: 'simulated insert failure' } };
            }
            if (remoteRow) return { data: [], error: null };
            remoteRow = structuredClone(row);
            return { data: [structuredClone(remoteRow)], error: null };
          },
        }),
        update: (patch: { metric_value: number; metadata: ResearchPersistedState }) => ({
          eq: (_col1: string, idVal: string) => ({
            eq: (_col2: string, expectedVer: number) => ({
              select: async () => {
                if (failNextSave) {
                  failNextSave = false;
                  return { data: null, error: { message: 'simulated update failure' } };
                }
                if (!remoteRow || remoteRow.id !== idVal || remoteRow.metric_value !== expectedVer) {
                  return { data: [], error: null };
                }
                remoteRow = { ...remoteRow, ...structuredClone(patch) };
                return { data: [structuredClone(remoteRow)], error: null };
              },
            }),
          }),
        }),
      }),
    });

    return {
      createRepo: () => {
        const repo = new ResearchSupabaseStateRepository();
        (repo as unknown as { client: unknown }).client = createClient();
        return repo;
      },
      setFailNextLoad: (v: boolean) => { failNextLoad = v; },
      setFailNextSave: (v: boolean) => { failNextSave = v; },
      getRemoteVersion: () => remoteRow?.metric_value ?? 0,
    };
  }

  it('synchronizes warm workers on refresh, merges concurrent project additions into core.state, and verifies via a third fresh instance', async () => {
    const harness = createSharedMockSupabaseHarness();

    // Seed initial project from Worker A
    ResearchIntelligenceCore.resetInstance();
    const coreA = ResearchIntelligenceCore.getInstance(harness.createRepo(), []);
    await coreA.ensureLoaded();
    const project = coreA.createProject({
      id: 'rp_wave3_shared',
      title: 'Shared Warm Worker Project',
      description: 'Initial seed',
      createdBy: 'worker-a',
    });
    await coreA.flush();

    // Warm Worker B loads initial state
    ResearchIntelligenceCore.resetInstance();
    const coreB = ResearchIntelligenceCore.getInstance(harness.createRepo(), []);
    await coreB.ensureLoaded();
    expect(coreB.getProject(project.id)?.title).toBe('Shared Warm Worker Project');

    // Worker A adds source A and saves
    coreA.addSource({
      id: 'src_worker_a',
      projectId: project.id,
      url: 'https://pib.gov.in/a',
      canonicalUrl: 'https://pib.gov.in/a',
      domain: 'pib.gov.in',
      title: 'Source A',
      publisher: 'PIB',
      sourceType: 'GOVERNMENT',
      sourceClass: 'OFFICIAL',
      authorityScore: 95,
      status: 'VERIFIED',
      discoveredAt: '2026-12-08T10:00:00.000Z',
    });
    coreA.getProject(project.id)!.sourceIds.push('src_worker_a');
    coreA.persist();
    await coreA.flush();

    // Warm Worker B refreshes via ensureLoaded({ refresh: true }) and observes A's source
    await coreB.ensureLoaded({ refresh: true });
    expect(coreB.getSources(project.id).map((s) => s.id)).toContain('src_worker_a');

    // Worker A adds source A2; concurrently Worker B (without refreshing first) adds source B and flushes
    coreA.addSource({
      id: 'src_worker_a2',
      projectId: project.id,
      url: 'https://pib.gov.in/a2',
      canonicalUrl: 'https://pib.gov.in/a2',
      domain: 'pib.gov.in',
      title: 'Source A2',
      publisher: 'PIB',
      sourceType: 'GOVERNMENT',
      sourceClass: 'OFFICIAL',
      authorityScore: 95,
      status: 'VERIFIED',
      discoveredAt: '2026-12-08T10:01:00.000Z',
    });
    coreA.getProject(project.id)!.sourceIds.push('src_worker_a2');
    coreA.persist();
    await coreA.flush();

    coreB.addSource({
      id: 'src_worker_b',
      projectId: project.id,
      url: 'https://rbi.org.in/b',
      canonicalUrl: 'https://rbi.org.in/b',
      domain: 'rbi.org.in',
      title: 'Source B',
      publisher: 'RBI',
      sourceType: 'REGULATORS',
      sourceClass: 'REGULATORY',
      authorityScore: 96,
      status: 'VERIFIED',
      discoveredAt: '2026-12-08T10:02:00.000Z',
    });
    coreB.getProject(project.id)!.sourceIds.push('src_worker_b');
    coreB.persist();
    await coreB.flush();

    // F-04B: Worker B's local core.state now contains remotely-merged src_worker_a2
    expect(coreB.getSources(project.id).map((s) => s.id).sort()).toEqual([
      'src_worker_a',
      'src_worker_a2',
      'src_worker_b',
    ]);

    // Subsequent save from Worker B preserves all three sources
    coreB.addSource({
      id: 'src_worker_b2',
      projectId: project.id,
      url: 'https://rbi.org.in/b2',
      canonicalUrl: 'https://rbi.org.in/b2',
      domain: 'rbi.org.in',
      title: 'Source B2',
      publisher: 'RBI',
      sourceType: 'REGULATORS',
      sourceClass: 'REGULATORY',
      authorityScore: 96,
      status: 'VERIFIED',
      discoveredAt: '2026-12-08T10:03:00.000Z',
    });
    coreB.getProject(project.id)!.sourceIds.push('src_worker_b2');
    coreB.persist();
    await coreB.flush();

    // Verify final persisted state through a third, fresh repository instance
    ResearchIntelligenceCore.resetInstance();
    const coreC = ResearchIntelligenceCore.getInstance(harness.createRepo(), []);
    await coreC.ensureLoaded();
    expect(coreC.getSources(project.id).map((s) => s.id).sort()).toEqual([
      'src_worker_a',
      'src_worker_a2',
      'src_worker_b',
      'src_worker_b2',
    ]);
  });

  it('preserves unsaved local changes across failed save, failed refresh, and subsequent recovery', async () => {
    const harness = createSharedMockSupabaseHarness();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(harness.createRepo(), []);
    await core.ensureLoaded();

    const project = core.createProject({
      id: 'rp_wave3_fail_recover',
      title: 'Failure Recovery Project',
      description: 'Test dirty preservation',
      createdBy: 'worker-fail',
    });
    await core.flush();
    expect(core.hasUnsavedChanges()).toBe(false);

    // Mutate locally and fail save -> dirty must remain true
    core.addSource({
      id: 'src_unsaved_1',
      projectId: project.id,
      url: 'https://cag.gov.in/report',
      canonicalUrl: 'https://cag.gov.in/report',
      domain: 'cag.gov.in',
      title: 'CAG Report',
      publisher: 'CAG',
      sourceType: 'GOVERNMENT',
      sourceClass: 'OFFICIAL',
      authorityScore: 98,
      status: 'VERIFIED',
      discoveredAt: '2026-12-08T11:00:00.000Z',
    });
    core.getProject(project.id)!.sourceIds.push('src_unsaved_1');
    // Trigger failed save via flush() (or persist() + flush() with persistent failure)
    harness.setFailNextSave(true);
    await expect(core.flush()).rejects.toThrow(/Research state write failed/);
    expect(core.hasUnsavedChanges()).toBe(true);

    // Failed refresh must preserve unsaved local changes
    harness.setFailNextLoad(true);
    await expect(core.refresh()).rejects.toThrow(/Research state load failed/);
    expect(core.hasUnsavedChanges()).toBe(true);
    expect(core.getSources(project.id).map((s) => s.id)).toContain('src_unsaved_1');

    // Recovery flush succeeds and clears dirty flag
    await core.flush();
    expect(core.hasUnsavedChanges()).toBe(false);

    ResearchIntelligenceCore.resetInstance();
    const freshCore = ResearchIntelligenceCore.getInstance(harness.createRepo(), []);
    await freshCore.ensureLoaded();
    expect(freshCore.getSources(project.id).map((s) => s.id)).toContain('src_unsaved_1');
  });

  it('fails closed when Supabase credentials are missing while keeping explicit memory mode working', async () => {
    const prevUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    try {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      const unconfigured = new ResearchSupabaseStateRepository();
      await expect(unconfigured.load()).rejects.toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
      await expect(unconfigured.save({
        version: 1,
        savedAt: new Date().toISOString(),
        projects: [],
        queries: [],
        sources: [],
        documents: [],
        claims: [],
        evidence: [],
        events: [],
        questions: [],
        contradictions: [],
        gaps: [],
        socialSignals: [],
        clusters: [],
        runs: [],
        changeEvents: [],
        storyBriefs: [],
      })).rejects.toThrow(/NEXT_PUBLIC_SUPABASE_URL/);

      // Explicit development/test memory mode continues to work
      const memRepo = createResearchStateRepository({ provider: 'memory' });
      expect(memRepo.kind).toBe('memory');
      ResearchIntelligenceCore.resetInstance();
      const memCore = ResearchIntelligenceCore.getInstance(memRepo, []);
      await memCore.ensureLoaded();
      const p = memCore.createProject({ title: 'Dev Memory Project', description: 'Local', createdBy: 'dev' });
      await memCore.flush();
      expect(memCore.getProject(p.id)?.title).toBe('Dev Memory Project');
    } finally {
      if (prevUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    }
  });
});

describe('Wave 5 (F-07): Empty/failed document validation, retry & content-hash deduplication', () => {
  const validArticleText =
    'India Semiconductor Mission approved Rs 76000 crore fiscal outlay for silicon fabrication units in December 2026.';

  function makeStateFile(): string {
    return path.join(os.tmpdir(), `tbos-wave5-f07-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  }

  it('keeps empty, whitespace-only, and rejected/timed-out sources unverified with zero persisted documents, claims, or evidence', async () => {
    const stateFile = makeStateFile();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(stateFile), []);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India Semiconductor Mission',
      description: 'F-07 empty & error test',
      createdBy: 'wave5-test',
    });

    const adapter = {
      id: 'f07-adapter',
      name: 'F-07 Test Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => ({
        items: [
          {
            url: 'https://pib.gov.in/empty-doc',
            title: 'India Semiconductor Mission Empty Doc',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission release.',
            relevanceScore: 0.95,
            adapter: 'f07-adapter',
          },
          {
            url: 'https://pib.gov.in/whitespace-doc',
            title: 'India Semiconductor Mission Whitespace Doc',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission whitespace.',
            relevanceScore: 0.94,
            adapter: 'f07-adapter',
          },
          {
            url: 'https://pib.gov.in/timeout-doc',
            title: 'India Semiconductor Mission Timeout Doc',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission timeout.',
            relevanceScore: 0.93,
            adapter: 'f07-adapter',
          },
        ],
        errors: [],
      }),
      fetch: async (url: string) => {
        if (url.endsWith('/empty-doc')) return { url, text: '', format: 'HTML' as const, title: 'Empty' };
        if (url.endsWith('/whitespace-doc')) return { url, text: '   \n\t  \r\n ', format: 'HTML' as const, title: 'Whitespace' };
        throw new Error('AbortError: fetch timed out');
      },
    };

    // Run 1 & Run 2 (retry): two different sources returning empty/whitespace bodies must NEVER promote via sha256('')
    await runResearchPipeline(core, project.id, {
      triggeredBy: 'wave5-test',
      adapters: [adapter as never],
      now: () => FIXED_NOW,
    });
    await runResearchPipeline(core, project.id, {
      triggeredBy: 'wave5-test',
      adapters: [adapter as never],
      now: () => new Date('2026-08-15T13:00:00.000Z'),
    });

    // Reload from disk via a fresh core instance to verify persisted state
    ResearchIntelligenceCore.resetInstance();
    const reloaded = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(stateFile), []);
    await reloaded.ensureLoaded();

    const sources = reloaded.getSources(project.id);
    expect(sources).toHaveLength(3);
    expect(sources.find((s) => s.url.endsWith('/empty-doc'))?.status).toBe('FAILED');
    expect(sources.find((s) => s.url.endsWith('/whitespace-doc'))?.status).toBe('FAILED');
    expect(sources.find((s) => s.url.endsWith('/timeout-doc'))?.status).toBe('ACCESS_UNAVAILABLE');
    expect(sources.every((s) => s.contentHash === undefined)).toBe(true);
    expect(reloaded.getDocuments(project.id)).toHaveLength(0);
    expect(reloaded.getClaims(project.id)).toHaveLength(0);
    expect(reloaded.snapshot().evidence.filter((e) => e.projectId === project.id)).toHaveLength(0);
  });

  it('recovers a failed empty source on retry while preserving source identity, and handles legitimate non-empty content-hash deduplication', async () => {
    const stateFile = makeStateFile();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(stateFile), []);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India Semiconductor Mission',
      description: 'F-07 retry & dedup test',
      createdBy: 'wave5-test',
    });

    let emptyPhase = true;
    const adapter = {
      id: 'f07-retry-adapter',
      name: 'F-07 Retry Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => ({
        items: [
          {
            url: 'https://pib.gov.in/ism-release',
            title: 'India Semiconductor Mission Cabinet Approval',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission outlay Rs 76000 crore.',
            relevanceScore: 0.96,
            adapter: 'f07-retry-adapter',
          },
          ...(emptyPhase
            ? []
            : [
                {
                  url: 'https://meity.gov.in/ism-mirror',
                  title: 'India Semiconductor Mission Mirror',
                  publisher: 'MeitY',
                  sourceType: 'GOVERNMENT' as const,
                  sourceClass: 'OFFICIAL' as const,
                  snippet: 'India Semiconductor Mission mirror.',
                  relevanceScore: 0.95,
                  adapter: 'f07-retry-adapter',
                },
              ]),
        ],
        errors: [],
      }),
      fetch: async (url: string) => {
        if (emptyPhase) return { url, text: '   ', format: 'HTML' as const, title: 'Empty' };
        return { url, text: validArticleText, format: 'HTML' as const, title: 'ISM Release' };
      },
    };

    // Run 1: empty fetch -> FAILED, 0 documents
    await runResearchPipeline(core, project.id, {
      triggeredBy: 'wave5-test',
      adapters: [adapter as never],
      now: () => FIXED_NOW,
    });
    const firstSource = core.getSources(project.id)[0];
    expect(firstSource.status).toBe('FAILED');
    const originalSourceId = firstSource.id;

    // Run 2: retry succeeds with valid non-empty content + second URL returns identical content (legitimate contentDup)
    emptyPhase = false;
    const run2 = await runResearchPipeline(core, project.id, {
      triggeredBy: 'wave5-test',
      adapters: [adapter as never],
      now: () => new Date('2026-08-15T14:00:00.000Z'),
    });
    expect(run2.stages.find((s) => s.name === 'document-fetch')?.counts.contentDup).toBe(1);

    // Verify persisted state in a fresh core instance
    ResearchIntelligenceCore.resetInstance();
    const reloaded = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(stateFile), []);
    await reloaded.ensureLoaded();

    const sources = reloaded.getSources(project.id);
    expect(sources).toHaveLength(2);
    const retried = sources.find((s) => s.url === 'https://pib.gov.in/ism-release')!;
    const dupSource = sources.find((s) => s.url === 'https://meity.gov.in/ism-mirror')!;
    expect(retried.id).toBe(originalSourceId); // Source identity preserved across retry
    expect(retried.status).toBe('VERIFIED');
    expect(retried.authorityScore).toBeGreaterThan(0);
    expect(dupSource.status).toBe('VERIFIED');
    expect(dupSource.authorityScore).toBeGreaterThan(0);
    expect(dupSource.contentHash).toBe(retried.contentHash);

    const docs = reloaded.getDocuments(project.id);
    expect(docs).toHaveLength(1);
    expect(docs[0].parseStatus).toBe('PARSED');
    expect(reloaded.getClaims(project.id).length).toBeGreaterThan(0);
  });

  it('ignores pre-existing EMPTY documents during content-hash dedup and claim extraction', async () => {
    const stateFile = makeStateFile();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(stateFile), []);
    await core.ensureLoaded();
    const project = core.createProject({
      title: 'India Semiconductor Mission',
      description: 'F-07 legacy EMPTY doc guard',
      createdBy: 'wave5-test',
    });

    // Seed a legacy EMPTY document with sha256('')
    const emptySha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    core.addDocument({
      id: 'doc_legacy_empty',
      projectId: project.id,
      sourceId: 'src_legacy',
      title: 'Legacy Empty',
      url: 'https://pib.gov.in/legacy-empty',
      canonicalUrl: 'https://pib.gov.in/legacy-empty',
      format: 'HTML',
      contentHash: emptySha,
      rawText: '',
      normalizedText: '',
      language: 'en',
      retrievedAt: FIXED_NOW.toISOString(),
      wordCount: 0,
      parseStatus: 'EMPTY',
      metadata: {},
      provenance: {
        sourceUrl: 'https://pib.gov.in/legacy-empty',
        canonicalUrl: 'https://pib.gov.in/legacy-empty',
        retrievedAt: FIXED_NOW.toISOString(),
        contentHash: emptySha,
        method: 'FETCH',
      },
    });
    core.getProject(project.id)!.documentIds.push('doc_legacy_empty');
    await core.flush();

    const adapter = {
      id: 'f07-legacy-adapter',
      name: 'F-07 Legacy Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => ({
        items: [
          {
            url: 'https://pib.gov.in/new-empty',
            title: 'India Semiconductor Mission New Empty',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission release.',
            relevanceScore: 0.9,
            adapter: 'f07-legacy-adapter',
          },
        ],
        errors: [],
      }),
      fetch: async (url: string) => ({ url, text: '', format: 'HTML' as const, title: 'Empty' }),
    };

    await runResearchPipeline(core, project.id, {
      triggeredBy: 'wave5-test',
      adapters: [adapter as never],
      now: () => FIXED_NOW,
    });

    const newSrc = core.getSources(project.id).find((s) => s.url === 'https://pib.gov.in/new-empty')!;
    expect(newSrc.status).toBe('FAILED');
    expect(core.getClaims(project.id)).toHaveLength(0);
  });
});

describe('Wave 6 — F-11 Outbound SSRF Redirect & Response Size Cap', () => {
  beforeEach(() => {
    ResearchIntelligenceCore.resetInstance();
  });

  it('rejects expanded and compressed IPv6 loopback and unspecified literals', () => {
    expect(() => assertSafeOutboundUrl('http://[::]/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://[0:0:0:0:0:0:0:1]/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://[0:0:0:0:0:0:0:0]/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://[0000:0000:0000:0000:0000:0000:0000:0001]/')).toThrow(/Unsafe outbound URL/);
  });

  it('blocks HTTP redirects to private/metadata IPs via adapter ctx.fetcher', async () => {
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository('memory'));
    const project = core.createProject({
      title: 'F11 Redirect Guard',
      description: 'Wave 6 F-11 redirect test',
      createdBy: 'test',
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const target = String(url);
      if (target.startsWith('https://pib.gov.in/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      throw new Error('Unexpected fetch to ' + target);
    }) as typeof fetch;

    try {
      const errors: string[] = [];
      const adapter = {
        id: 'f11-redirect-adapter',
        name: 'F-11 Redirect Adapter',
        capabilities: ['discover', 'fetch'] as const,
        supports: () => true,
        discover: async () => ({
          items: [
            {
              url: 'https://pib.gov.in/redirect-ssrf',
              title: 'Redirect SSRF Probe',
              publisher: 'PIB',
              sourceType: 'GOVERNMENT' as const,
              sourceClass: 'OFFICIAL' as const,
              snippet: 'F11 Redirect Guard probe',
              relevanceScore: 0.9,
              adapter: 'f11-redirect-adapter',
            },
          ],
          errors: [],
        }),
        fetch: async (url: string, ctx?: { fetcher?: typeof fetch }) => {
          try {
            const res = await ctx!.fetcher!(url);
            return { url, text: await res.text(), format: 'HTML' as const };
          } catch (err) {
            errors.push((err as Error).message);
            return null;
          }
        },
      };

      await runResearchPipeline(core, project.id, {
        triggeredBy: 'wave6-test',
        adapters: [adapter as never],
        now: () => FIXED_NOW,
      });

      expect(errors.some((e) => /Unsafe outbound URL/i.test(e))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('rejects oversized outbound responses (> 5 MB)', async () => {
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository('memory'));
    const project = core.createProject({
      title: 'F11 Size Cap',
      description: 'Wave 6 F-11 size cap test',
      createdBy: 'test',
    });
    const origFetch = globalThis.fetch;
    const sixMb = 'x'.repeat(6 * 1024 * 1024);
    globalThis.fetch = (async () =>
      new Response(sixMb, {
        status: 200,
        headers: { 'content-length': String(sixMb.length) },
      })) as typeof fetch;

    try {
      const errors: string[] = [];
      const adapter = {
        id: 'f11-size-adapter',
        name: 'F-11 Size Adapter',
        capabilities: ['discover', 'fetch'] as const,
        supports: () => true,
        discover: async () => ({
          items: [
            {
              url: 'https://pib.gov.in/oversized-body',
              title: 'Oversized Probe',
              publisher: 'PIB',
              sourceType: 'GOVERNMENT' as const,
              sourceClass: 'OFFICIAL' as const,
              snippet: 'F11 Size Cap probe',
              relevanceScore: 0.9,
              adapter: 'f11-size-adapter',
            },
          ],
          errors: [],
        }),
        fetch: async (url: string, ctx?: { fetcher?: typeof fetch }) => {
          try {
            const res = await ctx!.fetcher!(url);
            return { url, text: await res.text(), format: 'HTML' as const };
          } catch (err) {
            errors.push((err as Error).message);
            return null;
          }
        },
      };

      await runResearchPipeline(core, project.id, {
        triggeredBy: 'wave6-test',
        adapters: [adapter as never],
        now: () => FIXED_NOW,
      });

      expect(errors.some((e) => /limit/i.test(e))).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Wave 7 — DNS-Rebinding & Connection-Level SSRF TOCTOU Protection', () => {
  it('1. Public DNS answer followed by private DNS answer: pins first public IP without re-resolving and blocks private answer on fresh fetch', async () => {
    let resolverCalls = 0;
    const rebindingDns = async () => {
      resolverCalls++;
      return resolverCalls === 1
        ? [{ address: '93.184.216.34', family: 4 as const }]
        : [{ address: '10.0.0.5', family: 4 as const }];
    };

    const transportHosts: string[] = [];
    const res = await safeOutboundFetch('https://rebind.example.test/doc', {
      dnsLookup: rebindingDns,
      transport: async (parsedUrl, pinnedRecords, pinnedLookup) => {
        // Call pinnedLookup twice (as Node happy-eyeballs + connect would) and verify DNS is NOT called again
        const addr1 = await new Promise<string>((resolve, reject) =>
          (pinnedLookup as (h: string, o: unknown, cb: (e: unknown, a: unknown) => void) => void)(
            parsedUrl.hostname,
            { all: true },
            (err, addrs) => (err ? reject(err) : resolve((addrs as Array<{ address: string }>)[0].address)),
          ),
        );
        transportHosts.push(addr1);
        expect(pinnedRecords[0].address).toBe('93.184.216.34');
        return { ok: true, status: 200, headers: {}, text: async () => 'ok' };
      },
    });
    expect(res.status).toBe(200);
    expect(resolverCalls).toBe(1);
    expect(transportHosts).toEqual(['93.184.216.34']);

    // Next fresh request receives the rebound private IP -> blocked before transport
    let transportReached = false;
    await expect(
      safeOutboundFetch('https://rebind.example.test/doc', {
        dnsLookup: rebindingDns,
        transport: async () => {
          transportReached = true;
          return { ok: true, status: 200, headers: {}, text: async () => 'pwned' };
        },
      }),
    ).rejects.toThrow(/prohibited address 10\.0\.0\.5/);
    expect(transportReached).toBe(false);
  });

  it('2. Public DNS answer followed by loopback: blocks connection to live local loopback server', async () => {
    let serverConnections = 0;
    const srv = http.createServer((_req, res) => {
      serverConnections++;
      res.end('secret-loopback');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    try {
      let calls = 0;
      const dnsLookup = async () => {
        calls++;
        return calls === 1
          ? [{ address: '93.184.216.34', family: 4 as const }]
          : [{ address: '127.0.0.1', family: 4 as const }];
      };

      // First call pins 93.184.216.34 (zero second lookup)
      await safeOutboundFetch(`http://rebind-loop.example.test:${port}/data`, {
        dnsLookup,
        transport: async (_u, pinnedRecords) => {
          expect(pinnedRecords[0].address).toBe('93.184.216.34');
          return { ok: true, status: 200, headers: {}, text: async () => 'public' };
        },
      });
      expect(calls).toBe(1);

      // Second call gets 127.0.0.1 -> blocked with 0 socket connections to the live server
      await expect(
        safeOutboundFetch(`http://rebind-loop.example.test:${port}/data`, { dnsLookup }),
      ).rejects.toThrow(/prohibited address 127\.0\.0\.1/);
      expect(serverConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('3. CNAME resolving to a prohibited destination is rejected before socket creation', async () => {
    let transportCalled = false;
    await expect(
      safeOutboundFetch('https://cdn.partner.example.test/feed.xml', {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        transport: async () => {
          transportCalled = true;
          return { ok: true, status: 200, headers: {}, text: async () => '' };
        },
      }),
    ).rejects.toThrow(/prohibited address 169\.254\.169\.254/);
    expect(transportCalled).toBe(false);
  });

  it('4. Mixed public and prohibited A/AAAA responses are rejected completely', async () => {
    await expect(
      resolveAndPinOutboundHost('dual.example.test', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]),
    ).rejects.toThrow(/prohibited address 127\.0\.0\.1/);

    await expect(
      resolveAndPinOutboundHost('dual6.example.test', async () => [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: 'fe80::1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address fe80::1/);
  });

  it('5. IPv4-mapped IPv6 addresses (dotted & hex forms) are rejected in URLs and DNS answers', async () => {
    expect(isProhibitedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isProhibitedIp('::ffff:7f00:1')).toBe(true);
    expect(isProhibitedIp('0:0:0:0:0:ffff:169.254.169.254')).toBe(true);
    expect(isProhibitedIp('::ffff:a9fe:a9fe')).toBe(true);
    expect(isProhibitedIp('::ffff:93.184.216.34')).toBe(false);

    expect(() => assertSafeOutboundUrl('http://[::ffff:7f00:1]/')).toThrow(/Unsafe outbound URL/);
    await expect(
      resolveAndPinOutboundHost('v4mapped.example.test', async () => [
        { address: '::ffff:7f00:1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address/);
  });

  it('6. Redirect from public host to private address is blocked before second connection', async () => {
    const visitedHosts: string[] = [];
    await expect(
      safeOutboundFetch('https://public.example.test/start', {
        dnsLookup: async (host) => {
          if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 }];
          return [{ address: '192.168.1.10', family: 4 }];
        },
        transport: async (parsedUrl) => {
          visitedHosts.push(parsedUrl.hostname);
          return {
            ok: false,
            status: 302,
            headers: { location: 'http://internal.corp.example.test/admin' },
            text: async () => '',
          };
        },
      }),
    ).rejects.toThrow(/prohibited address 192\.168\.1\.10/);
    expect(visitedHosts).toEqual(['public.example.test']);
  });

  it('7. DNS rebinding between redirect validation and connection is prevented', async () => {
    let srvConnections = 0;
    const srv = http.createServer((_req, res) => {
      srvConnections++;
      res.end('rebound-target');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    try {
      let hop2LookupCalls = 0;
      const dnsLookup = async (host: string) => {
        if (host === 'public.example.test') return [{ address: '93.184.216.34', family: 4 as const }];
        hop2LookupCalls++;
        // First DNS answer for redirect target is public; any subsequent lookup would be loopback
        return hop2LookupCalls === 1
          ? [{ address: '93.184.216.35', family: 4 as const }]
          : [{ address: '127.0.0.1', family: 4 as const }];
      };

      const pinnedIps: string[] = [];
      const res = await safeOutboundFetch('https://public.example.test/go', {
        dnsLookup,
        transport: async (parsedUrl, pinnedRecords, pinnedLookup) => {
          if (parsedUrl.hostname === 'public.example.test') {
            return {
              ok: false,
              status: 302,
              headers: { location: `http://hop2.example.test:${port}/final` },
              text: async () => '',
            };
          }
          // Even if the socket invokes lookup multiple times, it gets the pinned public IP (not 127.0.0.1)
          const ip = await new Promise<string>((resolve, reject) =>
            (pinnedLookup as (h: string, o: unknown, cb: (e: unknown, a: unknown) => void) => void)(
              parsedUrl.hostname,
              { all: true },
              (err, addrs) => (err ? reject(err) : resolve((addrs as Array<{ address: string }>)[0].address)),
            ),
          );
          pinnedIps.push(ip);
          expect(pinnedRecords[0].address).toBe('93.184.216.35');
          return { ok: true, status: 200, headers: {}, text: async () => 'safe-redirect' };
        },
      });

      expect(await res.text()).toBe('safe-redirect');
      expect(hop2LookupCalls).toBe(1);
      expect(pinnedIps).toEqual(['93.184.216.35']);
      expect(srvConnections).toBe(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('8. DNS resolution failure or empty record set fails closed', async () => {
    await expect(
      safeOutboundFetch('https://missing.example.test/doc', {
        dnsLookup: async () => {
          throw new Error('ENOTFOUND missing.example.test');
        },
      }),
    ).rejects.toThrow(/DNS resolution failed/);

    await expect(
      safeOutboundFetch('https://empty.example.test/doc', {
        dnsLookup: async () => [],
      }),
    ).rejects.toThrow(/returned no addresses/);
  });

  it('9. Valid public HTTPS request pins resolved IP while preserving Host header and hostname', async () => {
    let observedHost = '';
    const srv = http.createServer((req, res) => {
      observedHost = req.headers.host ?? '';
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('verified-host-body');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    try {
      // 9a: Public HTTPS validation pins 93.184.216.34 with exact hostname for SNI/Host
      const httpsRes = await safeOutboundFetch('https://public.example.test/article', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (parsedUrl, pinnedRecords) => {
          expect(parsedUrl.protocol).toBe('https:');
          expect(parsedUrl.hostname).toBe('public.example.test');
          expect(pinnedRecords).toEqual([{ address: '93.184.216.34', family: 4 }]);
          return { ok: true, status: 200, headers: {}, text: async () => 'https-pinned' };
        },
      });
      expect(await httpsRes.text()).toBe('https-pinned');

      // 9b: Real pinnedNodeHttpFetch socket preserves original Host header while connecting to pinned IP
      const parsed = new URL(`http://public.example.test:${port}/article`);
      const realRes = await pinnedNodeHttpFetch(
        parsed,
        [{ address: '127.0.0.1', family: 4 }],
        ((_h, opts, cb) => {
          const callback = typeof opts === 'function' ? opts : cb;
          const options = typeof opts === 'object' && opts !== null ? opts : {};
          if ((options as { all?: boolean }).all) {
            (callback as unknown as (e: null, a: Array<{ address: string; family: 4 }>) => void)(null, [
              { address: '127.0.0.1', family: 4 },
            ]);
          } else {
            callback(null, '127.0.0.1', 4);
          }
        }) as NonNullable<http.RequestOptions['lookup']>,
        { maxBytes: 1024 * 1024, timeoutMs: 5000 },
      );
      expect(realRes.status).toBe(200);
      expect(await realRes.text()).toBe('verified-host-body');
      expect(observedHost).toBe(`public.example.test:${port}`);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('10. Enforces redirect-limit (<=3) and streaming response-size cap (<=5 MB) on pinned transport', async () => {
    await expect(
      safeOutboundFetch('https://public.example.test/loop', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => ({
          ok: false,
          status: 302,
          headers: { location: 'https://public.example.test/loop' },
          text: async () => '',
        }),
      }),
    ).rejects.toThrow(/Exceeded maximum outbound redirects \(3\)/);

    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('a'.repeat(2048));
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const port = (srv.address() as { port: number }).port;

    try {
      await expect(
        pinnedNodeHttpFetch(
          new URL(`http://public.example.test:${port}/big`),
          [{ address: '127.0.0.1', family: 4 }],
          ((_h, opts, cb) => {
            const callback = typeof opts === 'function' ? opts : cb;
            const options = typeof opts === 'object' && opts !== null ? opts : {};
            if ((options as { all?: boolean }).all) {
              (callback as unknown as (e: null, a: Array<{ address: string; family: 4 }>) => void)(null, [
                { address: '127.0.0.1', family: 4 },
              ]);
            } else {
              callback(null, '127.0.0.1', 4);
            }
          }) as NonNullable<http.RequestOptions['lookup']>,
          { maxBytes: 1024, timeoutMs: 5000 },
        ),
      ).rejects.toThrow(/byte limit/);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
