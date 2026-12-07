import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import { bootstrapServices } from '@/services/bootstrap';
import {
  AutopilotPersistenceError,
  ConcurrentAutopilotTransitionError,
  createTopicAutopilotStore,
  runTopicAutopilot,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { RssAdapter } from '@/services/intelligence/research/adapters/rss';
import type { StoryService } from '@/services/interfaces/story';
import type { ResearchSourceAdapter } from '@/services/intelligence/research/adapters/interface';

const SubmitTopicSchema = z.object({
  topic: z.string().trim().min(3, 'Topic must be at least 3 characters').max(240),
  storyType: z.enum(['standard', 'investigation_chapter', 'explainer', 'analysis', 'briefing']).optional(),
  category: z.string().trim().min(2).max(64).optional(),
});

export interface AutopilotRouteDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
  getStoryRepo?: () => Promise<StoryService>;
  getAdapters?: () => ResearchSourceAdapter[];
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
    const adapters = deps.getAdapters ? deps.getAdapters() : [new RssAdapter()];

    const run = await runTopicAutopilot({
      topic: parsed.data.topic,
      storyType: parsed.data.storyType,
      category: parsed.data.category,
      requestedBy: principal.userId,
      adapters,
      storyRepo,
      store,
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

export async function POST(req: NextRequest) {
  return handleAutopilotPost(req);
}
