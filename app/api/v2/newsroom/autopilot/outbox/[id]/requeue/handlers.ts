import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import {
  AutopilotPersistenceError,
  createTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';

export interface OutboxRequeueDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
}

const EffectIdSchema = z.string().uuid();

export async function handleAutopilotOutboxRequeuePost(
  _req: NextRequest,
  effectId: string,
  deps: OutboxRequeueDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.publish')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
  if (!EffectIdSchema.safeParse(effectId).success) {
    return NextResponse.json({ error: 'invalid_effect_id' }, { status: 400 });
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    if (!store.requeueOutboxEffect) {
      return NextResponse.json({ error: 'outbox_unsupported' }, { status: 503 });
    }
    const entry = await store.requeueOutboxEffect(effectId, principal.userId);
    if (!entry) {
      return NextResponse.json({ error: 'outbox_effect_not_found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, entry }, { status: 200 });
  } catch (err) {
    if (err instanceof AutopilotPersistenceError) {
      return NextResponse.json(
        { error: 'persistence_unavailable' },
        { status: 503 },
      );
    }
    console.error('[AutopilotOutboxRequeue] Unexpected error:', err);
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
