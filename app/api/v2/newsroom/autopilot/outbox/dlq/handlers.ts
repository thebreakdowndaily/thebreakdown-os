import { NextRequest, NextResponse } from 'next/server';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import {
  AutopilotPersistenceError,
  createTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';

export interface OutboxDlqDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
}

export async function handleAutopilotOutboxDlqGet(
  req: NextRequest,
  deps: OutboxDlqDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.publish')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  const rawLimit = req.nextUrl.searchParams.get('limit');
  let limit = 50;
  if (rawLimit !== null) {
    const parsed = Number(rawLimit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
      return NextResponse.json({ error: 'invalid_limit' }, { status: 400 });
    }
    limit = parsed;
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    if (!store.listDeadLetterOutboxEffects) {
      return NextResponse.json({ error: 'outbox_unsupported' }, { status: 503 });
    }
    const entries = await store.listDeadLetterOutboxEffects(limit);
    return NextResponse.json({ ok: true, entries }, { status: 200 });
  } catch (err) {
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json(
        { error: 'persistence_unavailable' },
        { status: 503 },
      );
    }
    console.error('[AutopilotOutboxDlq] Unexpected error:', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
