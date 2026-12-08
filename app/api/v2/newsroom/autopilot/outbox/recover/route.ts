import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/services/bootstrap';
import {
  AutopilotPersistenceError,
  createTopicAutopilotStore,
  recoverPendingAutopilotOutbox,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import type { StoryService } from '@/services/interfaces/story';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export interface OutboxRecoverDeps {
  getStore?: () => TopicAutopilotStore;
  getStoryRepo?: () => Promise<StoryService>;
}

export async function handleAutopilotOutboxRecoverGet(
  request: NextRequest,
  deps: OutboxRecoverDeps = {},
): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return NextResponse.json(
      { error: 'Server misconfiguration: CRON_SECRET not set' },
      { status: 500 },
    );
  }

  const authHeader = request.headers.get('authorization');
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const storyRepo = deps.getStoryRepo
      ? await deps.getStoryRepo()
      : (await bootstrapServices()).stories;

    const summary = await recoverPendingAutopilotOutbox(storyRepo, store);
    return NextResponse.json({
      ok: true,
      timestamp: new Date().toISOString(),
      ...summary,
    });
  } catch (err) {
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json(
        { ok: false, error: 'persistence_unavailable', detail: err.message },
        { status: 503 },
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  return handleAutopilotOutboxRecoverGet(request);
}
