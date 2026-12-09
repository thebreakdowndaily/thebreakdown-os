import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Principal } from '@/features/auth/principal';
import type { Story } from '@/types/canonical';

const mocks = vi.hoisted(() => {
  const dbMaybeSingle = vi.fn(async () => ({ data: null, error: null }));
  const dbSingle = vi.fn(async () => ({ data: null, error: { code: 'PGRST116' } }));
  const dbEq = vi.fn(() => ({ maybeSingle: dbMaybeSingle, single: dbSingle }));
  const dbSelect = vi.fn(() => ({ eq: dbEq }));
  const dbFrom = vi.fn(() => ({ select: dbSelect }));
  const db = vi.fn(() => ({ from: dbFrom }));

  const svcMaybeSingle = vi.fn(async () => ({ data: null, error: null }));
  const svcEq = vi.fn(() => ({ maybeSingle: svcMaybeSingle }));
  const svcSelect = vi.fn(() => ({ eq: svcEq }));
  const svcFrom = vi.fn(() => ({ select: svcSelect }));
  const getServiceClient = vi.fn(() => ({ from: svcFrom }));

  return {
    db,
    dbMaybeSingle,
    dbSingle,
    getServiceClient,
    svcMaybeSingle,
  };
});

vi.mock('@/lib/api-v2', () => ({
  db: mocks.db,
}));

vi.mock('@/supabase/client', () => ({
  getServiceClient: mocks.getServiceClient,
}));

import { SupabaseStoryRepository } from '@/services/repositories/supabase/story';
import {
  approveAndPublishAutopilotRun,
  createTopicAutopilotStore,
  InMemoryTopicAutopilotStore,
  SupabaseTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import {
  createResearchStateRepository,
  MemoryStateRepository,
  ResearchSupabaseStateRepository,
} from '@/services/intelligence/research/persistence';
import { handleAutopilotPost } from '@/app/api/v2/newsroom/autopilot/handlers';
import { handleAutopilotApprovePost } from '@/app/api/v2/newsroom/autopilot/[id]/approve/handlers';
import { handleAutopilotRunGet } from '@/app/api/v2/newsroom/autopilot/[id]/handlers';
import { handleAutopilotOutboxDlqGet } from '@/app/api/v2/newsroom/autopilot/outbox/dlq/handlers';
import { handleAutopilotOutboxRequeuePost } from '@/app/api/v2/newsroom/autopilot/outbox/[id]/requeue/handlers';
import { handleAutopilotOutboxRecoverGet } from '@/app/api/v2/newsroom/autopilot/outbox/recover/handlers';
import { isPubliclyPublished, storyPublicationContext } from '@/lib/story/publication';
import { buildDatasetPage } from '@/features/dataset/view-model';
import { buildFixPage } from '@/features/fix/view-model';
import { MemoryStoryService } from '@/services/repositories/memory/story';

const EDITOR_PRINCIPAL: Principal = {
  userId: 'editor-w14-1',
  email: 'editor@thebreakdown.in',
  name: 'Wave 14 Editor',
  role: 'editor',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const REPORTER_PRINCIPAL: Principal = {
  userId: 'reporter-w14-1',
  email: 'reporter@thebreakdown.in',
  name: 'Wave 14 Reporter',
  role: 'reporter',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const SUSPENDED_EDITOR: Principal = {
  ...EDITOR_PRINCIPAL,
  userId: 'suspended-w14-1',
  status: 'suspended',
};

function makeStoryRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Confidential Draft Story',
    slug: 'confidential-draft-story',
    headline: 'Confidential Draft Story',
    summary: 'Internal draft summary',
    hero_image: '/images/stories/test.jpg',
    author: 'editor-w14-1',
    category: 'policy',
    status: 'review',
    publication_status: 'draft',
    is_test_artifact: false,
    story_type: 'analysis',
    evidence_score: 80,
    reading_time: 4,
    published_at: null,
    created_at: '2026-12-09T00:00:00.000Z',
    updated_at: '2026-12-09T00:00:00.000Z',
    tags: [],
    blocks: [],
    sources: [],
    claims: [],
    timeline: [],
    faq: [],
    charts: [],
    related_story_ids: [],
    related_entity_ids: [],
    related_topic_ids: [],
    version: 1,
    ...overrides,
  };
}

describe('Wave 14 Security Remediation (M-01, M-02, L-01, L-02)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbMaybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.dbSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116' } });
    mocks.svcMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('M-01: SupabaseStoryRepository least-privilege boundary', () => {
    it('getStory() defaults to RLS-respecting db() and never invokes getServiceClient()', async () => {
      const repo = new SupabaseStoryRepository();
      // RLS blocks unpublished draft / test artifact when queried via db()
      mocks.dbMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
      mocks.svcMaybeSingle.mockResolvedValueOnce({
        data: makeStoryRow({ status: 'review', is_test_artifact: true }),
        error: null,
      });

      const result = await repo.getStory('11111111-1111-4111-8111-111111111111');
      expect(result).toBeUndefined();
      expect(mocks.db).toHaveBeenCalledTimes(1);
      expect(mocks.getServiceClient).not.toHaveBeenCalled();
    });

    it('getStoryPrivileged() uses getServiceClient() on server and blocks browser execution', async () => {
      const repo = new SupabaseStoryRepository();
      mocks.svcMaybeSingle.mockResolvedValueOnce({
        data: makeStoryRow({ status: 'review' }),
        error: null,
      });

      const draft = await repo.getStoryPrivileged('11111111-1111-4111-8111-111111111111');
      expect(draft?.id).toBe('11111111-1111-4111-8111-111111111111');
      expect(draft?.status).toBe('review');
      expect(mocks.getServiceClient).toHaveBeenCalledTimes(1);
      expect(mocks.db).not.toHaveBeenCalled();

      // Simulate browser environment -> fail closed
      vi.stubGlobal('window', {});
      await expect(
        repo.getStoryPrivileged('11111111-1111-4111-8111-111111111111'),
      ).rejects.toThrow(/browser context/i);
    });

    it('public visibility filter and dataset/fix view-models reject unpublished drafts and test artifacts', async () => {
      const draftStory = {
        id: '11111111-1111-4111-8111-111111111111',
        title: 'Draft',
        slug: 'draft',
        status: 'review',
        publicationStatus: 'draft',
        isTestArtifact: false,
      } as Story;
      const testArtifactStory = {
        id: '22222222-2222-4222-8222-222222222222',
        title: 'Test Artifact',
        slug: 'test-artifact',
        status: 'published',
        publicationStatus: 'published',
        publishedAt: '2026-01-01T00:00:00.000Z',
        isTestArtifact: true,
      } as Story;
      const publicStory = {
        id: '33333333-3333-4333-8333-333333333333',
        title: 'Published',
        slug: 'published',
        status: 'published',
        publicationStatus: 'published',
        publishedAt: '2026-01-01T00:00:00.000Z',
        isTestArtifact: false,
      } as Story;

      expect(isPubliclyPublished(storyPublicationContext(draftStory))).toBe(false);
      expect(isPubliclyPublished(storyPublicationContext(testArtifactStory))).toBe(false);
      expect(isPubliclyPublished(storyPublicationContext(publicStory))).toBe(true);

      const mockServices = {
        datasets: {
          getDatasetBySlug: async () => ({
            id: 'ds-1',
            slug: 'test-dataset',
            title: 'Test Dataset',
            description: 'Desc',
            versions: [],
            relatedStoryIds: [draftStory.id, testArtifactStory.id, publicStory.id],
            relatedTopicIds: [],
            relatedEntityIds: [],
          }),
        },
        fixes: {
          getFixBySlug: async () => ({
            id: 'fix-1',
            slug: 'test-fix',
            title: 'Test Fix',
            relatedStoryIds: [draftStory.id, testArtifactStory.id, publicStory.id],
            relatedEntities: [],
          }),
        },
        stories: {
          getStory: async (id: string) =>
            [draftStory, testArtifactStory, publicStory].find((s) => s.id === id),
        },
        topics: { getTopic: async () => undefined },
        entities: { getEntity: async () => undefined },
      } as any;

      const datasetVm = await buildDatasetPage(mockServices, 'test-dataset');
      expect(datasetVm?.relatedStories.map((s) => s.id)).toEqual([publicStory.id]);

      const fixVm = await buildFixPage(mockServices, 'test-fix');
      expect(fixVm?.relatedStories.map((s) => s.id)).toEqual([publicStory.id]);
    });
  });

  describe('M-02: Production provider fail-closed enforcement', () => {
    it('rejects memory and file providers in production runtime for autopilot and research stores', () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.NEXT_PHASE;

      process.env.AUTOPILOT_STATE_PROVIDER = 'memory';
      expect(() => createTopicAutopilotStore()).toThrow(/FATAL_CONFIG/);

      process.env.AUTOPILOT_STATE_PROVIDER = 'file';
      expect(() => createTopicAutopilotStore()).toThrow(/FATAL_CONFIG/);

      process.env.RESEARCH_STATE_PROVIDER = 'memory';
      expect(() => createResearchStateRepository()).toThrow(/FATAL_CONFIG/);

      process.env.RESEARCH_STATE_PROVIDER = 'file';
      expect(() => createResearchStateRepository()).toThrow(/FATAL_CONFIG/);

      // Non-build NEXT_PHASE must NOT bypass production runtime enforcement
      process.env.NEXT_PHASE = 'phase-production-server';
      process.env.AUTOPILOT_STATE_PROVIDER = 'memory';
      expect(() => createTopicAutopilotStore()).toThrow(/FATAL_CONFIG/);
      process.env.RESEARCH_STATE_PROVIDER = 'memory';
      expect(() => createResearchStateRepository()).toThrow(/FATAL_CONFIG/);
    });

    it('accepts supabase in production runtime and preserves test & Next build-phase behavior', () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      delete process.env.NEXT_PHASE;
      process.env.AUTOPILOT_STATE_PROVIDER = 'supabase';
      process.env.RESEARCH_STATE_PROVIDER = 'supabase';
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'dummy-service-key';

      expect(createTopicAutopilotStore()).toBeInstanceOf(SupabaseTopicAutopilotStore);
      expect(createResearchStateRepository()).toBeInstanceOf(ResearchSupabaseStateRepository);

      // Next.js build phase preserves build-time behavior
      process.env.NEXT_PHASE = 'phase-production-build';
      process.env.AUTOPILOT_STATE_PROVIDER = 'memory';
      process.env.RESEARCH_STATE_PROVIDER = 'memory';
      expect(createTopicAutopilotStore()).toBeInstanceOf(InMemoryTopicAutopilotStore);
      expect(createResearchStateRepository()).toBeInstanceOf(MemoryStateRepository);

      // Test environment accepts memory
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      delete process.env.NEXT_PHASE;
      expect(createTopicAutopilotStore({ provider: 'memory' })).toBeInstanceOf(InMemoryTopicAutopilotStore);
      expect(createResearchStateRepository({ provider: 'memory' })).toBeInstanceOf(MemoryStateRepository);
    });
  });

  describe('L-01: Authorization before run lookup in approveAndPublishAutopilotRun()', () => {
    it('rejects unauthenticated, reporter, and suspended callers before querying store.getById()', async () => {
      const getById = vi.fn(async () => undefined);
      const store = { getById } as unknown as TopicAutopilotStore;
      const storyRepo = new MemoryStoryService();

      const missingId = '99999999-9999-4999-8999-999999999999';
      const r401 = await approveAndPublishAutopilotRun(missingId, null, storyRepo, store);
      expect(r401.decision.allowed).toBe(false);
      expect(r401.decision.httpStatus).toBe(401);
      expect(r401.run).toBeUndefined();

      const r403Reporter = await approveAndPublishAutopilotRun(missingId, REPORTER_PRINCIPAL, storyRepo, store);
      expect(r403Reporter.decision.allowed).toBe(false);
      expect(r403Reporter.decision.httpStatus).toBe(403);
      expect(r403Reporter.run).toBeUndefined();

      const r403Suspended = await approveAndPublishAutopilotRun(missingId, SUSPENDED_EDITOR, storyRepo, store);
      expect(r403Suspended.decision.allowed).toBe(false);
      expect(r403Suspended.decision.httpStatus).toBe(403);
      expect(r403Suspended.run).toBeUndefined();

      // store.getById must NEVER have been invoked for unauthorized callers
      expect(getById).not.toHaveBeenCalled();
    });
  });

  describe('L-02: Generic 500 error responses without leaking internal details', () => {
    it('redacts internal error messages on 500 responses while preserving safe 400 validation errors', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const secretLeak = 'postgres://admin:super-secret-password@10.0.0.42:5432/prod';
      const failingStore = {
        claimOrCreateRun: async () => { throw new Error(secretLeak); },
        getById: async () => { throw new Error(secretLeak); },
        listDeadLetterOutboxEffects: async () => { throw new Error(secretLeak); },
        requeueOutboxEffect: async () => { throw new Error(secretLeak); },
        claimPendingOutboxBatch: async () => { throw new Error(secretLeak); },
      } as unknown as TopicAutopilotStore;

      const allowLimiter = {
        checkLimit: async () => ({ allowed: true, remaining: 10, resetAt: Date.now() + 60_000 }),
        create429Response: () => { throw new Error('unexpected'); },
      };

      // Safe 400 validation error still returns validation details
      const badReq = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify({ topic: 'a' }),
        headers: { 'content-type': 'application/json' },
      });
      const res400 = await handleAutopilotPost(badReq, {
        getPrincipal: async () => EDITOR_PRINCIPAL,
        rateLimiter: allowLimiter,
      });
      expect(res400.status).toBe(400);
      expect((await res400.json()).error).toBe('validation_failed');

      // Unexpected 500 on POST /autopilot
      const postReq = new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify({ topic: 'Valid Topic Name' }),
        headers: { 'content-type': 'application/json' },
      });
      const post500 = await handleAutopilotPost(postReq, {
        getPrincipal: async () => EDITOR_PRINCIPAL,
        getStore: () => failingStore,
        getStoryRepo: async () => new MemoryStoryService(),
        getAdapters: () => [],
        rateLimiter: allowLimiter,
      });
      expect(post500.status).toBe(500);
      expect(JSON.stringify(await post500.json())).not.toContain(secretLeak);

      const runId = '11111111-1111-4111-8111-111111111111';
      // Unexpected 500 on GET /autopilot/[id]
      const get500 = await handleAutopilotRunGet(
        new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/${runId}`),
        runId,
        { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => failingStore },
      );
      expect(get500.status).toBe(500);
      expect(JSON.stringify(await get500.json())).not.toContain(secretLeak);

      // Unexpected 500 on POST /autopilot/[id]/approve
      const approve500 = await handleAutopilotApprovePost(
        new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/${runId}/approve`, { method: 'POST' }),
        runId,
        {
          getPrincipal: async () => EDITOR_PRINCIPAL,
          getStore: () => failingStore,
          getStoryRepo: async () => new MemoryStoryService(),
        },
      );
      expect(approve500.status).toBe(500);
      expect(JSON.stringify(await approve500.json())).not.toContain(secretLeak);

      // Unexpected 500 on GET /autopilot/outbox/dlq
      const dlq500 = await handleAutopilotOutboxDlqGet(
        new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/dlq'),
        { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => failingStore },
      );
      expect(dlq500.status).toBe(500);
      expect(JSON.stringify(await dlq500.json())).not.toContain(secretLeak);

      // Unexpected 500 on POST /autopilot/outbox/[id]/requeue
      const requeue500 = await handleAutopilotOutboxRequeuePost(
        new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/${runId}/requeue`, { method: 'POST' }),
        runId,
        { getPrincipal: async () => EDITOR_PRINCIPAL, getStore: () => failingStore },
      );
      expect(requeue500.status).toBe(500);
      expect(JSON.stringify(await requeue500.json())).not.toContain(secretLeak);

      // Unexpected 500 on GET /autopilot/outbox/recover
      process.env.CRON_SECRET = 'test-cron-secret-w14';
      const recover500 = await handleAutopilotOutboxRecoverGet(
        new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot/outbox/recover', {
          headers: { authorization: 'Bearer test-cron-secret-w14' },
        }),
        { getStore: () => failingStore, getStoryRepo: async () => new MemoryStoryService() },
      );
      expect(recover500.status).toBe(500);
      expect(JSON.stringify(await recover500.json())).not.toContain(secretLeak);

      expect(consoleErrorSpy).toHaveBeenCalledTimes(6);
    });
  });
});
