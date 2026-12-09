import { describe, it, expect, vi } from 'vitest';

vi.mock('next/cache', () => ({
  revalidatePath: () => {},
}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest, NextResponse } from 'next/server';
import {
  AutopilotPersistenceError,
  ConcurrentAutopilotTransitionError,
  FileTopicAutopilotStore,
  InMemoryTopicAutopilotStore,
  SupabaseTopicAutopilotStore,
  approveAndPublishAutopilotRun,
  buildTopicIdempotencyKey,
  runTopicAutopilot,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { handleAutopilotPost } from '@/app/api/v2/newsroom/autopilot/handlers';
import { handleAutopilotApprovePost } from '@/app/api/v2/newsroom/autopilot/[id]/approve/handlers';
import { handleAutopilotOutboxRecoverGet } from '@/app/api/v2/newsroom/autopilot/outbox/recover/handlers';
import { handleAutopilotRunGet } from '@/app/api/v2/newsroom/autopilot/[id]/handlers';
import { handleAutopilotOutboxDlqGet } from '@/app/api/v2/newsroom/autopilot/outbox/dlq/handlers';
import { handleAutopilotOutboxRequeuePost } from '@/app/api/v2/newsroom/autopilot/outbox/[id]/requeue/handlers';
import { RepositoryFactory } from '@/services/factory/repository';
import { SupabaseStoryRepository } from '@/services/repositories/supabase/story';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import { FixtureAdapter } from '@/services/intelligence/research/adapters/fixture';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { createResearchStateRepository } from '@/services/intelligence/research/persistence';
import { createValidGoldStandardAudit } from '@/lib/editorial/gold-standard-review';
import { evaluatePublicationContractAsync } from '@/lib/editorial/canonical-publication';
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
          requestedBy: 'writer-1',
          adapters: [new FixtureAdapter()],
          researchCore: core,
          storyRepo,
          store,
        }),
      ]);

      expect(r2.id).toBe(r1.id);
      expect(r2.idempotencyKey).toBe(r1.idempotencyKey);

      // Different user + same topic -> separate isolated run (no cross-user leakage)
      const rOtherUser = await runTopicAutopilot({
        topic: 'India US Steel Tariff Negotiations',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-2',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
      });
      expect(rOtherUser.id).not.toBe(r1.id);
      expect(rOtherUser.requestedBy).toBe('writer-2');
      expect(rOtherUser.idempotencyKey).not.toBe(r1.idempotencyKey);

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
      {
        stage: 'published',
        approvedBy: 'editor-1',
        approvedDecision: 'approved',
        postEffectsCompletedAt: new Date().toISOString(),
      },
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
      getOutboxEffects: async () => [],
      claimOutboxEffects: async () => { throw new AutopilotPersistenceError('db down'); },
      completeOutboxEffect: async () => { throw new AutopilotPersistenceError('db down'); },
      failOutboxEffect: async () => { throw new AutopilotPersistenceError('db down'); },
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

    // 6. Validation failures: bad JSON & short topic -> 400; invalid runId UUID -> 400; unknown UUID -> 404
    const badJsonReq = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
      method: 'POST',
      body: '{invalid',
    });
    expect((await handleAutopilotPost(badJsonReq, { getPrincipal: async () => REPORTER_PRINCIPAL })).status).toBe(400);
    expect((await handleAutopilotPost(makePostReq({ topic: 'ab' }), { getPrincipal: async () => REPORTER_PRINCIPAL })).status).toBe(400);
    expect((await handleAutopilotApprovePost(approveReq, 'not-a-uuid', { getPrincipal: async () => EDITOR_PRINCIPAL })).status).toBe(400);
    expect(
      (
        await handleAutopilotApprovePost(approveReq, '00000000-0000-4000-8000-000000000000', {
          getPrincipal: async () => EDITOR_PRINCIPAL,
          getStore: () => store,
          getStoryRepo: async () => storyRepo,
        })
      ).status,
    ).toBe(404);
  });

  it('approves valid gate-passing story once, records provenance, prevents replay, and recovers on saveStory failure', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'standard',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    // Reject approval when run is in non-ready stage ('failed')
    const failedRun = await runTopicAutopilot({
      topic: 'Failed Run Cannot Approve',
      storyType: 'standard',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [],
      researchCore: core,
      storyRepo,
      store,
    });
    const nonReady = await approveAndPublishAutopilotRun(failedRun.id, EDITOR_PRINCIPAL, storyRepo, store);
    expect(nonReady.decision.allowed).toBe(false);
    expect(nonReady.decision.httpStatus).toBe(409);

    // Enrich compiled story so it passes canonical publication contract
    const compiled = (await storyRepo.getStory(run.storyId!))!;
    const enriched = {
      ...compiled,
      summary: 'Comprehensive editorial summary covering India-US steel tariff negotiations and verified trade impacts.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Port cargo containers representing India-US steel trade.',
      author: 'reporter-1',
      readingTime: 2,
      sources: [
        {
          id: 'src-pub-1',
          title: 'Ministry of Commerce Official Release',
          url: 'https://commerce.gov.in/steel-tariff-2026',
          accessedAt: new Date().toISOString(),
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: 'clm-pub-1',
          claim: 'India and US negotiated quota exemptions on specialty steel.',
          data: '25% tariff quota exemption',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
          archiveId: 'arch-commerce-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: 'src-pub-1',
        },
      ],
    };
    const audit = createValidGoldStandardAudit(enriched);
    await storyRepo.saveStory({
      ...enriched,
      goldStandardAudit: audit,
      contentFingerprint: audit.contentFingerprint,
    });

    const mockVaultPass = {
      getArtifactMetadata: async (id: string) => ({
        id,
        byteLength: 2048,
        preservationState: 'preserved' as const,
        retentionState: 'verified' as const,
      }),
      verifyCryptographicIntegrity: async () => true,
    };

    // Simulate saveStory failure -> run must NOT stay 'published'
    const failingSaveRepo = {
      ...storyRepo,
      getStory: storyRepo.getStory.bind(storyRepo),
      saveStory: async () => {
        throw new Error('disk write failed');
      },
    } as unknown as MemoryStoryService;
    await expect(
      approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, failingSaveRepo, store, {
        vault: mockVaultPass as never,
      }),
    ).rejects.toThrow(AutopilotPersistenceError);
    const afterSaveFail = await store.getById(run.id);
    expect(afterSaveFail?.stage).toBe('failed');
    expect((await store.getAuditEvents(run.id)).some((e) => e.eventType === 'autopilot.publish_save_failed')).toBe(true);

    // Reset to awaiting_human_approval and perform real approval + duplicate replay
    await store.transitionRun(
      run.id,
      afterSaveFail!.version,
      { stage: 'awaiting_human_approval', lastError: undefined },
      {
        runId: run.id,
        eventType: 'autopilot.requeued',
        actorId: 'editor-1',
        fromStage: 'failed',
        toStage: 'awaiting_human_approval',
        createdAt: new Date().toISOString(),
      },
    );

    const published = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store, {
      vault: mockVaultPass as never,
    });
    expect(published.decision.allowed).toBe(true);
    expect(published.run.stage).toBe('published');
    expect(published.run.approvedBy).toBe('editor-1');
    expect(published.run.approvedDecision).toBe('approved');
    expect(published.run.approvedAt).toBeDefined();
    expect(published.run.evidenceVersion).toBe(1);

    const duplicate = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store, {
      vault: mockVaultPass as never,
    });
    expect(duplicate.decision.allowed).toBe(false);
    expect(duplicate.decision.httpStatus).toBe(409);
  });

  it('routes SupabaseTopicAutopilotStore mutations through atomic PostgreSQL RPCs', async () => {
    const rpcCalls: string[] = [];
    const mockRow = {
      id: '11111111-1111-4111-8111-111111111111',
      idempotency_key: 'k1',
      topic: 'RPC Test',
      story_type: 'analysis',
      category: 'economy',
      requested_by: 'reporter-1',
      stage: 'intake',
      version: 1,
      attempts: 1,
      research_project_id: null,
      research_run_id: null,
      story_id: null,
      story_slug: null,
      sources_count: 0,
      claims_count: 0,
      contradictions_count: 0,
      gate_preview: null,
      approved_by: null,
      approved_decision: null,
      approved_at: null,
      evidence_version: null,
      published_at: null,
      last_error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    let returnNullTransition = false;
    const mockClient = {
      schema: () => ({
        rpc: async (fn: string) => {
          rpcCalls.push(fn);
          if (fn === 'fn_autopilot_claim_or_create_run') {
            return { data: { created: true, run: mockRow }, error: null };
          }
          if (fn === 'fn_autopilot_transition_run') {
            return returnNullTransition ? { data: null, error: null } : { data: { ...mockRow, version: 2, stage: 'research' }, error: null };
          }
          return { data: null, error: { message: 'unknown rpc' } };
        },
      }),
    };
    const supaStore = new SupabaseTopicAutopilotStore(mockClient as never);
    const claimed = await supaStore.claimOrCreateRun(
      {
        id: mockRow.id,
        idempotencyKey: 'k1',
        topic: 'RPC Test',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'reporter-1',
        stage: 'intake',
        version: 1,
        attempts: 1,
        sourcesCount: 0,
        claimsCount: 0,
        contradictionsCount: 0,
        createdAt: mockRow.created_at,
        updatedAt: mockRow.updated_at,
      },
      {
        runId: mockRow.id,
        eventType: 'autopilot.intake',
        actorId: 'reporter-1',
        fromStage: null,
        toStage: 'intake',
        createdAt: mockRow.created_at,
      },
    );
    expect(claimed.created).toBe(true);
    expect(rpcCalls).toContain('fn_autopilot_claim_or_create_run');

    const transitioned = await supaStore.transitionRun(
      mockRow.id,
      1,
      { stage: 'research' },
      {
        runId: mockRow.id,
        eventType: 'autopilot.research_started',
        actorId: 'reporter-1',
        fromStage: 'intake',
        toStage: 'research',
        createdAt: mockRow.updated_at,
      },
    );
    expect(transitioned.version).toBe(2);
    expect(rpcCalls).toContain('fn_autopilot_transition_run');

    returnNullTransition = true;
    await expect(
      supaStore.transitionRun(
        mockRow.id,
        1,
        { stage: 'published' },
        {
          runId: mockRow.id,
          eventType: 'autopilot.stale',
          actorId: 'editor-1',
          fromStage: 'research',
          toStage: 'published',
          createdAt: mockRow.updated_at,
        },
      ),
    ).rejects.toThrow(ConcurrentAutopilotTransitionError);
  });

  it('reconciles canonical story and production-run state after saveStory succeeds before process interruption without duplicate publication', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'Crash Recovery Reconciliation Topic',
      storyType: 'standard',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    // Simulate canonical story already saved as published via canonical contract before process interruption
    const compiled = (await storyRepo.getStory(run.storyId!))!;
    const enriched = {
      ...compiled,
      summary: 'Comprehensive editorial summary covering crash recovery and verified trade impacts.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Port cargo containers representing India-US steel trade.',
      author: 'reporter-1',
      readingTime: 2,
      sources: [
        {
          id: 'src-crash-1',
          title: 'Ministry of Commerce Official Release',
          url: 'https://commerce.gov.in/steel-tariff-2026',
          accessedAt: new Date().toISOString(),
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: 'clm-crash-1',
          claim: 'India and US negotiated quota exemptions on specialty steel.',
          data: '25% tariff quota exemption',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
          archiveId: 'arch-commerce-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: 'src-crash-1',
        },
      ],
    };
    const audit = createValidGoldStandardAudit(enriched);
    const readyStory = {
      ...enriched,
      goldStandardAudit: audit,
      contentFingerprint: audit.contentFingerprint,
    };
    await storyRepo.saveStory(readyStory);

    const publishedAt = '2026-12-08T04:00:00.000Z';
    const preDecision = await evaluatePublicationContractAsync(
      readyStory,
      { ...readyStory, status: 'published', publishedAt },
      EDITOR_PRINCIPAL,
      {
        now: new Date(publishedAt),
        vault: {
          getArtifactMetadata: async (id: string) => ({
            id,
            byteLength: 2048,
            preservationState: 'preserved' as const,
            retentionState: 'verified' as const,
          }),
          verifyCryptographicIntegrity: async () => true,
        } as never,
      },
    );
    expect(preDecision.error).toBeUndefined();
    expect(preDecision.allowed).toBe(true);
    await storyRepo.saveStory(preDecision.updatedStory!, { publicationToken: preDecision.publicationToken! });

    let saveCalls = 0;
    const spiedRepo = {
      ...storyRepo,
      getStory: storyRepo.getStory.bind(storyRepo),
      saveStory: async (...args: Parameters<MemoryStoryService['saveStory']>) => {
        saveCalls++;
        return storyRepo.saveStory(...args);
      },
    } as unknown as MemoryStoryService;

    const reconciled = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepo, store);
    expect(saveCalls).toBe(0);
    expect(reconciled.decision.allowed).toBe(true);
    expect(reconciled.run.stage).toBe('published');
    expect(reconciled.run.publishedAt).toBe(publishedAt);
    expect(reconciled.run.approvedBy).toBe('editor-1');

    const events = await store.getAuditEvents(run.id);
    expect(events.some((e) => e.eventType === 'autopilot.reconciled_published')).toBe(true);

    // Subsequent retry rejects duplicate approval with 409
    const duplicate = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepo, store);
    expect(saveCalls).toBe(0);
    expect(duplicate.decision.allowed).toBe(false);
    expect(duplicate.decision.httpStatus).toBe(409);
  });

  it('recovers across process restart using persistent FileTopicAutopilotStore after saveStory without duplicate publication', async () => {
    const tmpFile = path.join(os.tmpdir(), `tbos-autopilot-crash-${Date.now()}.json`);
    try {
      const storeBeforeCrash = new FileTopicAutopilotStore(tmpFile);
      const storyRepo = new MemoryStoryService();
      ResearchIntelligenceCore.resetInstance();
      const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

      const run = await runTopicAutopilot({
        topic: 'Persistent Crash Recovery Topic',
        storyType: 'standard',
        category: 'economy',
        requestedBy: 'reporter-1',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store: storeBeforeCrash,
      });

      // Publish canonical story via canonical contract, then simulate process crash before run state transition
      const compiled = (await storyRepo.getStory(run.storyId!))!;
      const enriched = {
        ...compiled,
        summary: 'Persistent crash recovery summary covering verified trade impacts.',
        heroImage: '/images/stories/india-us-steel.webp',
        heroImageAlt: 'Port cargo containers representing India-US steel trade.',
        author: 'reporter-1',
        readingTime: 2,
        sources: [
          {
            id: 'src-persist-1',
            title: 'Ministry of Commerce Official Release',
            url: 'https://commerce.gov.in/steel-tariff-2026',
            accessedAt: new Date().toISOString(),
            tier: 1 as const,
            publisher: 'Ministry of Commerce',
            sourceType: 'official' as const,
          },
        ],
        claims: [
          {
            id: 'clm-persist-1',
            claim: 'India and US negotiated quota exemptions on specialty steel.',
            data: '25% tariff quota exemption',
            source: 'Ministry of Commerce',
            sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
            archiveId: 'arch-commerce-001',
            isLegacy: false,
            tier: 1 as const,
            confidence: 95,
            status: 'verified' as const,
            sourceId: 'src-persist-1',
          },
        ],
      };
      const audit = createValidGoldStandardAudit(enriched);
      const readyStory = {
        ...enriched,
        goldStandardAudit: audit,
        contentFingerprint: audit.contentFingerprint,
      };
      await storyRepo.saveStory(readyStory);

      const publishedAt = '2026-12-08T04:15:00.000Z';
      const preDecision = await evaluatePublicationContractAsync(
        readyStory,
        { ...readyStory, status: 'published', publishedAt },
        EDITOR_PRINCIPAL,
        {
          now: new Date(publishedAt),
          vault: {
            getArtifactMetadata: async (id: string) => ({
              id,
              byteLength: 2048,
              preservationState: 'preserved' as const,
              retentionState: 'verified' as const,
            }),
            verifyCryptographicIntegrity: async () => true,
          } as never,
        },
      );
      expect(preDecision.error).toBeUndefined();
    expect(preDecision.allowed).toBe(true);
      await storyRepo.saveStory(preDecision.updatedStory!, { publicationToken: preDecision.publicationToken! });

      // Simulate process restart by constructing a fresh FileTopicAutopilotStore from disk
      const restartedStore = new FileTopicAutopilotStore(tmpFile);
      let saveCalls = 0;
      const spiedRepo = {
        ...storyRepo,
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async (...args: Parameters<MemoryStoryService['saveStory']>) => {
          saveCalls++;
          return storyRepo.saveStory(...args);
        },
      } as unknown as MemoryStoryService;

      const reconciled = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepo, restartedStore);
      expect(saveCalls).toBe(0);
      expect(reconciled.decision.allowed).toBe(true);
      expect(reconciled.run.stage).toBe('published');
      expect(reconciled.run.publishedAt).toBe(publishedAt);

      // Verify reconciled state survived on disk in a third fresh store instance
      const verifiedStore = new FileTopicAutopilotStore(tmpFile);
      const persistedRun = await verifiedStore.getById(run.id);
      expect(persistedRun?.stage).toBe('published');
      expect(persistedRun?.postEffectsCompletedAt).toBeDefined();
      const events = await verifiedStore.getAuditEvents(run.id);
      expect(events.filter((e) => e.eventType === 'autopilot.reconciled_published')).toHaveLength(1);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('recovers cleanly across all four publication crash windows (A, B, C, D) without duplicate publication or lost/duplicate effects', async () => {
    const prepareReadyRun = async (tmpFile: string, topicSuffix: string) => {
      const store = new FileTopicAutopilotStore(tmpFile);
      const storyRepo = new MemoryStoryService();
      ResearchIntelligenceCore.resetInstance();
      const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));
      const run = await runTopicAutopilot({
        topic: `Crash Window ${topicSuffix}`,
        storyType: 'standard',
        category: 'economy',
        requestedBy: 'reporter-1',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
      });
      const compiled = (await storyRepo.getStory(run.storyId!))!;
      const enriched = {
        ...compiled,
        summary: 'Crash-window verification summary covering verified trade impacts.',
        heroImage: '/images/stories/india-us-steel.webp',
        heroImageAlt: 'Port cargo containers representing India-US steel trade.',
        author: 'reporter-1',
        readingTime: 2,
        sources: [
          {
            id: `src-cw-${topicSuffix}`,
            title: 'Ministry of Commerce Official Release',
            url: 'https://commerce.gov.in/steel-tariff-2026',
            accessedAt: new Date().toISOString(),
            tier: 1 as const,
            publisher: 'Ministry of Commerce',
            sourceType: 'official' as const,
          },
        ],
        claims: [
          {
            id: `clm-cw-${topicSuffix}`,
            claim: 'India and US negotiated quota exemptions on specialty steel.',
            data: '25% tariff quota exemption',
            source: 'Ministry of Commerce',
            sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
            archiveId: 'arch-commerce-001',
            isLegacy: false,
            tier: 1 as const,
            confidence: 95,
            status: 'verified' as const,
            sourceId: `src-cw-${topicSuffix}`,
          },
        ],
      };
      const audit = createValidGoldStandardAudit(enriched);
      await storyRepo.saveStory({
        ...enriched,
        goldStandardAudit: audit,
        contentFingerprint: audit.contentFingerprint,
      });
      return { run, storyRepo, store };
    };

    const mockVault = {
      getArtifactMetadata: async (id: string) => ({
        id,
        byteLength: 2048,
        preservationState: 'preserved' as const,
        retentionState: 'verified' as const,
      }),
      verifyCryptographicIntegrity: async () => true,
    } as never;

    // Window A: Process terminated after 'publishing' claim, BEFORE saveStory()
    const fileA = path.join(os.tmpdir(), `tbos-cw-a-${Date.now()}.json`);
    try {
      const { run, storyRepo } = await prepareReadyRun(fileA, 'A');
      const crashRepoA = {
        ...storyRepo,
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async () => {
          throw new Error('SIGKILL_BEFORE_SAVE_STORY');
        },
      } as unknown as MemoryStoryService;
      // Simulate hard kill without catch cleanup by interrupting transitionRun('failed')
      const baseStoreA = new FileTopicAutopilotStore(fileA);
      const killBeforeFailStore: TopicAutopilotStore = {
        getById: baseStoreA.getById.bind(baseStoreA),
        getByIdempotencyKey: baseStoreA.getByIdempotencyKey.bind(baseStoreA),
        getAuditEvents: baseStoreA.getAuditEvents.bind(baseStoreA),
        claimOrCreateRun: baseStoreA.claimOrCreateRun.bind(baseStoreA),
        getOutboxEffects: baseStoreA.getOutboxEffects.bind(baseStoreA),
        claimOutboxEffects: baseStoreA.claimOutboxEffects.bind(baseStoreA),
        completeOutboxEffect: baseStoreA.completeOutboxEffect.bind(baseStoreA),
        failOutboxEffect: baseStoreA.failOutboxEffect.bind(baseStoreA),
        transitionRun: async (id, ver, patch, ev, outbox) => {
          if (patch.stage === 'failed') throw new Error('HARD_PROCESS_EXIT');
          return baseStoreA.transitionRun(id, ver, patch, ev, outbox);
        },
      };
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, crashRepoA, killBeforeFailStore, { vault: mockVault }),
      ).rejects.toThrow('HARD_PROCESS_EXIT');

      const restartedA = new FileTopicAutopilotStore(fileA);
      const stuckA = await restartedA.getById(run.id);
      expect(stuckA?.stage).toBe('publishing');
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('review');

      let effectsA = 0;
      const recoveredA = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, restartedA, {
        vault: mockVault,
        now: new Date(Date.now() + 61_000),
        dispatchEffect: () => { effectsA++; },
      });
      expect(recoveredA.decision.allowed).toBe(true);
      expect(recoveredA.run.stage).toBe('published');
      expect(recoveredA.run.postEffectsCompletedAt).toBeDefined();
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('published');
      expect(effectsA).toBe(2);
    } finally {
      if (fs.existsSync(fileA)) fs.unlinkSync(fileA);
    }

    // Window B: Process terminated immediately AFTER saveStory(), BEFORE run reconciliation to 'published'
    const fileB = path.join(os.tmpdir(), `tbos-cw-b-${Date.now()}.json`);
    try {
      const { run, storyRepo } = await prepareReadyRun(fileB, 'B');
      const baseStoreB = new FileTopicAutopilotStore(fileB);
      const killAfterSaveStore: TopicAutopilotStore = {
        getById: baseStoreB.getById.bind(baseStoreB),
        getByIdempotencyKey: baseStoreB.getByIdempotencyKey.bind(baseStoreB),
        getAuditEvents: baseStoreB.getAuditEvents.bind(baseStoreB),
        claimOrCreateRun: baseStoreB.claimOrCreateRun.bind(baseStoreB),
        getOutboxEffects: baseStoreB.getOutboxEffects.bind(baseStoreB),
        claimOutboxEffects: baseStoreB.claimOutboxEffects.bind(baseStoreB),
        completeOutboxEffect: baseStoreB.completeOutboxEffect.bind(baseStoreB),
        failOutboxEffect: baseStoreB.failOutboxEffect.bind(baseStoreB),
        transitionRun: async (id, ver, patch, ev, outbox) => {
          if (patch.stage === 'published') throw new Error('HARD_KILL_AFTER_SAVE_STORY');
          return baseStoreB.transitionRun(id, ver, patch, ev, outbox);
        },
      };
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, killAfterSaveStore, { vault: mockVault }),
      ).rejects.toThrow('HARD_KILL_AFTER_SAVE_STORY');

      const restartedB = new FileTopicAutopilotStore(fileB);
      expect((await restartedB.getById(run.id))?.stage).toBe('publishing');
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('published');

      let saveCallsB = 0;
      let effectsB = 0;
      const spiedRepoB = {
        ...storyRepo,
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async () => { saveCallsB++; },
      } as unknown as MemoryStoryService;
      const recoveredB = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepoB, restartedB, {
        dispatchEffect: () => { effectsB++; },
      });
      expect(saveCallsB).toBe(0);
      expect(effectsB).toBe(2);
      expect(recoveredB.run.stage).toBe('published');
      expect(recoveredB.run.postEffectsCompletedAt).toBeDefined();
    } finally {
      if (fs.existsSync(fileB)) fs.unlinkSync(fileB);
    }

    // Window C: Process terminated AFTER run reconciliation ('published'), BEFORE post-publication effects complete
    const fileC = path.join(os.tmpdir(), `tbos-cw-c-${Date.now()}.json`);
    try {
      const { run, storyRepo } = await prepareReadyRun(fileC, 'C');
      const baseStoreC = new FileTopicAutopilotStore(fileC);
      let effectsC = 0;
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, baseStoreC, {
          vault: mockVault,
          dispatchEffect: () => { throw new Error('HARD_KILL_BEFORE_EFFECTS'); },
        }),
      ).rejects.toThrow('HARD_KILL_BEFORE_EFFECTS');

      const restartedC = new FileTopicAutopilotStore(fileC);
      const midC = await restartedC.getById(run.id);
      expect(midC?.stage).toBe('published');
      expect(midC?.postEffectsCompletedAt).toBeUndefined();

      let saveCallsC = 0;
      const spiedRepoC = {
        ...storyRepo,
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async () => { saveCallsC++; },
      } as unknown as MemoryStoryService;
      const recoveredC = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepoC, restartedC, {
        now: new Date(Date.now() + 65_000),
        dispatchEffect: () => { effectsC++; },
      });
      expect(saveCallsC).toBe(0);
      expect(effectsC).toBe(2);
      expect(recoveredC.run.stage).toBe('published');
      expect(recoveredC.run.postEffectsCompletedAt).toBeDefined();
    } finally {
      if (fs.existsSync(fileC)) fs.unlinkSync(fileC);
    }

    // Window D: Partial completion (1st effect completed, 2nd effect crashes before completion recorded)
    const fileD = path.join(os.tmpdir(), `tbos-cw-d-${Date.now()}.json`);
    try {
      const { run, storyRepo } = await prepareReadyRun(fileD, 'D');
      const baseStoreD = new FileTopicAutopilotStore(fileD);
      const seenConsumerKeys = new Set<string>();
      let dispatchedTypes: string[] = [];
      const killSecondEffectStore: TopicAutopilotStore = {
        getById: baseStoreD.getById.bind(baseStoreD),
        getByIdempotencyKey: baseStoreD.getByIdempotencyKey.bind(baseStoreD),
        getAuditEvents: baseStoreD.getAuditEvents.bind(baseStoreD),
        claimOrCreateRun: baseStoreD.claimOrCreateRun.bind(baseStoreD),
        getOutboxEffects: baseStoreD.getOutboxEffects.bind(baseStoreD),
        claimOutboxEffects: baseStoreD.claimOutboxEffects.bind(baseStoreD),
        failOutboxEffect: baseStoreD.failOutboxEffect.bind(baseStoreD),
        transitionRun: baseStoreD.transitionRun.bind(baseStoreD),
        completeOutboxEffect: async (effectId, completedAt, fencing) => {
          const box = await baseStoreD.getOutboxEffects(run.id);
          const target = box.find((e) => e.id === effectId);
          if (target?.effectType === 'isr_revalidate_paths') {
            throw new Error('HARD_KILL_BEFORE_SECOND_EFFECT_COMPLETE');
          }
          return baseStoreD.completeOutboxEffect(effectId, completedAt, fencing);
        },
      };
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, killSecondEffectStore, {
          vault: mockVault,
          dispatchEffect: (eff) => {
            if (!seenConsumerKeys.has(eff.effectKey)) {
              seenConsumerKeys.add(eff.effectKey);
              dispatchedTypes.push(eff.effectType);
            }
          },
        }),
      ).rejects.toThrow('HARD_KILL_BEFORE_SECOND_EFFECT_COMPLETE');

      expect(dispatchedTypes).toEqual(['event_bus_story_published', 'isr_revalidate_paths']);
      const restartedD = new FileTopicAutopilotStore(fileD);
      expect((await restartedD.getById(run.id))?.postEffectsCompletedAt).toBeUndefined();
      const midOutboxD = await restartedD.getOutboxEffects(run.id);
      expect(midOutboxD.find((e) => e.effectType === 'event_bus_story_published')?.status).toBe('completed');
      expect(midOutboxD.find((e) => e.effectType === 'isr_revalidate_paths')?.status).toBe('failed');

      let saveCallsD = 0;
      const spiedRepoD = {
        ...storyRepo,
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async () => { saveCallsD++; },
      } as unknown as MemoryStoryService;
      const recoveredD = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepoD, restartedD, {
        dispatchEffect: (eff) => {
          if (!seenConsumerKeys.has(eff.effectKey)) {
            seenConsumerKeys.add(eff.effectKey);
            dispatchedTypes.push(eff.effectType);
          }
        },
      });
      expect(saveCallsD).toBe(0);
      expect(dispatchedTypes).toEqual(['event_bus_story_published', 'isr_revalidate_paths']);
      expect(recoveredD.run.stage).toBe('published');
      expect(recoveredD.run.postEffectsCompletedAt).toBeDefined();

      // Subsequent retry returns 409 Conflict
      const replayD = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, spiedRepoD, restartedD);
      expect(replayD.decision.allowed).toBe(false);
      expect(replayD.decision.httpStatus).toBe(409);
    } finally {
      if (fs.existsSync(fileD)) fs.unlinkSync(fileD);
    }
  });

  it('enforces CRON_SECRET on outbox recovery route and recovers dead-lettered entries after requeue', async () => {
    const prevSecret = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      const reqNoAuth = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/recover');
      expect((await handleAutopilotOutboxRecoverGet(reqNoAuth)).status).toBe(500);

      process.env.CRON_SECRET = 'test-cron-secret\n';
      expect((await handleAutopilotOutboxRecoverGet(reqNoAuth)).status).toBe(401);
      const reqWrong = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/recover', {
        headers: { authorization: 'Bearer wrong-secret' },
      });
      expect((await handleAutopilotOutboxRecoverGet(reqWrong)).status).toBe(401);
      process.env.CRON_SECRET = 'test-cron-secret';

      // Unexpected non-persistence errors must not leak internal details
      const unexpectedRes = await handleAutopilotOutboxRecoverGet(
        new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/recover', {
          headers: { authorization: 'Bearer test-cron-secret' },
        }),
        {
          getStore: () => {
            throw new Error('sensitive-internal-db-host-10.0.0.5');
          },
          getStoryRepo: async () => new MemoryStoryService(),
        },
      );
      expect(unexpectedRes.status).toBe(500);
      const unexpectedBody = await unexpectedRes.json();
      expect(unexpectedBody.error).toBe('Internal recovery error');
      expect(JSON.stringify(unexpectedBody)).not.toContain('10.0.0.5');

      // Validate vercel.json schedules configuration (no duplicate legacy cron, explicit GET, valid interval)
      const vercelCfg = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, '..', 'vercel.json'), 'utf8'),
      ) as {
        crons?: Array<{ path: string; schedule: string }>;
        schedules?: Record<string, { schedule: string; path: string; requestMethod?: string }>;
      };
      expect(
        (vercelCfg.crons ?? []).some((c) => c.path === '/api/v2/newsroom/autopilot/outbox/recover'),
      ).toBe(false);
      const recoverSched = vercelCfg.schedules?.['autopilot-outbox-recover'];
      expect(recoverSched).toEqual({
        schedule: '*/15 * * * *',
        path: '/api/v2/newsroom/autopilot/outbox/recover',
        requestMethod: 'GET',
      });

      const store = new InMemoryTopicAutopilotStore();
      const storyRepo = new MemoryStoryService();
      const nowIso = new Date().toISOString();
      const runId = '77777777-7777-4777-8777-777777777777';
      await storyRepo.saveStory({
        id: 'story-cron-1',
        title: 'Cron Recovery',
        slug: 'cron-recovery',
        headline: 'Cron Recovery',
        summary: 'Summary',
        heroImage: '/images/stories/test.webp',
        author: 'editor-1',
        category: 'economy',
        status: 'review',
        publicationStatus: 'draft',
        storyType: 'standard',
        evidenceScore: 80,
        readingTime: 2,
        publishedAt: '',
        createdAt: nowIso,
        updatedAt: nowIso,
        tags: ['economy'],
        blocks: [{ id: 'b1', type: 'paragraph', data: { text: 'Body' } }],
        sources: [],
        claims: [],
        timeline: [],
        faq: [],
        charts: [],
        relatedStoryIds: [],
        relatedEntityIds: [],
        relatedTopicIds: [],
      });
      await store.claimOrCreateRun(
        {
          id: runId,
          idempotencyKey: 'cron-idem-1',
          topic: 'Cron Recovery',
          storyType: 'standard',
          category: 'economy',
          requestedBy: 'editor-1',
          stage: 'publishing',
          version: 1,
          attempts: 1,
          storyId: 'story-cron-1',
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId,
          eventType: 'autopilot.publishing_claimed',
          actorId: 'editor-1',
          fromStage: 'awaiting_human_approval',
          toStage: 'publishing',
          createdAt: nowIso,
        },
      );
      await store.transitionRun(
        runId,
        1,
        { stage: 'published', publishedAt: nowIso },
        {
          runId,
          eventType: 'autopilot.published',
          actorId: 'editor-1',
          fromStage: 'publishing',
          toStage: 'published',
          createdAt: nowIso,
        },
        [
          {
            storyId: 'story-cron-1',
            effectType: 'isr_revalidate_paths',
            effectKey: `autopilot:${runId}:isr_revalidate_paths:story-cron-1`,
            payload: { paths: ['/'] },
          },
        ],
      );

      const reqAuthed = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/recover', {
        headers: { authorization: 'Bearer test-cron-secret' },
      });
      const res200 = await handleAutopilotOutboxRecoverGet(reqAuthed, {
        getStore: () => store,
        getStoryRepo: async () => storyRepo,
      });
      expect(res200.status).toBe(200);
      const body = await res200.json();
      expect(body.claimed).toBe(1);
      expect(body.completed).toBe(1);
      expect((await store.getById(runId))?.postEffectsCompletedAt).toBeDefined();
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevSecret;
    }
  });
});

describe('Issue #156: Research restart hydration and resume idempotency', () => {
  it('Test A: reuses persisted researchProjectId across process restart without creating a duplicate project', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-restart-a-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const failedRun = await runTopicAutopilot({
        topic: 'Restart Hydration Project Reuse',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [],
        researchCore: core1,
        storyRepo,
        store: store1,
      });
      expect(failedRun.stage).toBe('failed');
      expect(failedRun.researchProjectId).toBeDefined();

      // Simulate full process restart: new store, reset singleton, new file repo
      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

      const resumed = await runTopicAutopilot({
        topic: 'Restart Hydration Project Reuse',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
      });

      expect(resumed.id).toBe(failedRun.id);
      expect(resumed.stage).toBe('awaiting_human_approval');
      expect(resumed.researchProjectId).toBe(failedRun.researchProjectId);
      expect(core2.getProjects()).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Test B: resumes run interrupted at research stage without duplicating project or completed research work', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-restart-b-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');
      const { runResearchPipeline } = await import('@/services/intelligence/research/pipeline');

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      await core1.ensureLoaded();
      const project = core1.createProject({
        title: 'Interrupted Research Stage Topic',
        description: 'Pre-created project',
        createdBy: 'writer-1',
      });
      await runResearchPipeline(core1, project.id, {
        triggeredBy: 'writer-1',
        adapters: [new FixtureAdapter()],
      });
      await core1.flush();
      expect(core1.getRuns(project.id)).toHaveLength(1);

      const nowIso = new Date().toISOString();
      const { run: seeded } = await store1.claimOrCreateRun(
        {
          id: 'apr-restart-b',
          idempotencyKey: buildTopicIdempotencyKey('Interrupted Research Stage Topic', 'analysis', 'economy', 'writer-1'),
          topic: 'Interrupted Research Stage Topic',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          stage: 'intake',
          version: 1,
          attempts: 1,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId: 'apr-restart-b',
          eventType: 'autopilot.intake',
          actorId: 'writer-1',
          fromStage: null,
          toStage: 'intake',
          createdAt: nowIso,
        },
      );
      await store1.transitionRun(
        seeded.id,
        seeded.version,
        { stage: 'research', researchProjectId: project.id },
        {
          runId: seeded.id,
          eventType: 'autopilot.research_started',
          actorId: 'writer-1',
          fromStage: 'intake',
          toStage: 'research',
          createdAt: nowIso,
        },
      );

      // Simulate restart at research stage
      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

      const resumed = await runTopicAutopilot({
        topic: 'Interrupted Research Stage Topic',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(resumed.id).toBe('apr-restart-b');
      expect(resumed.stage).toBe('awaiting_human_approval');
      expect(resumed.researchProjectId).toBe(project.id);
      expect(core2.getProjects()).toHaveLength(1);
      // Should reuse completed prior research run rather than duplicating it
      expect(core2.getRuns(project.id)).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Test C: resumes draft_compiled run to awaiting_human_approval without rerunning research or resaving draft', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-restart-c-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const initial = await runTopicAutopilot({
        topic: 'Draft Compiled Resume Topic',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core1,
        storyRepo,
        store: store1,
      });
      expect(initial.stage).toBe('awaiting_human_approval');

      // Seed a run stopped at draft_compiled
      const nowIso = new Date().toISOString();
      const { run: seeded } = await store1.claimOrCreateRun(
        {
          id: 'apr-restart-c',
          idempotencyKey: buildTopicIdempotencyKey('Draft Compiled Only', 'analysis', 'economy', 'writer-1'),
          topic: 'Draft Compiled Only',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          stage: 'intake',
          version: 1,
          attempts: 1,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId: 'apr-restart-c',
          eventType: 'autopilot.intake',
          actorId: 'writer-1',
          fromStage: null,
          toStage: 'intake',
          createdAt: nowIso,
        },
      );
      await store1.transitionRun(
        seeded.id,
        seeded.version,
        {
          stage: 'draft_compiled',
          researchProjectId: initial.researchProjectId,
          researchRunId: initial.researchRunId,
          storyId: initial.storyId,
          storySlug: initial.storySlug,
          sourcesCount: initial.sourcesCount,
          claimsCount: initial.claimsCount,
        },
        {
          runId: seeded.id,
          eventType: 'autopilot.draft_compiled',
          actorId: 'writer-1',
          fromStage: 'intake',
          toStage: 'draft_compiled',
          createdAt: nowIso,
        },
      );

      let saveStoryCalls = 0;
      const origSave = storyRepo.saveStory.bind(storyRepo);
      storyRepo.saveStory = async (...args) => {
        saveStoryCalls += 1;
        return origSave(...args);
      };
      const runsBefore = core1.getRuns(initial.researchProjectId!).length;

      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

      const resumed = await runTopicAutopilot({
        topic: 'Draft Compiled Only',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(resumed.id).toBe('apr-restart-c');
      expect(resumed.stage).toBe('awaiting_human_approval');
      expect(saveStoryCalls).toBe(0);
      await core2.ensureLoaded();
      expect(core2.getRuns(initial.researchProjectId!)).toHaveLength(runsBefore);

      // Review 3: verify recovery after an actual failed repository write (queue not poisoned)
      let shouldFailSave = false;
      const baseRepo = new ResearchFileStateRepository(researchFile);
      const flakyRepo = {
        kind: 'file' as const,
        load: () => baseRepo.load(),
        save: (state: Parameters<typeof baseRepo.save>[0]) => {
          if (shouldFailSave) {
            throw new Error('simulated disk write failure');
          }
          baseRepo.save(state);
        },
      };
      ResearchIntelligenceCore.resetInstance();
      const core3 = ResearchIntelligenceCore.getInstance(flakyRepo);
      await core3.ensureLoaded();
      const extraProject = core3.createProject({
        title: 'Queue Recovery After Write Failure',
        description: 'Verify queue recovers after failed save',
        createdBy: 'writer-1',
      });
      await core3.flush();
      shouldFailSave = true;
      core3.updateProject(extraProject.id, { description: 'Updated before failed flush' });
      await expect(core3.flush()).rejects.toThrow('simulated disk write failure');
      shouldFailSave = false;
      await expect(core3.flush()).resolves.toBeUndefined();

      ResearchIntelligenceCore.resetInstance();
      const core4 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      await core4.ensureLoaded();
      expect(core4.getProject(extraProject.id)?.description).toBe('Updated before failed flush');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Test D: does not republish or rerun research for an already published run', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-restart-d-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const run = await runTopicAutopilot({
        topic: 'Already Published Idempotency',
        storyType: 'standard',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core1,
        storyRepo,
        store: store1,
      });

      const draft = (await storyRepo.getStory(run.storyId!))!;
      const enriched = {
        ...draft,
        summary: 'Comprehensive editorial summary covering published idempotency verification and primary sources.',
        heroImage: '/images/stories/india-us-steel.webp',
        heroImageAlt: 'Port cargo containers representing India-US steel trade.',
        author: 'writer-1',
        readingTime: 2,
        sources: [
          {
            id: 'src-pub-d1',
            title: 'Ministry of Commerce Official Release',
            url: 'https://commerce.gov.in/steel-tariff-2026',
            accessedAt: new Date().toISOString(),
            tier: 1 as const,
            publisher: 'Ministry of Commerce',
            sourceType: 'official' as const,
          },
        ],
        claims: [
          {
            id: 'clm-pub-d1',
            claim: 'India and US negotiated quota exemptions on specialty steel.',
            data: '25% tariff quota exemption',
            source: 'Ministry of Commerce',
            sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
            archiveId: 'arch-commerce-001',
            isLegacy: false,
            tier: 1 as const,
            confidence: 95,
            status: 'verified' as const,
            sourceId: 'src-pub-d1',
          },
        ],
      };
      const audit = createValidGoldStandardAudit(enriched);
      await storyRepo.saveStory({
        ...enriched,
        goldStandardAudit: audit,
        contentFingerprint: audit.contentFingerprint,
      });

      const mockVaultPass = {
        getArtifactMetadata: async (id: string) => ({
          id,
          byteLength: 2048,
          preservationState: 'preserved' as const,
          retentionState: 'verified' as const,
        }),
        verifyCryptographicIntegrity: async () => true,
      };

      const { run: published } = await approveAndPublishAutopilotRun(
        run.id,
        EDITOR_PRINCIPAL,
        storyRepo,
        store1,
        { now: new Date(), vault: mockVaultPass },
      );
      expect(published.stage).toBe('published');
      const runsBefore = core1.getRuns(run.researchProjectId!).length;

      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

      const retried = await runTopicAutopilot({
        topic: 'Already Published Idempotency',
        storyType: 'standard',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(retried.id).toBe(published.id);
      expect(retried.stage).toBe('published');
      expect(retried.version).toBe(published.version);
      await core2.ensureLoaded();
      expect(core2.getRuns(run.researchProjectId!)).toHaveLength(runsBefore);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Test E: fails safely with a recoverable error when referenced researchProjectId is missing after restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-restart-e-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const emptyResearchFile = path.join(tmpDir, 'research-missing.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      const nowIso = new Date().toISOString();
      const { run: seeded } = await store1.claimOrCreateRun(
        {
          id: 'apr-restart-e',
          idempotencyKey: buildTopicIdempotencyKey('Missing Research Project', 'analysis', 'economy', 'writer-1'),
          topic: 'Missing Research Project',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          stage: 'intake',
          version: 1,
          attempts: 1,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId: 'apr-restart-e',
          eventType: 'autopilot.intake',
          actorId: 'writer-1',
          fromStage: null,
          toStage: 'intake',
          createdAt: nowIso,
        },
      );
      await store1.transitionRun(
        seeded.id,
        seeded.version,
        { stage: 'failed', researchProjectId: 'rp_nonexistent_123', lastError: 'prior crash' },
        {
          runId: seeded.id,
          eventType: 'autopilot.failed',
          actorId: 'writer-1',
          fromStage: 'intake',
          toStage: 'failed',
          createdAt: nowIso,
        },
      );

      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(emptyResearchFile));

      const resumed = await runTopicAutopilot({
        topic: 'Missing Research Project',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(resumed.id).toBe('apr-restart-e');
      expect(resumed.stage).toBe('failed');
      expect(resumed.researchProjectId).toBe('rp_nonexistent_123');
      expect(resumed.lastError).toContain('rp_nonexistent_123');
      expect(core2.getProjects()).toHaveLength(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Review 1: reuses deterministic researchProjectId when crash occurs after core.flush() before run linkage', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-review1-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const baseStore = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      // Simulate crash on transitionRun right after core.flush() persists the new project
      const crashingStore: TopicAutopilotStore = {
        claimOrCreateRun: (...args) => baseStore.claimOrCreateRun(...args),
        getById: (...args) => baseStore.getById(...args),
        getByIdempotencyKey: (...args) => baseStore.getByIdempotencyKey(...args),
        listRuns: (...args) => baseStore.listRuns(...args),
        getAuditEvents: (...args) => baseStore.getAuditEvents(...args),
        claimNextOutboxBatch: (...args) => baseStore.claimNextOutboxBatch(...args),
        completeOutboxEntry: (...args) => baseStore.completeOutboxEntry(...args),
        failOutboxEntry: (...args) => baseStore.failOutboxEntry(...args),
        requeueDeadLetterOutboxEntry: (...args) => baseStore.requeueDeadLetterOutboxEntry(...args),
        listOutboxEntries: (...args) => baseStore.listOutboxEntries(...args),
        transitionRun: async () => {
          throw new AutopilotPersistenceError('simulated crash before run linkage');
        },
      };

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      await expect(
        runTopicAutopilot({
          topic: 'India US Steel Tariff Negotiations',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          adapters: [new FixtureAdapter()],
          researchCore: core1,
          storyRepo,
          store: crashingStore,
        }),
      ).rejects.toThrow('simulated crash before run linkage');

      // Project was durably persisted even though StoryProductionRun stayed at 'intake' with no researchProjectId
      expect(core1.getProjects()).toHaveLength(1);
      const persistedProjectId = core1.getProjects()[0].id;

      // Restart with healthy store and fresh core
      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const resumed = await runTopicAutopilot({
        topic: 'India US Steel Tariff Negotiations',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(resumed.stage).toBe('awaiting_human_approval');
      expect(resumed.researchProjectId).toBe(persistedProjectId);
      expect(core2.getProjects()).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Review 2: does not treat PARTIAL research as complete on resume and avoids duplicating sources, claims, or evidence', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-review2-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo = new MemoryStoryService();
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');
      const { runResearchPipeline } = await import('@/services/intelligence/research/pipeline');

      const fixture = new FixtureAdapter();
      const partialAdapter = {
        id: 'partial-fixture',
        name: 'Partial Fixture Adapter',
        supportedTypes: fixture.supportedTypes,
        discover: async (query: Parameters<typeof fixture.discover>[0], ctx: Parameters<typeof fixture.discover>[1]) => {
          const res = await fixture.discover(query, ctx);
          return {
            items: res.items.map((item) => ({ ...item, adapter: 'partial-fixture' })),
            errors: ['upstream timeout on secondary feed'],
          };
        },
        fetch: fixture.fetch.bind(fixture),
      };

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      await core1.ensureLoaded();
      const project = core1.createProject({
        title: 'India US Steel Tariff Negotiations',
        description: 'Partial research resume check',
        createdBy: 'writer-1',
      });
      const partialRun = await runResearchPipeline(core1, project.id, {
        triggeredBy: 'writer-1',
        adapters: [partialAdapter],
      });
      expect(partialRun.status).toBe('PARTIAL');
      const sourcesAfterPartial = core1.getSources(project.id).length;
      const claimsAfterPartial = core1.getClaims(project.id).length;
      const evidenceAfterPartial = core1.snapshot().evidence.filter((e) => e.projectId === project.id).length;
      expect(sourcesAfterPartial).toBeGreaterThan(0);
      expect(claimsAfterPartial).toBeGreaterThan(0);

      const nowIso = new Date().toISOString();
      const { run: seeded } = await store1.claimOrCreateRun(
        {
          id: 'apr-review2-partial',
          idempotencyKey: buildTopicIdempotencyKey('India US Steel Tariff Negotiations', 'analysis', 'economy', 'writer-1'),
          topic: 'India US Steel Tariff Negotiations',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          stage: 'intake',
          version: 1,
          attempts: 1,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId: 'apr-review2-partial',
          eventType: 'autopilot.intake',
          actorId: 'writer-1',
          fromStage: null,
          toStage: 'intake',
          createdAt: nowIso,
        },
      );
      await store1.transitionRun(
        seeded.id,
        seeded.version,
        { stage: 'research', researchProjectId: project.id },
        {
          runId: seeded.id,
          eventType: 'autopilot.research_started',
          actorId: 'writer-1',
          fromStage: 'intake',
          toStage: 'research',
          createdAt: nowIso,
        },
      );

      // Restart with healthy FixtureAdapter: PARTIAL must NOT be skipped
      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const resumed = await runTopicAutopilot({
        topic: 'India US Steel Tariff Negotiations',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo,
        store: store2,
        resume: true,
      });

      expect(resumed.stage).toBe('awaiting_human_approval');
      const runs = core2.getRuns(project.id);
      expect(runs).toHaveLength(2);
      expect(runs[1].status).toBe('COMPLETED');
      expect(core2.getSources(project.id)).toHaveLength(sourcesAfterPartial);
      expect(core2.getClaims(project.id)).toHaveLength(claimsAfterPartial);
      expect(core2.snapshot().evidence.filter((e) => e.projectId === project.id)).toHaveLength(
        evidenceAfterPartial,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('restores draft_compiled run using a newly initialized durable file-backed story repository across restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbos-durable-draft-'));
    const storeFile = path.join(tmpDir, 'autopilot.json');
    const researchFile = path.join(tmpDir, 'research.json');
    const storiesFile = path.join(tmpDir, 'stories.json');

    const createDurableStoryRepo = (filePath: string) => {
      const initial = fs.existsSync(filePath)
        ? (JSON.parse(fs.readFileSync(filePath, 'utf8')) as Awaited<ReturnType<MemoryStoryService['getStories']>>['data'])
        : [];
      const inner = new MemoryStoryService(initial);
      const origSave = inner.saveStory.bind(inner);
      inner.saveStory = async (
        story: Parameters<MemoryStoryService['saveStory']>[0],
        options?: Parameters<MemoryStoryService['saveStory']>[1],
      ) => {
        const saved = await origSave(story, options);
        const all = await inner.getStories();
        fs.writeFileSync(filePath, JSON.stringify(all.data, null, 2), 'utf8');
        return saved;
      };
      return inner;
    };

    try {
      const store1 = new FileTopicAutopilotStore(storeFile);
      const storyRepo1 = createDurableStoryRepo(storiesFile);
      const { ResearchFileStateRepository } = await import('@/services/intelligence/research/persistence');

      ResearchIntelligenceCore.resetInstance();
      const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
      const initial = await runTopicAutopilot({
        topic: 'India US Steel Tariff Negotiations',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core1,
        storyRepo: storyRepo1,
        store: store1,
      });
      expect(initial.stage).toBe('awaiting_human_approval');
      expect(fs.existsSync(storiesFile)).toBe(true);

      // Seed a run stopped at draft_compiled pointing to the durably persisted draft story
      const nowIso = new Date().toISOString();
      const { run: seeded } = await store1.claimOrCreateRun(
        {
          id: 'apr-durable-draft',
          idempotencyKey: buildTopicIdempotencyKey('Durable Draft Restoration', 'analysis', 'economy', 'writer-1'),
          topic: 'Durable Draft Restoration',
          storyType: 'analysis',
          category: 'economy',
          requestedBy: 'writer-1',
          stage: 'intake',
          version: 1,
          attempts: 1,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId: 'apr-durable-draft',
          eventType: 'autopilot.intake',
          actorId: 'writer-1',
          fromStage: null,
          toStage: 'intake',
          createdAt: nowIso,
        },
      );
      await store1.transitionRun(
        seeded.id,
        seeded.version,
        {
          stage: 'draft_compiled',
          researchProjectId: initial.researchProjectId,
          researchRunId: initial.researchRunId,
          storyId: initial.storyId,
          storySlug: initial.storySlug,
          sourcesCount: initial.sourcesCount,
          claimsCount: initial.claimsCount,
        },
        {
          runId: seeded.id,
          eventType: 'autopilot.draft_compiled',
          actorId: 'writer-1',
          fromStage: 'intake',
          toStage: 'draft_compiled',
          createdAt: nowIso,
        },
      );

      const runsBefore = core1.getRuns(initial.researchProjectId!).length;

      // Full simulated restart: brand-new durable storyRepo2, store2, and core2
      ResearchIntelligenceCore.resetInstance();
      const store2 = new FileTopicAutopilotStore(storeFile);
      const storyRepo2 = createDurableStoryRepo(storiesFile);
      const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

      let saveStoryCalls = 0;
      const origSave2 = storyRepo2.saveStory;
      storyRepo2.saveStory = async (...args) => {
        saveStoryCalls += 1;
        return origSave2(...args);
      };

      const resumed = await runTopicAutopilot({
        topic: 'Durable Draft Restoration',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'writer-1',
        adapters: [new FixtureAdapter()],
        researchCore: core2,
        storyRepo: storyRepo2,
        store: store2,
        resume: true,
      });

      expect(resumed.id).toBe('apr-durable-draft');
      expect(resumed.stage).toBe('awaiting_human_approval');
      expect(saveStoryCalls).toBe(0);
      const restoredDraft = await storyRepo2.getStory(initial.storyId!);
      expect(restoredDraft?.id).toBe(initial.storyId);
      await core2.ensureLoaded();
      expect(core2.getRuns(initial.researchProjectId!)).toHaveLength(runsBefore);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Issue #156 (F-05): Publication & crash-recovery authorization hardening', () => {
  const mockVaultPass = {
    getArtifactMetadata: async (id: string) => ({
      id,
      byteLength: 2048,
      preservationState: 'preserved' as const,
      retentionState: 'verified' as const,
    }),
    verifyCryptographicIntegrity: async () => true,
  };

  async function seedReadyRun(store: InMemoryTopicAutopilotStore, storyRepo: MemoryStoryService, suffix: string) {
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));
    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'standard',
      category: 'economy',
      requestedBy: `reporter-${suffix}`,
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });
    expect(run.stage).toBe('awaiting_human_approval');
    const draft = (await storyRepo.getStory(run.storyId!))!;
    const enriched = {
      ...draft,
      status: 'review' as const,
      summary: 'Comprehensive editorial summary covering India-US steel tariff negotiations and verified trade impacts.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Cargo containers at port.',
      readingTime: 2,
      sources: [
        {
          id: `src-f05-${suffix}`,
          title: 'Ministry of Commerce Official Release',
          url: 'https://commerce.gov.in/steel-tariff-2026',
          accessedAt: new Date().toISOString(),
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: `clm-f05-${suffix}`,
          claim: 'India and US negotiated quota exemptions on specialty steel.',
          data: '25% tariff quota exemption',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/steel-tariff-2026',
          archiveId: 'arch-commerce-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: `src-f05-${suffix}`,
        },
      ],
    };
    const audit = createValidGoldStandardAudit(enriched);
    await storyRepo.saveStory({
      ...enriched,
      goldStandardAudit: audit,
      contentFingerprint: audit.contentFingerprint,
    });
    return run;
  }

  it('rejects null, unauthorized writer, and suspended editor on normal approval without mutating run or story', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const run = await seedReadyRun(store, storyRepo, 'normal');
    const initialVersion = (await store.getById(run.id))!.version;

    for (const actor of [null, REPORTER_PRINCIPAL, SUSPENDED_EDITOR] as const) {
      const res = await approveAndPublishAutopilotRun(run.id, actor, storyRepo, store, {
        vault: mockVaultPass as never,
      });
      expect(res.decision.allowed).toBe(false);
      expect(res.decision.httpStatus).toBe(actor === null ? 401 : 403);
      const current = await store.getById(run.id);
      expect(current?.stage).toBe('awaiting_human_approval');
      expect(current?.version).toBe(initialVersion);
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('review');
    }

    const approved = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store, {
      vault: mockVaultPass as never,
    });
    expect(approved.decision.allowed).toBe(true);
    expect(approved.decision.httpStatus).toBe(200);
    expect(approved.run.stage).toBe('published');
    expect((await storyRepo.getStory(run.storyId!))?.status).toBe('published');
  });

  it('enforces RBAC & suspension checks on Outbox crash-recovery branch without mutating state', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const run = await seedReadyRun(store, storyRepo, 'outbox-auth');

    // Simulate crash after story saved & run transitioned to 'published' with pending outbox, before dispatch
    const story = (await storyRepo.getStory(run.storyId!))!;
    const preDecision = await evaluatePublicationContractAsync(
      story,
      { ...story, status: 'published', publishedAt: new Date().toISOString() },
      EDITOR_PRINCIPAL,
      { vault: mockVaultPass as never },
    );
    expect(preDecision.error).toBeUndefined();
    expect(preDecision.allowed).toBe(true);
    await storyRepo.saveStory(preDecision.updatedStory!, { publicationToken: preDecision.publicationToken! });
    const crashedRun = await store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'published',
        approvedBy: EDITOR_PRINCIPAL.userId,
        approvedDecision: 'approved',
        approvedAt: new Date().toISOString(),
        publishedAt: preDecision.updatedStory!.publishedAt,
      },
      {
        runId: run.id,
        eventType: 'autopilot.published',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: 'awaiting_human_approval',
        toStage: 'published',
        createdAt: new Date().toISOString(),
      },
      [
        {
          storyId: story.id,
          effectType: 'isr_revalidate_paths',
          effectKey: `isr:${story.id}`,
          payload: { paths: [`/story/${story.slug}`] },
        },
      ],
    );

    let dispatchCalls = 0;
    for (const actor of [null, REPORTER_PRINCIPAL, SUSPENDED_EDITOR] as const) {
      const res = await approveAndPublishAutopilotRun(crashedRun.id, actor, storyRepo, store, {
        dispatchEffect: async () => { dispatchCalls++; },
      });
      expect(res.decision.allowed).toBe(false);
      expect(res.decision.httpStatus).toBe(actor === null ? 401 : 403);
      expect(dispatchCalls).toBe(0);
      const current = await store.getById(crashedRun.id);
      expect(current?.postEffectsCompletedAt).toBeUndefined();
    }

    // Valid authorized active editor completes recovery, and repeated approval returns 409
    const recovered = await approveAndPublishAutopilotRun(crashedRun.id, EDITOR_PRINCIPAL, storyRepo, store, {
      dispatchEffect: async () => { dispatchCalls++; },
    });
    expect(recovered.decision.allowed).toBe(true);
    expect(recovered.run.postEffectsCompletedAt).toBeDefined();
    expect(dispatchCalls).toBe(1);

    const replay = await approveAndPublishAutopilotRun(crashedRun.id, EDITOR_PRINCIPAL, storyRepo, store);
    expect(replay.decision.allowed).toBe(false);
    expect(replay.decision.httpStatus).toBe(409);
  });

  it('enforces RBAC & suspension checks on Boundary E crash-recovery branch without mutating state', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const run = await seedReadyRun(store, storyRepo, 'boundary-e-auth');

    const story = (await storyRepo.getStory(run.storyId!))!;
    const preDecision = await evaluatePublicationContractAsync(
      story,
      { ...story, status: 'published', publishedAt: new Date().toISOString() },
      EDITOR_PRINCIPAL,
      { vault: mockVaultPass as never },
    );
    expect(preDecision.error).toBeUndefined();
    expect(preDecision.allowed).toBe(true);
    await storyRepo.saveStory(preDecision.updatedStory!, { publicationToken: preDecision.publicationToken! });
    const publishingRun = await store.transitionRun(
      run.id,
      run.version,
      { stage: 'publishing' },
      {
        runId: run.id,
        eventType: 'autopilot.publishing_claimed',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: 'awaiting_human_approval',
        toStage: 'publishing',
        createdAt: new Date().toISOString(),
      },
    );

    for (const actor of [null, REPORTER_PRINCIPAL, SUSPENDED_EDITOR] as const) {
      const res = await approveAndPublishAutopilotRun(publishingRun.id, actor, storyRepo, store);
      expect(res.decision.allowed).toBe(false);
      expect(res.decision.httpStatus).toBe(actor === null ? 401 : 403);
      const current = await store.getById(publishingRun.id);
      expect(current?.stage).toBe('publishing');
      expect(current?.approvedBy).toBeUndefined();
      expect(current?.version).toBe(publishingRun.version);
    }

    const reconciled = await approveAndPublishAutopilotRun(publishingRun.id, EDITOR_PRINCIPAL, storyRepo, store);
    expect(reconciled.decision.allowed).toBe(true);
    expect(reconciled.run.stage).toBe('published');
    expect(reconciled.run.approvedBy).toBe(EDITOR_PRINCIPAL.userId);
  });
});

describe('Wave 6 — F-01, F-09, F-10, F-12 Regression Suite', () => {
  const wave6VaultPass = {
    getArtifactMetadata: vi.fn(async (id: string) => ({
      id,
      byteLength: 2048,
      preservationState: 'preserved' as const,
      retentionState: 'verified' as const,
    })),
    verifyCryptographicIntegrity: vi.fn(async () => true),
  };

  async function seedWave6Run(
    store: InMemoryTopicAutopilotStore,
    storyRepo: MemoryStoryService,
    topicSuffix: string,
  ) {
    const run = await runTopicAutopilot({
      topic: `Wave 6 Policy Audit ${topicSuffix}`,
      storyType: 'standard',
      category: 'economy',
      requestedBy: REPORTER_PRINCIPAL.userId,
      adapters: [new FixtureAdapter()],
      storyRepo,
      store,
    });
    const draft = (await storyRepo.getStory(run.storyId!))!;
    const enriched = {
      ...draft,
      status: 'review' as const,
      summary: 'Comprehensive editorial summary covering Wave 6 policy audit and verified primary records.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Verified policy chart.',
      readingTime: 2,
      sources: [
        {
          id: `src-w6-${topicSuffix}`,
          title: 'Ministry of Commerce Official Release',
          url: 'https://commerce.gov.in/wave6-audit',
          accessedAt: new Date().toISOString(),
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: `clm-w6-${topicSuffix}`,
          claim: 'Verified policy outlay matched primary official budget documentation.',
          data: 'Verified budget line item',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/wave6-audit',
          archiveId: 'arch-w6-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: `src-w6-${topicSuffix}`,
        },
      ],
    };
    const audit = createValidGoldStandardAudit(enriched);
    await storyRepo.saveStory({
      ...enriched,
      goldStandardAudit: audit,
      contentFingerprint: audit.contentFingerprint,
    });
    return run;
  }

  it('F-01: RepositoryFactory fails closed on DATA_PROVIDER=memory and defaults to supabase in production', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origProvider = process.env.DATA_PROVIDER;
    const origPhase = process.env.NEXT_PHASE;
    try {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.NEXT_PHASE;

      process.env.DATA_PROVIDER = 'memory';
      expect(() => RepositoryFactory.getStoryRepository()).toThrow(/\[FATAL_CONFIG\]/);

      delete process.env.DATA_PROVIDER;
      const repo = RepositoryFactory.getStoryRepository();
      expect(repo).toBeInstanceOf(SupabaseStoryRepository);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
      if (origProvider === undefined) delete process.env.DATA_PROVIDER;
      else process.env.DATA_PROVIDER = origProvider;
      if (origPhase === undefined) delete process.env.NEXT_PHASE;
      else process.env.NEXT_PHASE = origPhase;
    }
  });

  it('F-09: approveAndPublishAutopilotRun rejects active publishing lease (409) and uses saveStoryOCC', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const run = await seedWave6Run(store, storyRepo, 'f09-occ-lease');

    // Simulate another worker actively holding the publishing lease before story status flips
    const publishingRun = await store.transitionRun(
      run.id,
      run.version,
      { stage: 'publishing' },
      {
        runId: run.id,
        eventType: 'autopilot.publishing_claimed',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: 'awaiting_human_approval',
        toStage: 'publishing',
        createdAt: new Date().toISOString(),
      },
    );

    const leaseConflict = await approveAndPublishAutopilotRun(publishingRun.id, EDITOR_PRINCIPAL, storyRepo, store, {
      vault: wave6VaultPass as never,
    });
    expect(leaseConflict.decision.allowed).toBe(false);
    expect(leaseConflict.decision.httpStatus).toBe(409);

    // Reset to awaiting_human_approval and verify saveStoryOCC is invoked with evidenceVersion
    const readyRun = await store.transitionRun(
      publishingRun.id,
      publishingRun.version,
      { stage: 'awaiting_human_approval' },
      {
        runId: publishingRun.id,
        eventType: 'autopilot.lease_released',
        actorId: 'system',
        fromStage: 'publishing',
        toStage: 'awaiting_human_approval',
        createdAt: new Date().toISOString(),
      },
    );

    const saveStoryOCCSpy = vi.fn(async () => {
      throw new Error('OCC_FAILURE: concurrent story modification detected');
    });
    const occRepo = {
      ...storyRepo,
      getStory: storyRepo.getStory.bind(storyRepo),
      saveStory: storyRepo.saveStory.bind(storyRepo),
      saveStoryOCC: saveStoryOCCSpy,
    };

    await expect(
      approveAndPublishAutopilotRun(readyRun.id, EDITOR_PRINCIPAL, occRepo as never, store, {
        vault: wave6VaultPass as never,
      }),
    ).rejects.toThrow(/OCC_FAILURE/);
    expect(saveStoryOCCSpy).toHaveBeenCalledTimes(1);
    const currentStory = await storyRepo.getStory(readyRun.storyId!);
    expect(saveStoryOCCSpy.mock.calls[0][1]).toBe(currentStory?.version ?? 1);
  });

  it('F-10: compiled draft maps source types faithfully, ranks verified claims, and emits key-numbers block', async () => {
    ResearchIntelligenceCore.resetInstance();
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository('memory'));
    const topic = 'India Semiconductor Mission Outlay Audit';

    const govUrl = 'https://pib.gov.in/semiconductor-1';
    const newsUrl = 'https://reuters.com/semiconductor-2';
    const acadUrl = 'https://arxiv.org/abs/2601.00001';

    const extraClaims = Array.from(
      { length: 12 },
      (_, i) => `Single-source wafer fab metric ${i + 1} reached ${100 + i} million units in 2025.`,
    ).join(' ');

    const adapter = {
      id: 'f10-mock',
      name: 'F-10 Mock Adapter',
      capabilities: ['discover', 'fetch'] as const,
      supports: () => true,
      discover: async () => ({
        items: [
          {
            url: govUrl,
            title: 'PIB Semiconductor Release',
            publisher: 'PIB',
            sourceType: 'GOVERNMENT' as const,
            sourceClass: 'OFFICIAL' as const,
            snippet: 'India Semiconductor Mission Phase 1 outlay audit.',
            relevanceScore: 0.95,
            adapter: 'f10-mock',
          },
          {
            url: newsUrl,
            title: 'Reuters Semiconductor Analysis',
            publisher: 'Reuters',
            sourceType: 'NEWS' as const,
            sourceClass: 'PRIMARY' as const,
            snippet: 'India Semiconductor Mission subsidy disbursements.',
            relevanceScore: 0.85,
            adapter: 'f10-mock',
          },
          {
            url: acadUrl,
            title: 'Academic Fab Capacity Study',
            publisher: 'arXiv',
            sourceType: 'ACADEMIC' as const,
            sourceClass: 'SECONDARY' as const,
            snippet: 'India Semiconductor Mission wafer yield analysis.',
            relevanceScore: 0.8,
            adapter: 'f10-mock',
          },
        ],
        errors: [],
      }),
      fetch: async (url: string) => {
        if (url === govUrl || url === newsUrl) {
          return {
            url,
            text: 'India Semiconductor Mission approved 76000 crore in Phase 1 capital subsidies across four fabrication units.',
            format: 'HTML' as const,
            title: url === govUrl ? 'PIB Semiconductor Release' : 'Reuters Semiconductor Analysis',
          };
        }
        return {
          url,
          text: extraClaims,
          format: 'HTML' as const,
          title: 'Academic Fab Capacity Study',
        };
      },
    };

    const run = await runTopicAutopilot({
      topic,
      storyType: 'analysis',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [adapter as never],
      storyRepo,
      store,
      researchCore: core,
    });

    const story = await storyRepo.getStory(run.storyId!);
    expect(run.lastError).toBeUndefined();
    expect(run.stage).toBe('awaiting_human_approval');
    expect(story).toBeDefined();
    expect(story?.sources?.find((s) => s.url === govUrl)?.sourceType).toBe('official');
    expect(story?.sources?.find((s) => s.url === newsUrl)?.sourceType).toBe('news');
    expect(story?.sources?.find((s) => s.url === acadUrl)?.sourceType).toBe('academic');
    expect(story?.claims?.some((c) => c.status === 'verified')).toBe(true);
    expect(story?.claims?.[0]?.status).toBe('verified');
    expect(story?.blocks?.some((b) => b.type === 'key-numbers')).toBe(true);
  });

  it('F-12: enforces rate limiting on POST /autopilot and RBAC on run inspection and outbox DLQ/requeue routes', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const storyRepo = new MemoryStoryService();
    const run = await seedWave6Run(store, storyRepo, 'f12-ops');

    // 1. Rate-limit enforcement on POST /api/v2/newsroom/autopilot
    const postReq = new NextRequest('http://localhost/api/v2/newsroom/autopilot', {
      method: 'POST',
      body: JSON.stringify({ topic: 'Rate Limited Topic Check' }),
      headers: { 'content-type': 'application/json' },
    });
    const throttledRes = await handleAutopilotPost(postReq, {
      getPrincipal: async () => REPORTER_PRINCIPAL,
      getStore: () => store,
      getStoryRepo: async () => storyRepo,
      rateLimiter: {
        checkLimit: async () => ({
          allowed: false,
          remaining: 0,
          limit: 5,
          resetAt: Date.now() + 60_000,
          retryAfterSeconds: 60,
          tier: 'intelligence',
        }),
        create429Response: () => NextResponse.json({ error: 'rate_limit_exceeded' }, { status: 429 }),
      },
    });
    expect(throttledRes.status).toBe(429);

    // 2. GET /api/v2/newsroom/autopilot/[id] RBAC: unauthenticated 401, reporter-1 owner 200, other reporter 403, editor 200
    const getReq = new NextRequest(`http://localhost/api/v2/newsroom/autopilot/${run.id}`);
    expect((await handleAutopilotRunGet(getReq, run.id, { getPrincipal: async () => null, getStore: () => store })).status).toBe(401);
    const otherReporter: Principal = { ...REPORTER_PRINCIPAL, userId: 'reporter-other' };
    expect((await handleAutopilotRunGet(getReq, run.id, { getPrincipal: async () => otherReporter, getStore: () => store })).status).toBe(403);
    const ownerRes = await handleAutopilotRunGet(getReq, run.id, { getPrincipal: async () => REPORTER_PRINCIPAL, getStore: () => store });
    expect(ownerRes.status).toBe(200);
    const ownerBody = await ownerRes.json();
    expect(ownerBody.run.id).toBe(run.id);
    expect(Array.isArray(ownerBody.auditEvents)).toBe(true);
    expect((await handleAutopilotRunGet(getReq, run.id, { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => store })).status).toBe(200);

    // 3. DLQ & requeue endpoints enforce editor+ RBAC and delegate to store
    const dlqReq = new NextRequest('http://localhost/api/v2/newsroom/autopilot/outbox/dlq');
    expect((await handleAutopilotOutboxDlqGet(dlqReq, { getPrincipal: async () => REPORTER_PRINCIPAL, getStore: () => store })).status).toBe(403);
    expect((await handleAutopilotOutboxDlqGet(dlqReq, { getPrincipal: async () => SUSPENDED_EDITOR, getStore: () => store })).status).toBe(403);

    const effectId = '11111111-1111-4111-8111-111111111111';
    const dlqStore: TopicAutopilotStore = {
      ...store,
      getById: store.getById.bind(store),
      getAuditEvents: store.getAuditEvents.bind(store),
      listDeadLetterOutboxEffects: async () => [
        {
          id: effectId,
          runId: run.id,
          effectType: 'event_bus_publish',
          idempotencyKey: 'key-1',
          payload: {},
          status: 'dead_letter',
          attempts: 5,
          maxAttempts: 5,
          nextAttemptAt: new Date().toISOString(),
          claimGeneration: 5,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      requeueOutboxEffect: async (id, actorId) => ({
        id,
        runId: run.id,
        effectType: 'event_bus_publish',
        idempotencyKey: 'key-1',
        payload: { requeuedBy: actorId },
        status: 'pending',
        attempts: 0,
        maxAttempts: 5,
        nextAttemptAt: new Date().toISOString(),
        claimGeneration: 5,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    };
    const dlqOk = await handleAutopilotOutboxDlqGet(dlqReq, { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => dlqStore });
    expect(dlqOk.status).toBe(200);
    expect((await dlqOk.json()).entries).toHaveLength(1);

    const requeueReq = new NextRequest(`http://localhost/api/v2/newsroom/autopilot/outbox/${effectId}/requeue`, { method: 'POST' });
    expect((await handleAutopilotOutboxRequeuePost(requeueReq, effectId, { getPrincipal: async () => REPORTER_PRINCIPAL, getStore: () => dlqStore })).status).toBe(403);
    const requeueOk = await handleAutopilotOutboxRequeuePost(requeueReq, effectId, { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => dlqStore });
    expect(requeueOk.status).toBe(200);
    expect((await requeueOk.json()).entry.status).toBe('pending');
  });
});
