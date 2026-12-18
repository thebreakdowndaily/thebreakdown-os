import type { Story, StorySummary, Topic, APIListParams, APIResponse } from '@/types/canonical';

export interface StoryService {
  getStories(params?: APIListParams): Promise<APIResponse<Story[]>>;
  /** Explicit summary contract: excludes large JSONB fields (blocks, claims, sources, timeline, faq, charts). */
  getStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>>;
  getStory(id: string): Promise<Story | undefined>;
  getStoryBySlug(slug: string): Promise<Story | undefined>;
  /** Explicit detail contract: retrieves full story payload for single-story views. */
  getStoryDetailBySlug(slug: string): Promise<Story | undefined>;
  saveStory(
    story: Story,
    options?: {
      publicationToken?: string;
      expectedVersion?: number;
      expectedContentFingerprint?: string;
    },
  ): Promise<Story>;
  saveStoryOCC?(story: Story, expectedVersion: number, options?: { publicationToken?: string }): Promise<Story>;
  deleteStory(id: string): Promise<void>;
  publishStory(id: string): Promise<Story | undefined>;
  count(): Promise<number>;
  refresh(id?: string): Promise<void>;
  invalidate(id?: string): Promise<void>;
  /** Public-safe full-story list: only returns published non-test stories. */
  getPublicStories(params?: APIListParams): Promise<APIResponse<Story[]>>;
  /** Explicit public summary contract: excludes heavy JSONB fields. */
  getPublicStorySummaries(params?: APIListParams): Promise<APIResponse<StorySummary[]>>;
  /** Public timeline-only projection: fetches STORY_SUMMARY_COLUMNS + timeline, excluding blocks/claims/sources/charts/faq. */
  getPublicStoryTimelines?(
    params?: APIListParams,
  ): Promise<APIResponse<Array<StorySummary & Pick<Story, 'timeline'>>>>;
  /** Optional optimized read: returns public story summaries linked by explicit topic/story references only. */
  getPublicStoriesForTopic?(
    topic: Pick<Topic, 'id' | 'slug' | 'storyIds' | 'featuredStoryIds'>,
  ): Promise<APIResponse<StorySummary[]>>;
  /** Public-safe full detail: returns a story only if its publication lifecycle permits public visibility. */
  getPublicStoryBySlug(slug: string): Promise<Story | undefined>;
}
