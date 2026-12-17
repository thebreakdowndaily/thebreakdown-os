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
const TRANSIENT_GATEWAY_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524]);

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

  // 7. Upstream gateway/service-unavailable 5xx failures (502, 503, 504, Cloudflare 520-524).
  // Deliberately excludes bare HTTP 500, which commonly indicates an application/SQL/trigger bug
  // unless paired with an explicit PG connection SQLSTATE or network failure checked below.
  const transientGatewayStatus = statuses.find((s) => TRANSIENT_GATEWAY_STATUSES.has(s));
  if (transientGatewayStatus !== undefined) {
    return {
      transient: true,
      quotaRestricted: false,
      rateLimited: false,
      retryable: true,
      reason: `http_${transientGatewayStatus}_upstream_error`,
    };
  }
  if (
    statuses.length === 0 &&
    codes.length === 0 &&
    messages.some(
      (m) =>
        /^(?:50[234]|52[0-4])\b.*(?:bad gateway|service unavailable|gateway time-?out)?$/i.test(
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

  // Fail closed on bare HTTP 500 internal server errors when no transient infra/PG signal exists
  if (statuses.includes(500)) {
    return {
      transient: false,
      quotaRestricted: false,
      rateLimited: false,
      retryable: false,
      reason: 'http_500_internal_error',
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
  epoch: number;
  failures: number;
  quotaFailures: number;
  reason: string | null;
  remainingCooldownMs: number;
  nextCooldownMs: number;
  quotaResetAtMs: number | null;
}

const STRICT_ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseResetTimestamp(input: Date | number | string | null | undefined, nowMs: number): number | null {
  if (input === null || input === undefined) return null;
  let ms: number;
  if (typeof input === 'number') {
    ms = input;
  } else if (input instanceof Date) {
    ms = input.getTime();
  } else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!STRICT_ISO_DATETIME_RE.test(trimmed)) return null;
    ms = Date.parse(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(ms) || ms <= 0 || ms <= nowMs) {
    return null;
  }
  return ms;
}

function parseConfiguredQuotaResetAtMs(nowMs: number = Date.now()): number | null {
  return parseResetTimestamp(process.env.SUPABASE_QUOTA_RESET_AT, nowMs);
}

/**
 * In-process circuit breaker protecting Supabase Free-tier quotas against
 * retry amplification during HTTP 402 `exceed_egress_quota` or 5xx outages.
 *
 * Scope: Coordinates requests per Node/Edge runtime instance ONLY (process/isolate-local).
 * Zero shared state across serverless isolates; zero paid Redis/KV required.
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
  private epoch = 0;
  private failures = 0;
  private quotaFailures = 0;
  private openedAt = 0;
  private activeCooldownMs = 0;
  private quotaResetAtMs: number | null;
  private lastReason: string | null = null;
  private halfOpenProbeInFlight = false;

  constructor(options: DbCircuitBreakerOptions = {}) {
    this.quotaCooldownMs = Math.max(1, options.quotaCooldownMs ?? 60_000);
    this.maxQuotaCooldownMs = Math.max(this.quotaCooldownMs, options.maxQuotaCooldownMs ?? 3_600_000);
    this.transientCooldownMs = Math.max(1, options.transientCooldownMs ?? 15_000);
    this.maxCooldownMs = Math.max(this.transientCooldownMs, options.maxCooldownMs ?? 120_000);
    this.transientFailureThreshold = Math.max(1, options.transientFailureThreshold ?? 3);
    this.cooldownJitterRatio = Math.max(0, Math.min(0.5, options.cooldownJitterRatio ?? 0.15));
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.quotaResetAtMs =
      options.quotaResetAtMs !== undefined
        ? parseResetTimestamp(options.quotaResetAtMs, this.now())
        : parseConfiguredQuotaResetAtMs(this.now());
  }

  setQuotaResetAt(resetAt: Date | number | string | null): void {
    this.quotaResetAtMs = parseResetTimestamp(resetAt, this.now());
  }

  getEpoch(): number {
    return this.epoch;
  }

  beginAttempt(): { allowed: boolean; epoch: number } {
    const allowed = this.canExecute();
    return { allowed, epoch: this.epoch };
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
        this.epoch += 1;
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

  recordSuccess(expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && expectedEpoch !== this.epoch) {
      return;
    }
    if (this.state !== 'closed' || this.failures > 0 || this.quotaFailures > 0 || this.halfOpenProbeInFlight) {
      this.epoch += 1;
    }
    this.state = 'closed';
    this.failures = 0;
    this.quotaFailures = 0;
    this.openedAt = 0;
    this.activeCooldownMs = 0;
    this.lastReason = null;
    this.halfOpenProbeInFlight = false;
  }

  recordFailure(err: unknown, expectedEpoch?: number): { opened: boolean; quotaRestricted: boolean; reason: string } {
    // Any request started in an older epoch is stale, regardless of the
    // current state (open, half_open, or closed). It must not release a newer
    // half-open probe, re-open a recovered circuit, or alter current counters.
    if (expectedEpoch !== undefined && expectedEpoch !== this.epoch) {
      const classification = classifySupabaseError(err);
      return { opened: false, quotaRestricted: classification.quotaRestricted, reason: classification.reason };
    }
    this.halfOpenProbeInFlight = false;
    const classification = classifySupabaseError(err);

    // Do not trip the DB availability breaker for caller bugs or auth denials (400/401/403).
    if (!classification.transient) {
      if (this.state === 'half_open') {
        this.epoch += 1;
        this.state = 'closed';
      }
      return { opened: false, quotaRestricted: false, reason: classification.reason };
    }

    this.failures += 1;
    this.lastReason = classification.reason;

    if (classification.quotaRestricted) {
      this.quotaFailures += 1;
      this.epoch += 1;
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
      this.activeCooldownMs = Math.max(0, Math.min(this.maxQuotaCooldownMs, Math.round(rawCooldown * jitterFactor)));
      return { opened: true, quotaRestricted: true, reason: classification.reason };
    }

    if (this.state === 'half_open' || this.failures >= this.transientFailureThreshold) {
      this.epoch += 1;
      this.state = 'open';
      this.openedAt = this.now();
      const exponent = Math.max(0, this.failures - this.transientFailureThreshold);
      this.activeCooldownMs = Math.max(0, Math.min(this.maxCooldownMs, this.transientCooldownMs * 2 ** exponent));
      return { opened: true, quotaRestricted: false, reason: classification.reason };
    }

    return { opened: false, quotaRestricted: false, reason: classification.reason };
  }

  getState(): CircuitSnapshot {
    const remainingCooldownMs =
      this.state === 'open' ? Math.max(0, this.activeCooldownMs - (this.now() - this.openedAt)) : 0;
    return {
      state: this.state,
      epoch: this.epoch,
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
    this.quotaResetAtMs = parseConfiguredQuotaResetAtMs(this.now());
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
  signal?: AbortSignal;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    if (reason.name !== 'AbortError') {
      reason.name = 'AbortError';
    }
    return reason;
  }
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Executes a single database/network call guarded by a `DbCircuitBreaker`.
 * Immediately fails with `CircuitBreakerOpenError` (zero network traffic) while
 * open, and trips immediately without retries when Supabase returns HTTP 402.
 */
export async function withSupabaseBreaker<T>(
  fn: () => Promise<T>,
  options: { breaker?: DbCircuitBreaker; signal?: AbortSignal } = {},
): Promise<T> {
  if (options.signal?.aborted) {
    throw createAbortError(options.signal);
  }
  const breaker = options.breaker ?? supabaseDbCircuitBreaker;
  const attempt = breaker.beginAttempt();
  if (!attempt.allowed) {
    const snap = breaker.getState();
    throw new CircuitBreakerOpenError(snap.reason ?? 'open', snap.remainingCooldownMs);
  }
  try {
    const value = await fn();
    breaker.recordSuccess(attempt.epoch);
    return value;
  } catch (err) {
    if (options.signal?.aborted && err instanceof Error && err.name === 'AbortError') {
      throw err;
    }
    breaker.recordFailure(err, attempt.epoch);
    throw err;
  }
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
  const signal = options.signal;

  if (signal?.aborted) {
    throw createAbortError(signal);
  }

  let attemptEpoch: number | undefined;
  if (breaker) {
    const attempt = breaker.beginAttempt();
    if (!attempt.allowed) {
      const snap = breaker.getState();
      throw new CircuitBreakerOpenError(snap.reason ?? 'open', snap.remainingCooldownMs);
    }
    attemptEpoch = attempt.epoch;
  }

  let attempt = 0;
  while (true) {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    attempt += 1;
    try {
      const value = await fn();
      breaker?.recordSuccess(attemptEpoch);
      return value;
    } catch (err) {
      if (signal?.aborted && err instanceof Error && err.name === 'AbortError') {
        throw err;
      }
      breaker?.recordFailure(err, attemptEpoch);
      const classification = classifySupabaseError(err);
      if (!classification.retryable || attempt >= maxAttempts) {
        throw err;
      }
      const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.floor(Math.max(0, Math.min(1, random())) * cap);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (breaker) {
        const nextAttempt = breaker.beginAttempt();
        if (!nextAttempt.allowed) {
          const snap = breaker.getState();
          throw new CircuitBreakerOpenError(snap.reason ?? 'open', snap.remainingCooldownMs);
        }
        attemptEpoch = nextAttempt.epoch;
      }
    }
  }
}
