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

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ECONNABORTED',
  'ESOCKETTIMEDOUT',
  'ERR_NETWORK',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TRANSIENT_POSTGRES_CODES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '53300', // too_many_connections
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
]);

const QUOTA_ERROR_CODES = new Set(['exceed_egress_quota', 'quota_restricted']);
const RATE_LIMIT_ERROR_CODES = new Set(['over_request_rate_limit', 'rate_limit_exceeded', 'too_many_requests']);
const PERMANENT_JS_ERROR_NAMES = new Set(['SyntaxError', 'ReferenceError', 'RangeError', 'EvalError', 'URIError']);
const TIMEOUT_ERROR_NAMES = new Set(['AbortError', 'TimeoutError', 'FetchError']);

interface InspectedErrorFields {
  statuses: number[];
  codes: string[];
  names: string[];
  messages: string[];
}

function collectErrorFields(err: unknown): InspectedErrorFields {
  const result: InspectedErrorFields = {
    statuses: [],
    codes: [],
    names: [],
    messages: [],
  };
  const visited = new Set<object>();
  let current: unknown = err;

  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'string') {
      result.messages.push(current);
      break;
    }
    if (typeof current !== 'object') break;
    if (visited.has(current)) break;
    visited.add(current);

    const record = current as Record<string, unknown>;
    if (typeof record.status === 'number' && Number.isInteger(record.status)) {
      result.statuses.push(record.status);
    }
    if (typeof record.statusCode === 'number' && Number.isInteger(record.statusCode)) {
      result.statuses.push(record.statusCode);
    }
    if (typeof record.code === 'string' && record.code.trim().length > 0) {
      result.codes.push(record.code.trim());
    }
    if (typeof record.name === 'string' && record.name.trim().length > 0) {
      result.names.push(record.name.trim());
    }
    if (typeof record.message === 'string' && record.message.trim().length > 0) {
      result.messages.push(record.message.trim());
    }
    current = record.cause;
  }

  return result;
}

function isPermanentDbCode(code: string): boolean {
  const upper = code.toUpperCase();
  if (TRANSIENT_POSTGRES_CODES.has(upper) || TRANSIENT_NETWORK_CODES.has(upper)) {
    return false;
  }
  return (
    upper.startsWith('PGRST') ||
    upper.startsWith('42') ||
    upper.startsWith('22') ||
    upper.startsWith('23') ||
    upper.startsWith('28') ||
    upper.startsWith('3D') ||
    upper.startsWith('3F') ||
    upper.startsWith('0A')
  );
}

/**
 * Classifies whether a build-time `generateStaticParams` loader failure is an
 * explicitly recognized transient Supabase/upstream outage vs. a permanent bug,
 * auth, query, or schema error that must fail the build visibly.
 */
export function classifyBuildStaticParamsError(err: unknown): TransientBuildErrorClassification {
  const { statuses, codes, names, messages } = collectErrorFields(err);

  // 1. Fail closed on explicit permanent JS programming errors (unless Node fetch failed)
  const isFetchTypeError =
    names.includes('TypeError') && messages.some((m) => m === 'fetch failed' || /^TypeError:\s*fetch failed\b/i.test(m));
  if (names.some((n) => PERMANENT_JS_ERROR_NAMES.has(n)) || (names.includes('TypeError') && !isFetchTypeError)) {
    return { transient: false, reason: 'application_programming_error' };
  }

  // 2. Fail closed on Supabase client misconfiguration
  if (messages.some((m) => m.includes('Supabase is not configured'))) {
    return { transient: false, reason: 'supabase_not_configured' };
  }

  // 3. Fail closed on explicit 4xx client/auth/query statuses other than 402 and 429
  const nonTransientClientStatus = statuses.find((s) => s >= 400 && s < 500 && s !== 402 && s !== 429);
  if (nonTransientClientStatus !== undefined) {
    return { transient: false, reason: `http_${nonTransientClientStatus}_client_or_auth_error` };
  }

  // 4. Fail closed on PostgREST / PostgreSQL schema, query, data, and RLS/permission codes
  const permanentDbCode = codes.find(isPermanentDbCode);
  if (permanentDbCode) {
    return { transient: false, reason: `database_error_${permanentDbCode}` };
  }

  // 5. Permit fallback for HTTP 402 / Supabase quota restriction
  if (
    statuses.includes(402) ||
    codes.some((c) => QUOTA_ERROR_CODES.has(c.toLowerCase())) ||
    (statuses.length === 0 && messages.some((m) => /\bexceed_egress_quota\b|\bexceeded egress quota\b/i.test(m)))
  ) {
    return { transient: true, reason: 'http_402_quota_restricted' };
  }

  // 6. Permit fallback for HTTP 429 / upstream rate limiting
  if (
    statuses.includes(429) ||
    codes.some((c) => RATE_LIMIT_ERROR_CODES.has(c.toLowerCase())) ||
    (statuses.length === 0 &&
      codes.length === 0 &&
      messages.some((m) => /^(?:http\s*)?429\b|\btoo many requests\b/i.test(m)))
  ) {
    return { transient: true, reason: 'http_429_rate_limited' };
  }

  // 7. Permit fallback for HTTP 5xx upstream gateway/server failures
  const status5xx = statuses.find((s) => s >= 500 && s <= 599);
  if (status5xx !== undefined) {
    return { transient: true, reason: `http_${status5xx}_upstream_error` };
  }
  if (
    statuses.length === 0 &&
    codes.length === 0 &&
    messages.some((m) =>
      /^(?:50[0234]|52[0-4])\b.*(?:internal server error|bad gateway|service unavailable|gateway time-?out)?$/i.test(
        m,
      ) || /^(?:service unavailable|bad gateway|gateway time-?out)$/i.test(m),
    )
  ) {
    return { transient: true, reason: 'http_5xx_upstream_error' };
  }

  // 8. Permit fallback for transient PostgreSQL connection/shutdown SQLSTATEs
  const transientPgCode = codes.find((c) => TRANSIENT_POSTGRES_CODES.has(c.toUpperCase()));
  if (transientPgCode) {
    return { transient: true, reason: `database_transient_${transientPgCode.toUpperCase()}` };
  }

  // 9. Permit fallback for recognized network connection failures & timeouts
  const netCode = codes.find((c) => TRANSIENT_NETWORK_CODES.has(c.toUpperCase()));
  if (netCode) {
    return { transient: true, reason: `network_${netCode.toUpperCase()}` };
  }
  if (names.some((n) => TIMEOUT_ERROR_NAMES.has(n))) {
    return { transient: true, reason: 'network_timeout_or_abort' };
  }
  if (
    messages.some(
      (m) => m === 'fetch failed' || /^(?:FetchError|TypeError):\s*fetch failed\b/i.test(m),
    )
  ) {
    return { transient: true, reason: 'network_fetch_failed' };
  }

  // 10. Default fail closed for everything else
  return { transient: false, reason: 'unrecognized_error' };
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
