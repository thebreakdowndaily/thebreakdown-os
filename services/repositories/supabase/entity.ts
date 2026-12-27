import type { Entity, EntityKind, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { TypedDatabase } from '@/supabase/client';
import type { RawEntityRepository } from '../../interfaces/entity';

type EntityRow = TypedDatabase['public']['Tables']['entities']['Row'];
type EntityInsert = TypedDatabase['public']['Tables']['entities']['Insert'];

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
    let query = e().select('*', { count: 'exact' });
    if (params?.search) query = query.or(`name.ilike.%${params.search}%,description.ilike.%${params.search}%`);
    query = query.range((page - 1) * pageSize, page * pageSize - 1);
    const { data, count, error } = await query
      .order('name', { ascending: true })
      .order('id', { ascending: true });
    if (error) throw error;
    return { data: (data || []).map(rowToEntity), meta: { total: count || 0, page, pageSize } };
  }

  async getEntity(id: string) {
    // Entity consumers pass slugs in some page-resolution paths. Select the
    // correct column before querying so non-UUID slugs never cause 22P02.
    const column = isUuid(id) ? 'id' : 'slug';
    const { data, error } = await e().select('*').eq(column, id).maybeSingle();
    if (error) throw error;
    return data ? rowToEntity(data) : undefined;
  }

  async getEntityBySlug(slug: string) {
    const { data, error } = await e().select('*').eq('slug', slug).single();
    if (error && error.code !== 'PGRST116') throw error;
    return data ? rowToEntity(data) : undefined;
  }

  async getEntitiesByType(type: EntityKind) {
    const { data, error } = await e()
      .select('*')
      .eq('type', type)
      .order('name', { ascending: true })
      .order('id', { ascending: true });
    if (error) throw error;
    return (data || []).map(rowToEntity);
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
    return rowToEntity(data);
  }

  async delete(id: string) {
    const { error } = await e().delete().eq('id', id);
    if (error) throw error;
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
    ? rawStats.map((stat) => {
        const rawValue = stat?.value;
        if (rawValue === null || rawValue === undefined || rawValue === '') {
          return { ...stat, label: String(stat?.label || ''), value: null, status: stat?.status || 'unavailable' };
        }
        return { ...stat, label: String(stat?.label || ''), value: String(rawValue), status: stat?.status || 'measured' };
      })
    : (rawStats && typeof rawStats === 'object')
    ? Object.entries(rawStats).map(([label, value]) => {
        if (value === null || value === undefined || value === '') {
          return { label, value: null, status: 'unavailable' as const };
        }
        return { label, value: String(value), status: 'measured' as const };
      })
    : [];

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    type: row.type as EntityKind,
    aliases: row.aliases || [],
    image: row.image || '',
    storyCount: typeof row.story_count === 'number' && Number.isFinite(row.story_count) ? row.story_count : 0,
    evidenceScore: typeof row.evidence_score === 'number' && Number.isFinite(row.evidence_score) ? row.evidence_score : null,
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
