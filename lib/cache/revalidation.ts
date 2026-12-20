import { isTransientDbOrNetworkError, classifySupabaseError } from '@/lib/resilience/db-circuit-breaker';

/**
 * Shared Public Cache & On-Demand ISR Invalidation Contract
 *
 * Used by Next.js App Router public routes and repository caches to reduce
 * repeated Supabase egress while ensuring published stories, corrections,
 * deletions, and taxonomy updates invalidate stale views immediately.
 *
 * Private/authenticated editorial routes (/newsroom, /cms, /intel) MUST NOT
 * use this public cache helper.
 */

export const PUBLIC_CACHE_TTL_SECONDS = 3600;
const MAX_LKG_ENTRIES = 200;
const LKG_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

interface LastKnownGoodEntry<T> {
  value: T;
  storedAt: number;
  tags: string[];
}

const lastKnownGoodPublicCache = new Map<string, LastKnownGoodEntry<unknown>>();

export function clearLastKnownGoodPublicCache(): void {
  lastKnownGoodPublicCache.clear();
}

export function getLastKnownGoodCacheStats(): { entries: number } {
  return { entries: lastKnownGoodPublicCache.size };
}

function recordLastKnownGood<T>(cacheKey: string, value: T, tags: string[]): void {
  if (value === undefined || value === null) return;
  if (lastKnownGoodPublicCache.size >= MAX_LKG_ENTRIES && !lastKnownGoodPublicCache.has(cacheKey)) {
    const oldestKey = lastKnownGoodPublicCache.keys().next().value;
    if (oldestKey !== undefined) {
      lastKnownGoodPublicCache.delete(oldestKey);
    }
  }
  lastKnownGoodPublicCache.delete(cacheKey);
  lastKnownGoodPublicCache.set(cacheKey, { value, storedAt: Date.now(), tags });
}

function getValidLastKnownGood<T>(cacheKey: string): T | undefined {
  const entry = lastKnownGoodPublicCache.get(cacheKey);
  if (!entry) return undefined;
  if (Date.now() - entry.storedAt > LKG_MAX_AGE_MS) {
    lastKnownGoodPublicCache.delete(cacheKey);
    return undefined;
  }
  return entry.value as T;
}

function invalidateLastKnownGoodByTag(tag: string): void {
  for (const [key, entry] of lastKnownGoodPublicCache.entries()) {
    if (entry.tags.includes(tag)) {
      lastKnownGoodPublicCache.delete(key);
    }
  }
}

export const PUBLIC_CACHE_TAGS = {
  STORIES: 'stories',
  TOPICS: 'topics',
  FIXES: 'fixes',
  ENTITIES: 'entities',
  TIMELINES: 'timelines',
} as const;

export interface StoryCacheInvalidationInput {
  slug?: string;
  relatedTopicIds?: string[];
  category?: string | string[];
  includeCorrectionsPage?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function isCacheRuntimeUnavailable(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    message.includes('static generation store missing') ||
    message.includes('incrementalcache missing') ||
    message.includes('incremental cache missing') ||
    message.includes('no incremental cache') ||
    message.includes('requestasyncstorage') ||
    message.includes('workunitasyncstorage') ||
    message.includes('outside a request scope') ||
    message.includes("cannot find module 'next/cache'") ||
    message.includes('cannot find module "next/cache"')
  );
}

/**
 * Resolves any topic UUIDs in `relatedTopicIds` to canonical topic slugs so
 * `/topic/<slug>` ISR routes are invalidated accurately even when UUIDs are passed.
 */
async function resolveTopicSlugs(refs: string[]): Promise<string[]> {
  const resolved = new Set<string>();
  const uuidRefs: string[] = [];

  for (const ref of refs) {
    if (!ref) continue;
    if (UUID_PATTERN.test(ref)) {
      uuidRefs.push(ref);
    } else {
      resolved.add(ref);
    }
  }

  if (uuidRefs.length > 0) {
    const { db } = await import('@/lib/api-v2');
    const { data, error } = await db().from('topics').select('slug').in('id', uuidRefs);
    if (error) {
      throw new Error(
        `Failed to resolve topic UUIDs to slugs: ${error.message || String(error)}`,
        { cause: error },
      );
    }
    for (const row of data ?? []) {
      if (row && typeof row.slug === 'string' && row.slug) {
        resolved.add(row.slug);
      }
    }
  }

  return [...resolved];
}

/**
 * Invalidate Next.js ISR paths & cache tags after story publication,
 * editorial update, correction publication, or deletion.
 * Safe no-op in non-Next runtimes (Vitest, CLI scripts, Cloudflare Workers);
 * logs genuine cache invalidation errors rather than swallowing them silently.
 */
export async function invalidatePublicStoryCaches(
  input: StoryCacheInvalidationInput = {},
): Promise<void> {
  invalidateLastKnownGoodByTag(PUBLIC_CACHE_TAGS.STORIES);
  try {
    const { revalidatePath, revalidateTag } = await import('next/cache');
    revalidateTag(PUBLIC_CACHE_TAGS.STORIES);
    revalidatePath('/');
    revalidatePath('/stories');
    revalidatePath('/topics');
    revalidatePath('/sitemap.xml');
    revalidatePath('/rss');
    revalidatePath('/feed.xml');
    revalidatePath('/news-sitemap.xml');
    revalidatePath('/api/stories');
    revalidatePath('/api/v1/stories');
    revalidatePath('/api/v2/stories');

    if (input.slug) {
      revalidatePath(`/story/${input.slug}`);
    }

    const categoryRefs = Array.isArray(input.category)
      ? input.category
      : input.category
        ? [input.category]
        : [];
    const rawTopicRefs = [
      ...categoryRefs,
      ...(input.relatedTopicIds ?? []),
    ];
    const topicSlugs = await resolveTopicSlugs(rawTopicRefs);
    for (const topicSlug of topicSlugs) {
      revalidatePath(`/topic/${topicSlug}`);
    }

    if (input.includeCorrectionsPage) {
      revalidatePath('/transparency/corrections');
    }
  } catch (err) {
    if (!isCacheRuntimeUnavailable(err)) {
      console.error('[CacheRevalidation] Story cache invalidation failed:', err);
      throw err;
    }
  }
}

export async function invalidateTaxonomyCache(
  tag: 'topics' | 'fixes' | 'entities' | 'timelines',
  slug?: string | string[],
): Promise<void> {
  invalidateLastKnownGoodByTag(tag);
  try {
    const { revalidatePath, revalidateTag } = await import('next/cache');
    revalidateTag(tag);
    revalidatePath('/');
    const slugs = [...new Set((Array.isArray(slug) ? slug : slug ? [slug] : []).filter(Boolean))];
    if (tag === 'topics') {
      revalidatePath('/topics');
      revalidatePath('/api/topics');
      revalidatePath('/api/v2/topics');
      for (const value of slugs) revalidatePath(`/topic/${value}`);
    } else if (tag === 'fixes') {
      revalidatePath('/fix');
      revalidatePath('/api/fixes');
      revalidatePath('/api/v2/fixes');
      for (const value of slugs) revalidatePath(`/fix/${value}`);
    } else if (tag === 'entities') {
      revalidatePath('/entities');
      revalidatePath('/api/entities');
      revalidatePath('/api/v2/entities');
      for (const value of slugs) revalidatePath(`/entity/${value}`);
    } else if (tag === 'timelines') {
      revalidatePath('/timeline');
      revalidatePath('/api/timelines');
      revalidatePath('/api/v1/timelines');
    }
  } catch (err) {
    if (!isCacheRuntimeUnavailable(err)) {
      console.error(`[CacheRevalidation] Taxonomy cache invalidation failed (${tag}):`, err);
      throw err;
    }
  }
}

/**
 * Cache invalidation is a post-commit side effect for mutations. Preserve the
 * successful write response while keeping failures observable for monitoring.
 */
export async function invalidateTaxonomyCacheBestEffort(
  tag: 'topics' | 'fixes' | 'entities' | 'timelines',
  slugs: string | string[] | undefined,
  operation: string,
): Promise<void> {
  try {
    await invalidateTaxonomyCache(tag, slugs);
  } catch (error) {
    console.error(`[CacheRevalidation] ${tag} cache invalidation failed after ${operation}:`, {
      slugs,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Wraps a public, non-user-specific read query with Next.js `unstable_cache`
 * plus a bounded in-memory Last-Known-Good fallback when an upstream transient
 * outage (e.g., HTTP 402 `exceed_egress_quota`, 5xx, network timeout) occurs.
 * Falls back transparently to direct execution when Next's incremental cache
 * store is unavailable (e.g., unit tests, standalone CLI scripts).
 * Permanent database, auth, schema, or application errors always propagate.
 */
export async function withPublicCache<T>(
  loader: () => Promise<T>,
  keyParts: string[],
  tags: string[],
  revalidateSeconds: number = PUBLIC_CACHE_TTL_SECONDS,
): Promise<T> {
  const cacheKey = keyParts.join(':');

  const executeWithTransientFallback = async (runner: () => Promise<T>): Promise<T> => {
    try {
      const result = await runner();
      recordLastKnownGood(cacheKey, result, tags);
      return result;
    } catch (err) {
      if (isTransientDbOrNetworkError(err)) {
        const stale = getValidLastKnownGood<T>(cacheKey);
        if (stale !== undefined) {
          const { reason } = classifySupabaseError(err);
          console.warn(`[PublicCache] Serving last-known-good stale fallback for ${cacheKey} (${reason})`);
          return stale;
        }
      }
      throw err;
    }
  };

  let cachedFn: (() => Promise<T>) | null = null;
  try {
    const { unstable_cache } = await import('next/cache');
    cachedFn = unstable_cache(loader, keyParts, {
      revalidate: revalidateSeconds,
      tags,
    });
  } catch (err) {
    if (isCacheRuntimeUnavailable(err)) {
      return executeWithTransientFallback(loader);
    }
    throw err;
  }

  try {
    return await executeWithTransientFallback(cachedFn);
  } catch (err) {
    if (isCacheRuntimeUnavailable(err)) {
      return executeWithTransientFallback(loader);
    }
    throw err;
  }
}
