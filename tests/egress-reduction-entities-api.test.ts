import { describe, expect, it, vi, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryEntityRepository } from '@/services/repositories/memory/entity';
import type { Entity } from '@/types/canonical';

const mockFrom = vi.fn();
vi.mock('@/lib/api-v2', () => ({
  db: () => ({ from: mockFrom }),
}));

const mockExplorerBootstrap = vi.fn();
vi.mock('@/services/bootstrap', () => ({
  bootstrapServices: () => mockExplorerBootstrap(),
}));

import { SupabaseEntityRepository } from '@/services/repositories/supabase/entity';
import { EntityPaginationIncompleteError, fetchAllEntitiesPaginated } from '@/services/entities/service';
import { GET as getStoriesRoute } from '@/app/api/stories/route';
import { GET as getTopicsRoute } from '@/app/api/topics/route';
import { GET as getExplorerRoute } from '@/app/api/v2/explorer/route';

function makeEntity(id: string, slug: string, name: string, type: Entity['type'] = 'country'): Entity {
  return {
    id,
    slug,
    name,
    description: `Description for ${name}`,
    type,
    aliases: [],
    image: '',
    storyCount: 0,
    evidenceScore: 0,
    relatedEntityIds: [],
    relatedStoryIds: [],
    relatedTopicIds: [],
    statistics: [],
    timeline: [],
    faq: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
}

describe('Phase C Egress Reduction — Entity Projections, Pagination & Public API Caching', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('SupabaseEntityRepository.getEntitySlugsByType selects only slug and orders deterministically', async () => {
    const orderSpy = vi.fn().mockResolvedValue({
      data: [{ slug: 'china' }, { slug: 'india' }, { slug: '' }, { slug: null }],
      error: null,
    });
    const eqSpy = vi.fn().mockReturnValue({ order: orderSpy });
    const selectSpy = vi.fn().mockReturnValue({ eq: eqSpy });
    mockFrom.mockReturnValue({ select: selectSpy });

    const repo = new SupabaseEntityRepository();
    const slugs = await repo.getEntitySlugsByType('country');

    expect(mockFrom).toHaveBeenCalledWith('entities');
    expect(selectSpy).toHaveBeenCalledWith('slug');
    expect(eqSpy).toHaveBeenCalledWith('type', 'country');
    expect(orderSpy).toHaveBeenCalledWith('slug', { ascending: true });
    expect(slugs).toEqual(['china', 'india']);
  });

  it('SupabaseEntityRepository.getEntities bounds pagination and orders deterministically by name then id', async () => {
    const secondOrder = vi.fn().mockResolvedValue({ data: [], count: 0, error: null });
    const firstOrder = vi.fn().mockReturnValue({ order: secondOrder });
    const rangeSpy = vi.fn().mockReturnValue({ order: firstOrder });
    const selectSpy = vi.fn().mockReturnValue({ range: rangeSpy });
    mockFrom.mockReturnValue({ select: selectSpy });

    const repo = new SupabaseEntityRepository();
    const defaultRes = await repo.getEntities();
    expect(rangeSpy).toHaveBeenCalledWith(0, 49);
    expect(firstOrder).toHaveBeenCalledWith('name', { ascending: true });
    expect(secondOrder).toHaveBeenCalledWith('id', { ascending: true });
    expect(defaultRes.meta).toEqual({ total: 0, page: 1, pageSize: 50 });

    const clampedRes = await repo.getEntities({ page: 0, pageSize: 9999 });
    expect(rangeSpy).toHaveBeenLastCalledWith(0, 99);
    expect(clampedRes.meta).toEqual({ total: 0, page: 1, pageSize: 100 });
  });

  it('MemoryEntityRepository matches Supabase slug projection and bounded pagination parity', async () => {
    const items: Entity[] = [];
    for (let i = 0; i < 60; i++) {
      items.push(makeEntity(`id-${String(i).padStart(3, '0')}`, `country-${String(i).padStart(3, '0')}`, 'Country', 'country'));
    }
    items.push(makeEntity('org-1', 'rbi', 'RBI', 'organization'));

    const repo = new MemoryEntityRepository(items);
    const countrySlugs = await repo.getEntitySlugsByType('country');
    expect(countrySlugs).toHaveLength(60);
    expect(countrySlugs[0]).toBe('country-000');
    expect(countrySlugs).not.toContain('rbi');

    const page1 = await repo.getEntities();
    expect(page1.data).toHaveLength(50);
    expect(page1.meta).toEqual({ total: 61, page: 1, pageSize: 50 });

    const page2 = await repo.getEntities({ page: 2, pageSize: 50 });
    expect(page2.data).toHaveLength(11);
    const page1Ids = new Set(page1.data.map((e) => e.id));
    expect(page2.data.every((e) => !page1Ids.has(e.id))).toBe(true);
  });

  it('country and organization redirect stubs use revalidate=3600 and getEntitySlugsByType', () => {
    const countryPage = readFileSync(join(process.cwd(), 'app/country/[slug]/page.tsx'), 'utf8');
    expect(countryPage).toContain('export const revalidate = 3600;');
    expect(countryPage).toContain("getEntitySlugsByType('country')");
    expect(countryPage).not.toContain("getEntitiesByType('country')");

    const orgPage = readFileSync(join(process.cwd(), 'app/organization/[slug]/page.tsx'), 'utf8');
    expect(orgPage).toContain('export const revalidate = 3600;');
    expect(orgPage).toContain("getEntitySlugsByType('organization')");
    expect(orgPage).not.toContain("getEntitiesByType('organization')");
  });

  it('/api/stories and /api/topics return explicit public CDN Cache-Control headers', async () => {
    const prevProvider = process.env.DATA_PROVIDER;
    process.env.DATA_PROVIDER = 'memory';
    try {
      const storiesRes = await getStoriesRoute(new NextRequest('https://thebreakdown.in/api/stories'));
      expect(storiesRes.status).toBe(200);
      expect(storiesRes.headers.get('cache-control')).toBe(
        'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
      );
      const storiesJson = await storiesRes.json();
      expect(Array.isArray(storiesJson.data)).toBe(true);

      const topicsRes = await getTopicsRoute(new NextRequest('https://thebreakdown.in/api/topics'));
      expect(topicsRes.status).toBe(200);
      expect(topicsRes.headers.get('cache-control')).toBe(
        'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
      );
      const topicsJson = await topicsRes.json();
      expect(Array.isArray(topicsJson.data)).toBe(true);
    } finally {
      if (prevProvider === undefined) delete process.env.DATA_PROVIDER;
      else process.env.DATA_PROVIDER = prevProvider;
    }
  });

  it('normalizes NaN, Infinity, negative, and fractional pagination inputs safely', async () => {
    const secondOrder = vi.fn().mockResolvedValue({ data: [], count: 0, error: null });
    const firstOrder = vi.fn().mockReturnValue({ order: secondOrder });
    const rangeSpy = vi.fn().mockReturnValue({ order: firstOrder });
    const selectSpy = vi.fn().mockReturnValue({ range: rangeSpy });
    mockFrom.mockReturnValue({ select: selectSpy });

    const repo = new SupabaseEntityRepository();
    expect((await repo.getEntities({ page: Number.NaN, pageSize: Number.POSITIVE_INFINITY })).meta).toEqual({
      total: 0,
      page: 1,
      pageSize: 50,
    });
    expect(rangeSpy).toHaveBeenLastCalledWith(0, 49);

    expect((await repo.getEntities({ page: 2.9, pageSize: 10.7 })).meta).toEqual({
      total: 0,
      page: 2,
      pageSize: 10,
    });
    expect(rangeSpy).toHaveBeenLastCalledWith(10, 19);

    const prevProvider = process.env.DATA_PROVIDER;
    process.env.DATA_PROVIDER = 'memory';
    try {
      const sRes = await getStoriesRoute(new NextRequest('https://thebreakdown.in/api/stories?page=abc&pageSize=-5'));
      expect(sRes.status).toBe(400);
      expect(sRes.headers.get('cache-control')).toBe('no-store');
      const sJson = await sRes.json();
      expect(sJson.code).toBe('INVALID_PAGINATION_PARAMETER');
      expect(typeof sJson.error).toBe('string');

      const tRes = await getTopicsRoute(new NextRequest('https://thebreakdown.in/api/topics?page=NaN&pageSize=xyz'));
      expect(tRes.status).toBe(400);
      expect(tRes.headers.get('cache-control')).toBe('no-store');
      const tJson = await tRes.json();
      expect(tJson.code).toBe('INVALID_PAGINATION_PARAMETER');
      expect(typeof tJson.error).toBe('string');
    } finally {
      if (prevProvider === undefined) delete process.env.DATA_PROVIDER;
      else process.env.DATA_PROVIDER = prevProvider;
    }
  });

  it('fetchAllEntitiesPaginated retrieves all 250 entities without silent truncation', async () => {
    const items: Entity[] = [];
    for (let i = 0; i < 250; i++) {
      items.push(makeEntity(`e-${String(i).padStart(3, '0')}`, `ent-${String(i).padStart(3, '0')}`, `Entity ${String(i).padStart(3, '0')}`));
    }
    const repo = new MemoryEntityRepository(items);
    const all = await fetchAllEntitiesPaginated({ getEntities: (p) => repo.getEntities(p) });
    expect(all).toHaveLength(250);
    expect(new Set(all.map((e) => e.id)).size).toBe(250);
  });

  it('fetchAllEntitiesPaginated retrieves exactly 2000 entities and rejects 2001 as incomplete', async () => {
    const makeDataset = (count: number) => {
      const items: Entity[] = [];
      for (let i = 0; i < count; i++) {
        items.push(makeEntity(`e-${String(i).padStart(4, '0')}`, `ent-${i}`, `Entity ${i}`));
      }
      return new MemoryEntityRepository(items);
    };

    const repo2000 = makeDataset(2000);
    const exact = await fetchAllEntitiesPaginated({ getEntities: (p) => repo2000.getEntities(p) });
    expect(exact).toHaveLength(2000);

    const repo2001 = makeDataset(2001);
    await expect(
      fetchAllEntitiesPaginated({ getEntities: (p) => repo2001.getEntities(p) }),
    ).rejects.toThrow(EntityPaginationIncompleteError);
  });

  it('fetchAllEntitiesPaginated propagates database errors and rejects missing or unreliable total metadata', async () => {
    const dbError = new Error('connection refused');
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async () => {
          throw dbError;
        },
      }),
    ).rejects.toThrow('connection refused');

    // Missing total metadata when final permitted page is full must fail closed
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async (p) => ({
          data: Array.from({ length: p?.pageSize ?? 100 }, (_, i) =>
            makeEntity(`m-${p?.page}-${i}`, `slug-${p?.page}-${i}`, 'Name'),
          ),
          meta: { page: p?.page ?? 1, pageSize: p?.pageSize ?? 100 } as unknown as { total: number; page: number; pageSize: number },
        }),
      }),
    ).rejects.toThrow(/no reliable total metadata/);

    // Short page before reported total must fail closed
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async () => ({
          data: [makeEntity('only-1', 'only-1', 'Only 1')],
          meta: { total: 500, page: 1, pageSize: 100 },
        }),
      }),
    ).rejects.toThrow(/ended prematurely/);
  });

  it('/api/v2/explorer returns 503 instead of silent empty entity results when pagination is incomplete', async () => {
    mockExplorerBootstrap.mockResolvedValue({
      stories: { getStories: async () => ({ data: [], meta: { total: 0, page: 1, pageSize: 100 } }) },
      topics: { getTopics: async () => ({ data: [], meta: { total: 0, page: 1, pageSize: 100 } }) },
      timelines: { getTimelines: async () => ({ data: [], meta: { total: 0, page: 1, pageSize: 100 } }) },
      entities: {
        getEntities: async (p?: { page?: number; pageSize?: number }) => ({
          data: Array.from({ length: p?.pageSize ?? 100 }, (_, i) =>
            makeEntity(`x-${p?.page}-${i}`, `slug-${p?.page}-${i}`, 'India'),
          ),
          meta: { total: 2001, page: p?.page ?? 1, pageSize: p?.pageSize ?? 100 },
        }),
      },
    });

    const res = await getExplorerRoute(new NextRequest('https://thebreakdown.in/api/v2/explorer?q=india'));
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.code).toBe('ENTITY_PAGINATION_INCOMPLETE');
    expect(json.error).toContain('2001');
  });

  it('rejects inconsistent pagination metadata (total=0, total<collected, invalid totals, changing totals)', async () => {
    const makeRows = (count: number, page = 1) =>
      Array.from({ length: count }, (_, i) => makeEntity(`r-${page}-${i}`, `slug-${page}-${i}`, 'Entity'));

    // 100 rows with total=0
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async () => ({ data: makeRows(100), meta: { total: 0, page: 1, pageSize: 100 } }),
      }),
    ).rejects.toThrow(/total=0/);

    // 100 rows with total=50
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async () => ({ data: makeRows(100), meta: { total: 50, page: 1, pageSize: 100 } }),
      }),
    ).rejects.toThrow(/exceeding reported total 50/);

    // Invalid, negative, fractional, non-finite totals
    for (const badTotal of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      await expect(
        fetchAllEntitiesPaginated({
          getEntities: async () => ({ data: makeRows(10), meta: { total: badTotal, page: 1, pageSize: 100 } }),
        }),
      ).rejects.toThrow(/invalid total metadata/);
    }

    // Changing total across pages (concurrent insert: 150 -> 151)
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async (p) => ({
          data: p?.page === 1 ? makeRows(100, 1) : makeRows(51, 2),
          meta: { total: p?.page === 1 ? 150 : 151, page: p?.page ?? 1, pageSize: 100 },
        }),
      }),
    ).rejects.toThrow(/total changed across pages/);

    // Changing total across pages (concurrent delete: 150 -> 149)
    await expect(
      fetchAllEntitiesPaginated({
        getEntities: async (p) => ({
          data: p?.page === 1 ? makeRows(100, 1) : makeRows(49, 2),
          meta: { total: p?.page === 1 ? 150 : 149, page: p?.page ?? 1, pageSize: 100 },
        }),
      }),
    ).rejects.toThrow(/total changed across pages/);
  });

  it('/api/stories and /api/topics return HTTP 400 with INVALID_PAGINATION_PARAMETER for invalid pagination values and preserve defaults when omitted', async () => {
    const prevProvider = process.env.DATA_PROVIDER;
    process.env.DATA_PROVIDER = 'memory';
    const invalidValues = [
      '',
      '2.9',
      '2abc',
      '-5',
      '0',
      'NaN',
      'Infinity',
      '-Infinity',
      '1e2',
      '1E5',
      '9007199254740992', // Number.MAX_SAFE_INTEGER + 1
    ];

    try {
      // Omitted parameters preserve defaults (200)
      for (const [label, handler, baseUrl] of [
        ['stories', getStoriesRoute, 'https://thebreakdown.in/api/stories'],
        ['topics', getTopicsRoute, 'https://thebreakdown.in/api/topics'],
      ] as const) {
        const omittedRes = await handler(new NextRequest(baseUrl));
        expect(omittedRes.status, `${label} omitted`).toBe(200);
        expect(omittedRes.headers.get('cache-control')).toBe(
          'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
        );

        // Valid positive integers succeed (200)
        const validRes = await handler(new NextRequest(`${baseUrl}?page=1&pageSize=2`));
        expect(validRes.status, `${label} valid`).toBe(200);
        const validJson = await validRes.json();
        expect(validJson.meta.page).toBe(1);
        expect(validJson.meta.pageSize).toBe(2);

        // Invalid page with valid pageSize -> 400
        for (const bad of invalidValues) {
          const qs = `page=${encodeURIComponent(bad)}&pageSize=5`;
          const res = await handler(new NextRequest(`${baseUrl}?${qs}`));
          expect(res.status, `${label} invalid page=${bad}`).toBe(400);
          expect(res.headers.get('cache-control')).toBe('no-store');
          const json = await res.json();
          expect(json.code).toBe('INVALID_PAGINATION_PARAMETER');
          expect(json.error).toContain("'page'");
        }

        // Valid page with invalid pageSize -> 400
        for (const bad of invalidValues) {
          const qs = `page=1&pageSize=${encodeURIComponent(bad)}`;
          const res = await handler(new NextRequest(`${baseUrl}?${qs}`));
          expect(res.status, `${label} invalid pageSize=${bad}`).toBe(400);
          expect(res.headers.get('cache-control')).toBe('no-store');
          const json = await res.json();
          expect(json.code).toBe('INVALID_PAGINATION_PARAMETER');
          expect(json.error).toContain("'pageSize'");
        }
      }
    } finally {
      if (prevProvider === undefined) delete process.env.DATA_PROVIDER;
      else process.env.DATA_PROVIDER = prevProvider;
    }
  });
});
