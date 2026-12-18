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
  SupabaseTopicAutopilotStore,
  approveAndPublishAutopilotRun,
  cancelAutopilotRun,
  createTopicAutopilotStore,
  dispatchDurableOutboxEffects,
  recoverPendingAutopilotOutbox,
  runTopicAutopilot,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { handleAutopilotPost } from '@/app/api/v2/newsroom/autopilot/handlers';
import { handleAutopilotApprovePost } from '@/app/api/v2/newsroom/autopilot/[id]/approve/handlers';
import { handleAutopilotCancelPost } from '@/app/api/v2/newsroom/autopilot/[id]/cancel/handlers';
import { handleAutopilotOutboxRecoverGet } from '@/app/api/v2/newsroom/autopilot/outbox/recover/handlers';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import { FixtureAdapter } from '@/services/intelligence/research/adapters/fixture';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { createResearchStateRepository } from '@/services/intelligence/research/persistence';
import { createValidGoldStandardAudit, type ReviewPhaseId } from '@/lib/editorial/gold-standard-review';
import { buildPassingChecklistResponses, type ReviewerProfileType } from '@/lib/editorial/gsr-governance';
import { GsrLedgerService, InMemoryGsrLedgerRepository } from '@/services/editorial/gsr-ledger.service';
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
        claimPublishRun: baseStoreA.claimPublishRun.bind(baseStoreA),
        getOutboxEffects: baseStoreA.getOutboxEffects.bind(baseStoreA),
        claimOutboxEffects: baseStoreA.claimOutboxEffects.bind(baseStoreA),
        completeOutboxEffect: baseStoreA.completeOutboxEffect.bind(baseStoreA),
        failOutboxEffect: baseStoreA.failOutboxEffect.bind(baseStoreA),
        transitionRun: async (id, ver, patch, ev, outbox, opts) => {
          if (patch.stage === 'failed') throw new Error('HARD_PROCESS_EXIT');
          return baseStoreA.transitionRun(id, ver, patch, ev, outbox, opts);
        },
      };
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, crashRepoA, killBeforeFailStore, { vault: mockVault }),
      ).rejects.toThrow('HARD_PROCESS_EXIT');

      const restartedA = new FileTopicAutopilotStore(fileA);
      const stuckA = await restartedA.getById(run.id);
      expect(stuckA?.stage).toBe('publishing');
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('review');

      // Active unexpired 'publishing' lease must reject immediate competing takeover
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, restartedA, { vault: mockVault }),
      ).rejects.toThrow(ConcurrentAutopilotTransitionError);

      let effectsA = 0;
      const recoveredA = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, restartedA, {
        now: new Date(Date.now() + 65_000),
        vault: mockVault,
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
        transitionRun: async (id, ver, patch, ev, outbox, opts) => {
          if (patch.stage === 'published') throw new Error('HARD_KILL_AFTER_SAVE_STORY');
          return baseStoreB.transitionRun(id, ver, patch, ev, outbox, opts);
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

      process.env.CRON_SECRET = 'test-cron-secret';
      expect((await handleAutopilotOutboxRecoverGet(reqNoAuth)).status).toBe(401);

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

  it('cancels an un-published run with audit trail and refuses to cancel published runs', async () => {
    const store = new InMemoryTopicAutopilotStore();
    const run = await store.claimOrCreateRun(
      {
        id: '11111111-1111-4111-8111-111111111111',
        idempotencyKey: 'cancel_1',
        topic: 'Cancellation Test Topic',
        storyType: 'briefing',
        category: 'policy',
        requestedBy: EDITOR_PRINCIPAL.userId,
        stage: 'intake',
        version: 1,
        attempts: 1,
        sourcesCount: 0,
        claimsCount: 0,
        contradictionsCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        runId: '11111111-1111-4111-8111-111111111111',
        eventType: 'autopilot.intake',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: null,
        toStage: 'intake',
        createdAt: new Date().toISOString(),
      },
    );

    const { run: createdRun } = run;
    const cancelRes = await handleAutopilotCancelPost(
      new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/${createdRun.id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Insufficient primary sources' }),
      }),
      createdRun.id,
      {
        getPrincipal: async () => EDITOR_PRINCIPAL,
        getStore: () => store,
      },
    );
    expect(cancelRes.status).toBe(200);
    const body = await cancelRes.json();
    expect(body.ok).toBe(true);
    expect(body.run.stage).toBe('blocked');
    expect(body.run.approvedDecision).toBe('rejected');

    // A published run cannot be cancelled
    const { run: pubRun } = await store.claimOrCreateRun(
      {
        id: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: 'cancel_pub_1',
        topic: 'Published Run',
        storyType: 'briefing',
        category: 'policy',
        requestedBy: EDITOR_PRINCIPAL.userId,
        stage: 'intake',
        version: 1,
        attempts: 1,
        sourcesCount: 0,
        claimsCount: 0,
        contradictionsCount: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      {
        runId: '22222222-2222-4222-8222-222222222222',
        eventType: 'autopilot.intake',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: null,
        toStage: 'intake',
        createdAt: new Date().toISOString(),
      },
    );
    await store.transitionRun(
      pubRun.id,
      1,
      { stage: 'published', publishedAt: new Date().toISOString() },
      {
        runId: pubRun.id,
        eventType: 'autopilot.published',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: 'intake',
        toStage: 'published',
        createdAt: new Date().toISOString(),
      },
    );
    const denyRes = await cancelAutopilotRun(pubRun.id, EDITOR_PRINCIPAL, store);
    expect(denyRes.cancelled).toBe(false);
    expect(denyRes.httpStatus).toBe(409);
  });

  describe('fail-closed outbox lease fencing', () => {
    async function seedOutboxEntry(
      store: TopicAutopilotStore,
      runId: string,
      nowIso: string,
    ) {
      await store.claimOrCreateRun(
        {
          id: runId,
          idempotencyKey: `idem-${runId}`,
          topic: 'Fencing Test Topic',
          storyType: 'standard',
          category: 'economy',
          requestedBy: EDITOR_PRINCIPAL.userId,
          stage: 'publishing',
          version: 1,
          attempts: 1,
          storyId: `story-${runId}`,
          sourcesCount: 0,
          claimsCount: 0,
          contradictionsCount: 0,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          runId,
          eventType: 'autopilot.publishing_claimed',
          actorId: EDITOR_PRINCIPAL.userId,
          fromStage: 'intake',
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
          actorId: EDITOR_PRINCIPAL.userId,
          fromStage: 'publishing',
          toStage: 'published',
          createdAt: nowIso,
        },
        [
          {
            storyId: `story-${runId}`,
            effectType: 'event_bus_story_published',
            effectKey: `autopilot:${runId}:event_bus_story_published`,
            payload: { storyId: `story-${runId}` },
          },
        ],
      );
    }

    for (const storeKind of ['memory', 'file'] as const) {
      it(`enforces fail-closed completeOutboxEffect & failOutboxEffect fencing for ${storeKind} store`, async () => {
        const tmpFile =
          storeKind === 'file'
            ? path.join(os.tmpdir(), `tbos-fence-${Date.now()}-${Math.random()}.json`)
            : null;
        const makeStore = () =>
          tmpFile ? new FileTopicAutopilotStore(tmpFile) : new InMemoryTopicAutopilotStore();

        try {
          const store = makeStore();
          const t0 = new Date('2026-12-16T10:00:00.000Z');
          const tWithinLease = new Date('2026-12-16T10:00:10.000Z');
          const tExpired = new Date('2026-12-16T10:02:00.000Z');

          // 3. Supplied token rejected when stored entry lacks a lease token (e.g. legacy pending/un-leased row)
          const runNoTokenId = `run-notoken-${storeKind}`;
          await seedOutboxEntry(store, runNoTokenId, t0.toISOString());
          const [unclaimedEntry] = await store.getOutboxEffects(runNoTokenId);
          expect(unclaimedEntry.leaseToken).toBeUndefined();
          await expect(
            store.completeOutboxEffect(unclaimedEntry.id, tWithinLease, { leaseToken: 'forged-token' }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(unclaimedEntry.id, 'stale error', tWithinLease, { leaseToken: 'forged-token' }),
          ).resolves.toBeUndefined();
          const unchangedUnclaimed = await store.getOutboxEffects(runNoTokenId);
          expect(unchangedUnclaimed[0]).toEqual(unclaimedEntry);

          // For file store, also verify a legacy status='claimed' persisted row lacking leaseToken fails closed
          if (tmpFile) {
            const raw = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
            const legacyTarget = raw.outbox.find((e: { id: string }) => e.id === unclaimedEntry.id);
            legacyTarget.status = 'claimed';
            legacyTarget.leaseExpiresAt = new Date('2026-12-16T10:05:00.000Z').toISOString();
            delete legacyTarget.leaseToken;
            fs.writeFileSync(tmpFile, JSON.stringify(raw, null, 2), 'utf8');

            await expect(
              store.completeOutboxEffect(unclaimedEntry.id, tWithinLease, { leaseToken: 'forged-token' }),
            ).resolves.toBeUndefined();
            await expect(
              store.failOutboxEffect(unclaimedEntry.id, 'err', tWithinLease, { leaseToken: 'forged-token' }),
            ).resolves.toBeUndefined();
            const afterLegacyAttempt = (await store.getOutboxEffects(runNoTokenId)).find(
              (e) => e.id === unclaimedEntry.id,
            );
            expect(afterLegacyAttempt?.status).toBe('claimed');
            expect(afterLegacyAttempt?.leaseToken).toBeUndefined();
          }

          // Claim entry with active 60s lease -> test rejections without mutation
          const runFenceId = `run-fence-${storeKind}`;
          await seedOutboxEntry(store, runFenceId, t0.toISOString());
          const [claimed1] = await store.claimOutboxEffects(runFenceId, { leaseSeconds: 60, now: t0 });
          const snapshotBeforeRejects = (await store.getOutboxEffects(runFenceId))[0];

          // 4. Missing token in fencing context rejected (omitted, undefined, empty, whitespace)
          for (const badFencing of [undefined, {}, { leaseToken: '' }, { leaseToken: '   ' }]) {
            await expect(
              store.completeOutboxEffect(claimed1.id, tWithinLease, badFencing),
            ).resolves.toBeUndefined();
            await expect(
              store.failOutboxEffect(claimed1.id, 'err', tWithinLease, badFencing),
            ).resolves.toBeUndefined();
          }

          // 2. Incorrect token rejected
          await expect(
            store.completeOutboxEffect(claimed1.id, tWithinLease, {
              leaseToken: 'wrong-token',
              expectedAttempts: claimed1.attempts,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(claimed1.id, 'err', tWithinLease, {
              leaseToken: 'wrong-token',
              expectedAttempts: claimed1.attempts,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();

          // 5. Incorrect expectedAttempts rejected
          await expect(
            store.completeOutboxEffect(claimed1.id, tWithinLease, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts + 1,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(claimed1.id, 'err', tWithinLease, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts + 1,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();

          // 6. Incorrect expectedGeneration rejected
          await expect(
            store.completeOutboxEffect(claimed1.id, tWithinLease, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts,
              expectedGeneration: (claimed1.claimGeneration ?? 1) + 1,
            }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(claimed1.id, 'err', tWithinLease, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts,
              expectedGeneration: (claimed1.claimGeneration ?? 1) + 1,
            }),
          ).resolves.toBeUndefined();

          // 7. Expired lease rejected even with matching token/attempts/generation
          await expect(
            store.completeOutboxEffect(claimed1.id, tExpired, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(claimed1.id, 'err', tExpired, {
              leaseToken: claimed1.leaseToken,
              expectedAttempts: claimed1.attempts,
              expectedGeneration: claimed1.claimGeneration,
            }),
          ).resolves.toBeUndefined();

          // 9. Verify every rejected operation left stored entry untouched
          expect((await store.getOutboxEffects(runFenceId))[0]).toEqual(snapshotBeforeRejects);

          // 8. Reclaim after expiry issues new token & generation; stale worker still cannot mutate entry
          const [claimed2] = await store.claimOutboxEffects(runFenceId, { leaseSeconds: 60, now: tExpired });
          expect(claimed2.leaseToken).not.toBe(claimed1.leaseToken);
          expect(claimed2.claimGeneration).toBe(2);
          const reclaimedSnapshot = (await store.getOutboxEffects(runFenceId))[0];

          const tSecondLeaseValid = new Date('2026-12-16T10:02:10.000Z');
          await expect(
            store.completeOutboxEffect(claimed1.id, tSecondLeaseValid, {
              leaseToken: claimed1.leaseToken,
            }),
          ).resolves.toBeUndefined();
          await expect(
            store.failOutboxEffect(claimed1.id, 'stale worker fail', tSecondLeaseValid, {
              leaseToken: claimed1.leaseToken,
            }),
          ).resolves.toBeUndefined();
          expect((await store.getOutboxEffects(runFenceId))[0]).toEqual(reclaimedSnapshot);

          // 1. Correct fail with matching fencing succeeds; re-claim then complete with matching fencing succeeds
          const failedRes = await store.failOutboxEffect(claimed2.id, 'transient failure', tSecondLeaseValid, {
            leaseToken: claimed2.leaseToken,
            expectedAttempts: claimed2.attempts,
            expectedGeneration: claimed2.claimGeneration,
          });
          expect(failedRes?.status).toBe('failed');
          expect(failedRes?.leaseToken).toBeUndefined();

          // Completed/failed entry cannot be completed with old token
          await expect(
            store.completeOutboxEffect(claimed2.id, tSecondLeaseValid, {
              leaseToken: claimed2.leaseToken,
            }),
          ).resolves.toBeUndefined();

          const tThirdClaim = new Date('2026-12-16T10:02:20.000Z');
          const [claimed3] = await store.claimOutboxEffects(runFenceId, { leaseSeconds: 60, now: tThirdClaim });
          const completedRes = await store.completeOutboxEffect(claimed3.id, new Date('2026-12-16T10:02:25.000Z'), {
            leaseToken: claimed3.leaseToken,
            expectedAttempts: claimed3.attempts,
            expectedGeneration: claimed3.claimGeneration,
          });
          expect(completedRes?.status).toBe('completed');
          expect(completedRes?.leaseToken).toBeUndefined();
          expect((await store.getById(runFenceId))?.postEffectsCompletedAt).toBeDefined();
        } finally {
          if (tmpFile && fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        }
      });
    }

    it('maps SupabaseTopicAutopilotStore RPC fencing arguments accurately and fails closed when leaseToken is missing', async () => {
      const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
      let mockRpcData: Record<string, unknown> | null = {
        id: 'eff-1',
        run_id: 'run-1',
        story_id: 'story-1',
        effect_type: 'event_bus_story_published',
        effect_key: 'k-1',
        payload: {},
        status: 'completed',
        attempts: 1,
        max_attempts: 5,
        lease_expires_at: null,
        lease_token: null,
        claim_generation: 2,
        last_error: null,
        completed_at: '2026-12-16T10:00:05.000Z',
        created_at: '2026-12-16T10:00:00.000Z',
        updated_at: '2026-12-16T10:00:05.000Z',
      };
      const fakeClient = {
        schema: (schemaName: string) => {
          expect(schemaName).toBe('newsroom');
          return {
            rpc: async (fn: string, args: Record<string, unknown>) => {
              rpcCalls.push({ fn, args });
              return { data: mockRpcData, error: null };
            },
          };
        },
      };
      const supaStore = new SupabaseTopicAutopilotStore(fakeClient as never);

      // Missing/empty leaseToken fails closed locally without calling RPC
      expect(await supaStore.completeOutboxEffect('eff-1')).toBeUndefined();
      expect(await supaStore.completeOutboxEffect('eff-1', new Date(), { leaseToken: '  ' })).toBeUndefined();
      expect(await supaStore.failOutboxEffect('eff-1', 'boom')).toBeUndefined();
      expect(await supaStore.failOutboxEffect('eff-1', 'boom', new Date(), { leaseToken: '' })).toBeUndefined();
      expect(rpcCalls).toHaveLength(0);

      // Valid fencing forwards exact RPC parameters
      const ts = new Date('2026-12-16T10:00:05.000Z');
      const completed = await supaStore.completeOutboxEffect('eff-1', ts, {
        leaseToken: 'lease-uuid-123',
        expectedAttempts: 2,
        expectedGeneration: 3,
      });
      expect(completed?.status).toBe('completed');
      expect(completed?.claimGeneration).toBe(2);
      expect(rpcCalls[0]).toEqual({
        fn: 'fn_autopilot_complete_outbox_effect',
        args: {
          p_effect_id: 'eff-1',
          p_lease_token: 'lease-uuid-123',
          p_completed_at: '2026-12-16T10:00:05.000Z',
          p_expected_attempts: 2,
          p_expected_generation: 3,
        },
      });

      const failed = await supaStore.failOutboxEffect('eff-1', 'timeout', ts, {
        leaseToken: 'lease-uuid-123',
        expectedAttempts: 2,
        expectedGeneration: 3,
      });
      expect(failed).toBeDefined();
      expect(rpcCalls[1]).toEqual({
        fn: 'fn_autopilot_fail_outbox_effect',
        args: {
          p_effect_id: 'eff-1',
          p_lease_token: 'lease-uuid-123',
          p_error: 'timeout',
          p_now: '2026-12-16T10:00:05.000Z',
          p_expected_attempts: 2,
          p_expected_generation: 3,
        },
      });

      // RPC returning null (fencing rejected by DB) maps to undefined
      mockRpcData = null;
      await expect(
        supaStore.completeOutboxEffect('eff-1', ts, { leaseToken: 'stale-token' }),
      ).resolves.toBeUndefined();
      await expect(
        supaStore.failOutboxEffect('eff-1', 'err', ts, { leaseToken: 'stale-token' }),
      ).resolves.toBeUndefined();
    });

    it('rejects stale worker completion in dispatchDurableOutboxEffects and recoverPendingAutopilotOutbox without counting success', async () => {
      const store = new InMemoryTopicAutopilotStore();
      const storyRepo = new MemoryStoryService();
      const t0 = new Date('2026-12-16T10:00:00.000Z');
      const runId = 'run-stale-dispatch';

      await storyRepo.saveStory({
        id: `story-${runId}`,
        title: 'Stale Dispatch Check',
        slug: 'stale-dispatch-check',
        headline: 'Stale Dispatch Check',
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
        createdAt: t0.toISOString(),
        updatedAt: t0.toISOString(),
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
      await seedOutboxEntry(store, runId, t0.toISOString());

      // Case A: recoverPendingAutopilotOutbox rejects stale completion when lease expires/reclaimed mid-dispatch
      const summary = await recoverPendingAutopilotOutbox(storyRepo, store, {
        leaseSeconds: 60,
        now: t0,
        dispatchEffect: async () => {
          // Simulate a second worker reclaiming after lease expiry while worker 1 was stalled
          await store.claimOutboxEffects(runId, {
            leaseSeconds: 60,
            now: new Date(t0.getTime() + 120_000),
          });
        },
      });
      expect(summary.claimed).toBe(1);
      expect(summary.completed).toBe(0);
      expect(summary.failed).toBe(0);
      expect(summary.deadLettered).toBe(0);
      expect(summary.staleRejected).toBe(1);

      // Case B: dispatchDurableOutboxEffects throws when its completion is rejected by a stolen/expired lease
      const runObj = (await store.getById(runId))!;
      const storyObj = (await storyRepo.getStory(`story-${runId}`))!;
      await expect(
        dispatchDurableOutboxEffects(runObj, storyObj, EDITOR_PRINCIPAL, store, undefined, {
          leaseSeconds: 60,
          now: new Date(t0.getTime() + 300_000),
          dispatchEffect: async () => {
            await store.claimOutboxEffects(runId, {
              leaseSeconds: 60,
              now: new Date(t0.getTime() + 420_000),
            });
          },
        }),
      ).rejects.toThrow('completion rejected due to stale or expired lease');
    });
  });

  describe('Third-Pass Fencing & End-to-End Phase 6 Pipeline', () => {
    it('prevents stale paused worker from overwriting story or run after lease expiry takeover', async () => {
      const store = new InMemoryTopicAutopilotStore();
      const storyRepo = new MemoryStoryService();
      ResearchIntelligenceCore.resetInstance();
      const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));
      const t0 = new Date('2026-12-18T10:00:00.000Z');

      const run = await runTopicAutopilot({
        topic: 'Reserve Bank Liquidity Framework Review',
        storyType: 'briefing',
        category: 'economy',
        requestedBy: 'reporter-fence-1',
        heroImage: '/images/stories/rbi-liquidity.webp',
        heroImageAlt: 'Reserve Bank liquidity chart',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
        now: t0,
      });

      const story = (await storyRepo.getStory(run.storyId!))!;
      const readyStory = {
        ...story,
        summary: 'Verified Reserve Bank liquidity framework briefing.',
        heroImage: '/images/stories/rbi-liquidity.webp',
        heroImageAlt: 'Reserve Bank liquidity chart',
        author: 'reporter-fence-1',
        readingTime: 2,
        blocks: [{ id: 'b1', type: 'paragraph' as const, data: { text: 'Verified briefing narrative.' } }],
        sources: [
          {
            id: 's1',
            title: 'RBI Official Circular',
            url: 'https://rbi.org.in/circular',
            accessedAt: t0.toISOString(),
            tier: 1 as const,
            publisher: 'RBI',
            sourceType: 'official' as const,
          },
        ],
        claims: [
          {
            id: 'c1',
            claim: 'Repo facility remains unchanged.',
            data: '6.50% repo rate',
            source: 'RBI',
            sourceUrl: 'https://rbi.org.in/circular',
            archiveId: 'arch-fence-1',
            isLegacy: false,
            tier: 1 as const,
            confidence: 95,
            status: 'verified' as const,
            sourceId: 's1',
          },
        ],
      };
      const readyAudit = createValidGoldStandardAudit(readyStory);
      await storyRepo.saveStory({
        ...readyStory,
        goldStandardAudit: readyAudit,
        contentFingerprint: readyAudit.contentFingerprint,
      });

      const mockVault = {
        getArtifactMetadata: async (id: string) => ({
          id,
          byteLength: 1024,
          preservationState: 'preserved' as const,
          retentionState: 'verified' as const,
        }),
        verifyCryptographicIntegrity: async () => true,
      } as never;

      let signalWorkerAPaused!: () => void;
      const workerAPaused = new Promise<void>((r) => { signalWorkerAPaused = r; });
      let releaseWorkerA!: () => void;
      const allowWorkerAResume = new Promise<void>((r) => { releaseWorkerA = r; });

      let workerASaveAttempts = 0;
      const pausingRepo = {
        getStory: storyRepo.getStory.bind(storyRepo),
        saveStory: async (...args: Parameters<MemoryStoryService['saveStory']>) => {
          workerASaveAttempts += 1;
          signalWorkerAPaused();
          await allowWorkerAResume;
          return storyRepo.saveStory(...args);
        },
      } as unknown as MemoryStoryService;

      // Worker A acquires claim with 30s lease and pauses right before saveStory()
      const workerAPromise = approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, pausingRepo, store, {
        now: t0,
        leaseSeconds: 30,
        vault: mockVault,
      });
      await workerAPaused;

      // Worker B arriving while lease is still active (t0 + 10s) MUST be rejected
      await expect(
        approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store, {
          now: new Date(t0.getTime() + 10_000),
          leaseSeconds: 60,
          vault: mockVault,
        }),
      ).rejects.toThrow(ConcurrentAutopilotTransitionError);

      // After lease expiry (t0 + 45s), Worker B takes over and publishes cleanly
      const workerBResult = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store, {
        now: new Date(t0.getTime() + 45_000),
        leaseSeconds: 60,
        vault: mockVault,
        dispatchEffect: () => {},
      });
      expect(workerBResult.decision.allowed).toBe(true);
      expect(workerBResult.run.stage).toBe('published');
      expect((await storyRepo.getStory(run.storyId!))?.status).toBe('published');

      // Now release stalled Worker A -> must reject cleanly without corrupting published run or story
      releaseWorkerA();
      await expect(workerAPromise).rejects.toThrow(ConcurrentAutopilotTransitionError);
      expect(workerASaveAttempts).toBe(1);
      expect((await store.getById(run.id))?.stage).toBe('published');
      expect((await store.getById(run.id))?.publishedAt).toBe(workerBResult.run.publishedAt);
    });

    it('runs end-to-end autopilot -> automatic Phase 6 evidence -> human GSR quorum -> verification -> publication', async () => {
      const prevProvider = process.env.DATA_PROVIDER;
      try {
        const store = new InMemoryTopicAutopilotStore();
        const storyRepo = new MemoryStoryService();
        const gsrRepo = new InMemoryGsrLedgerRepository();
        const gsrLedger = new GsrLedgerService(gsrRepo);
        ResearchIntelligenceCore.resetInstance();
        const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

        const run = await runTopicAutopilot({
          topic: 'India-US trade tariffs',
          storyType: 'briefing',
          category: 'economy',
          requestedBy: 'reporter-e2e',
          heroImage: '/images/stories/india-us-trade.webp',
          heroImageAlt: 'India US trade briefing chart',
          adapters: [new FixtureAdapter()],
          researchCore: core,
          storyRepo,
          store,
          gsrRepo,
          gsrActorUserId: 'editor-phase6-runner',
        });

        expect(run.stage).toBe('awaiting_human_approval');
        expect(run.version).toBe(4);
        const compiledStory = (await storyRepo.getStory(run.storyId!))!;
        expect(compiledStory.sources.length).toBe(run.sourcesCount);
        expect(compiledStory.claims.length).toBe(run.claimsCount);

        // Verify automatic server-side Phase 6 evidence was recorded cleanly against run v4 + story v1
        const autoP6Bundle = await gsrRepo.getPhase6MachineEvidenceBundle(
          compiledStory.id,
          '',
          compiledStory.version ?? 1,
        );
        expect(autoP6Bundle.evidence?.jobRunId).toBe(run.id);
        expect(autoP6Bundle.evidence?.productionRunVersion).toBe(4);
        expect(autoP6Bundle.evidence?.executionSource).toBe('server_machine_execution');

        // Curate compiled claims to verified archival references and re-run Phase 6 producer
        const vaultBackedStory = {
          ...compiledStory,
          sources: compiledStory.sources.map((s) => ({
            ...s,
            tier: 1 as const,
            sourceType: 'official' as const,
          })),
          claims: compiledStory.claims.map((c, idx) => ({
            ...c,
            status: 'verified' as const,
            archiveId: `arch-e2e-${idx}`,
            isLegacy: false,
            data: c.claim,
          })),
        };
        const savedStory = await storyRepo.saveStory(vaultBackedStory);
        gsrRepo.setStoryVersion(savedStory.id, savedStory.version ?? 1);
        gsrRepo.setStoryContentRevision(savedStory.id, savedStory.contentRevision ?? 1);

        const gsrAdminPrincipal: Principal = {
          userId: 'me-admin-e2e-1',
          email: 'managing-editor@thebreakdown.in',
          name: 'Managing Editor Admin',
          role: 'managing_editor',
          isSuperAdmin: false,
          status: 'active',
          organizationId: null,
        };
        const mePrincipal: Principal = {
          userId: 'eic-e2e-1',
          email: 'eic@thebreakdown.in',
          name: 'Editor in Chief',
          role: 'owner',
          isSuperAdmin: true,
          status: 'active',
          organizationId: null,
        };
        const p6Evidence = await gsrLedger.recordPhase6MachineEvidence(mePrincipal, savedStory, {
          jobRunId: run.id,
        });
        expect(p6Evidence.passed).toBe(true);
        expect(p6Evidence.productionRunVersion).toBe(4);

        // Attempting publication BEFORE human GSR approvals fails closed under DATA_PROVIDER=supabase
        process.env.DATA_PROVIDER = 'supabase';
        const mockVault = {
          getArtifactMetadata: async (id: string) => ({
            id,
            byteLength: 1024,
            preservationState: 'preserved' as const,
            retentionState: 'verified' as const,
          }),
          verifyCryptographicIntegrity: async () => true,
        } as never;

        const preApprovalAttempt = await approveAndPublishAutopilotRun(run.id, mePrincipal, storyRepo, store, {
          vault: mockVault,
          gsrLedger,
        });
        expect(preApprovalAttempt.decision.allowed).toBe(false);
        expect(preApprovalAttempt.run.stage).toBe('blocked');

        // Complete all 7 authenticated human GSR review phases
        const roster: Array<[ReviewPhaseId, string, ReviewerProfileType, string?]> = [
          [1, 'exp-e2e-1', 'external_expert', 'Public Finance'],
          [1, 'exp-e2e-2', 'external_expert', 'Constitutional Law'],
          [2, 'rdr-e2e-1', 'upsc_aspirant'],
          [2, 'rdr-e2e-2', 'ma_history_student'],
          [2, 'rdr-e2e-3', 'journalist'],
          [2, 'rdr-e2e-4', 'curious_layperson'],
          [3, 'fc-e2e-1', 'fact_checker'],
          [4, 'ed-e2e-1', 'editor'],
          [5, 'vis-e2e-1', 'visual_reviewer'],
          [6, 'ed-e2e-1', 'editor'],
          [7, 'eic-e2e-1', 'editor_in_chief'],
        ];
        const profileCache = new Map<string, string>();
        for (const [phaseId, uid, pType, perspective] of roster) {
          const cacheKey = `${uid}:${pType}`;
          let profileId = profileCache.get(cacheKey);
          if (!profileId) {
            const prof = await gsrLedger.approveOrRegisterProfile(gsrAdminPrincipal, {
              userId: uid,
              displayName: uid,
              profileType: pType,
              disciplineOrPerspective: perspective,
            });
            profileId = prof.id;
            profileCache.set(cacheKey, profileId);
          }
          const assign = await gsrLedger.assignReviewer(gsrAdminPrincipal, savedStory, {
            phaseId,
            reviewerProfileId: profileId,
          });
          await gsrLedger.submitReviewDecision(
            {
              userId: uid,
              email: `${uid}@thebreakdown.in`,
              name: uid,
              role: pType === 'editor_in_chief' ? 'owner' : 'editor',
              isSuperAdmin: pType === 'editor_in_chief',
              status: 'active',
              organizationId: null,
            },
            savedStory,
            {
              assignmentId: assign.id,
              decision: 'pass',
              criteriaResponses: buildPassingChecklistResponses(phaseId),
              conflictOfInterestDeclared: false,
            },
          );
        }

        const quorumVerification = await gsrLedger.verifyStoryForPublication(savedStory);
        expect(quorumVerification.violations).toEqual([]);
        expect(quorumVerification.verified).toBe(true);

        const publishedResult = await approveAndPublishAutopilotRun(
          preApprovalAttempt.run.id,
          mePrincipal,
          storyRepo,
          store,
          {
            vault: mockVault,
            gsrLedger,
            dispatchEffect: () => {},
          },
        );
        expect(publishedResult.decision.allowed).toBe(true);
        expect(publishedResult.run.stage).toBe('published');
        expect((await storyRepo.getStory(savedStory.id))?.status).toBe('published');
      } finally {
        if (prevProvider === undefined) delete process.env.DATA_PROVIDER;
        else process.env.DATA_PROVIDER = prevProvider;
      }
    });
  });

  describe('Fourth-Pass Production Backend Enforcement', () => {
    it('rejects memory and file autopilot stores when NODE_ENV=production and refuses to publish without SupabaseTopicAutopilotStore.publishFencedStory()', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      const prevProvider = process.env.AUTOPILOT_STATE_PROVIDER;
      try {
        // 1. Setup a ready story + run under test mode first
        const memStore = new InMemoryTopicAutopilotStore();
        const filePath = path.join(os.tmpdir(), `tbos-prod-enforce-${Date.now()}.json`);
        const fileStore = new FileTopicAutopilotStore(filePath);
        const storyRepo = new MemoryStoryService();
        ResearchIntelligenceCore.resetInstance();
        const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));
        const run = await runTopicAutopilot({
          topic: 'Production Backend Enforcement Check',
          storyType: 'briefing',
          category: 'economy',
          requestedBy: 'reporter-prod-chk',
          heroImage: '/images/stories/india-us-steel.webp',
          heroImageAlt: 'Cargo containers',
          adapters: [new FixtureAdapter()],
          researchCore: core,
          storyRepo,
          store: memStore,
        });

        // 2. Flip NODE_ENV to 'production' and verify all non-Supabase stores fail closed
        (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
        process.env.AUTOPILOT_STATE_PROVIDER = 'memory';
        expect(() => createTopicAutopilotStore()).toThrow(AutopilotPersistenceError);
        process.env.AUTOPILOT_STATE_PROVIDER = 'file';
        expect(() => createTopicAutopilotStore()).toThrow(AutopilotPersistenceError);
        expect(() => createTopicAutopilotStore({ provider: 'memory' })).toThrow(AutopilotPersistenceError);
        expect(() => createTopicAutopilotStore({ provider: 'file', filePath })).toThrow(AutopilotPersistenceError);

        await expect(
          runTopicAutopilot({
            topic: 'Should Not Start In Prod With Memory',
            storyType: 'briefing',
            category: 'economy',
            requestedBy: 'reporter-prod-chk',
            adapters: [new FixtureAdapter()],
            storyRepo,
            store: memStore,
          }),
        ).rejects.toThrow(AutopilotPersistenceError);

        // 3. Prove approveAndPublishAutopilotRun refuses memory, file, and custom stores lacking publishFencedStory()
        await expect(
          approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, memStore),
        ).rejects.toThrow(AutopilotPersistenceError);
        await expect(
          approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, fileStore),
        ).rejects.toThrow(AutopilotPersistenceError);

        const partialSupaStore = Object.assign(
          Object.create(SupabaseTopicAutopilotStore.prototype),
          {
            getById: memStore.getById.bind(memStore),
            transitionRun: memStore.transitionRun.bind(memStore),
            publishFencedStory: undefined,
          },
        ) as TopicAutopilotStore;
        await expect(
          approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, partialSupaStore),
        ).rejects.toThrow(AutopilotPersistenceError);

        // Story remains unpublished
        expect((await storyRepo.getStory(run.storyId!))?.status).toBe('review');
        expect((await memStore.getById(run.id))?.stage).toBe('awaiting_human_approval');

        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } finally {
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
        if (prevProvider === undefined) delete process.env.AUTOPILOT_STATE_PROVIDER;
        else process.env.AUTOPILOT_STATE_PROVIDER = prevProvider;
      }
    });
  });
});
