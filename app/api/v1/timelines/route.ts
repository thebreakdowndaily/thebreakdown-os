import { NextRequest, NextResponse } from 'next/server';
import { SupabaseTimelineRepository } from '@/services/repositories/supabase/timeline';
import type { Timeline, APIResponse, APIListParams } from '@/types/canonical';
import { syncTimeline } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseTimelineRepository();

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

    const result = await repo.getTimelines(params);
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
    const body = (await request.json()) as Partial<Timeline>;

    const now = new Date().toISOString();
    const timeline: Timeline = {
      id: body.id || crypto.randomUUID(),
      title: body.title || '',
      description: body.description || '',
      category: body.category || '',
      storyIds: body.storyIds || [],
      entityIds: body.entityIds || [],
      topicIds: body.topicIds || [],
      events: body.events || [],
      createdAt: now,
      updatedAt: now,
    };

    const saved = await repo.saveTimeline(timeline);
    syncTimeline(saved);
    const res: APIResponse<Timeline> = { data: saved };
    return NextResponse.json(res, { status: 201 });
  } catch (e) {
    return serverError(e);
  }
}
