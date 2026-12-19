import type { Story, StorySummary, APIListParams, APIResponse } from '@/types/canonical';
import { db } from '@/lib/api-v2';
import type { TypedDatabase } from '@/supabase/client';
import type { StoryService } from '@/services/interfaces/story';
import {
  STORY_DETAIL_COLUMNS,
  STORY_SUMMARY_COLUMNS,
  STORY_TIMELINE_COLUMNS,
  normalizePagination,
  rowToStorySummary,
} from '@/services/repositories/supabase/story';
import { isPubliclyPublished, storyPublicationContext } from '@/lib/story/publication';

import { validateStoryEvidenceCompleteness, PublicationBlockedError, DirectPublicationForbiddenError } from '@/lib/story/evidence-guard';
import { consumePublicationToken } from '@/lib/editorial/publication-token';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';

export class CanonicalStoryService implements StoryService {
  private evidenceVault?: EvidenceVaultService;

  public setEvidenceVault(vault: EvidenceVaultService): void {
    this.evidenceVault = vault;
  }

  public getEvidenceVault(): EvidenceVaultService | undefined {
    return this.evidenceVault;
  }
  async getStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    const { page, pageSize } = normalizePagination(params);
    let query = db().from('stories').select(STORY_DETAIL_COLUMNS, { count: 'exact' });
    if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
    query = query.range((page - 1) * pageSize, page * pageSize - 1);
    const { data, count, error } = await query.order('published_at', { ascending: false });
    if (error) throw error;
    return {
      data: (data || []).map((row) => rowToStory(row as TypedDatabase['public']['Tables']['stories']['Row'])),
      meta: { total: count || 0, page, pageSize },
    };
  }

  async getStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const { page, pageSize } = normalizePagination(params);
    let query = db().from('stories').select(STORY_SUMMARY_COLUMNS, { count: 'exact' });
    if (params?.search) query = query.or(`title.ilike.%${params.search}%,summary.ilike.%${params.search}%`);
    query = query.range((page - 1) * pageSize, page * pageSize - 1);
    const { data, count, error } = await query.order('published_at', { ascending: false });
    if (error) throw error;
    return { data: (data || []).map(rowToStorySummary), meta: { total: count || 0, page, pageSize } };
  }

  async getStoryDetailBySlug(slug: string): Promise<Story | undefined> {
    return this.getStoryBySlug(slug);
  }

  async getStory(id: string): Promise<Story | undefined> {
    const { data, error } = await db().from('stories').select(STORY_DETAIL_COLUMNS).eq('id', id).single();
    if (error && error.code !== 'PGRST116') throw error;
    return data ? rowToStory(data as TypedDatabase['public']['Tables']['stories']['Row']) : undefined;
  }

  async getStoryBySlug(slug: string): Promise<Story | undefined> {
    const { data, error } = await db().from('stories').select(STORY_DETAIL_COLUMNS).eq('slug', slug).single();
    if (error && error.code !== 'PGRST116') throw error;
    return data ? rowToStory(data as TypedDatabase['public']['Tables']['stories']['Row']) : undefined;
  }

  async saveStory(story: Story, options?: { publicationToken?: string }): Promise<Story> {
    // Repository Publication Guard: Direct saves to 'published' must present a valid server-side publication token
    if (story.status === 'published' || story.publicationStatus === 'published') {
      const token = options?.publicationToken || (story as any)._publicationToken;
      if (!token || !consumePublicationToken(token, story.id)) {
        throw new DirectPublicationForbiddenError(
          `Direct saveStory with status='published' is prohibited for story ${story.id}. Publication must proceed via canonical publication contract or publishStory().`
        );
      }
    }

    const { data, error } = await db().from('stories').upsert(rowFromStory(story)).select().single();
    if (error) throw error;
    return rowToStory(data);
  }


  async saveStoryOCC(story: Story, expectedVersion: number, options?: { publicationToken?: string }): Promise<Story> {
    if (story.status === 'published' || story.publicationStatus === 'published') {
      const token = options?.publicationToken || (story as any)._publicationToken;
      if (!token || !consumePublicationToken(token, story.id)) {
        throw new DirectPublicationForbiddenError(
          `Direct saveStoryOCC with status='published' is prohibited for story ${story.id}. Publication must proceed via canonical publication contract or publishStory().`
        );
      }
    }

    const row = rowFromStory(story);
    row.version = (expectedVersion || 0) + 1; // Increment version

    const { data, error } = await db()
      .from('stories')
      .update(row)
      .eq('id', story.id)
      .eq('version', expectedVersion || 0)
      .select()
      .single();

    if (error && error.code !== 'PGRST116') throw error; // Re-throw real errors
    if (!data) {
      console.log('OCC_FAILURE NO DATA:', { expectedVersion, updatedVersion: row.version, storyId: story.id, error });
      throw new Error(`OCC_FAILURE: Story ${story.id} has been modified concurrently.`);
    }

    return rowToStory(data);
  }


  async deleteStory(id: string): Promise<void> {
    const { error } = await db().from('stories').delete().eq('id', id);
    if (error) throw error;
  }

  async publishStory(id: string): Promise<Story | undefined> {
    const story = await this.getStory(id);
    if (!story) return undefined;

    // Phase 4B-2E: Evidence Provenance Publication Guard
    const validation = await validateStoryEvidenceCompleteness(story, this.evidenceVault);
    if (!validation.valid) {
      throw new PublicationBlockedError(validation.violations);
    }

    // Publication Gate verification — ensure all gates pass before issuing token
    const { validateStoryForPublicationAsync } = await import('@/lib/editorial/publication-gate');
    const gateResult = await validateStoryForPublicationAsync(
      { storyId: story.id, triggeredBy: 'manual' },
      story,
      this.evidenceVault
    );
    if (!gateResult.passed) {
      const violations = gateResult.checks.filter(c => !c.passed).map(c => `${c.name}: ${c.reason}`);
      throw new PublicationBlockedError(violations);
    }

    const { issuePublicationToken } = await import('@/lib/editorial/publication-token');
    const token = issuePublicationToken(story.id);

    const updated = {
      ...story,
      status: 'published' as const,
      publicationStatus: 'published' as const,
      publishedAt: story.publishedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return this.saveStory(updated, { publicationToken: token });
  }

  async count(): Promise<number> {
    const { count, error } = await db().from('stories').select('*', { count: 'exact', head: true });
    if (error) throw error;
    return count || 0;
  }

  async refresh(id?: string): Promise<void> {
    // No-op for Supabase - data is always fresh
  }

  async invalidate(id?: string): Promise<void> {
    // No-op for Supabase - data is always fresh
  }

  async getPublicStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    const { page, pageSize } = normalizePagination(params);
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
    return { data: (data || []).map(rowToStory), meta: { total: count || 0, page, pageSize } };
  }

  async getPublicStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const { page, pageSize } = normalizePagination(params);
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
    return { data: (data || []).map(rowToStorySummary), meta: { total: count || 0, page, pageSize } };
  }

  async getPublicStoryTimelines(
    params?: APIListParams,
  ): Promise<APIResponse<Array<StorySummary & Pick<Story, 'timeline'>>>> {
    const { page, pageSize } = normalizePagination(params);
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
        ...rowToStorySummary(row as any),
        timeline: ((row as { timeline?: Story['timeline'] }).timeline || []) as Story['timeline'],
      })),
      meta: { total: count || 0, page, pageSize },
    };
  }

  async getPublicStoryBySlug(slug: string): Promise<Story | undefined> {
    const story = await this.getStoryBySlug(slug);
    if (!story) return undefined;
    return isPubliclyPublished(storyPublicationContext(story)) ? story : undefined;
  }
}

function rowToStory(row: import('@/supabase/client').TypedDatabase['public']['Tables']['stories']['Row']): Story {
  const status = (row.status as import('@/types/canonical').StoryStatus) || 'draft';
  const publicationStatus: import('@/types/canonical').PublicationStatus =
    status === 'published' ? 'published'
    : status === 'scheduled' ? 'scheduled'
    : status === 'review' ? 'review'
    : 'draft';

  return {
    id: row.id,
      version: row.version || 0,
    slug: row.slug,
    title: row.title,
    headline: row.headline || row.title,
    summary: row.summary || '',
    heroImage: row.hero_image || '',
    author: row.author || '',
    category: row.category || '',
    status,
    publicationStatus,
    storyType: 'standard' as import('@/types/canonical').StoryType,
    evidenceScore: row.evidence_score || 0,
    readingTime: row.reading_time || 0,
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
    scheduledAt: row.scheduled_at || undefined,
    scheduledBy: row.scheduled_by || undefined,
    blockReason: row.block_reason || undefined,
    blockedAt: row.blocked_at || undefined,
    fallbackStoryId: row.fallback_story_id || undefined,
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
    tags: s.tags,
    published_at: s.publishedAt || null,
    scheduled_at: s.scheduledAt || null,
    scheduled_by: s.scheduledBy || null,
    block_reason: s.blockReason || null,
    blocked_at: s.blockedAt || null,
    fallback_story_id: s.fallbackStoryId || null,
    updated_at: new Date().toISOString(),
    updated_by: s.updatedBy,
  };
}
