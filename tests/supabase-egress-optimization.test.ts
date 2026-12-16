import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  STORY_SUMMARY_COLUMNS,
  SupabaseStoryRepository,
} from '@/services/repositories/supabase/story';
import { CanonicalStoryService } from '@/services/stories/canonical-repository';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidatePublicStoryCaches,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { REMEDIATED_SEMICONDUCTOR_STORY } from '@/lib/editorial/drafts/remediated-stories';

const mockState = vi.hoisted(() => ({
  selectCalls: [] as Array<{ table: string; columns: string; eqs: Array<[string, unknown]>; range?: [number, number] }>,
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  rows: [] as any[],
}));

vi.mock('next/cache', () => ({
  revalidatePath: mockState.revalidatePath,
  revalidateTag: mockState.revalidateTag,
  unstable_cache: (fn: () => Promise<unknown>) => fn,
}));

function buildMockQuery(table: string) {
  const entry: { table: string; columns: string; eqs: Array<[string, unknown]>; range?: [number, number] } = {
    table,
    columns: '',
    eqs: [],
  };

  const chain: any = {
    select: (cols: string) => {
      entry.columns = cols;
      mockState.selectCalls.push(entry);
      return chain;
    },
    eq: (col: string, val: unknown) => {
      entry.eqs.push([col, val]);
      return chain;
    },
    lte: () => chain,
    or: () => chain,
    in: () => chain,
    contains: () => chain,
    order: () => chain,
    range: (from: number, to: number) => {
      entry.range = [from, to];
      return chain;
    },
    maybeSingle: async () => ({
      data: mockState.rows[0] || null,
      error: null,
    }),
    single: async () => ({
      data: mockState.rows[0] || null,
      error: null,
    }),
    then: (resolve: (value: any) => void) =>
      resolve({
        data: mockState.rows,
        count: mockState.rows.length,
        error: null,
      }),
  };
  return chain;
}

vi.mock('@/lib/api-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-v2')>();
  return {
    ...actual,
    db: () => ({
      from: (table: string) => buildMockQuery(table),
    }),
  };
});

describe('Supabase Egress Optimization & Cache Contracts', () => {
  beforeEach(() => {
    mockState.selectCalls = [];
    mockState.revalidatePath.mockClear();
    mockState.revalidateTag.mockClear();
    mockState.rows = [
      {
        id: 'story-1',
        slug: 'india-semiconductor-mission-fab-reality',
        title: REMEDIATED_SEMICONDUCTOR_STORY.title,
        headline: REMEDIATED_SEMICONDUCTOR_STORY.headline,
        summary: REMEDIATED_SEMICONDUCTOR_STORY.summary,
        category: REMEDIATED_SEMICONDUCTOR_STORY.category,
        status: 'published',
        hero_image: REMEDIATED_SEMICONDUCTOR_STORY.heroImage,
        hero_image_alt: REMEDIATED_SEMICONDUCTOR_STORY.heroImageAlt,
        hero_image_is_decorative: false,
        author: REMEDIATED_SEMICONDUCTOR_STORY.author,
        evidence_score: REMEDIATED_SEMICONDUCTOR_STORY.evidenceScore,
        reading_time: REMEDIATED_SEMICONDUCTOR_STORY.readingTime,
        published_at: '2026-10-01T00:00:00.000Z',
        created_at: '2026-10-01T00:00:00.000Z',
        updated_at: '2026-10-01T00:00:00.000Z',
        tags: REMEDIATED_SEMICONDUCTOR_STORY.tags,
        is_test_artifact: false,
        related_topic_ids: ['technology', 'economy'],
        blocks: REMEDIATED_SEMICONDUCTOR_STORY.blocks,
        sources: REMEDIATED_SEMICONDUCTOR_STORY.sources,
        claims: REMEDIATED_SEMICONDUCTOR_STORY.claims,
        timeline: REMEDIATED_SEMICONDUCTOR_STORY.timeline,
        faq: REMEDIATED_SEMICONDUCTOR_STORY.faq,
        charts: REMEDIATED_SEMICONDUCTOR_STORY.charts,
      },
    ];
  });

  it('1. STORY_SUMMARY_COLUMNS excludes large JSONB detail fields', () => {
    const forbidden = ['blocks', 'claims', 'sources', 'timeline', 'faq', 'charts', 'gold_standard_audit'];
    for (const col of forbidden) {
      expect(STORY_SUMMARY_COLUMNS).not.toContain(col);
    }
    for (const required of ['id', 'slug', 'title', 'headline', 'summary', 'category', 'status', 'hero_image', 'published_at', 'updated_at', 'reading_time', 'tags']) {
      expect(STORY_SUMMARY_COLUMNS).toContain(required);
    }
  });

  it('2. List & public summary methods use STORY_SUMMARY_COLUMNS and enforce public visibility filters', async () => {
    const repo = new SupabaseStoryRepository();
    const res = await repo.getPublicStorySummaries({ page: 2, pageSize: 15 });

    expect(mockState.selectCalls).toHaveLength(1);
    expect(mockState.selectCalls[0].columns).toBe(STORY_SUMMARY_COLUMNS);
    expect(mockState.selectCalls[0].eqs).toContainEqual(['status', 'published']);
    expect(mockState.selectCalls[0].eqs).toContainEqual(['is_test_artifact', false]);
    expect(mockState.selectCalls[0].range).toEqual([15, 29]);
    expect(res.data[0].blocks).toEqual([]);
    expect(res.data[0].claims).toEqual([]);
    expect(res.data[0].sources).toEqual([]);

    const canonical = new CanonicalStoryService();
    await canonical.getPublicStories({ page: 1, pageSize: 200 });
    expect(mockState.selectCalls[1].columns).toBe(STORY_SUMMARY_COLUMNS);
    // Clamped to max 100
    expect(mockState.selectCalls[1].range).toEqual([0, 99]);
  });

  it('3. Story detail methods retrieve full content via select(*)', async () => {
    const repo = new SupabaseStoryRepository();
    const detail = await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality');

    expect(mockState.selectCalls).toHaveLength(1);
    expect(mockState.selectCalls[0].columns).toBe('*');
    expect(detail).toBeDefined();
    expect(detail!.blocks.length).toBeGreaterThan(0);
    expect(detail!.claims.length).toBeGreaterThan(0);
    expect(detail!.sources.length).toBeGreaterThan(0);
  });

  it('4. Drafts and test artifacts never leak via getPublicStoryBySlug', async () => {
    const repo = new SupabaseStoryRepository();
    mockState.rows[0].status = 'draft';
    expect(await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality')).toBeUndefined();

    mockState.rows[0].status = 'published';
    mockState.rows[0].is_test_artifact = true;
    expect(await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality')).toBeUndefined();
  });

  it('5. Summary projection achieves >80% byte payload reduction on canonical story records', () => {
    const fullRow = mockState.rows[0];
    const summaryKeys = STORY_SUMMARY_COLUMNS.split(',').map((s) => s.trim());
    const projectedRow = Object.fromEntries(
      summaryKeys.map((k) => [k, fullRow[k]]),
    );

    const fullBytes = Buffer.byteLength(JSON.stringify(fullRow), 'utf8');
    const summaryBytes = Buffer.byteLength(JSON.stringify(projectedRow), 'utf8');
    const reductionPct = ((fullBytes - summaryBytes) / fullBytes) * 100;

    expect(reductionPct).toBeGreaterThan(80);
  });

  it('6. Public ISR pages use 3600s revalidate instead of 60s', () => {
    const root = process.cwd();
    const pages = [
      'app/page.tsx',
      'app/stories/page.tsx',
      'app/story/[slug]/page.tsx',
      'app/topic/[slug]/page.tsx',
      'app/topics/page.tsx',
      'app/entities/page.tsx',
    ];
    for (const rel of pages) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(content).toContain(`export const revalidate = ${PUBLIC_CACHE_TTL_SECONDS};`);
      expect(content).not.toContain('export const revalidate = 60;');
    }
  });

  it('7. invalidatePublicStoryCaches invalidates homepage, stories, story detail, topic hubs, feeds, and corrections', async () => {
    await invalidatePublicStoryCaches({
      slug: 'mgnrega-reform',
      category: 'economy',
      relatedTopicIds: ['employment'],
      includeCorrectionsPage: true,
    });

    expect(mockState.revalidateTag).toHaveBeenCalledWith(PUBLIC_CACHE_TAGS.STORIES);
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/stories');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topics');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/story/mgnrega-reform');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/economy');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/employment');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/transparency/corrections');
  });

  it('8. withPublicCache executes loader and caches safely', async () => {
    let calls = 0;
    const result = await withPublicCache(
      async () => {
        calls += 1;
        return ['economy'];
      },
      ['test-key'],
      [PUBLIC_CACHE_TAGS.TOPICS],
    );
    expect(result).toEqual(['economy']);
    expect(calls).toBe(1);
  });
});
