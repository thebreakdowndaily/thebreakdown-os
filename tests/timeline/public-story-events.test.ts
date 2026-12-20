import { describe, expect, it } from 'vitest';
import { buildPublicStoryTimelineEvents } from '@/lib/timeline/story-events';

describe('Public story timeline projection', () => {
  it('preserves timeline events and attaches their story source metadata', () => {
    const events = buildPublicStoryTimelineEvents([
      {
        title: 'India Semiconductor Mission',
        slug: 'india-semiconductor-mission',
        timeline: [
          {
            id: 'event-1',
            date: '2021-12-15',
            title: 'Mission announced',
            description: 'The Union Cabinet approved the programme.',
            confidence: 95,
          },
          {
            id: 'event-2',
            date: '2022-01-01',
            title: 'Application window opened',
            description: 'The first application window opened.',
          },
        ],
      },
    ]);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      id: 'event-1',
      date: '2021-12-15',
      title: 'Mission announced',
      source: 'India Semiconductor Mission',
      sourceSlug: '/story/india-semiconductor-mission',
      category: 'story',
    });
    expect(events[1].sourceSlug).toBe('/story/india-semiconductor-mission');
  });

  it('returns no events for a summary projection with an empty timeline', () => {
    expect(buildPublicStoryTimelineEvents([
      { title: 'Story without dated events', slug: 'no-events', timeline: [] },
    ])).toEqual([]);
  });
});
