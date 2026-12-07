import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import { bootstrapServices } from '@/services/bootstrap';
import {
  AutopilotPersistenceError,
  ConcurrentAutopilotTransitionError,
  approveAndPublishAutopilotRun,
  createTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import type { StoryService } from '@/services/interfaces/story';

export interface ApproveRouteDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
  getStoryRepo?: () => Promise<StoryService>;
}

const RunIdSchema = z.string().uuid();

export async function handleAutopilotApprovePost(
  _req: NextRequest,
  runId: string,
  deps: ApproveRouteDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.publish')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
  if (!RunIdSchema.safeParse(runId).success) {
    return NextResponse.json({ error: 'invalid_run_id' }, { status: 400 });
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const storyRepo = deps.getStoryRepo
      ? await deps.getStoryRepo()
      : (await bootstrapServices()).stories;

    const { run, decision } = await approveAndPublishAutopilotRun(
      runId,
      principal,
      storyRepo,
      store,
    );

    if (!decision.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: decision.error,
          run,
          gateResult: decision.gateResult,
        },
        { status: decision.httpStatus },
      );
    }

    return NextResponse.json({ ok: true, run }, { status: 200 });
  } catch (err) {
    if (err instanceof ConcurrentAutopilotTransitionError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json({ error: 'persistence_unavailable', detail: err.message }, { status: 503 });
    }
    const msg = err instanceof Error ? err.message : 'Unknown error';
    if (msg.includes('not found')) {
      return NextResponse.json({ error: msg }, { status: 404 });
    }
    return NextResponse.json({ error: 'approval_failed', detail: msg }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  return handleAutopilotApprovePost(req, id);
}
