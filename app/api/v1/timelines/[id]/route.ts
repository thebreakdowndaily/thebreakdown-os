import { NextRequest, NextResponse } from 'next/server';
import { SupabaseTimelineRepository } from '@/services/repositories/supabase/timeline';
import type { Timeline, APIResponse } from '@/types/canonical';
import { syncTimeline, deleteTimeline } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseTimelineRepository();

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const timeline = await repo.getTimeline(id);
    if (!timeline) {
      return NextResponse.json({ error: `Timeline not found: ${id}` }, { status: 404 });
    }
    const res: APIResponse<Timeline> = { data: timeline };
    return applyPublicApiCacheHeaders(request, NextResponse.json(res));
  } catch (e) {
    return serverError(e);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const { id } = await context.params;
    const existing = await repo.getTimeline(id);
    if (!existing) {
      return NextResponse.json({ error: `Timeline not found: ${id}` }, { status: 404 });
    }
    const body = (await request.json()) as Partial<Timeline>;
    const updated: Timeline = { ...existing, ...body, id: existing.id, updatedAt: new Date().toISOString() };
    const saved = await repo.saveTimeline(updated);
    syncTimeline(saved);
    const res: APIResponse<Timeline> = { data: saved };
    return NextResponse.json(res);
  } catch (e) {
    return serverError(e);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await requireApiPermission('story.delete', request);
    if ('response' in auth) return auth.response;
    const { id } = await context.params;
    const timeline = await repo.getTimeline(id);
    if (!timeline) {
      return NextResponse.json({ error: `Timeline not found: ${id}` }, { status: 404 });
    }
    await repo.deleteTimeline(id);
    deleteTimeline(id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return serverError(e);
  }
}
