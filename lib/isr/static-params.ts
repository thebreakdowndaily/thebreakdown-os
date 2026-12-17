import { classifySupabaseError } from '@/lib/resilience/db-circuit-breaker';

/**
 * Bounded build-time guard for Next.js `generateStaticParams()`.
 * Preserves full static pre-rendering in memory/CI mode and when Supabase is healthy,
 * while falling back to on-demand ISR (`dynamicParams = true`) ONLY for clearly
 * classified transient Supabase dependency failures during `DATA_PROVIDER=supabase` builds.
 * Schema, auth, malformed query, and unexpected programming errors always rethrow.
 */

export interface TransientBuildErrorClassification {
  transient: boolean;
  reason: string;
}

/**
 * Classifies whether a build-time `generateStaticParams` loader failure is an
 * explicitly recognized transient Supabase/upstream outage vs. a permanent bug,
 * auth, query, or schema error that must fail the build visibly.
 */
export function classifyBuildStaticParamsError(err: unknown): TransientBuildErrorClassification {
  const result = classifySupabaseError(err);
  return {
    transient: result.transient,
    reason: result.reason,
  };
}

export async function safeBuildStaticParams<T>(
  routeLabel: string,
  loader: () => Promise<T[]>,
): Promise<T[]> {
  try {
    return await loader();
  } catch (err) {
    if ((process.env.DATA_PROVIDER || '').toLowerCase() === 'supabase') {
      const classification = classifyBuildStaticParamsError(err);
      if (classification.transient) {
        console.warn(`[build] Skipping generateStaticParams pre-warm for ${routeLabel}: ${classification.reason}`);
        return [];
      }
    }
    throw err;
  }
}
