import type { Story, StorySummary, TimelineEvent } from '@/types/canonical';

export type PublicStoryTimelineSource = Pick<StorySummary, 'title' | 'slug'> &
  Pick<Story, 'timeline'>;

export type PublicStoryTimelineEvent = TimelineEvent & {
  source: string;
  sourceSlug: string;
  category: 'story';
};

/**
 * Convert the lightweight public-story timeline projection into timeline explorer
 * events. The repository projection intentionally omits unrelated story JSONB.
 */
export function buildPublicStoryTimelineEvents(
  stories: readonly PublicStoryTimelineSource[],
): PublicStoryTimelineEvent[] {
  return stories.flatMap((story) =>
    (story.timeline ?? []).map((event) => ({
      ...event,
      source: story.title,
      sourceSlug: `/story/${story.slug}`,
      category: 'story' as const,
    })),
  );
}
