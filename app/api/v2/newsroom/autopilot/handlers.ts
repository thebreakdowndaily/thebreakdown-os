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
import type { GsrLedgerRepository } from '@/services/editorial/gsr-ledger.service';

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
  getGsrRepo?: () => GsrLedgerRepository;
}

export async function handleAutopilotGet(
  req: NextRequest,
  deps: AutopilotRouteDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'intel.newsroom')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const limitParam = Number(req.nextUrl.searchParams.get('limit') || '50');
    const limit = Number.isFinite(limitParam) && limitParam > 0 && limitParam <= 200 ? Math.floor(limitParam) : 50;
    const runs = store.listRuns ? await store.listRuns(limit) : [];
    const deadLetterOutbox = store.listDeadLetterOutboxEffects
      ? await store.listDeadLetterOutboxEffects(50)
      : [];

    const countsByStage: Record<string, number> = {};
    for (const r of runs) {
      countsByStage[r.stage] = (countsByStage[r.stage] || 0) + 1;
    }

    return NextResponse.json({
      ok: true,
      runs,
      deadLetterOutbox,
      countsByStage,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json({ error: 'persistence_unavailable', detail: err.message }, { status: 503 });
    }
    return NextResponse.json(
      { error: 'autopilot_list_failed', detail: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    );
  }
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
      gsrRepo: deps.getGsrRepo ? deps.getGsrRepo() : undefined,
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
