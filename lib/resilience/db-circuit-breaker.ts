/**
 * Free-tier resilience primitives for Supabase / upstream calls:
 * 1. Exact error classification (distinguishing HTTP 402 quota restrictions and
 *    transient 5xx/429/network outages from permanent schema, auth, or JS bugs).
 * 2. Fail-fast circuit breaker (immediately stops hammering Supabase REST/RPC
 *    for a cooldown window on HTTP 402 `exceed_egress_quota` or repeated 5xx).
 * 3. Bounded exponential backoff with Full Jitter (never retries HTTP 402 or 4xx).
 */

export interface SupabaseErrorClassification {
  transient: boolean;
  quotaRestricted: boolean;
  rateLimited: boolean;
  retryable: boolean;
  reason: string;
}

export class CircuitBreakerOpenError extends Error {
  readonly code = 'CIRCUIT_BREAKER_OPEN';
  readonly reason: string;
  readonly remainingCooldownMs: number;

  constructor(reason: string, remainingCooldownMs: number) {
    super(`Supabase circuit breaker open (${reason}; retry in ${remainingCooldownMs}ms)`);
    this.name = 'CircuitBreakerOpenError';
    this.reason = reason;
    this.remainingCooldownMs = remainingCooldownMs;
  }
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
 * Classifies an upstream/Supabase error safely without treating permanent schema,
 * auth, malformed-query, or programming errors as transient outages.
 */
export function classifySupabaseError(err: unknown): SupabaseErrorClassification {
  if (err instanceof CircuitBreakerOpenError) {
    const quotaRestricted = err.reason === 'http_402_quota_restricted';
    return {
      transient: true,
      quotaRestricted,
      rateLimited: err.reason === 'http_429_rate_limited',
      retryable: false,
      reason: err.reason,
    };
  }

  const { statuses, codes, names, messages } = collectErrorFields(err);

  // 1. Fail closed on explicit permanent JS programming errors (unless Node fetch failed)
  const isFetchTypeError =
    names.includes('TypeError') && messages.some((m) => m === 'fetch failed' || /^TypeError:\s*fetch failed\b/i.test(m));
  if (names.some((n) => PERMANENT_JS_ERROR_NAMES.has(n)) || (names.includes('TypeError') && !isFetchTypeError)) {
    return { transient: false, quotaRestricted: false, rateLimited: false, retryable: false, reason: 'application_programming_error' };
  }

  // 2. Fail closed on Supabase client misconfiguration
  if (messages.some((m) => m.includes('Supabase is not configured'))) {
    return { transient: false, quotaRestricted: false, rateLimited: false, retryable: false, reason: 'supabase_not_configured' };
  }

  // 3. Fail closed on explicit 4xx client/auth/query statuses other than 402 and 429
  const nonTransientClientStatus = statuses.find((s) => s >= 400 && s < 500 && s !== 402 && s !== 429);
  if (nonTransientClientStatus !== undefined) {
    return {
      transient: false,
      quotaRestricted: false,
      rateLimited: false,
      retryable: false,
      reason: `http_${nonTransientClientStatus}_client_or_auth_error`,
    };
  }

  // 4. Fail closed on PostgREST / PostgreSQL schema, query, data, and RLS/permission codes
  const permanentDbCode = codes.find(isPermanentDbCode);
  if (permanentDbCode) {
    return {
      transient: false,
      quotaRestricted: false,
      rateLimited: false,
      retryable: false,
      reason: `database_error_${permanentDbCode}`,
    };
  }

  // 5. Permit fallback (NO retries) for HTTP 402 / Supabase quota restriction
  if (
    statuses.includes(402) ||
    codes.some((c) => QUOTA_ERROR_CODES.has(c.toLowerCase())) ||
    messages.some((m) => /\bexceed_egress_quota\b|\bexceeded egress quota\b/i.test(m))
  ) {
    return {
      transient: true,
      quotaRestricted: true,
      rateLimited: false,
      retryable: false,
      reason: 'http_402_quota_restricted',
    };
  }

  // 6. HTTP 429 / upstream rate limiting
  if (
    statuses.includes(429) ||
    codes.some((c) => RATE_LIMIT_ERROR_CODES.has(c.toLowerCase())) ||
    (statuses.length === 0 &&
      codes.length === 0 &&
      messages.some((m) => /^(?:http\s*)?429\b|\btoo many requests\b/i.test(m)))
  ) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: true,
      retryable: true,
      reason: 'http_429_rate_limited',
    };
  }

  // 7. HTTP 5xx upstream gateway/server failures
  const status5xx = statuses.find((s) => s >= 500 && s <= 599);
  if (status5xx !== undefined) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: `http_${status5xx}_upstream_error`,
    };
  }
  if (
    statuses.length === 0 &&
    codes.length === 0 &&
    messages.some(
      (m) =>
        /^(?:50[0234]|52[0-4])\b.*(?:internal server error|bad gateway|service unavailable|gateway time-?out)?$/i.test(
          m,
        ) || /^(?:service unavailable|bad gateway|gateway time-?out)$/i.test(m),
    )
  ) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: 'http_5xx_upstream_error',
    };
  }

  // 8. Transient PostgreSQL connection/shutdown SQLSTATEs
  const transientPgCode = codes.find((c) => TRANSIENT_POSTGRES_CODES.has(c.toUpperCase()));
  if (transientPgCode) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: `database_transient_${transientPgCode.toUpperCase()}`,
    };
  }

  // 9. Recognized network connection failures & timeouts
  const netCode = codes.find((c) => TRANSIENT_NETWORK_CODES.has(c.toUpperCase()));
  if (netCode) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: `network_${netCode.toUpperCase()}`,
    };
  }
  if (names.some((n) => TIMEOUT_ERROR_NAMES.has(n))) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: 'network_timeout_or_abort',
    };
  }
  if (
    messages.some(
      (m) => m === 'fetch failed' || /^(?:FetchError|TypeError):\s*fetch failed\b/i.test(m),
    )
  ) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: 'network_fetch_failed',
    };
  }

  // 10. Default fail closed for everything else
  return {
    transient: false,
    quotaRestricted: false,
    rateLimited: false,
    retryable: false,
    reason: 'unrecognized_error',
  };
}

export function isQuotaRestrictedError(err: unknown): boolean {
  return classifySupabaseError(err).quotaRestricted;
}

export function isTransientDbOrNetworkError(err: unknown): boolean {
  return classifySupabaseError(err).transient;
}

export interface DbCircuitBreakerOptions {
  quotaCooldownMs?: number;
  maxQuotaCooldownMs?: number;
  transientCooldownMs?: number;
  maxCooldownMs?: number;
  transientFailureThreshold?: number;
  cooldownJitterRatio?: number;
  quotaResetAtMs?: number | null;
  now?: () => number;
  random?: () => number;
}

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitSnapshot {
  state: CircuitState;
  failures: number;
  quotaFailures: number;
  reason: string | null;
  remainingCooldownMs: number;
  nextCooldownMs: number;
  quotaResetAtMs: number | null;
}

function parseConfiguredQuotaResetAtMs(): number | null {
  const raw = process.env.SUPABASE_QUOTA_RESET_AT;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * In-process circuit breaker protecting Supabase Free-tier quotas against
 * retry amplification during HTTP 402 `exceed_egress_quota` or 5xx outages.
 *
 * For HTTP 402 (monthly org egress lock):
 *   - Never retries automatically.
 *   - Opens immediately with progressively increasing cooldown (`1m -> 2m -> 4m -> ... -> 60m`)
 *     and +/- jitter to prevent synchronized thundering-herd probes across serverless isolates.
 *   - Allows exactly one half-open recovery probe per runtime instance after cooldown
 *     (or immediately when a verified `quotaResetAtMs` cycle boundary passes).
 */
export class DbCircuitBreaker {
  private readonly quotaCooldownMs: number;
  private readonly maxQuotaCooldownMs: number;
  private readonly transientCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly transientFailureThreshold: number;
  private readonly cooldownJitterRatio: number;
  private readonly now: () => number;
  private readonly random: () => number;

  private state: CircuitState = 'closed';
  private failures = 0;
  private quotaFailures = 0;
  private openedAt = 0;
  private activeCooldownMs = 0;
  private quotaResetAtMs: number | null;
  private lastReason: string | null = null;
  private halfOpenProbeInFlight = false;

  constructor(options: DbCircuitBreakerOptions = {}) {
    this.quotaCooldownMs = options.quotaCooldownMs ?? 60_000;
    this.maxQuotaCooldownMs = Math.max(this.quotaCooldownMs, options.maxQuotaCooldownMs ?? 3_600_000);
    this.transientCooldownMs = options.transientCooldownMs ?? 15_000;
    this.maxCooldownMs = Math.max(this.transientCooldownMs, options.maxCooldownMs ?? 120_000);
    this.transientFailureThreshold = options.transientFailureThreshold ?? 3;
    this.cooldownJitterRatio = Math.max(0, Math.min(0.5, options.cooldownJitterRatio ?? 0.15));
    this.quotaResetAtMs =
      options.quotaResetAtMs !== undefined ? options.quotaResetAtMs : parseConfiguredQuotaResetAtMs();
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
  }

  setQuotaResetAt(resetAt: Date | number | string | null): void {
    if (resetAt === null) {
      this.quotaResetAtMs = null;
      return;
    }
    const ms =
      typeof resetAt === 'number'
        ? resetAt
        : resetAt instanceof Date
          ? resetAt.getTime()
          : Date.parse(resetAt);
    this.quotaResetAtMs = Number.isFinite(ms) ? ms : null;
  }

  canExecute(): boolean {
    if (this.state === 'closed') return true;
    const currentMs = this.now();
    const elapsed = currentMs - this.openedAt;
    if (this.state === 'open') {
      const billingCycleResetCrossed =
        this.quotaResetAtMs !== null &&
        currentMs >= this.quotaResetAtMs &&
        this.openedAt < this.quotaResetAtMs;
      if (elapsed >= this.activeCooldownMs || billingCycleResetCrossed) {
        if (billingCycleResetCrossed) {
          this.quotaResetAtMs = null;
        }
        this.state = 'half_open';
        this.halfOpenProbeInFlight = true;
        return true;
      }
      return false;
    }
    // half_open: enforce strict single-probe invariant per runtime instance
    if (!this.halfOpenProbeInFlight) {
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.state = 'closed';
    this.failures = 0;
    this.quotaFailures = 0;
    this.openedAt = 0;
    this.activeCooldownMs = 0;
    this.lastReason = null;
    this.halfOpenProbeInFlight = false;
  }

  recordFailure(err: unknown): { opened: boolean; quotaRestricted: boolean; reason: string } {
    this.halfOpenProbeInFlight = false;
    const classification = classifySupabaseError(err);

    // Do not trip the DB availability breaker for caller bugs or auth denials (400/401/403).
    if (!classification.transient) {
      if (this.state === 'half_open') {
        this.state = 'closed';
      }
      return { opened: false, quotaRestricted: false, reason: classification.reason };
    }

    this.failures += 1;
    this.lastReason = classification.reason;

    if (classification.quotaRestricted) {
      this.quotaFailures += 1;
      this.state = 'open';
      this.openedAt = this.now();
      const rawCooldown = Math.min(
        this.maxQuotaCooldownMs,
        this.quotaCooldownMs * 2 ** (this.quotaFailures - 1),
      );
      const jitterFactor =
        this.cooldownJitterRatio === 0
          ? 1
          : 1 - this.cooldownJitterRatio + Math.max(0, Math.min(1, this.random())) * (2 * this.cooldownJitterRatio);
      this.activeCooldownMs = Math.min(this.maxQuotaCooldownMs, Math.round(rawCooldown * jitterFactor));
      return { opened: true, quotaRestricted: true, reason: classification.reason };
    }

    if (this.state === 'half_open' || this.failures >= this.transientFailureThreshold) {
      this.state = 'open';
      this.openedAt = this.now();
      const exponent = Math.max(0, this.failures - this.transientFailureThreshold);
      this.activeCooldownMs = Math.min(this.maxCooldownMs, this.transientCooldownMs * 2 ** exponent);
      return { opened: true, quotaRestricted: false, reason: classification.reason };
    }

    return { opened: false, quotaRestricted: false, reason: classification.reason };
  }

  getState(): CircuitSnapshot {
    const remainingCooldownMs =
      this.state === 'open' ? Math.max(0, this.activeCooldownMs - (this.now() - this.openedAt)) : 0;
    return {
      state: this.state,
      failures: this.failures,
      quotaFailures: this.quotaFailures,
      reason: this.lastReason,
      remainingCooldownMs,
      nextCooldownMs: this.activeCooldownMs,
      quotaResetAtMs: this.quotaResetAtMs,
    };
  }

  reset(): void {
    this.recordSuccess();
    this.quotaResetAtMs = parseConfiguredQuotaResetAtMs();
  }
}

export const supabaseDbCircuitBreaker = new DbCircuitBreaker();
export const rateLimitDbCircuitBreaker = new DbCircuitBreaker({
  quotaCooldownMs: 60_000,
  transientCooldownMs: 15_000,
  transientFailureThreshold: 2,
});

export interface BackoffOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  breaker?: DbCircuitBreaker;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes an upstream call with optional circuit-breaker protection and bounded
 * Full Jitter backoff. Never retries HTTP 402 quota errors or non-transient 4xx errors.
 */
export async function withBoundedBackoff<T>(
  fn: () => Promise<T>,
  options: BackoffOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 2_000);
  const breaker = options.breaker;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  if (breaker && !breaker.canExecute()) {
    const snap = breaker.getState();
    throw new CircuitBreakerOpenError(snap.reason ?? 'open', snap.remainingCooldownMs);
  }

  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const value = await fn();
      breaker?.recordSuccess();
      return value;
    } catch (err) {
      breaker?.recordFailure(err);
      const classification = classifySupabaseError(err);
      if (!classification.retryable || attempt >= maxAttempts) {
        throw err;
      }
      const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.floor(Math.max(0, Math.min(1, random())) * cap);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }
}
