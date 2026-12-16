import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import {
  cancelAutopilotRun,
  ConcurrentAutopilotTransitionError,
  createTopicAutopilotStore,
  type TopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';

export interface CancelRouteDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getStore?: () => TopicAutopilotStore;
}

const RunIdSchema = z.string().uuid();

export async function handleAutopilotCancelPost(
  req: NextRequest,
  runId: string,
  deps: CancelRouteDeps = {},
): Promise<NextResponse> {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  if (!principal) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }
  if (principal.status === 'suspended' || !can(principal, 'story.update')) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }
  if (!RunIdSchema.safeParse(runId).success) {
    return NextResponse.json({ error: 'invalid_run_id' }, { status: 400 });
  }

  let reason = 'Cancelled by editorial operator';
  try {
    const body = await req.json();
    if (typeof body?.reason === 'string' && body.reason.trim().length > 0) {
      reason = body.reason.trim().slice(0, 500);
    }
  } catch {
    // Optional JSON body
  }

  try {
    const store = deps.getStore ? deps.getStore() : createTopicAutopilotStore();
    const res = await cancelAutopilotRun(runId, principal, store, reason);
    return NextResponse.json(
      res.cancelled ? { ok: true, run: res.run } : { ok: false, error: res.error, run: res.run },
      { status: res.httpStatus },
    );
  } catch (err) {
    if (err instanceof ConcurrentAutopilotTransitionError) {
      return NextResponse.json({ error: err.message }, { status: 409 });
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal server error' },
      { status: 500 },
    );
  }
}
