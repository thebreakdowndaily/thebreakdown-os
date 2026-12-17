import type { Topic, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { TypedDatabase } from '@/supabase/client';
import type { TopicService } from '../../interfaces/topic';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidateTaxonomyCacheBestEffort,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

export const TOPIC_COLUMNS =
  'id, slug, name, description, category, tags, related_entity_ids, related_story_ids, story_ids, featured_story_ids, countries, faq, timeline, statistics, created_at, updated_at';

type TopicRow = TypedDatabase['public']['Tables']['topics']['Row'];
type TopicInsert = TypedDatabase['public']['Tables']['topics']['Insert'];

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export class SupabaseTopicRepository implements TopicService {
  async getTopics(params?: APIListParams): Promise<APIResponse<Topic[]>> {
    const page = Math.max(1, params?.page ?? 1);
    const pageSize = Math.min(Math.max(1, params?.pageSize ?? 50), 100);
    const run = async (): Promise<APIResponse<Topic[]>> => withSupabaseBreaker(async () => {
      let query = db().from('topics').select(TOPIC_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`name.ilike.%${params.search}%,description.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('name');
      if (error) throw error;
      return { data: (data || []).map(rowToTopic), meta: { total: count || 0, page, pageSize } };
    });
    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-topics-list', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.TOPICS],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getTopic(id: string) {
    // Callers historically pass both UUIDs and slugs. Do not send a slug to
    // the UUID-typed id column: PostgreSQL rejects it with 22P02.
    const column = isUuid(id) ? 'id' : 'slug';
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await db().from('topics').select(TOPIC_COLUMNS).eq(column, id).maybeSingle();
        if (error) throw error;
        return data ? rowToTopic(data) : undefined;
      }),
      ['supabase-topic', column, id],
      [PUBLIC_CACHE_TAGS.TOPICS, `topic:${id}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getTopicBySlug(slug: string) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await db().from('topics').select(TOPIC_COLUMNS).eq('slug', slug).single();
        if (error && error.code !== 'PGRST116') throw error;
        return data ? rowToTopic(data) : undefined;
      }),
      ['supabase-topic-slug', slug],
      [PUBLIC_CACHE_TAGS.TOPICS, `topic:${slug}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async saveTopic(topic: Topic) {
    const { data: existing, error: lookupError } = await db()
      .from('topics')
      .select('slug')
      .eq('id', topic.id)
      .maybeSingle();
    if (lookupError) throw lookupError;

    const { data, error } = await db().from('topics').upsert(rowFromTopic(topic)).select().single();
    if (error) throw error;
    if (!data) throw new Error('Topic upsert completed without returning a row');

    const affectedSlugs = [existing?.slug, data.slug, topic.slug]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    await invalidateTaxonomyCacheBestEffort('topics', affectedSlugs, 'topic upsert');
    return rowToTopic(data);
  }

  async deleteTopic(id: string) {
    const { data: existing, error: lookupError } = await db()
      .from('topics')
      .select('slug')
      .eq('id', id)
      .maybeSingle();
    if (lookupError) throw lookupError;

    const { error } = await db().from('topics').delete().eq('id', id);
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('topics', existing?.slug || undefined, 'topic deletion');
  }

  async count() {
    return withSupabaseBreaker(async () => {
      const { count, error } = await db().from('topics').select('id', { count: 'exact', head: true });
      if (error) throw error;
      return count || 0;
    });
  }
}

function rowToTopic(row: TopicRow): Topic {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    overview: undefined,
    image: '',
    storyIds: row.story_ids || [],
    relatedEntityIds: row.related_entity_ids || [],
    featuredStoryIds: row.featured_story_ids || [],
    countries: row.countries || [],
    faq: (row.faq as import('@/types/canonical').FAQItem[]) || [],
    timeline: (row.timeline as import('@/types/canonical').TimelineEvent[]) || [],
    statistics: (row.statistics as import('@/types/canonical').StatItem[]) || [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowFromTopic(t: Topic): TopicInsert {
  return {
    id: t.id,
    slug: t.slug,
    name: t.name,
    description: t.description,
    category: '',
    tags: [],
    related_entity_ids: t.relatedEntityIds,
    related_story_ids: [],
    story_ids: t.storyIds,
    featured_story_ids: t.featuredStoryIds,
    countries: t.countries,
    faq: t.faq,
    statistics: t.statistics,
    timeline: t.timeline,
    updated_at: new Date().toISOString(),
  };
}
