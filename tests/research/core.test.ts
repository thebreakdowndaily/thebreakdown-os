/**
 * ─── Research Intelligence Engine — Core Facade + Persistence ────────────────
 * Governing document: docs/research/RESEARCH_INTELLIGENCE_OPERATING_STANDARD.md
 *
 * Tests the ResearchIntelligenceCore facade contract independently of the
 * pipeline: project lifecycle, overview accounting, deterministic adapters,
 * persistence round-trips (memory + file providers), and idempotent bootstrap.
 */

import { ResearchIntelligenceCore } from '../../services/intelligence/research/core';
import { runResearchPipeline } from '../../services/intelligence/research/pipeline';
import { fixtureAdapter } from '../../services/intelligence/research/adapters/fixture';
import {
  MemoryStateRepository,
  ResearchFileStateRepository,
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

  it('rejects snapshot versions that do not match the canonical version', async () => {
    const state: ResearchPersistedState = { ...emptyPersistedState(), version: 999 };
    const repository = new MemoryStateRepository(state);
    const core = ResearchIntelligenceCore.getInstance(repository, []);
    await core.ensureLoaded();
    expect(core.getProjects()).toHaveLength(0);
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
