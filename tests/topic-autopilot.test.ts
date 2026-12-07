import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  AutopilotPersistenceError,
  ConcurrentAutopilotTransitionError,
  FileTopicAutopilotStore,
  InMemoryTopicAutopilotStore,
  approveAndPublishAutopilotRun,
  runTopicAutopilot,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { handleAutopilotPost } from '@/app/api/v2/newsroom/autopilot/route';
import { handleAutopilotApprovePost } from '@/app/api/v2/newsroom/autopilot/[id]/approve/route';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import { FixtureAdapter } from '@/services/intelligence/research/adapters/fixture';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { createResearchStateRepository } from '@/services/intelligence/research/persistence';
import type { Principal } from '@/features/auth/principal';

const EDITOR_PRINCIPAL: Principal = {
  userId: 'editor-1',
  email: 'editor@thebreakdown.in',
  name: 'Editorial Reviewer',
  role: 'editor',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const REPORTER_PRINCIPAL: Principal = {
  userId: 'reporter-1',
  email: 'reporter@thebreakdown.in',
  name: 'Staff Reporter',
  role: 'reporter',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const READER_PRINCIPAL: Principal = {
  userId: 'reader-1',
  email: 'reader@thebreakdown.in',
  name: 'Reader User',
  role: 'reader',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const SUSPENDED_EDITOR: Principal = {
  ...EDITOR_PRINCIPAL,
  status: 'suspended',
};

describe('Issue #156: Durable topic-to-publication autopilot', () => {
  it('completes research + draft compilation, records audit trail, and stops at awaiting_human_approval', async () => {
    const storyRepo = new MemoryStoryService();
    const store = new InMemoryTopicAutopilotStore();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'analysis',
      category: 'economy',
      requestedBy: 'writer-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    expect(run.stage).toBe('awaiting_human_approval');
    expect(run.version).toBe(4);
    expect(run.sourcesCount).toBeGreaterThan(0);
    expect(run.claimsCount).toBeGreaterThan(0);
    expect(run.approvedBy).toBeUndefined();
    expect(run.publishedAt).toBeUndefined();

    const saved = await storyRepo.getStory(run.storyId!);
    expect(saved?.status).toBe('review');
    expect(saved?.publicationStatus).toBe('draft');

    const events = await store.getAuditEvents(run.id);
    expect(events.map((e) => e.toStage)).toEqual([
      'intake',
      'research',
      'draft_compiled',
      'awaiting_human_approval',
    ]);
    expect(events.map((e) => e.runVersion)).toEqual([1, 2, 3, 4]);
  });

  it('deduplicates concurrent duplicate topic submissions and supports interruption resume', async () => {
    const tmpFile = path.join(os.tmpdir(), `tbos-autopilot-${Date.now()}.json`);
    try {
      const store = new FileTopicAutopilotStore(tmpFile);
      const storyRepo = new MemoryStoryService();
      ResearchIntelligenceCore.resetInstance();
      const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

      const [r1, r2] = await Promise.all([
        runTopicAutopilot({
          topic: 'India US Steel Tariff Negotiations',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          adapters: [new FixtureAdapter()],
          researchCore: core,
          storyRepo,
          store,
        }),
        runTopicAutopilot({
          topic: '  india us steel tariff negotiations ',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-2',
          adapters: [new FixtureAdapter()],
          researchCore: core,
          storyRepo,
          store,
        }),
      ]);

      expect(r2.id).toBe(r1.id);
      expect(r2.idempotencyKey).toBe(r1.idempotencyKey);

      // Simulate interrupted/failed run and verify durable resume preserves project & increments attempts
      const failedRun = await runTopicAutopilot({
        topic: 'Interrupted Topic Recovery',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [],
        researchCore: core,
        storyRepo,
        store,
      });
      expect(failedRun.stage).toBe('failed');
      expect(failedRun.researchProjectId).toBeDefined();

      const resumed = await runTopicAutopilot({
        topic: 'Interrupted Topic Recovery',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
      });
      expect(resumed.id).toBe(failedRun.id);
      expect(resumed.attempts).toBe(2);
      expect(resumed.researchProjectId).toBe(failedRun.researchProjectId);
      expect(resumed.stage).toBe('awaiting_human_approval');
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('prevents approval replay and concurrent OCC transitions', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'analysis',
      category: 'economy',
      requestedBy: 'writer-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    // Stale OCC version throws ConcurrentAutopilotTransitionError
    await expect(
      store.transitionRun(
        run.id,
        1,
        { stage: 'published' },
        {
          runId: run.id,
          eventType: 'autopilot.stale_attempt',
          actorId: 'editor-1',
          fromStage: 'awaiting_human_approval',
          toStage: 'published',
          createdAt: new Date().toISOString(),
        },
      ),
    ).rejects.toThrow(ConcurrentAutopilotTransitionError);

    // Simulate already-published run -> replay rejected with 409
    await store.transitionRun(
      run.id,
      run.version,
      { stage: 'published', approvedBy: 'editor-1', approvedDecision: 'approved' },
      {
        runId: run.id,
        eventType: 'autopilot.published',
        actorId: 'editor-1',
        fromStage: 'awaiting_human_approval',
        toStage: 'published',
        createdAt: new Date().toISOString(),
      },
    );

    const replay = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store);
    expect(replay.decision.allowed).toBe(false);
    expect(replay.decision.httpStatus).toBe(409);
  });

  it('enforces API authentication, server-derived identity, fail-closed persistence, and gate blocking', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    ResearchIntelligenceCore.resetInstance();
    ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const makePostReq = (body: unknown) =>
      new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify(body),
      });

    // 1. Unauthenticated -> 401
    const r401 = await handleAutopilotPost(makePostReq({ topic: 'Test Topic' }), {
      getPrincipal: async () => null,
    });
    expect(r401.status).toBe(401);

    // 2. Reader & suspended user -> 403
    const r403Reader = await handleAutopilotPost(makePostReq({ topic: 'Test Topic' }), {
      getPrincipal: async () => READER_PRINCIPAL,
    });
    expect(r403Reader.status).toBe(403);

    const r403Suspended = await handleAutopilotPost(makePostReq({ topic: 'Test Topic' }), {
      getPrincipal: async () => SUSPENDED_EDITOR,
    });
    expect(r403Suspended.status).toBe(403);

    // 3. Persistence failure -> 503 fail closed
    const failingStore: TopicAutopilotStore = {
      getById: async () => { throw new AutopilotPersistenceError('db down'); },
      getByIdempotencyKey: async () => { throw new AutopilotPersistenceError('db down'); },
      getAuditEvents: async () => [],
      claimOrCreateRun: async () => { throw new AutopilotPersistenceError('db down'); },
      transitionRun: async () => { throw new AutopilotPersistenceError('db down'); },
    };
    const r503 = await handleAutopilotPost(makePostReq({ topic: 'Valid Topic Title' }), {
      getPrincipal: async () => REPORTER_PRINCIPAL,
      getStore: () => failingStore,
      getStoryRepo: async () => storyRepo,
      getAdapters: () => [new FixtureAdapter()],
    });
    expect(r503.status).toBe(503);

    // 4. Spoofed requestedBy in request body is ignored; server principal.userId is used
    const r201 = await handleAutopilotPost(
      makePostReq({
        topic: 'India US Steel Tariff Negotiations',
        requestedBy: 'spoofed-admin-id',
        role: 'owner',
      }),
      {
        getPrincipal: async () => REPORTER_PRINCIPAL,
        getStore: () => store,
        getStoryRepo: async () => storyRepo,
        getAdapters: () => [new FixtureAdapter()],
      },
    );
    expect(r201.status).toBe(201);
    const createdJson = await r201.json();
    expect(createdJson.run.requestedBy).toBe('reporter-1');
    expect(createdJson.run.stage).toBe('awaiting_human_approval');

    // 5. Approval endpoint: reporter lacks story.publish -> 403; editor blocked by canonical gate -> 422
    const approveReq = new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/${createdJson.run.id}/approve`, {
      method: 'POST',
    });
    const app403 = await handleAutopilotApprovePost(approveReq, createdJson.run.id, {
      getPrincipal: async () => REPORTER_PRINCIPAL,
      getStore: () => store,
      getStoryRepo: async () => storyRepo,
    });
    expect(app403.status).toBe(403);

    const app422 = await handleAutopilotApprovePost(approveReq, createdJson.run.id, {
      getPrincipal: async () => EDITOR_PRINCIPAL,
      getStore: () => store,
      getStoryRepo: async () => storyRepo,
    });
    expect(app422.status).toBe(422);
  });
});
