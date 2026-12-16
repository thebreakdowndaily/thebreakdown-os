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

export const PUBLIC_CACHE_TAGS = {
  STORIES: 'stories',
  TOPICS: 'topics',
  FIXES: 'fixes',
} as const;

export interface StoryCacheInvalidationInput {
  slug?: string;
  relatedTopicIds?: string[];
  category?: string;
  includeCorrectionsPage?: boolean;
}

/**
 * Invalidate Next.js ISR paths & cache tags after story publication,
 * editorial update, correction publication, or deletion.
 * Safe no-op in non-Next runtimes (Vitest, CLI scripts, Cloudflare Workers).
 */
export async function invalidatePublicStoryCaches(
  input: StoryCacheInvalidationInput = {},
): Promise<void> {
  try {
    const { revalidatePath, revalidateTag } = await import('next/cache');
    revalidateTag(PUBLIC_CACHE_TAGS.STORIES);
    revalidatePath('/');
    revalidatePath('/stories');
    revalidatePath('/topics');
    revalidatePath('/sitemap.xml');
    revalidatePath('/rss');
    revalidatePath('/feed.xml');

    if (input.slug) {
      revalidatePath(`/story/${input.slug}`);
    }

    const topicSlugs = new Set<string>();
    if (input.category) topicSlugs.add(input.category);
    for (const topicId of input.relatedTopicIds ?? []) {
      if (topicId) topicSlugs.add(topicId);
    }
    for (const topicSlug of topicSlugs) {
      revalidatePath(`/topic/${topicSlug}`);
    }

    if (input.includeCorrectionsPage) {
      revalidatePath('/transparency/corrections');
    }
  } catch {
    // Non-Next execution context (test runners / workers) — no incremental cache present
  }
}

export async function invalidateTaxonomyCache(
  tag: 'topics' | 'fixes',
  slug?: string,
): Promise<void> {
  try {
    const { revalidatePath, revalidateTag } = await import('next/cache');
    revalidateTag(tag);
    revalidatePath('/');
    if (tag === 'topics') {
      revalidatePath('/topics');
      if (slug) revalidatePath(`/topic/${slug}`);
    }
  } catch {
    // Non-Next execution context
  }
}

/**
 * Wraps a public, non-user-specific read query with Next.js `unstable_cache`.
 * Falls back transparently to direct execution when Next's incremental cache
 * store is unavailable (e.g., unit tests, standalone CLI scripts).
 */
export async function withPublicCache<T>(
  loader: () => Promise<T>,
  keyParts: string[],
  tags: string[],
  revalidateSeconds: number = PUBLIC_CACHE_TTL_SECONDS,
): Promise<T> {
  try {
    const { unstable_cache } = await import('next/cache');
    const cachedFn = unstable_cache(loader, keyParts, {
      revalidate: revalidateSeconds,
      tags,
    });
    return await cachedFn();
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (
      message.includes('incrementalCache') ||
      message.includes('Invariant') ||
      message.includes('unstable_cache')
    ) {
      return loader();
    }
    throw err;
  }
}
