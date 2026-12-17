/**
 * ─── The Breakdown OS — Infrastructure Cache & Security Header Policy ────────
 * Pure header generator for Public, Editorial, and Admin response projections.
 * Fully compatible with Vercel Edge and Cloudflare CDN.
 * Deployment Canary: Loop 5 verified single-pipeline production build.
 */

export interface HeaderMap {
  [key: string]: string;
}

export const SECURITY_HEADERS: HeaderMap = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-XSS-Protection': '1; mode=block',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** Cache policy for public reader pages (1 min browser cache, 5 min edge cache, 10 min stale-while-revalidate) */
export const PUBLIC_CACHE_POLICY: HeaderMap = {
  'Cache-Control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=600',
  ...SECURITY_HEADERS,
};

/** Cache policy for public unindexed utility pages (no browser cache, no CDN index) */
export const PUBLIC_UNINDEXED_HEADER: HeaderMap = {
  'Cache-Control': 'private, no-cache, no-store, must-revalidate',
  'X-Robots-Tag': 'noindex, nofollow',
  ...SECURITY_HEADERS,
};

export const PRIVATE_NO_STORE_HEADER = 'private, no-cache, no-store, must-revalidate';

/** Header policy for authenticated editorial & research surfaces */
export const AUTHENTICATED_HEADER_POLICY: HeaderMap = {
  'Cache-Control': PRIVATE_NO_STORE_HEADER,
  'X-Robots-Tag': 'noindex, nofollow',
  Vary: 'Cookie, Authorization, x-api-key',
  ...SECURITY_HEADERS,
};

const SENSITIVE_COOKIE_PREFIX_RE = /^(?:sb-|next-auth|__Host-next-auth|tb_|session|auth|token)/i;

/**
 * Returns true if the incoming request carries credentials (`Authorization`,
 * `x-api-key`, or auth/session cookies) that must never share a public CDN cache entry.
 */
export function requestHasCredentials(request: Request): boolean {
  if (request.headers.get('authorization') || request.headers.get('x-api-key')) {
    return true;
  }
  const cookieHeader = request.headers.get('cookie');
  if (!cookieHeader) return false;
  return cookieHeader
    .split(';')
    .some((part) => SENSITIVE_COOKIE_PREFIX_RE.test(part.trim().split('=')[0] || ''));
}

/**
 * Applies public CDN cache headers ONLY when the request is unauthenticated/anonymous
 * and NOT carrying search/filter bypasses where excluded; forces `private, no-store`
 * whenever credentials/cookies are present to prevent shared-cache leakage.
 */
export function applyPublicApiCacheHeaders<T extends { headers: Headers }>(
  request: Request,
  response: T,
  options: { sMaxAge?: number; staleWhileRevalidate?: number; allowPublic?: boolean } = {},
): T {
  const allowPublic = options.allowPublic ?? true;
  if (!allowPublic || requestHasCredentials(request)) {
    response.headers.set('Cache-Control', PRIVATE_NO_STORE_HEADER);
    response.headers.set('Vary', 'Cookie, Authorization, x-api-key');
    return response;
  }

  const sMaxAge = options.sMaxAge ?? 3600;
  const swr = options.staleWhileRevalidate ?? 86400;
  response.headers.set('Cache-Control', `public, s-maxage=${sMaxAge}, stale-while-revalidate=${swr}`);
  response.headers.set('Vary', 'Accept-Encoding');
  return response;
}

/** Apply header dictionary to a Next.js / Web Response */
export function applyHeaders(headers: Headers, policy: HeaderMap): Headers {
  Object.entries(policy).forEach(([key, value]) => {
    headers.set(key, value);
  });
  return headers;
}
