import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import {
  AutopilotPersistenceError,
  createTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';

export interface AutopilotRunGetDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
}

const RunIdSchema = z.string().uuid();

export async function handleAutopilotRunGet(
  _req: NextRequest,
  runId: string,
  deps: AutopilotRunGetDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.create')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
  if (!RunIdSchema.safeParse(runId).success) {
    return NextResponse.json({ error: 'invalid_run_id' }, { status: 400 });
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const run = await store.getById(runId);
    if (!run) {
      return NextResponse.json({ error: 'run_not_found' }, { status: 404 });
    }

    const isOwner = run.requestedBy === principal.userId;
    const isEditor = can(principal, 'story.publish');
    if (!isOwner && !isEditor) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }

    const auditEvents = await store.getAuditEvents(runId);
    return NextResponse.json({ ok: true, run, auditEvents }, { status: 200 });
  } catch (err) {
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json(
        { error: 'persistence_unavailable' },
        { status: 503 },
      );
    }
    console.error('[AutopilotRunGet] Unexpected error:', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
