import { NextRequest, NextResponse } from 'next/server';
import { SupabaseMediaRepository } from '@/services/repositories/supabase/media';
import type { MediaItem, APIResponse } from '@/types/canonical';
import { requireApiPermission } from '@/features/auth/require-role';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseMediaRepository();

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const item = await repo.getMediaItem(id);
    if (!item) {
      return NextResponse.json({ error: `Media item not found: ${id}` }, { status: 404 });
    }
    const res: APIResponse<MediaItem> = { data: item };
    return NextResponse.json(res);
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
    const existing = await repo.getMediaItem(id);
    if (!existing) {
      return NextResponse.json({ error: `Media item not found: ${id}` }, { status: 404 });
    }
    const body = (await request.json()) as Partial<MediaItem>;
    const updated: MediaItem = { ...existing, ...body, id: existing.id, updatedAt: new Date().toISOString() };
    const saved = await repo.saveMediaItem(updated);
    const res: APIResponse<MediaItem> = { data: saved };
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
    const item = await repo.getMediaItem(id);
    if (!item) {
      return NextResponse.json({ error: `Media item not found: ${id}` }, { status: 404 });
    }
    await repo.deleteMediaItem(id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return serverError(e);
  }
}
