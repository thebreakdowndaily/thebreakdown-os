import { NextRequest, NextResponse } from 'next/server';
import { SupabaseTopicRepository } from '@/services/repositories/supabase/topic';
import type { Topic, APIResponse, APIListParams } from '@/types/canonical';
import { syncTopic } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseTopicRepository();

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const parsedPage = searchParams.get('page') ? parseInt(searchParams.get('page')!, 10) : 1;
    const parsedPageSize = searchParams.get('pageSize') ? parseInt(searchParams.get('pageSize')!, 10) : 50;
    const params: APIListParams = {
      page: Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1),
      pageSize: Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 50), 100),
      search: searchParams.get('search') || undefined,
    };

    const result = await repo.getTopics(params);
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
    const body = (await request.json()) as Partial<Topic>;

    const now = new Date().toISOString();
    const topic: Topic = {
      id: body.id || crypto.randomUUID(),
      name: body.name || '',
      slug: body.slug || '',
      description: body.description || '',
      overview: body.overview,
      image: body.image,
      storyIds: body.storyIds || [],
      relatedEntityIds: body.relatedEntityIds || [],
      featuredStoryIds: body.featuredStoryIds || [],
      countries: body.countries || [],
      faq: body.faq || [],
      timeline: body.timeline || [],
      statistics: body.statistics || [],
      createdAt: now,
      updatedAt: now,
    };

    const saved = await repo.saveTopic(topic);
    syncTopic(saved);
    const res: APIResponse<Topic> = { data: saved };
    return NextResponse.json(res, { status: 201 });
  } catch (e) {
    return serverError(e);
  }
}