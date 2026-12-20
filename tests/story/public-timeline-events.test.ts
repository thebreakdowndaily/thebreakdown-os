import { describe, expect, it } from 'vitest';
import { buildPublicStoryTimelineEvents } from '@/lib/timeline/story-events';

describe('public story timeline projection', () => {
  it('preserves every projected event and adds its story attribution', () => {
    const events = buildPublicStoryTimelineEvents([
      {
        title: 'India semiconductor mission',
        slug: 'india-semiconductor-mission',
        timeline: [
          {
            id: 'event-1',
            date: '2021-12-15',
            title: 'Mission announced',
            description: 'The programme was announced.',
            confidence: 95,
          },
          {
            id: 'event-2',
            date: '2022-01-01',
            title: 'Guidelines issued',
            description: 'Implementation guidelines were issued.',
          },
        ],
      },
    ]);

    expect(events).toEqual([
      {
        id: 'event-1',
        date: '2021-12-15',
        title: 'Mission announced',
        description: 'The programme was announced.',
        confidence: 95,
        source: 'India semiconductor mission',
        sourceSlug: '/story/india-semiconductor-mission',
        category: 'story',
      },
      {
        id: 'event-2',
        date: '2022-01-01',
        title: 'Guidelines issued',
        description: 'Implementation guidelines were issued.',
        source: 'India semiconductor mission',
        sourceSlug: '/story/india-semiconductor-mission',
        category: 'story',
      },
    ]);
  });

  it('returns no events for projected stories without timeline entries', () => {
    expect(
      buildPublicStoryTimelineEvents([
        {
          title: 'Story without timeline',
          slug: 'story-without-timeline',
          timeline: [],
        },
      ]),
    ).toEqual([]);
  });
});
