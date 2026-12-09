import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import {
  rateLimiter,
  type DistributedRateLimiter,
} from '@/features/rate-limiting/limiter';
import { bootstrapServices } from '@/services/bootstrap';
import {
  AutopilotPersistenceError,
  ConcurrentAutopilotTransitionError,
  createTopicAutopilotStore,
  runTopicAutopilot,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import {
  researchSourceRegistry,
  type ResearchSourceRegistry,
} from '@/services/intelligence/research/source-registry';
import type { StoryService } from '@/services/interfaces/story';
import type { ResearchSourceAdapter } from '@/services/intelligence/research/adapters/interface';

export const SubmitTopicSchema = z.object({
  topic: z.string().trim().min(3, 'Topic must be at least 3 characters').max(240),
  storyType: z.enum(['standard', 'investigation_chapter', 'explainer', 'analysis', 'briefing']).optional(),
  category: z.string().trim().min(2).max(64).optional(),
  resume: z.boolean().optional(),
});

export interface AutopilotRouteDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
  getStoryRepo?: () => Promise<StoryService>;
  getAdapters?: () => ResearchSourceAdapter[];
  getSourceRegistry?: () => ResearchSourceRegistry;
  rateLimiter?: Pick<DistributedRateLimiter, 'checkLimit' | 'create429Response'>;
}

export async function handleAutopilotPost(
  req: NextRequest,
  deps: AutopilotRouteDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.create')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const activeLimiter = deps.rateLimiter ?? rateLimiter;
  const limitResult = await activeLimiter.checkLimit({
    key: `autopilot:${principal.userId}`,
    tier: 'intelligence',
    endpoint: '/api/v2/newsroom/autopilot',
    actorId: principal.userId,
    ip: req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
  });
  if (!limitResult.allowed) {
    return activeLimiter.create429Response(
      limitResult,
      'Autopilot submission rate limit exceeded. Please retry later.',
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  const parsed = SubmitTopicSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'validation_failed', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const storyRepo = deps.getStoryRepo
      ? await deps.getStoryRepo()
      : (await bootstrapServices()).stories;
    const registry = deps.getSourceRegistry ? deps.getSourceRegistry() : researchSourceRegistry;
    const adapters = deps.getAdapters ? deps.getAdapters() : [registry.toRssAdapter()];

    const run = await runTopicAutopilot({
      topic: parsed.data.topic,
      storyType: parsed.data.storyType,
      category: parsed.data.category,
      requestedBy: principal.userId,
      adapters,
      storyRepo,
      store,
      resume: parsed.data.resume,
    });

    const statusCode = run.attempts === 1 && run.version <= 4 ? 201 : 200;
    return NextResponse.json({ ok: true, run }, { status: statusCode });
  } catch (err) {
    if (err instanceof ConcurrentAutopilotTransitionError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json({ error: 'persistence_unavailable', detail: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: 'autopilot_failed', detail: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
}
