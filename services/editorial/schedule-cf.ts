import { DbCircuitBreaker } from '@/lib/resilience/db-circuit-breaker';

/**
 * Editorial Schedule - Cloudflare Worker variant.
 *
 * The Worker dispatches only to the canonical Next.js publication API.
 * It never writes stories directly or falls back to privileged database RPCs.
 * Free-tier resilience: trips immediately on HTTP 402 without retrying, and
 * bounds transient 5xx/network retries with Full Jitter.
 */

export interface CfEnv {
  APP_URL?: string;
  CRON_SECRET?: string;
  /** Only the exact string "false" enables live publication; missing/invalid values stay in preflight. */
  DRY_RUN?: string;
}

export interface PublishDispatchOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  breaker?: DbCircuitBreaker;
}

const schedulerQuotaCircuitBreaker = new DbCircuitBreaker({
  quotaCooldownMs: 60_000,
  transientCooldownMs: 15_000,
  transientFailureThreshold: 3,
});

export function resetSchedulerCircuitBreaker(): void {
  schedulerQuotaCircuitBreaker.reset();
}

/** Compact contract returned by GET /api/editorial/publish-due. */
export interface PublishDispatchSummary {
  storyId: string;
  passed: boolean;
  checksCount: number;
  failedChecks: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPublishDispatchSummary(value: unknown): value is PublishDispatchSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.storyId === 'string' &&
    typeof value.passed === 'boolean' &&
    typeof value.checksCount === 'number' &&
    Number.isInteger(value.checksCount) &&
    value.checksCount >= 0 &&
    Array.isArray(value.failedChecks) &&
    value.failedChecks.every((check) => typeof check === 'string')
  );
}

/** Accept an HTTPS origin only; never forward CRON_SECRET to an arbitrary URL or path. */
function canonicalPublishEndpoint(appUrl: string, dryRun: boolean): string | null {
  let parsed: URL;
  try {
    parsed = new URL(appUrl);
  } catch {
    return null;
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'thebreakdown.in' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    return null;
  }

  const path = dryRun
    ? '/api/editorial/publish-due/preflight'
    : '/api/editorial/publish-due';
  return new URL(path, parsed.origin).toString();
}

function failedDispatch(check: string, reason: string): PublishDispatchSummary[] {
  console.error('[Cloudflare Scheduler] Audit Failure: ' + check + ': ' + reason);
  return [{
    storyId: 'unknown',
    passed: false,
    checksCount: 1,
    failedChecks: [check],
  }];
}

/**
 * Dispatch due stories through the canonical publication API.
 * Missing configuration, bad response contracts, network errors and timeouts fail closed.
 */
export async function publishDueStories(
  env: CfEnv,
  _now: Date = new Date(),
  options: PublishDispatchOptions = {},
): Promise<PublishDispatchSummary[]> {
  // Safe by default: only explicit DRY_RUN="false" enables live publication.
  const dryRun = env.DRY_RUN !== 'false';
  const cronSecret = env.CRON_SECRET || '';
  if (!cronSecret.trim()) {
    return failedDispatch(
      'canonical_cron_secret',
      'CRON_SECRET missing: canonical dispatch cannot be authenticated; publication halted',
    );
  }

  const endpoint = canonicalPublishEndpoint(env.APP_URL || '', dryRun);
  if (!endpoint) {
    return failedDispatch(
      'canonical_app_url',
      'APP_URL must be an HTTPS origin with no credentials, path, query, or fragment; publication halted',
    );
  }

  const breaker = options.breaker ?? schedulerQuotaCircuitBreaker;
  let attemptState = breaker.beginAttempt();
  if (!attemptState.allowed) {
    const snap = breaker.getState();
    return failedDispatch(
      snap.reason === 'http_402_quota_restricted' ? 'canonical_quota_restricted' : 'canonical_dispatch_circuit_open',
      `Canonical dispatch skipped while cooldown active (${snap.reason ?? 'open'}; ${snap.remainingCooldownMs}ms remaining)`,
    );
  }

  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 100);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 250);
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + cronSecret },
        signal: AbortSignal.timeout(10000),
        redirect: 'error',
      });

      if (response.status === 402) {
        breaker.recordFailure({ status: 402, code: 'exceed_egress_quota', message: 'HTTP 402' }, attemptState.epoch);
        return failedDispatch(
          'canonical_quota_restricted',
          'Canonical cron dispatch returned HTTP 402 (quota restricted); halted without retry',
        );
      }

      if (!response.ok) {
        const retryableStatus =
          response.status === 429 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504 ||
          (response.status >= 520 && response.status <= 524);
        breaker.recordFailure({ status: response.status, message: `HTTP ${response.status}` }, attemptState.epoch);
        if (retryableStatus && attempt < maxAttempts) {
          const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
          const delayMs = Math.floor(Math.max(0, Math.min(1, random())) * cap);
          if (delayMs > 0) await sleep(delayMs);
          attemptState = breaker.beginAttempt();
          if (!attemptState.allowed) {
            const snap = breaker.getState();
            return failedDispatch(
              snap.reason === 'http_402_quota_restricted' ? 'canonical_quota_restricted' : 'canonical_dispatch_circuit_open',
              `Canonical dispatch halted during backoff (${snap.reason ?? 'open'})`,
            );
          }
          continue;
        }
        return failedDispatch(
          'canonical_dispatch_response',
          'Canonical cron dispatch returned HTTP ' + response.status,
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        return failedDispatch(
          'canonical_dispatch_invalid_json',
          'Canonical cron dispatch returned a non-JSON response',
        );
      }

      if (
        !isRecord(body) ||
        body.ok !== true ||
        body.mode !== (dryRun ? 'preflight' : 'live') ||
        body.dryRun !== dryRun ||
        !Array.isArray(body.results) ||
        !body.results.every(isPublishDispatchSummary)
      ) {
        return failedDispatch(
          'canonical_dispatch_response_shape',
          'Canonical endpoint returned an unexpected mode or summary contract; dispatch rejected',
        );
      }

      if (dryRun && body.results.length !== 0) {
        return failedDispatch(
          'canonical_preflight_response_shape',
          'Read-only preflight must return zero story results',
        );
      }

      breaker.recordSuccess(attemptState.epoch);
      return body.results;
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      breaker.recordFailure(err, attemptState.epoch);
      if (!isTimeout && attempt < maxAttempts) {
        const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        const delayMs = Math.floor(Math.max(0, Math.min(1, random())) * cap);
        if (delayMs > 0) await sleep(delayMs);
        attemptState = breaker.beginAttempt();
        if (!attemptState.allowed) {
          const snap = breaker.getState();
          return failedDispatch(
            snap.reason === 'http_402_quota_restricted' ? 'canonical_quota_restricted' : 'canonical_dispatch_circuit_open',
            `Canonical dispatch halted during backoff (${snap.reason ?? 'open'})`,
          );
        }
        continue;
      }
      const reason = isTimeout
        ? 'Canonical cron dispatch timed out (10s)'
        : 'Canonical cron dispatch failed: ' + err.message;
      return failedDispatch('canonical_dispatch_reachability', reason);
    }
  }

  return failedDispatch('canonical_dispatch_reachability', 'Canonical cron dispatch exhausted retry budget');
}
