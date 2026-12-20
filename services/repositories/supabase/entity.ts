import type { Entity, EntityKind, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { TypedDatabase } from '@/supabase/client';
import type { RawEntityRepository } from '../../interfaces/entity';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidateTaxonomyCacheBestEffort,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

type EntityRow = TypedDatabase['public']['Tables']['entities']['Row'];
type EntityInsert = TypedDatabase['public']['Tables']['entities']['Insert'];

/**
 * List projection for entity summaries (omits heavy JSONB timeline, faq, statistics).
 * Full entity detail queries (`getEntity`, `getEntityBySlug`) continue to fetch all fields.
 */
export const ENTITY_SUMMARY_COLUMNS =
  'id, slug, name, description, type, aliases, image, story_count, evidence_score, related_entity_ids, related_story_ids, related_topic_ids, created_at, updated_at';

export const ENTITY_DETAIL_COLUMNS = `${ENTITY_SUMMARY_COLUMNS}, tags, statistics, timeline, faq`;

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function normalizeEntityPagination(params?: APIListParams): { page: number; pageSize: number } {
  const rawPage = params?.page;
  const rawPageSize = params?.pageSize;
  const page = typeof rawPage === 'number' && Number.isFinite(rawPage) ? Math.max(1, Math.trunc(rawPage)) : 1;
  const requested =
    typeof rawPageSize === 'number' && Number.isFinite(rawPageSize) ? Math.trunc(rawPageSize) : DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(Math.max(1, requested), MAX_PAGE_SIZE);
  return { page, pageSize };
}

function e() { return db().from('entities'); }

export class SupabaseEntityRepository implements RawEntityRepository {
  async getEntities(params?: APIListParams): Promise<APIResponse<Entity[]>> {
    const { page, pageSize } = normalizeEntityPagination(params);
    const run = async (): Promise<APIResponse<Entity[]>> => withSupabaseBreaker(async () => {
      let query = e().select(ENTITY_SUMMARY_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`name.ilike.%${params.search}%,description.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query
        .order('name', { ascending: true })
        .order('id', { ascending: true });
      if (error) throw error;
      return { data: (data || []).map((row) => rowToEntity(row as EntityRow)), meta: { total: count || 0, page, pageSize } };
    });
    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-entities-list', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.ENTITIES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getEntity(id: string) {
    // Entity consumers pass slugs in some page-resolution paths. Select the
    // correct column before querying so non-UUID slugs never cause 22P02.
    const column = isUuid(id) ? 'id' : 'slug';
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await e().select(ENTITY_DETAIL_COLUMNS).eq(column, id).maybeSingle();
        if (error) throw error;
        return data ? rowToEntity(data) : undefined;
      }),
      ['supabase-entity', column, id],
      [PUBLIC_CACHE_TAGS.ENTITIES, `entity:${id}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getEntityBySlug(slug: string) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await e().select(ENTITY_DETAIL_COLUMNS).eq('slug', slug).single();
        if (error && error.code !== 'PGRST116') throw error;
        return data ? rowToEntity(data) : undefined;
      }),
      ['supabase-entity-slug', slug],
      [PUBLIC_CACHE_TAGS.ENTITIES, `entity:${slug}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getEntitiesByType(type: EntityKind) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await e()
          .select(ENTITY_SUMMARY_COLUMNS)
          .eq('type', type)
          .order('name', { ascending: true })
          .order('id', { ascending: true })
          .limit(100);
        if (error) throw error;
        return (data || []).map((row) => rowToEntity(row as EntityRow));
      }),
      ['supabase-entities-by-type', type],
      [PUBLIC_CACHE_TAGS.ENTITIES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  /**
   * Minimal slug-only projection for static-param enumeration and redirects.
   * Avoids transferring description, statistics, timeline, faq, and relation arrays.
   */
  async getEntitySlugsByType(type: EntityKind): Promise<string[]> {
    const { data, error } = await e()
      .select('slug')
      .eq('type', type)
      .order('slug', { ascending: true });
    if (error) throw error;
    return (data || [])
      .map((row: { slug?: string | null }) => row.slug)
      .filter((slug: string | null | undefined): slug is string => typeof slug === 'string' && slug.length > 0);
  }

  async save(entity: Entity) {
    const { data, error } = await e().upsert(rowFromEntity(entity)).select().single();
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('entities', [entity.slug, data?.slug].filter(Boolean) as string[], 'entity upsert');
    return rowToEntity(data);
  }

  async delete(id: string) {
    const { data: existing } = await e().select('slug').eq('id', id).maybeSingle();
    const { error } = await e().delete().eq('id', id);
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('entities', existing?.slug || undefined, 'entity deletion');
  }

  async count() {
    const { count, error } = await e().select('*', { count: 'exact', head: true });
    if (error) throw error;
    return count || 0;
  }
}

function rowToEntity(row: EntityRow): Entity {
  const rawStats = row.statistics as any;
  const statistics: import('@/types/canonical').StatItem[] = Array.isArray(rawStats)
    ? rawStats
    : (rawStats && typeof rawStats === 'object')
    ? Object.entries(rawStats).map(([label, value]) => ({ label, value: String(value) }))
    : [];

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    type: row.type as EntityKind,
    aliases: row.aliases || [],
    image: row.image || '',
    storyCount: row.story_count ?? 0,
    evidenceScore: row.evidence_score ?? 0,
    relatedEntityIds: row.related_entity_ids ?? [],
    relatedStoryIds: row.related_story_ids ?? [],
    relatedTopicIds: row.related_topic_ids ?? [],
    statistics,
    timeline: (row.timeline as import('@/types/canonical').TimelineEvent[]) ?? [],
    faq: (row.faq as import('@/types/canonical').FAQItem[]) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowFromEntity(e: Entity): EntityInsert {
  return {
    id: e.id,
    slug: e.slug,
    name: e.name,
    description: e.description,
    type: e.type,
    aliases: e.aliases || [],
    image: e.image,
    story_count: e.storyCount,
    evidence_score: e.evidenceScore,
    related_entity_ids: e.relatedEntityIds,
    related_story_ids: e.relatedStoryIds,
    related_topic_ids: e.relatedTopicIds,
    statistics: e.statistics,
    timeline: e.timeline,
    faq: e.faq,
    updated_at: new Date().toISOString(),
  };
}
