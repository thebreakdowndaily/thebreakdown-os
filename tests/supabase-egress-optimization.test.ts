import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  STORY_SUMMARY_COLUMNS,
  SupabaseStoryRepository,
} from '@/services/repositories/supabase/story';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import { CanonicalStoryService } from '@/services/stories/canonical-repository';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidatePublicStoryCaches,
  invalidateTaxonomyCache,
  invalidateTaxonomyCacheBestEffort,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { REMEDIATED_SEMICONDUCTOR_STORY } from '@/lib/editorial/drafts/remediated-stories';
import { createValidGoldStandardAudit } from '@/lib/editorial/gold-standard-review';

const mockState = vi.hoisted(() => ({
  selectCalls: [] as Array<{ table: string; columns: string; eqs: Array<[string, unknown]>; ins: Array<[string, unknown[]]>; range?: [number, number] }>,
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  rows: [] as any[],
  topicRows: [] as Array<{ id: string; slug: string }>,
  topicError: null as { message: string } | null,
  unstableCacheCallError: null as Error | null,
  unstableCacheCalls: [] as Array<{ keyParts: string[]; options: { revalidate?: number; tags?: string[] } }>,
  unstableCacheEntries: new Map<string, unknown>(),
}));

vi.mock('next/cache', () => ({
  revalidatePath: mockState.revalidatePath,
  revalidateTag: mockState.revalidateTag,
  unstable_cache: (
    fn: () => Promise<unknown>,
    keyParts: string[],
    options: { revalidate?: number; tags?: string[] },
  ) => {
    mockState.unstableCacheCalls.push({ keyParts, options });
    return async () => {
      if (mockState.unstableCacheCallError) throw mockState.unstableCacheCallError;
      const cacheKey = JSON.stringify(keyParts);
      if (mockState.unstableCacheEntries.has(cacheKey)) {
        return mockState.unstableCacheEntries.get(cacheKey);
      }
      const value = await fn();
      mockState.unstableCacheEntries.set(cacheKey, value);
      return value;
    };
  },
}));

vi.mock('@/supabase/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/supabase/client')>();
  return {
    ...actual,
    getServiceClient: () => ({
      from: (table: string) => buildMockQuery(table),
    }),
  };
});

function buildMockQuery(table: string) {
  const entry: { table: string; columns: string; eqs: Array<[string, unknown]>; ins: Array<[string, unknown[]]>; range?: [number, number] } = {
    table,
    columns: '',
    eqs: [],
    ins: [],
  };

  const chain: any = {
    select: (cols: string) => {
      entry.columns = cols;
      mockState.selectCalls.push(entry);
      return chain;
    },
    upsert: (row: any) => {
      mockState.rows[0] = row;
      return chain;
    },
    eq: (col: string, val: unknown) => {
      entry.eqs.push([col, val]);
      return chain;
    },
    in: (col: string, vals: unknown[]) => {
      entry.ins.push([col, vals]);
      return chain;
    },
    lte: () => chain,
    or: () => chain,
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
        data: table === 'topics' ? (mockState.topicError ? null : mockState.topicRows) : mockState.rows,
        count: table === 'topics' ? mockState.topicRows.length : mockState.rows.length,
        error: table === 'topics' ? mockState.topicError : null,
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
    mockState.revalidatePath.mockReset();
    mockState.revalidateTag.mockReset();
    mockState.topicRows = [
      { id: '11111111-1111-4111-8111-111111111111', slug: 'semiconductors' },
    ];
    mockState.topicError = null;
    mockState.unstableCacheCallError = null;
    mockState.unstableCacheCalls = [];
    mockState.unstableCacheEntries.clear();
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
        updated_by: 'editor-1',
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
    for (const required of ['id', 'slug', 'title', 'headline', 'summary', 'category', 'status', 'hero_image', 'published_at', 'updated_at', 'updated_by', 'reading_time', 'tags']) {
      expect(STORY_SUMMARY_COLUMNS).toContain(required);
    }
  });

  it('2. Summary methods use STORY_SUMMARY_COLUMNS and omit JSONB fields across Supabase, Canonical, and Memory repos', async () => {
    const repo = new SupabaseStoryRepository();
    const res = await repo.getPublicStorySummaries({ page: 2, pageSize: 15 });

    expect(mockState.selectCalls).toHaveLength(1);
    expect(mockState.selectCalls[0].columns).toBe(STORY_SUMMARY_COLUMNS);
    expect(mockState.selectCalls[0].eqs).toContainEqual(['status', 'published']);
    expect(mockState.selectCalls[0].eqs).toContainEqual(['is_test_artifact', false]);
    expect(mockState.selectCalls[0].range).toEqual([15, 29]);
    expect('blocks' in res.data[0]).toBe(false);
    expect('claims' in res.data[0]).toBe(false);
    expect('sources' in res.data[0]).toBe(false);

    const canonical = new CanonicalStoryService();
    await canonical.getPublicStorySummaries({ page: 1, pageSize: 200 });
    expect(mockState.selectCalls[1].columns).toBe(STORY_SUMMARY_COLUMNS);
    expect(mockState.selectCalls[1].range).toEqual([0, 99]);

    const mem = new MemoryStoryService([{ ...REMEDIATED_SEMICONDUCTOR_STORY, status: 'published', publicationStatus: 'published', publishedAt: '2026-10-01T00:00:00.000Z', isTestArtifact: false }]);
    const memSummary = await mem.getPublicStorySummaries({ page: 1, pageSize: 10 });
    expect(memSummary.data).toHaveLength(1);
    expect('blocks' in memSummary.data[0]).toBe(false);
    expect('claims' in memSummary.data[0]).toBe(false);
  });

  it('3. Full-detail getStories(), getPublicStories(), and getPublicStoryBySlug() retrieve complete content via select(*)', async () => {
    const repo = new SupabaseStoryRepository();
    const listFull = await repo.getPublicStories({ page: 1, pageSize: 10 });
    expect(mockState.selectCalls[0].columns).toBe('*');
    expect(listFull.data[0].blocks.length).toBeGreaterThan(0);
    expect(listFull.data[0].timeline.length).toBeGreaterThan(0);

    const detail = await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality');
    expect(mockState.selectCalls[1].columns).toBe('*');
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
    // Use a distinct cache key so this assertion exercises the published test-artifact row,
    // rather than reusing the deliberately cached "draft not found" result above.
    expect(await repo.getPublicStoryBySlug('test-artifact-story')).toBeUndefined();
    expect(mockState.selectCalls).toHaveLength(2);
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
      'app/timeline/page.tsx',
    ];
    for (const rel of pages) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(content).toContain(`export const revalidate = ${PUBLIC_CACHE_TTL_SECONDS};`);
      expect(content).not.toContain('export const revalidate = 60;');
    }
  });

  it('7. invalidatePublicStoryCaches handles successful UUID-to-slug resolution, mixed UUID/slug refs, and missing topic records', async () => {
    await invalidatePublicStoryCaches({
      slug: 'mgnrega-reform',
      category: ['economy', 'energy'],
      relatedTopicIds: ['employment', '11111111-1111-4111-8111-111111111111'],
      includeCorrectionsPage: true,
    });

    expect(mockState.revalidateTag).toHaveBeenCalledWith(PUBLIC_CACHE_TAGS.STORIES);
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/stories');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topics');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/story/mgnrega-reform');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/economy');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/energy');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/employment');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/semiconductors');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/transparency/corrections');

    // Missing topic record (empty data, no error) still invalidates direct slug refs without failing
    mockState.revalidatePath.mockClear();
    mockState.topicRows = [];
    await invalidatePublicStoryCaches({
      slug: 'orphan-topic-story',
      category: 'economy',
      relatedTopicIds: ['22222222-2222-4222-8222-222222222222'],
    });
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/story/orphan-topic-story');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/economy');
    expect(mockState.revalidatePath).not.toHaveBeenCalledWith('/topic/22222222-2222-4222-8222-222222222222');
  });

  it('8. invalidatePublicStoryCaches propagates Supabase lookup errors, genuine cache failures, and falls back safely outside Next runtime', async () => {
    // 8a. Failed Supabase topic lookup must NOT silently report success
    mockState.topicError = { message: 'connection terminated unexpectedly' };
    await expect(
      invalidatePublicStoryCaches({
        slug: 'test-slug',
        relatedTopicIds: ['11111111-1111-4111-8111-111111111111'],
      }),
    ).rejects.toThrow('Failed to resolve topic UUIDs to slugs: connection terminated unexpectedly');
    mockState.topicError = null;

    // 8b. Genuine Next.js cache invalidation failure propagates
    mockState.revalidatePath.mockImplementationOnce(() => {
      throw new Error('Unexpected revalidatePath internal failure');
    });
    await expect(invalidatePublicStoryCaches({ slug: 'test-slug' })).rejects.toThrow(
      'Unexpected revalidatePath internal failure',
    );

    // 8c. Known Next.js static-generation-store / incrementalCache errors trigger fallback cleanly without hitting db()
    mockState.selectCalls = [];
    mockState.revalidateTag.mockImplementationOnce(() => {
      throw new Error('Invariant: static generation store missing in revalidateTag');
    });
    await expect(
      invalidatePublicStoryCaches({
        slug: 'non-next-slug',
        relatedTopicIds: ['11111111-1111-4111-8111-111111111111'],
      }),
    ).resolves.toBeUndefined();
    expect(mockState.selectCalls).toHaveLength(0);

    mockState.revalidateTag.mockImplementationOnce(() => {
      throw new Error('Invariant: static generation store missing in revalidateTag');
    });
    await expect(invalidateTaxonomyCache('topics', 'economy')).resolves.toBeUndefined();

    let fallbackLoaderCalls = 0;
    mockState.unstableCacheCallError = new Error(
      'Invariant: incrementalCache missing in unstable_cache test',
    );
    await expect(
      withPublicCache(
        async () => {
          fallbackLoaderCalls += 1;
          return 'fallback-ok';
        },
        ['fallback-key'],
        [PUBLIC_CACHE_TAGS.TOPICS],
      ),
    ).resolves.toBe('fallback-ok');
    expect(fallbackLoaderCalls).toBe(1);
    mockState.unstableCacheCallError = null;

    let unexpectedLoaderCalls = 0;
    mockState.unstableCacheCallError = new Error(
      'Invariant invalid cacheEntry returned for unrelated cache key',
    );
    await expect(
      withPublicCache(
        async () => {
          unexpectedLoaderCalls += 1;
          return 'must-not-fallback';
        },
        ['unexpected-cache-key'],
        [PUBLIC_CACHE_TAGS.TOPICS],
      ),
    ).rejects.toThrow('Invariant invalid cacheEntry returned for unrelated cache key');
    expect(unexpectedLoaderCalls).toBe(0);
    mockState.unstableCacheCallError = null;

    // 8d. Unrelated `Invariant: ...` errors MUST propagate on both story and taxonomy invalidation
    mockState.revalidatePath.mockImplementationOnce(() => {
      throw new Error('Invariant: unexpected cache key corruption');
    });
    await expect(invalidatePublicStoryCaches({ slug: 'invariant-test' })).rejects.toThrow(
      'Invariant: unexpected cache key corruption',
    );

    mockState.revalidateTag.mockImplementationOnce(() => {
      throw new Error('Invariant: unexpected taxonomy tag state');
    });
    await expect(invalidateTaxonomyCache('fixes', 'water-policy')).rejects.toThrow(
      'Invariant: unexpected taxonomy tag state',
    );

    // 8e. Missing unrelated application modules MUST propagate rather than falling back
    mockState.revalidatePath.mockImplementationOnce(() => {
      throw new Error("Cannot find module '@/lib/unrelated-app-module'");
    });
    await expect(invalidatePublicStoryCaches({ slug: 'missing-mod-story' })).rejects.toThrow(
      "Cannot find module '@/lib/unrelated-app-module'",
    );

    mockState.revalidateTag.mockImplementationOnce(() => {
      throw new Error("Cannot find module '@/services/unrelated-service'");
    });
    await expect(invalidateTaxonomyCache('topics', 'economy')).rejects.toThrow(
      "Cannot find module '@/services/unrelated-service'",
    );
  });

  it('9. withPublicCache executes loader and propagates database errors without masking', async () => {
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

    await expect(
      withPublicCache(
        async () => {
          throw new Error('Database connection refused');
        },
        ['test-fail-key'],
        [PUBLIC_CACHE_TAGS.TOPICS],
      ),
    ).rejects.toThrow('Database connection refused');
  });

  it('10. Taxonomy invalidation refreshes cached API routes and best-effort writes remain successful', async () => {
    mockState.revalidatePath.mockClear();
    await invalidateTaxonomyCache('topics', ['old-topic-slug', 'new-topic-slug']);
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/api/v2/topics');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/old-topic-slug');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/topic/new-topic-slug');

    mockState.revalidatePath.mockClear();
    await invalidateTaxonomyCache('fixes', ['old-fix-slug', 'new-fix-slug']);
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/api/v2/fixes');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/fix/old-fix-slug');
    expect(mockState.revalidatePath).toHaveBeenCalledWith('/fix/new-fix-slug');

    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockState.revalidatePath.mockImplementationOnce(() => {
      throw new Error('Cache runtime unavailable after committed taxonomy write');
    });
    await expect(
      invalidateTaxonomyCacheBestEffort('topics', 'committed-topic', 'test topic update'),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('11. Reuses one-hour tagged caches for public full, summary, and timeline story reads', async () => {
    const repo = new SupabaseStoryRepository();

    const fullFirst = await repo.getPublicStories({ page: 1, pageSize: 10 });
    const fullSecond = await repo.getPublicStories({ page: 1, pageSize: 10 });
    expect(fullSecond).toEqual(fullFirst);
    expect(mockState.selectCalls).toHaveLength(1);
    expect(mockState.selectCalls[0].columns).toBe('*');

    const fullCache = mockState.unstableCacheCalls.find((call) =>
      call.keyParts[0] === 'supabase-public-stories-full',
    );
    expect(fullCache?.options.revalidate).toBe(PUBLIC_CACHE_TTL_SECONDS);
    expect(fullCache?.options.tags).toContain(PUBLIC_CACHE_TAGS.STORIES);

    const summaryFirst = await repo.getPublicStorySummaries({ page: 1, pageSize: 10 });
    const summarySecond = await repo.getPublicStorySummaries({ page: 1, pageSize: 10 });
    expect(summarySecond).toEqual(summaryFirst);
    expect(mockState.selectCalls).toHaveLength(2);
    expect(mockState.selectCalls[1].columns).toBe(STORY_SUMMARY_COLUMNS);

    const timelineFirst = await repo.getPublicStoryTimelines({ page: 1, pageSize: 10 });
    const timelineSecond = await repo.getPublicStoryTimelines({ page: 1, pageSize: 10 });
    expect(timelineSecond).toEqual(timelineFirst);
    expect(mockState.selectCalls).toHaveLength(3);
    expect(mockState.selectCalls[2].columns).toBe(
      `${STORY_SUMMARY_COLUMNS}, timeline`,
    );

    for (const cacheKey of [
      'supabase-public-story-summaries',
      'supabase-public-story-timelines',
    ]) {
      const cache = mockState.unstableCacheCalls.find((call) => call.keyParts[0] === cacheKey);
      expect(cache?.options.revalidate).toBe(PUBLIC_CACHE_TTL_SECONDS);
      expect(cache?.options.tags).toContain(PUBLIC_CACHE_TAGS.STORIES);
    }
  });


  it('12. Caches public story detail reads with the shared stories tag and leaves search reads uncached', async () => {
    const repo = new SupabaseStoryRepository();

    const detailFirst = await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality');
    const detailSecond = await repo.getPublicStoryBySlug('india-semiconductor-mission-fab-reality');
    expect(detailSecond).toEqual(detailFirst);
    expect(mockState.selectCalls).toHaveLength(1);
    expect(mockState.selectCalls[0].columns).toBe('*');

    const detailCache = mockState.unstableCacheCalls.find((call) =>
      call.keyParts[0] === 'supabase-public-story-detail',
    );
    expect(detailCache?.options.revalidate).toBe(PUBLIC_CACHE_TTL_SECONDS);
    expect(detailCache?.options.tags).toContain(PUBLIC_CACHE_TAGS.STORIES);

    await repo.getPublicStorySummaries({ search: 'semiconductor', page: 1, pageSize: 10 });
    await repo.getPublicStorySummaries({ search: 'semiconductor', page: 1, pageSize: 10 });
    expect(mockState.selectCalls).toHaveLength(3);
    expect(
      mockState.unstableCacheCalls.filter((call) =>
        call.keyParts[0] === 'supabase-public-story-summaries',
      ),
    ).toHaveLength(0);
  });

  it('13. Invalidates public story caches after publishStory with the internally managed server client', async () => {
    const publishableStory = {
      ...REMEDIATED_SEMICONDUCTOR_STORY,
      claims: REMEDIATED_SEMICONDUCTOR_STORY.claims.map((claim) => ({
        ...claim,
        isLegacy: true,
      })),
    };
    publishableStory.goldStandardAudit = createValidGoldStandardAudit(publishableStory);

    const repo = new SupabaseStoryRepository();
    vi.spyOn(repo, 'getStory').mockResolvedValue(publishableStory);

    await repo.publishStory(publishableStory.id);

    expect(mockState.revalidateTag).toHaveBeenCalledWith(PUBLIC_CACHE_TAGS.STORIES);
    expect(mockState.revalidatePath).toHaveBeenCalledWith(`/story/${publishableStory.slug}`);
  });

  it('14. Timeline route uses the cached timeline-only projection directly', () => {
    const timelinePage = fs.readFileSync(
      path.join(process.cwd(), 'app/timeline/page.tsx'),
      'utf8',
    );

    expect(timelinePage).toContain('export const revalidate = 3600;');
    expect(timelinePage).toContain('getPublicStoryTimelines');
    expect(timelinePage).toContain('buildPublicStoryTimelineEvents(allStories)');
    expect(timelinePage).not.toContain('KnowledgeStoryPipeline');
    expect(timelinePage).not.toContain('EntityBuilder');
    expect(timelinePage).not.toContain('unifiedTimeline');
  });

});
