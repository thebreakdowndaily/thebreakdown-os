import { NextRequest, NextResponse } from 'next/server';
import { SupabaseEntityRepository } from '@/services/repositories/supabase/entity';
import type { Entity, EntityKind, APIResponse, APIListParams } from '@/types/canonical';
import { syncEntity } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseEntityRepository();

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const typeParam = searchParams.get('type') as EntityKind | null;

    if (typeParam) {
      const entities: Entity[] = await repo.getEntitiesByType(typeParam);
      const search = searchParams.get('search')?.toLowerCase();
      let filtered = entities;
      if (search) {
        filtered = entities.filter((e: Entity) => e.name.toLowerCase().includes(search) || e.description.toLowerCase().includes(search));
      }
      const res: APIResponse<Entity[]> = { data: filtered, meta: { total: filtered.length, page: 1, pageSize: filtered.length } };
      const response = NextResponse.json(res);
      return applyPublicApiCacheHeaders(request, response, { allowPublic: !search });
    }

    const pageStr = searchParams.get('page');
    const pageSizeStr = searchParams.get('pageSize');
    const parsedPage = pageStr ? parseInt(pageStr, 10) : 1;
    const parsedPageSize = pageSizeStr ? parseInt(pageSizeStr, 10) : 50;
    const params: APIListParams = {
      page: Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1),
      pageSize: Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 50), 100),
      search: searchParams.get('search') || undefined,
    };

    const result = await repo.getEntities(params);
    const response = NextResponse.json(result);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !params.search });
  } catch (e) {
    return serverError(e);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const body = (await request.json()) as Partial<Entity>;

    const now = new Date().toISOString();
    const entity: Entity = {
      id: body.id || crypto.randomUUID(),
      type: body.type || 'organization',
      name: body.name || '',
      slug: body.slug || '',
      description: body.description || '',
      aliases: body.aliases || [],
      image: body.image,
      storyCount: body.storyCount || 0,
      evidenceScore: body.evidenceScore || 0,
      relatedEntityIds: body.relatedEntityIds || [],
      relatedStoryIds: body.relatedStoryIds || [],
      relatedTopicIds: body.relatedTopicIds || [],
      statistics: body.statistics || [],
      timeline: body.timeline || [],
      faq: body.faq || [],
      createdAt: now,
      updatedAt: now,
    };

    const saved = await repo.save(entity);
    syncEntity(saved);
    const res: APIResponse<Entity> = { data: saved };
    return NextResponse.json(res, { status: 201 });
  } catch (e) {
    return serverError(e);
  }
}
