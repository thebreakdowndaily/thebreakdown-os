/**
 * Bounded build-time guard for Next.js `generateStaticParams()`.
 * Preserves full static pre-rendering in memory/CI mode and when Supabase is healthy,
 * while falling back to on-demand ISR (`dynamicParams = true`) with a structured warning
 * if live Supabase is unavailable or quota-restricted during `DATA_PROVIDER=supabase` builds.
 */
export async function safeBuildStaticParams<T>(
  routeLabel: string,
  loader: () => Promise<T[]>,
): Promise<T[]> {
  try {
    return await loader();
  } catch (err) {
    if ((process.env.DATA_PROVIDER || '').toLowerCase() === 'supabase') {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[build] Skipping generateStaticParams pre-warm for ${routeLabel}: ${reason}`);
      return [];
    }
    throw err;
  }
}
