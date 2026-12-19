import { NextRequest, NextResponse } from 'next/server';
import { SupabaseEntityRepository } from '@/services/repositories/supabase/entity';
import type { Entity, APIResponse } from '@/types/canonical';
import { syncEntity, deleteEntity } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseEntityRepository();

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const entity = await repo.getEntityBySlug(slug);

    if (!entity) {
      return NextResponse.json({ error: `Entity not found: ${slug}` }, { status: 404 });
    }

    const res: APIResponse<Entity> = { data: entity };
    return applyPublicApiCacheHeaders(request, NextResponse.json(res));
  } catch (e) {
    return serverError(e);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const existing = await repo.getEntityBySlug(slug);

    if (!existing) {
      return NextResponse.json({ error: `Entity not found: ${slug}` }, { status: 404 });
    }

    const body = (await request.json()) as Partial<Entity>;
    const updated: Entity = { ...existing, ...body, slug: existing.slug, id: existing.id, updatedAt: new Date().toISOString() };
    const saved = await repo.save(updated);
    syncEntity(saved);
    const res: APIResponse<Entity> = { data: saved };
    return NextResponse.json(res);
  } catch (e) {
    return serverError(e);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.delete', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const entity = await repo.getEntityBySlug(slug);

    if (!entity) {
      return NextResponse.json({ error: `Entity not found: ${slug}` }, { status: 404 });
    }

    await repo.delete(entity.id);
    deleteEntity(slug);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return serverError(e);
  }
}
