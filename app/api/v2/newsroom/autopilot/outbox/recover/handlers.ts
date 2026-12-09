import * as crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/services/bootstrap';
import {
  AutopilotPersistenceError,
  createTopicAutopilotStore,
  recoverPendingAutopilotOutbox,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import type { StoryService } from '@/services/interfaces/story';

export interface OutboxRecoverDeps {
  getStore?: () => TopicAutopilotStore;
  getStoryRepo?: () => Promise<StoryService>;
}

function constantTimeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    // Compare against self to keep constant work before returning false
    crypto.timingSafeEqual(aBuf, aBuf);
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export async function handleAutopilotOutboxRecoverGet(
  request: NextRequest,
  deps: OutboxRecoverDeps = {},
): Promise<NextResponse> {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return NextResponse.json(
      { error: 'Server misconfiguration: CRON_SECRET not set' },
      { status: 500 },
    );
  }

  const authHeader = request.headers.get('authorization')?.trim() ?? '';
  const expectedHeader = `Bearer ${cronSecret}`;
  if (!constantTimeEqual(authHeader, expectedHeader)) {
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
      console.error('[OutboxRecover] Persistence error:', err);
      return NextResponse.json(
        { ok: false, error: 'persistence_unavailable' },
        { status: 503 },
      );
    }
    console.error('[OutboxRecover] Unexpected error:', err);
    return NextResponse.json(
      {
        ok: false,
        error: 'Internal recovery error',
        timestamp: new Date().toISOString(),
      },
      { status: 500 },
    );
  }
}
