import type { Story, StorySummary, Topic, APIListParams, APIResponse } from '@/types/canonical';
import type { StoryService } from '../../interfaces/story';
import { isPubliclyPublished, storyPublicationContext } from '@/lib/story/publication';
import { LEGACY_PUBLIC_SLUGS } from '@/utils/data-layer/store';

import { validateStoryEvidenceCompleteness, PublicationBlockedError, DirectPublicationForbiddenError } from '@/lib/story/evidence-guard';
import { consumePublicationTokenWithContext } from '@/lib/editorial/publication-token';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';

function toStorySummary(story: Story): StorySummary {
  const {
    blocks: _blocks,
    sources: _sources,
    claims: _claims,
    timeline: _timeline,
    faq: _faq,
    charts: _charts,
    relatedStoryIds: _relatedStoryIds,
    relatedEntityIds: _relatedEntityIds,
    goldStandardAudit: _goldStandardAudit,
    ...summary
  } = story;
  return summary;
}

export class MemoryStoryService implements StoryService {
  private stories: Map<string, Story>;
  private evidenceVault?: EvidenceVaultService;

  constructor(stories: Story[] = [], evidenceVault?: EvidenceVaultService) {
    this.stories = new Map(stories.map(s => [s.id, s]));
    this.evidenceVault = evidenceVault;
  }

  public setEvidenceVault(vault: EvidenceVaultService): void {
    this.evidenceVault = vault;
  }

  public getEvidenceVault(): EvidenceVaultService | undefined {
    return this.evidenceVault;
  }

  async getStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    let list = Array.from(this.stories.values());
    if (params?.search) {
      const q = params.search.toLowerCase();
      list = list.filter(s => s.title.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q));
    }
    const total = list.length;
    if (params?.page && params?.pageSize) {
      const start = (params.page - 1) * params.pageSize;
      list = list.slice(start, start + params.pageSize);
    }
    return { data: list, meta: { total, page: params?.page || 1, pageSize: params?.pageSize || list.length } };
  }

  async getStory(id: string) {
    return this.stories.get(id);
  }

  async getStoryBySlug(slug: string) {
    return Array.from(this.stories.values()).find(s => s.slug === slug);
  }

  async saveStory(
    story: Story,
    options?: { publicationToken?: string; expectedVersion?: number; expectedContentFingerprint?: string },
  ) {
    let expectedVersion = options?.expectedVersion;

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
    }

    const existing = this.stories.get(story.id);
    if (
      (story.status === 'published' || story.publicationStatus === 'published') &&
      typeof expectedVersion === 'number' &&
      existing &&
      (existing.version ?? 1) !== expectedVersion
    ) {
      throw new Error(
        `Publication aborted for story ${story.id}: expected version ${expectedVersion}, actual ${existing.version ?? 1}.`,
      );
    }

    const nextContentRevision = existing
      ? computeStoryContentFingerprint(existing) !== computeStoryContentFingerprint(story)
        ? (existing.contentRevision ?? 1) + 1
        : (existing.contentRevision ?? story.contentRevision ?? 1)
      : (story.contentRevision ?? 1);

    this.stories.set(story.id, {
      ...story,
      contentRevision: nextContentRevision,
      updatedAt: new Date().toISOString(),
    });
    return this.stories.get(story.id)!;
  }

  async deleteStory(id: string) {
    this.stories.delete(id);
  }

  async publishStory(id: string) {
    const s = this.stories.get(id);
    if (!s) return undefined;

    // Phase 4B-2E: Evidence Provenance Publication Guard
    const validation = await validateStoryEvidenceCompleteness(s, this.evidenceVault);
    if (!validation.valid) {
      throw new PublicationBlockedError(validation.violations);
    }

    // Gold Standard Review Integrity Guard (Article XI / CR-01..03)
    const { validateGoldStandardAuditRecord } = await import('@/lib/editorial/gold-standard-review');
    const auditValidation = validateGoldStandardAuditRecord(s.goldStandardAudit, s);
    if (!auditValidation.valid) {
      throw new PublicationBlockedError(
        auditValidation.violations.length > 0
          ? auditValidation.violations
          : ['Gold Standard Review validation failed']
      );
    }

    const { issuePublicationToken } = await import('@/lib/editorial/publication-token');
    const token = issuePublicationToken(s.id);

    const updated = {
      ...s,
      status: 'published' as const,
      publicationStatus: 'published' as const,
      publishedAt: s.publishedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    return this.saveStory(updated, { publicationToken: token });
  }

  async count() {
    return this.stories.size;
  }

  async refresh(id?: string) {
    // Memory store doesn't need external refresh
  }

  async invalidate(id?: string) {
    // Memory store doesn't need cache invalidation
  }

  private isPublic(story: Story, now: Date): boolean {
    if (isPubliclyPublished(storyPublicationContext(story), now)) return true;
    const pubAt = story.publishedAt;
    if (LEGACY_PUBLIC_SLUGS.has(story.slug) && pubAt && new Date(pubAt).getTime() <= now.getTime()) return true;
    return false;
  }

  async getStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const res = await this.getStories(params);
    return { data: res.data.map(toStorySummary), meta: res.meta };
  }

  async getStoryDetailBySlug(slug: string): Promise<Story | undefined> {
    return this.getStoryBySlug(slug);
  }

  async getPublicStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>> {
    const res = await this.getPublicStories(params);
    return { data: res.data.map(toStorySummary), meta: res.meta };
  }

  async getPublicStoryTimelines(
    params?: APIListParams,
  ): Promise<APIResponse<Array<StorySummary & Pick<Story, 'timeline'>>>> {
    const res = await this.getPublicStories(params);
    return {
      data: res.data.map((s) => ({
        ...toStorySummary(s),
        timeline: s.timeline || [],
      })),
      meta: res.meta,
    };
  }

  async getPublicStories(params?: APIListParams): Promise<APIResponse<Story[]>> {
    const now = new Date();
    let list = Array.from(this.stories.values()).filter(s => this.isPublic(s, now));
    if (params?.search) {
      const q = params.search.toLowerCase();
      list = list.filter(s => s.title.toLowerCase().includes(q) || s.summary.toLowerCase().includes(q));
    }
    const total = list.length;
    if (params?.page && params?.pageSize) {
      const start = (params.page - 1) * params.pageSize;
      list = list.slice(start, start + params.pageSize);
    }
    return { data: list, meta: { total, page: params?.page || 1, pageSize: params?.pageSize || list.length } };
  }

  async getPublicStoryBySlug(slug: string): Promise<Story | undefined> {
    const story = Array.from(this.stories.values()).find(s => s.slug === slug);
    if (!story) return undefined;
    return this.isPublic(story, new Date()) ? story : undefined;
  }

  async getPublicStoriesForTopic(
    topic: Pick<Topic, 'id' | 'slug' | 'storyIds' | 'featuredStoryIds'>,
  ): Promise<APIResponse<StorySummary[]>> {
    const now = new Date();
    const storedStoryRefs = new Set([
      ...(topic.storyIds ?? []),
      ...(topic.featuredStoryIds ?? []),
    ]);
    const topicRefs = new Set([topic.id, topic.slug]);

    const matchingStories = Array.from(this.stories.values()).filter((story) => {
      if (!this.isPublic(story, now)) return false;

      const matchesStoredReference =
        storedStoryRefs.has(story.id) || storedStoryRefs.has(story.slug);
      const matchesReverseReference = (story.relatedTopicIds ?? []).some((id) => topicRefs.has(id));

      return matchesStoredReference || matchesReverseReference;
    });

    const uniqueStories = [...new Map(matchingStories.map((story) => [story.id, story])).values()];
    uniqueStories.sort(
      (a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime(),
    );

    const summaries = uniqueStories.map(toStorySummary);
    return {
      data: summaries,
      meta: { total: summaries.length, page: 1, pageSize: summaries.length },
    };
  }
}

