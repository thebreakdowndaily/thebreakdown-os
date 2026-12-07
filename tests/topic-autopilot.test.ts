import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FileTopicAutopilotStore,
  InMemoryTopicAutopilotStore,
  approveAndPublishAutopilotRun,
  runTopicAutopilot,
} from '@/services/editorial/topic-autopilot';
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

const READER_PRINCIPAL: Principal = {
  userId: 'reader-1',
  email: 'reader@thebreakdown.in',
  name: 'Reader User',
  role: 'reader',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

describe('Issue #156: Durable topic-to-publication autopilot vertical slice', () => {
  it('completes research + draft compilation and stops at awaiting_human_approval (never auto-publishes)', async () => {
    const storyRepo = new MemoryStoryService();
    const store = new InMemoryTopicAutopilotStore();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'analysis',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    expect(run.stage).toBe('awaiting_human_approval');
    expect(run.sourcesCount).toBeGreaterThan(0);
    expect(run.claimsCount).toBeGreaterThan(0);
    expect(run.storyId).toBeDefined();
    expect(run.approvedBy).toBeUndefined();
    expect(run.publishedAt).toBeUndefined();

    const saved = await storyRepo.getStory(run.storyId!);
    expect(saved).toBeDefined();
    expect(saved!.status).toBe('review');
    expect(saved!.publicationStatus).toBe('draft');
  });

  it('enforces idempotency across duplicate topic submissions and persists durably to file', async () => {
    const tmpFile = path.join(os.tmpdir(), `tbos-autopilot-${Date.now()}.json`);
    try {
      const store = new FileTopicAutopilotStore(tmpFile);
      const storyRepo = new MemoryStoryService();
      ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

      const first = await runTopicAutopilot({
        topic: 'India US Steel Tariff Negotiations',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'reporter-1',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
      });

      const second = await runTopicAutopilot({
        topic: '  india us steel tariff negotiations ',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: 'reporter-2',
        adapters: [new FixtureAdapter()],
        researchCore: core,
        storyRepo,
        store,
      });

      expect(second.id).toBe(first.id);
      expect(second.attempts).toBe(1);

      const reloaded = await new FileTopicAutopilotStore(tmpFile).getById(first.id);
      expect(reloaded?.storyId).toBe(first.storyId);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  });

  it('fails closed when unauthenticated, unauthorized, or missing canonical publication gates', async () => {
    const storyRepo = new MemoryStoryService();
    const store = new InMemoryTopicAutopilotStore();
    ResearchIntelligenceCore.resetInstance();
    const core = ResearchIntelligenceCore.getInstance(createResearchStateRepository({ provider: 'memory' }));

    const run = await runTopicAutopilot({
      topic: 'India US Steel Tariff Negotiations',
      storyType: 'analysis',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [new FixtureAdapter()],
      researchCore: core,
      storyRepo,
      store,
    });

    // 1. Unauthenticated caller -> 401 blocked
    const anonRes = await approveAndPublishAutopilotRun(run.id, null, storyRepo, store);
    expect(anonRes.decision.allowed).toBe(false);
    expect(anonRes.decision.httpStatus).toBe(401);
    expect(anonRes.run.stage).toBe('blocked');

    // 2. Unauthorized reader caller -> 403 blocked
    const readerRes = await approveAndPublishAutopilotRun(run.id, READER_PRINCIPAL, storyRepo, store);
    expect(readerRes.decision.allowed).toBe(false);
    expect(readerRes.decision.httpStatus).toBe(403);
    expect(readerRes.run.stage).toBe('blocked');

    // 3. Authorized editor still blocked by fail-closed canonical gates (e.g. Gold Standard Review / hero / vault) -> 422
    const editorRes = await approveAndPublishAutopilotRun(run.id, EDITOR_PRINCIPAL, storyRepo, store);
    expect(editorRes.decision.allowed).toBe(false);
    expect(editorRes.decision.httpStatus).toBe(422);
    expect(editorRes.run.stage).toBe('blocked');
    expect(editorRes.run.publishedAt).toBeUndefined();

    const storyAfter = await storyRepo.getStory(run.storyId!);
    expect(storyAfter!.status).toBe('review');
  });
});
