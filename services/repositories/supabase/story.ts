import type { Story, StorySummary, Topic, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { StoryService } from '../../interfaces/story';
import { isPubliclyPublished, storyPublicationContext } from '@/lib/story/publication';

import { validateStoryEvidenceCompleteness, PublicationBlockedError, DirectPublicationForbiddenError } from '@/lib/story/evidence-guard';
import { consumePublicationTokenWithContext } from '@/lib/editorial/publication-token';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import { getServiceClient, type TypedDatabase } from '@/supabase/client';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

/**
 * Projected column list for story summaries/lists.
 * Excludes large JSONB columns (blocks, claims, sources, timeline, faq, charts, gold_standard_audit)
 * to avoid transferring ~443 KB per list request when only metadata/card fields are needed.
 */
export const STORY_SUMMARY_COLUMNS =
  'id, slug, title, headline, summary, category, status, hero_image, hero_image_alt, hero_image_is_decorative, author, evidence_score, reading_time, published_at, created_at, updated_at, updated_by, tags, is_test_artifact, related_topic_ids';

export const STORY_TIMELINE_COLUMNS = `${STORY_SUMMARY_COLUMNS}, timeline`;

export const STORY_DETAIL_COLUMNS =
  `${STORY_SUMMARY_COLUMNS}, blocks, sources, claims, timeline, faq, charts, related_story_ids, related_entity_ids, scheduled_at, notes, block_reason, blocked_at, gold_standard_audit, content_fingerprint, version, content_revision`;

export class ConcurrentStoryModificationError extends Error {
  public readonly status = 409;
  public readonly code = 'CONCURRENT_STORY_MODIFICATION';
  constructor(message: string) {
    super(message);
    this.name = 'ConcurrentStoryModificationError';
  }
}

export function normalizePagination(params?: APIListParams): { page: number; pageSize: number } {
  const page = Math.max(1, params?.page ?? 1);
  const requested = params?.pageSize ?? DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(Math.max(1, requested), MAX_PAGE_SIZE);
  return { page, pageSize };
}

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/**
 * Public story cache invalidation is a post-commit side effect. A cache runtime
 * failure must never make a successful database write appear to have failed.
 */
async function invalidateStoryCachesBestEffort(input: {
  slug?: string;
  relatedTopicIds?: string[];
  category?: string | string[];
}): Promise<void> {
  try {
    const { invalidatePublicStoryCaches } = await import('@/lib/cache/revalidation');
    await invalidatePublicStoryCaches(input);
  } catch (error) {
    console.error('[SupabaseStoryRepository] Public story cache invalidation failed after committed write:', {
      slug: input.slug,
      error: error instanceof Error ? error.message : 'unknown_error',
    });
  }
}

export class SupabaseStoryRepository implements StoryService {
  private clientOverride?: any;

  constructor(client?: any) {
    this.clientOverride = client;
  }
  private evidenceVault?: EvidenceVaultService;

  public setEvidenceVault(vault: EvidenceVaultService): void {
    this.evidenceVault = vault;
  }

  public getEvidenceVault(): EvidenceVaultService | undefined {
    return this.evidenceVault;
  }

  async getStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    const { page, pageSize } = normalizePagination(params);
    return withSupabaseBreaker(async () => {
      let query = db().from('stories').select(STORY_DETAIL_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('published_at', { ascending: false });
      if (error) throw error;
      return {
        data: (data || []).map((row) => rowToStory(row as TypedDatabase['public']['Tables']['stories']['Row'])),
        meta: { total: count || 0, page, pageSize },
      };
    });
  }

  async getStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const { page, pageSize } = normalizePagination(params);
    return withSupabaseBreaker(async () => {
      let query = db().from('stories').select(STORY_SUMMARY_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('published_at', { ascending: false });
      if (error) throw error;
      return {
        data: (data || []).map(rowToStorySummary),
        meta: { total: count || 0, page, pageSize },
      };
    });
  }

  async getStory(id: string, options?: { client?: any }) {
    const client = options?.client || this.clientOverride || db();
    // Story references are persisted as either UUIDs or slugs in legacy
    // topic/story data. Route each value to the correctly typed column.
    const column = isUuid(id) ? 'id' : 'slug';
    const exec = async () => {
      const { data, error } = await client.from('stories').select(STORY_DETAIL_COLUMNS).eq(column, id).maybeSingle();
      if (error) throw error;
      return data ? rowToStory(data as TypedDatabase['public']['Tables']['stories']['Row']) : undefined;
    };
    return options?.client || this.clientOverride ? exec() : withSupabaseBreaker(exec);
  }

  async getStoryBySlug(slug: string, options?: { client?: any }) {
    const client = options?.client || this.clientOverride || db();
    const exec = async () => {
      const { data, error } = await client.from('stories').select('*').eq('slug', slug).single();
      if (error && error.code !== 'PGRST116') throw error;
      return data ? rowToStory(data) : undefined;
    };
    return options?.client || this.clientOverride ? exec() : withSupabaseBreaker(exec);
  }

  async getStoryDetailBySlug(slug: string, options?: { client?: any }) {
    return this.getStoryBySlug(slug, options);
  }

  async saveStory(
    story: Story,
    options?: { publicationToken?: string; client?: any; expectedVersion?: number; expectedContentFingerprint?: string },
  ) {
    let expectedVersion = options?.expectedVersion;
    let expectedContentFingerprint = options?.expectedContentFingerprint;

    // Repository Publication Guard: Direct saves to 'published' must present a valid server-side publication token
    if (story.status === 'published' || story.publicationStatus === 'published') {
      const token = options?.publicationToken || (story as any)._publicationToken;
      const consumed = token ? consumePublicationTokenWithContext(token, story.id) : { valid: false };
      if (!consumed.valid) {
        throw new DirectPublicationForbiddenError(
          `Direct saveStory with status='published' is prohibited for story ${story.id}. Publication must proceed via canonical publication contract or publishStory().`
        );
      }
      expectedVersion = expectedVersion ?? consumed.expectedVersion;
      expectedContentFingerprint = expectedContentFingerprint ?? consumed.expectedContentFingerprint;
    }

    const client = options?.client || this.clientOverride || (typeof window === 'undefined' ? getServiceClient() : db());
    let savedRow: TypedDatabase['public']['Tables']['stories']['Row'];

    if (
      (story.status === 'published' || story.publicationStatus === 'published') &&
      typeof expectedVersion === 'number'
    ) {
      let query = client
        .from('stories')
        .update(rowFromStory(story))
        .eq('id', story.id)
        .eq('version', expectedVersion);
      if (expectedContentFingerprint) {
        query = query.or(
          `content_fingerprint.is.null,content_fingerprint.eq.${expectedContentFingerprint}`,
        );
      }
      const { data, error } = await query.select().maybeSingle();
      if (error) throw error;
      if (!data) {
        throw new ConcurrentStoryModificationError(
          `Publication aborted for story ${story.id}: story version ${expectedVersion} or content fingerprint changed prior to commit.`
        );
      }
      savedRow = data;
    } else {
      const { data, error } = await client.from('stories').upsert(rowFromStory(story)).select().single();
      if (error) throw error;
      savedRow = data;
    }
    const saved = rowToStory(savedRow);

    // Injected clients are isolated (tests, migrations, and specialized callers).
    // Only normal server-side repository writes invalidate the production public cache.
    if (!options?.client && !this.clientOverride && typeof window === 'undefined') {
      // The shared STORIES tag invalidates all public story projections and topic caches.
      // Avoid a second topic lookup here; publication side-effects resolve route-specific tags.
      await invalidateStoryCachesBestEffort({ slug: saved.slug });
    }
    return saved;
  }

  async deleteStory(id: string, options?: { client?: any }) {
    const client = options?.client || this.clientOverride || (typeof window === 'undefined' ? getServiceClient() : db());
    let existingSlug: string | undefined;
    if (!options?.client && !this.clientOverride && typeof window === 'undefined') {
      const { data: existing, error: lookupError } = await client
        .from('stories')
        .select('slug')
        .eq('id', id)
        .maybeSingle();
      if (lookupError) throw lookupError;
      existingSlug = existing?.slug;
    }

    const { error } = await client.from('stories').delete().eq('id', id);
    if (error) throw error;

    if (!options?.client && !this.clientOverride && typeof window === 'undefined') {
      await invalidateStoryCachesBestEffort({ slug: existingSlug });
    }
  }
  
  async publishStory(id: string, options?: { client?: any }) {
    const client = options?.client || this.clientOverride || (typeof window === 'undefined' ? getServiceClient() : db());
    const story = await this.getStory(id, { client });
    if (!story) return undefined;

    // Phase 4B-2E: Evidence Provenance Publication Guard
    const validation = await validateStoryEvidenceCompleteness(story, this.evidenceVault);
    if (!validation.valid) {
      throw new PublicationBlockedError(validation.violations);
    }

    // Gold Standard Review Integrity Guard (Article XI / CR-01..03)
    const { validateGoldStandardAuditRecord } = await import('@/lib/editorial/gold-standard-review');
    const auditValidation = validateGoldStandardAuditRecord(story.goldStandardAudit, story);
    if (!auditValidation.valid) {
      throw new PublicationBlockedError(
        auditValidation.violations.length > 0
          ? auditValidation.violations
          : ['Gold Standard Review validation failed']
      );
    }

    // Mint server-side single-use publication token for the transition
    const { issuePublicationToken } = await import('@/lib/editorial/publication-token');
    const token = issuePublicationToken(story.id, {
      expectedVersion: story.version,
      expectedContentFingerprint: story.contentFingerprint,
    });

    const updated = {
      ...story,
      status: 'published' as const,
      publicationStatus: 'published' as const,
      publishedAt: story.publishedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    // Let saveStory resolve its own default client so its normal server-side
    // post-commit cache invalidation runs. Explicitly injected clients remain isolated.
    const saveOptions = options?.client || this.clientOverride
      ? { publicationToken: token, client }
      : { publicationToken: token };
    return this.saveStory(updated, saveOptions);
  }

  async count() {
    return withSupabaseBreaker(async () => {
      const { count, error } = await db().from('stories').select('id', { count: 'exact', head: true });
      if (error) throw error;
      return count || 0;
    });
  }

  async refresh(id?: string) {
    // Supabase store triggers Next.js revalidation if needed
  }

  async invalidate(id?: string) {
    // Implement cache invalidation for Next.js if needed
  }

  async getPublicStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    const { page, pageSize } = normalizePagination(params);
    const run = async (): Promise<APIResponse<Story[]>> => withSupabaseBreaker(async () => {
      let query = db().from('stories').select('*', { count: 'exact' });
      const now = new Date().toISOString();
      query = query
        .eq('status', 'published')
        .eq('is_test_artifact', false)
        .lte('published_at', now);
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('published_at', { ascending: false });
      if (error) throw error;
      return {
        data: (data || []).map(rowToStory),
        meta: { total: count || 0, page, pageSize },
      };
    });

    // Search results are intentionally uncached. Stable public list pages share
    // a tagged one-hour cache to avoid repeated full-row egress.
    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-public-stories-full', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.STORIES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getPublicStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const { page, pageSize } = normalizePagination(params);
    const run = async (): Promise<APIResponse<StorySummary[]>> => withSupabaseBreaker(async () => {
      let query = db().from('stories').select(STORY_SUMMARY_COLUMNS, { count: 'exact' });
      const now = new Date().toISOString();
      query = query
        .eq('status', 'published')
        .eq('is_test_artifact', false)
        .lte('published_at', now);
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('published_at', { ascending: false });
      if (error) throw error;
      return {
        data: (data || []).map(rowToStorySummary),
        meta: { total: count || 0, page, pageSize },
      };
    });

    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-public-story-summaries', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.STORIES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getPublicStoryTimelines(
    params?: APIListParams,
  ): Promise<APIResponse<Array<StorySummary & Pick<Story, 'timeline'>>>> {
    const { page, pageSize } = normalizePagination(params);
    const run = async (): Promise<APIResponse<Array<StorySummary & Pick<Story, 'timeline'>>>> => {
      let query = db().from('stories').select(STORY_TIMELINE_COLUMNS, { count: 'exact' });
      const now = new Date().toISOString();
      query = query
        .eq('status', 'published')
        .eq('is_test_artifact', false)
        .lte('published_at', now);
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      const { data, count, error } = await query.order('published_at', { ascending: false });
      if (error) throw error;
      return {
        data: (data || []).map((row) => ({
          ...rowToStorySummary(row as StorySummaryRow),
          timeline: ((row as { timeline?: Story['timeline'] }).timeline || []) as Story['timeline'],
        })),
        meta: { total: count || 0, page, pageSize },
      };
    };

    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-public-story-timelines', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.STORIES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  /**
   * Fetch only public story summaries connected to this topic by explicit canonical
   * references. Each database request is paginated and excludes heavy JSONB blobs.
   */
  async getPublicStoriesForTopic(
    topic: Pick<Topic, 'id' | 'slug' | 'storyIds' | 'featuredStoryIds'>,
  ): Promise<APIResponse<StorySummary[]>> {
    const topicRefs = [...new Set([
      ...(topic.storyIds ?? []),
      ...(topic.featuredStoryIds ?? []),
    ].filter((value): value is string => typeof value === 'string' && value.length > 0))].sort();

    return withPublicCache(
      async (): Promise<APIResponse<StorySummary[]>> => {
        const now = new Date().toISOString();
        const buildPublicQuery = () => db()
          .from('stories')
          .select(STORY_SUMMARY_COLUMNS, { count: 'exact' })
          .eq('status', 'published')
          .eq('is_test_artifact', false)
          .lte('published_at', now)
          .order('published_at', { ascending: false });

        const uuidRefs = topicRefs.filter(isUuid);
        const slugRefs = topicRefs.filter((value) => !isUuid(value));
        const queryFactories: Array<() => ReturnType<typeof buildPublicQuery>> = [];

        if (uuidRefs.length > 0) queryFactories.push(() => buildPublicQuery().in('id', uuidRefs));
        if (slugRefs.length > 0) queryFactories.push(() => buildPublicQuery().in('slug', slugRefs));

        for (const reference of new Set([topic.id, topic.slug])) {
          queryFactories.push(() => buildPublicQuery().contains('related_topic_ids', [reference]));
        }

        const readAllPages = async (
          makeQuery: () => ReturnType<typeof buildPublicQuery>,
        ): Promise<StorySummary[]> => {
          const pageSize = 250;
          const stories: StorySummary[] = [];
          let page = 0;

          while (true) {
            const start = page * pageSize;
            const { data, count, error } = await makeQuery().range(start, start + pageSize - 1);
            if (error) throw error;

            const rows = (data ?? []).map(rowToStorySummary);
            stories.push(...rows);
            if (
              rows.length < pageSize ||
              (count !== null && count !== undefined && stories.length >= count)
            ) {
              break;
            }
            page += 1;
          }

          return stories;
        };

        const results = await Promise.all(queryFactories.map(readAllPages));
        const uniqueStories = new Map<string, StorySummary>();
        for (const story of results.flat()) uniqueStories.set(story.id, story);
        const data = [...uniqueStories.values()].sort(
          (left, right) => Date.parse(right.publishedAt) - Date.parse(left.publishedAt),
        );

        return {
          data,
          meta: { total: data.length, page: 1, pageSize: data.length },
        };
      },
      ['supabase-public-stories-topic', topic.id, topic.slug, ...topicRefs],
      [PUBLIC_CACHE_TAGS.STORIES, PUBLIC_CACHE_TAGS.TOPICS, `topic:${topic.slug}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getPublicStoryBySlug(slug: string): Promise<Story | undefined> {
    const loadPublicStory = async () => {
      const story = await this.getStoryBySlug(slug);
      if (!story || story.isTestArtifact) return undefined;
      return isPubliclyPublished(storyPublicationContext(story)) ? story : undefined;
    };

    // Injected clients (tests and isolated callers) must not share production cache entries.
    if (this.clientOverride) return loadPublicStory();

    return withPublicCache(
      loadPublicStory,
      ['supabase-public-story-detail', slug],
      [PUBLIC_CACHE_TAGS.STORIES, `story:${slug}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }


}

export type StorySummaryRow = Pick<
  import('@/supabase/client').TypedDatabase['public']['Tables']['stories']['Row'],
  | 'id'
  | 'slug'
  | 'title'
  | 'headline'
  | 'summary'
  | 'category'
  | 'status'
  | 'hero_image'
  | 'hero_image_alt'
  | 'hero_image_is_decorative'
  | 'author'
  | 'evidence_score'
  | 'reading_time'
  | 'published_at'
  | 'created_at'
  | 'updated_at'
  | 'updated_by'
  | 'tags'
  | 'related_topic_ids'
> & { is_test_artifact?: boolean | null };

export function rowToStorySummary(row: StorySummaryRow): StorySummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    headline: row.headline || row.title,
    summary: row.summary || '',
    heroImage: row.hero_image || '',
    heroImageAlt: row.hero_image_alt || undefined,
    heroImageIsDecorative: row.hero_image_is_decorative || undefined,
    author: row.author || '',
    category: row.category || '',
    status: (row.status as import('@/types/canonical').StoryStatus) || 'draft',
    publicationStatus: (['draft', 'review', 'scheduled', 'published', 'archived', 'superseded'].includes(row.status)
      ? row.status as import('@/types/canonical').PublicationStatus
      : 'draft'),
    isTestArtifact: row.is_test_artifact ?? false,
    storyType: 'standard' as import('@/types/canonical').StoryType,
    evidenceScore: row.evidence_score || 0,
    readingTime: row.reading_time || 0,
    publishedAt: row.published_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by || undefined,
    tags: row.tags || [],
    relatedTopicIds: row.related_topic_ids || [],
  };
}

function rowToStory(row: import('@/supabase/client').TypedDatabase['public']['Tables']['stories']['Row']): Story {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    headline: row.headline || row.title,
    summary: row.summary || '',
    heroImage: row.hero_image || '',
    heroImageAlt: row.hero_image_alt || undefined,
    heroImageIsDecorative: row.hero_image_is_decorative || undefined,
    author: row.author || '',
    category: row.category || '',
    status: (row.status as import('@/types/canonical').StoryStatus) || 'draft',
    publicationStatus: (['draft', 'review', 'scheduled', 'published', 'archived', 'superseded'].includes(row.status)
      ? row.status as import('@/types/canonical').PublicationStatus
      : 'draft'),
    isTestArtifact: (row as any).is_test_artifact ?? false,
    storyType: 'standard' as import('@/types/canonical').StoryType,
    evidenceScore: row.evidence_score || 0,
    readingTime: row.reading_time || 0,
    version: typeof (row as { version?: unknown }).version === 'number' ? (row as { version: number }).version : 1,
    contentRevision:
      typeof (row as { content_revision?: unknown }).content_revision === 'number'
        ? Number((row as { content_revision: number }).content_revision)
        : 1,
    publishedAt: row.published_at || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by || undefined,
    tags: row.tags || [],
    blocks: (row.blocks as Story['blocks']) || [],
    sources: (row.sources as Story['sources']) || [],
    claims: (row.claims as Story['claims']) || [],
    timeline: (row.timeline as Story['timeline']) || [],
    faq: (row.faq as Story['faq']) || [],
    charts: (row.charts as Story['charts']) || [],
    relatedStoryIds: row.related_story_ids || [],
    relatedEntityIds: row.related_entity_ids || [],
    relatedTopicIds: row.related_topic_ids || [],
    goldStandardAudit: (row.gold_standard_audit as any) || undefined,
    contentFingerprint: row.content_fingerprint || undefined,
  };
}

function rowFromStory(s: Story): import('@/supabase/client').TypedDatabase['public']['Tables']['stories']['Insert'] {
  return {
    id: s.id,
    slug: s.slug,
    title: s.title,
    headline: s.headline,
    summary: s.summary,
    hero_image: s.heroImage,
    hero_image_alt: s.heroImageAlt,
    hero_image_is_decorative: s.heroImageIsDecorative,
    author: s.author,
    category: s.category,
    status: s.status,
    evidence_score: s.evidenceScore,
    reading_time: s.readingTime,
    blocks: s.blocks,
    sources: s.sources,
    claims: s.claims,
    timeline: s.timeline,
    faq: s.faq,
    charts: s.charts,
    related_story_ids: s.relatedStoryIds,
    related_entity_ids: s.relatedEntityIds,
    related_topic_ids: s.relatedTopicIds,
    is_test_artifact: s.isTestArtifact ?? false,
    tags: s.tags,
    published_at: s.publishedAt,
    updated_at: new Date().toISOString(),
    updated_by: s.updatedBy,
    gold_standard_audit: s.goldStandardAudit ?? null,
    content_fingerprint: s.contentFingerprint ?? null,
  };
}
