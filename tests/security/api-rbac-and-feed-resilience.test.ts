import { describe, it, expect, beforeAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createApiKey } from '@/features/auth/api-keys/service';
import { CircuitBreakerOpenError } from '@/lib/resilience/db-circuit-breaker';
import { PRIVATE_NO_STORE_HEADER } from '@/lib/infrastructure/cache-policy';

describe('API RBAC Enforcement & Feed/Sitemap Quota Resilience', () => {
  let readerKey = '';
  let scopedOwnerReadOnlyKey = '';

  beforeAll(async () => {
    readerKey = (await createApiKey({
      owner_id: 'rbac-test-reader',
      name: 'rbac-reader',
      role: 'reader',
    })).raw_key;
    scopedOwnerReadOnlyKey = (await createApiKey({
      owner_id: 'rbac-test-scoped-owner',
      name: 'rbac-scoped-readonly',
      role: 'owner',
      permissions: ['story.read'],
    })).raw_key;
  });

  it('rejects unauthenticated, invalid, reader, and read-only scoped API keys on v1 and v2 mutation handlers', async () => {
    const targets = [
      () => import('@/app/api/v2/topics/route').then((m) => m.POST),
      () => import('@/app/api/v2/fixes/route').then((m) => m.POST),
      () => import('@/app/api/v2/entities/route').then((m) => m.POST),
      () => import('@/app/api/v2/timelines/route').then((m) => m.POST),
      () => import('@/app/api/v2/graph/nodes/route').then((m) => m.POST),
      () => import('@/app/api/v1/topics/route').then((m) => m.POST),
      () => import('@/app/api/v1/fixes/route').then((m) => m.POST),
      () => import('@/app/api/v1/entities/route').then((m) => m.POST),
      () => import('@/app/api/v1/timelines/route').then((m) => m.POST),
      () => import('@/app/api/v1/media/route').then((m) => m.POST),
    ];

    for (const loadHandler of targets) {
      const handler = await loadHandler();
      const unauth = await handler(new NextRequest('https://thebreakdown.in/api/test', { method: 'POST', body: '{}' }));
      expect(unauth.status).toBe(401);

      const invalidKey = await handler(
        new NextRequest('https://thebreakdown.in/api/test', {
          method: 'POST',
          headers: { 'x-api-key': 'tb_live_invalid_bogus_key_12345' },
          body: '{}',
        }),
      );
      expect(invalidKey.status).toBe(401);

      const reader = await handler(
        new NextRequest('https://thebreakdown.in/api/test', {
          method: 'POST',
          headers: { 'x-api-key': readerKey },
          body: '{}',
        }),
      );
      expect(reader.status).toBe(403);

      const scopedReadOnly = await handler(
        new NextRequest('https://thebreakdown.in/api/test', {
          method: 'POST',
          headers: { 'x-api-key': scopedOwnerReadOnlyKey },
          body: '{}',
        }),
      );
      expect(scopedReadOnly.status).toBe(403);
    }
  });

  it('rejects DELETE on taxonomy/media routes without story.delete permission', async () => {
    const deleteTargets = [
      () => import('@/app/api/v2/topics/[slug]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ slug: 'economy' }) })),
      () => import('@/app/api/v2/fixes/[slug]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ slug: 'test-fix' }) })),
      () => import('@/app/api/v2/entities/[slug]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ slug: 'un' }) })),
      () => import('@/app/api/v2/timelines/[slug]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ slug: 'tl-1' }) })),
      () => import('@/app/api/v1/topics/[slug]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ slug: 'economy' }) })),
      () => import('@/app/api/v1/media/[id]/route').then((m) => (req: NextRequest) => m.DELETE(req, { params: Promise.resolve({ id: 'm1' }) })),
    ];

    for (const loadDel of deleteTargets) {
      const handler = await loadDel();
      const unauth = await handler(new NextRequest('https://thebreakdown.in/api/test', { method: 'DELETE' }));
      expect(unauth.status).toBe(401);

      const reader = await handler(
        new NextRequest('https://thebreakdown.in/api/test', {
          method: 'DELETE',
          headers: { 'x-api-key': readerKey },
        }),
      );
      expect(reader.status).toBe(403);
    }
  });

  it('returns 503 with private no-store headers on /api/feed, /news-sitemap.xml, and RSS when Supabase hits 402', async () => {
    const bootstrap = await import('@/lib/bootstrap');
    const realServices = bootstrap.bootstrapServices({ publicOnly: true });
    let useBreakerError = false;
    const spy = vi.spyOn(bootstrap, 'bootstrapServices').mockImplementation(() => ({
      ...realServices,
      stories: {
        ...realServices.stories,
        getPublicStorySummaries: async () => {
          if (useBreakerError) {
            throw new CircuitBreakerOpenError('quota_exceeded', 60_000);
          }
          throw Object.assign(new Error('exceed_egress_quota'), { status: 402, code: 'exceed_egress_quota' });
        },
      },
    }));

    try {
      const { GET: getFeed } = await import('@/app/api/feed/route');
      const { GET: getNewsSitemap } = await import('@/app/news-sitemap.xml/route');
      const { generateAuthoritativeRssResponse } = await import('@/lib/rss/generator');

      const feedRes = await getFeed(new NextRequest('https://thebreakdown.in/api/feed'));
      expect(feedRes.status).toBe(503);
      expect(feedRes.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);

      useBreakerError = true;
      const sitemapRes = await getNewsSitemap();
      expect(sitemapRes.status).toBe(503);
      expect(sitemapRes.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);

      const rssRes = await generateAuthoritativeRssResponse();
      expect(rssRes.status).toBe(503);
      expect(rssRes.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
    } finally {
      spy.mockRestore();
    }
  });

  it('applies CDN cache for anonymous GET and private no-store for authenticated GET on legacy detail routes', async () => {
    const { GET: getCountry } = await import('@/app/api/countries/[slug]/route');
    const { GET: getOrg } = await import('@/app/api/organizations/[slug]/route');

    const anonCountry = await getCountry(
      new NextRequest('https://thebreakdown.in/api/countries/india'),
      { params: Promise.resolve({ slug: 'india' }) },
    );
    if (anonCountry.status === 200) {
      expect(anonCountry.headers.get('Cache-Control')).toContain('s-maxage=3600');
      const authedCountry = await getCountry(
        new NextRequest('https://thebreakdown.in/api/countries/india', {
          headers: { Authorization: 'Bearer secret-token' },
        }),
        { params: Promise.resolve({ slug: 'india' }) },
      );
      expect(authedCountry.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
    }

    const anonOrg = await getOrg(
      new NextRequest('https://thebreakdown.in/api/organizations/rbi'),
      { params: Promise.resolve({ slug: 'rbi' }) },
    );
    if (anonOrg.status === 200) {
      expect(anonOrg.headers.get('Cache-Control')).toContain('s-maxage=3600');
    }
  });
});
