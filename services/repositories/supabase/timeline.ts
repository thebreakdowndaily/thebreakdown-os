import type { Timeline, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { TypedDatabase } from '@/supabase/client';
import type { TimelineService } from '../../interfaces/timeline';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidateTaxonomyCacheBestEffort,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

export const TIMELINE_COLUMNS =
  'id, title, description, events, category, tags, story_ids, entity_ids, topic_ids, created_at, updated_at';

type TimelineRow = TypedDatabase['public']['Tables']['timelines']['Row'];
type TimelineInsert = TypedDatabase['public']['Tables']['timelines']['Insert'];

function e() { return db().from('timelines'); }

export class SupabaseTimelineRepository implements TimelineService {
  async getTimelines(params?: APIListParams): Promise<APIResponse<Timeline[]>> {
    const page = Math.max(1, params?.page ?? 1);
    const pageSize = Math.min(Math.max(1, params?.pageSize ?? 50), 100);
    const run = async (): Promise<APIResponse<Timeline[]>> => withSupabaseBreaker(async () => {
      let query = e().select(TIMELINE_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,description.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('title');
      if (error) throw error;
      return { data: (data || []).map(rowToTimeline), meta: { total: count || 0, page, pageSize } };
    });
    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-timelines-list', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.TIMELINES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getTimeline(id: string) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await e().select(TIMELINE_COLUMNS).eq('id', id).single();
        if (error && error.code !== 'PGRST116') throw error;
        return data ? rowToTimeline(data) : undefined;
      }),
      ['supabase-timeline', id],
      [PUBLIC_CACHE_TAGS.TIMELINES, `timeline:${id}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async saveTimeline(timeline: Timeline) {
    const { data, error } = await e().upsert(rowFromTimeline(timeline)).select().single();
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('timelines', timeline.id, 'timeline upsert');
    return rowToTimeline(data);
  }

  async deleteTimeline(id: string) {
    const { error } = await e().delete().eq('id', id);
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('timelines', id, 'timeline deletion');
  }

  async count() {
    const { count, error } = await e().select('*', { count: 'exact', head: true });
    if (error) throw error;
    return count || 0;
  }
}

function rowToTimeline(row: TimelineRow): Timeline {
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    category: row.category || '',
    storyIds: row.story_ids || [],
    entityIds: row.entity_ids || [],
    topicIds: row.topic_ids || [],
    events: (row.events as import('@/types/canonical').TimelineEvent[]) || [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowFromTimeline(t: Timeline): TimelineInsert {
  return {
    id: t.id,
    title: t.title,
    description: t.description,
    category: t.category,
    story_ids: t.storyIds,
    entity_ids: t.entityIds,
    topic_ids: t.topicIds,
    events: t.events,
    updated_at: new Date().toISOString(),
  };
}
