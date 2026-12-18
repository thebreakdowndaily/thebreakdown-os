import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import {
  applyPublicApiCacheHeaders,
  PRIVATE_NO_STORE_HEADER,
  requestHasCredentials,
} from '@/lib/infrastructure/cache-policy';
import {
  CircuitBreakerOpenError,
  DbCircuitBreaker,
  classifySupabaseError,
  isQuotaRestrictedError,
  isTransientDbOrNetworkError,
  withBoundedBackoff,
} from '@/lib/resilience/db-circuit-breaker';
import {
  clearLastKnownGoodPublicCache,
  getLastKnownGoodCacheStats,
  invalidatePublicStoryCaches,
  invalidateTaxonomyCache,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { DistributedRateLimiter } from '@/features/rate-limiting/limiter';
import { MemoryRateLimitStore } from '@/features/rate-limiting/stores/memory-store';
import type { RateLimitResult, RateLimitStore } from '@/features/rate-limiting/types';
import { serverError } from '@/lib/api-v2';
import { ENTITY_SUMMARY_COLUMNS } from '@/services/repositories/supabase/entity';
import {
  STORY_SUMMARY_COLUMNS,
  STORY_TIMELINE_COLUMNS,
} from '@/services/repositories/supabase/story';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import { REMEDIATED_SEMICONDUCTOR_STORY } from '@/lib/editorial/drafts/remediated-stories';
import { validateRegistrationPassword } from '@/lib/security/password-policy';
import {
  publishDueStories,
  resetSchedulerCircuitBreaker,
} from '@/services/editorial/schedule-cf';

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: () => Promise<unknown>) => async () => fn(),
}));

describe('Free-Tier Supabase Resilience & Optimization', () => {
  beforeEach(() => {
    clearLastKnownGoodPublicCache();
    resetSchedulerCircuitBreaker();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('Error classification, DbCircuitBreaker, and Full Jitter backoff', () => {
    it('classifies HTTP 402 exceed_egress_quota as non-retryable quota restriction and opens immediately', async () => {
      let nowMs = 1_000;
      const breaker = new DbCircuitBreaker({
        quotaCooldownMs: 30_000,
        cooldownJitterRatio: 0,
        transientFailureThreshold: 3,
        now: () => nowMs,
      });

      const quotaErr = Object.assign(new Error('exceed_egress_quota'), {
        status: 402,
        code: 'exceed_egress_quota',
      });

      expect(isQuotaRestrictedError(quotaErr)).toBe(true);
      expect(isTransientDbOrNetworkError(quotaErr)).toBe(true);
      expect(classifySupabaseError(quotaErr).retryable).toBe(false);

      const fn = vi.fn().mockRejectedValue(quotaErr);
      const sleep = vi.fn();

      await expect(
        withBoundedBackoff(fn, { maxAttempts: 4, breaker, sleep }),
      ).rejects.toThrow('exceed_egress_quota');

      // HTTP 402 MUST NOT retry or sleep
      expect(fn).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(breaker.getState().state).toBe('open');
      expect(breaker.getState().remainingCooldownMs).toBe(30_000);

      // Immediate subsequent calls fail fast without touching Supabase
      await expect(
        withBoundedBackoff(fn, { maxAttempts: 3, breaker, sleep }),
      ).rejects.toThrow(CircuitBreakerOpenError);
      expect(fn).toHaveBeenCalledTimes(1);

      // After cooldown, half-open probe restores closed state on success
      nowMs += 31_000;
      const recovered = await withBoundedBackoff(async () => 'ok', { breaker, sleep });
      expect(recovered).toBe('ok');
      expect(breaker.getState().state).toBe('closed');
    });

    it('retries transient 5xx with bounded Full Jitter and opens after threshold', async () => {
      const transientErr = Object.assign(new Error('Service Unavailable'), { status: 503 });
      const fn = vi.fn().mockRejectedValue(transientErr);
      const delays: number[] = [];

      await expect(
        withBoundedBackoff(fn, {
          maxAttempts: 3,
          baseDelayMs: 100,
          maxDelayMs: 300,
          random: () => 0.5,
          sleep: async (ms) => {
            delays.push(ms);
          },
        }),
      ).rejects.toThrow('Service Unavailable');

      expect(fn).toHaveBeenCalledTimes(3);
      // Full Jitter at random=0.5: attempt1 cap=100 -> 50ms, attempt2 cap=200 -> 100ms
      expect(delays).toEqual([50, 100]);
    });

    it('never retries permanent SQL/auth/programming errors and does not trip breaker', async () => {
      const breaker = new DbCircuitBreaker();
      const authErr = Object.assign(new Error('Forbidden'), { status: 403 });
      const schemaErr = Object.assign(new Error('relation missing'), { code: '42P01' });

      const fnAuth = vi.fn().mockRejectedValue(authErr);
      const fnSchema = vi.fn().mockRejectedValue(schemaErr);

      await expect(withBoundedBackoff(fnAuth, { maxAttempts: 3, breaker })).rejects.toThrow('Forbidden');
      await expect(withBoundedBackoff(fnSchema, { maxAttempts: 3, breaker })).rejects.toThrow('relation missing');

      expect(fnAuth).toHaveBeenCalledTimes(1);
      expect(fnSchema).toHaveBeenCalledTimes(1);
      expect(breaker.getState().state).toBe('closed');
    });
  });

  describe('withPublicCache Last-Known-Good fallback & invalidation', () => {
    it('serves stale-while-error public data during HTTP 402 outage and clears on invalidation', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      let failQuota = false;

      const loader = vi.fn(async () => {
        if (failQuota) {
          throw Object.assign(new Error('exceed_egress_quota'), { status: 402 });
        }
        return { title: 'Verified Story Summary' };
      });

      const first = await withPublicCache(loader, ['public-test', 'story-1'], ['stories'], 3600);
      expect(first).toEqual({ title: 'Verified Story Summary' });
      expect(getLastKnownGoodCacheStats().entries).toBe(1);

      failQuota = true;
      const fallback = await withPublicCache(loader, ['public-test', 'story-1'], ['stories'], 3600);
      expect(fallback).toEqual({ title: 'Verified Story Summary' });

      // Permanent schema/auth error MUST NOT use stale cache
      const schemaLoader = vi.fn(async () => {
        throw Object.assign(new Error('permission denied'), { status: 401 });
      });
      await expect(
        withPublicCache(schemaLoader, ['public-test', 'story-1'], ['stories'], 3600),
      ).rejects.toThrow('permission denied');

      // Story cache invalidation evicts LKG so stale data cannot survive correction/deletion
      await invalidatePublicStoryCaches({ slug: 'story-1' });
      expect(getLastKnownGoodCacheStats().entries).toBe(0);
      await expect(
        withPublicCache(loader, ['public-test', 'story-1'], ['stories'], 3600),
      ).rejects.toThrow('exceed_egress_quota');
    });

    it('invalidates entities and timelines LKG entries via taxonomy invalidation', async () => {
      await withPublicCache(async () => [{ id: 'e1' }], ['supabase-entities-list'], ['entities'], 3600);
      await withPublicCache(async () => [{ id: 't1' }], ['supabase-timelines-list'], ['timelines'], 3600);
      expect(getLastKnownGoodCacheStats().entries).toBe(2);

      await invalidateTaxonomyCache('entities', 'org-1');
      expect(getLastKnownGoodCacheStats().entries).toBe(1);

      await invalidateTaxonomyCache('timelines', 'tl-1');
      expect(getLastKnownGoodCacheStats().entries).toBe(0);
    });
  });

  describe('DistributedRateLimiter 402 circuit breaker & security boundary', () => {
    it('stops calling Postgres rate-limit RPC on HTTP 402 and preserves fail-closed auth limits', async () => {
      const rpcMock = vi.fn(async (): Promise<RateLimitResult> => {
        const quotaErr = Object.assign(new Error('exceed_egress_quota'), {
          status: 402,
          code: 'exceed_egress_quota',
        });
        throw new Error('PostgresRateLimitStore error: exceed_egress_quota', { cause: quotaErr });
      });

      const postgresQuotaStore: RateLimitStore = {
        name: 'postgres',
        increment: rpcMock,
        reset: async () => {},
        isAvailable: async () => false,
      };
      const memoryFallback = new MemoryRateLimitStore();
      const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000 });
      const limiter = new DistributedRateLimiter(postgresQuotaStore, memoryFallback, breaker);

      // Call 1 trips breaker cleanly on 402 and serves public_api via fallback memory store
      const res1 = await limiter.checkLimit({ key: '1.2.3.4', tier: 'public_api', endpoint: '/api/stories' });
      expect(res1.allowed).toBe(true);
      expect(rpcMock).toHaveBeenCalledTimes(1);
      expect(breaker.getState().state).toBe('open');

      // Subsequent calls bypass Postgres RPC completely during cooldown
      const res2 = await limiter.checkLimit({ key: '1.2.3.4', tier: 'public_api', endpoint: '/api/stories' });
      expect(res2.allowed).toBe(true);
      expect(rpcMock).toHaveBeenCalledTimes(1);

      // If no fallback works on sensitive auth tier, STILL fails closed!
      const brokenStore: RateLimitStore = {
        name: 'postgres',
        increment: rpcMock,
        reset: async () => {},
        isAvailable: async () => false,
      };
      const isolatedLimiter = new DistributedRateLimiter(brokenStore, brokenStore, new DbCircuitBreaker());
      const authDenied = await isolatedLimiter.checkLimit({
        key: 'attacker',
        tier: 'auth',
        endpoint: '/api/v1/auth/login',
      });
      expect(authDenied.allowed).toBe(false);
    });

    it('Finding 5: denies EVERY sensitive fail-closed tier when Postgres hits HTTP 402 even when memory fallback is wired', async () => {
      const sensitiveTiers = [
        'auth',
        'ai',
        'intelligence',
        'export',
        'search',
        'mutation',
        'checkout',
        'standard_api',
      ] as const;

      const rpcMock = vi.fn(async (): Promise<RateLimitResult> => {
        const quotaErr = Object.assign(new Error('exceed_egress_quota'), {
          status: 402,
          code: 'exceed_egress_quota',
        });
        throw Object.assign(
          new Error('PostgresRateLimitStore error: exceed_egress_quota', { cause: quotaErr }),
          { status: 402, code: 'exceed_egress_quota' },
        );
      });

      const postgresQuotaStore: RateLimitStore = {
        name: 'postgres',
        increment: rpcMock,
        reset: async () => {},
        isAvailable: async () => false,
      };
      const memoryFallback = new MemoryRateLimitStore();
      const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });
      const limiter = new DistributedRateLimiter(postgresQuotaStore, memoryFallback, breaker);

      for (const tier of sensitiveTiers) {
        const res = await limiter.checkLimit({
          key: `client-${tier}`,
          tier,
          endpoint: `/api/${tier}`,
        });
        expect(res.allowed).toBe(false);
        expect(res.remaining).toBe(0);
        expect(res.retryAfterSeconds).toBeGreaterThan(0);
      }

      // First 402 opens the circuit breaker; all subsequent 7 tiers hit open breaker with 0 extra RPC calls
      expect(rpcMock).toHaveBeenCalledTimes(1);
      expect(breaker.getState().state).toBe('open');

      // Low-risk public_api explicitly preserves graceful degradation
      const publicRes = await limiter.checkLimit({
        key: 'reader-ip',
        tier: 'public_api',
        endpoint: '/api/stories',
      });
      expect(publicRes.allowed).toBe(true);
    });
  });

  describe('API v2 sanitized serverError & narrow column projections', () => {
    it('maps HTTP 402 to HTTP 503 with Retry-After and hides internal SQL details', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const quotaResp = serverError(
        Object.assign(new Error('relation secrets leaked in detail? no'), {
          status: 402,
          code: 'exceed_egress_quota',
        }),
      );
      expect(quotaResp.status).toBe(503);
      expect(quotaResp.headers.get('Retry-After')).toBe('60');
      expect(quotaResp.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
      expect(quotaResp.headers.get('Vary')).toBe('Cookie, Authorization, x-api-key');
      const quotaJson = await quotaResp.json();
      expect(quotaJson).toEqual({
        error: 'Database quota temporarily restricted',
        code: 'http_402_quota_restricted',
      });

      const bugResp = serverError(new Error('select * from internal_secret_table failed'));
      expect(bugResp.status).toBe(500);
      expect(bugResp.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
      expect(bugResp.headers.get('Vary')).toBe('Cookie, Authorization, x-api-key');
      const bugJson = await bugResp.json();
      expect(bugJson).toEqual({ error: 'Internal server error' });
      expect(bugJson.details).toBeUndefined();
    });

    it('ENTITY_SUMMARY_COLUMNS & STORY_TIMELINE_COLUMNS exclude heavy JSONB detail fields', async () => {
      for (const excluded of ['timeline', 'faq', 'statistics']) {
        expect(ENTITY_SUMMARY_COLUMNS).not.toContain(excluded);
      }
      expect(STORY_TIMELINE_COLUMNS).toContain('timeline');
      for (const excluded of ['blocks', 'claims', 'sources', 'faq', 'charts', 'gold_standard_audit']) {
        expect(STORY_TIMELINE_COLUMNS).not.toContain(excluded);
        expect(STORY_SUMMARY_COLUMNS).not.toContain(excluded);
      }

      const mem = new MemoryStoryService([
        {
          ...REMEDIATED_SEMICONDUCTOR_STORY,
          status: 'published',
          publicationStatus: 'published',
          publishedAt: '2026-10-01T00:00:00.000Z',
          isTestArtifact: false,
        },
      ]);
      const timelines = await mem.getPublicStoryTimelines({ page: 1, pageSize: 10 });
      expect(timelines.data).toHaveLength(1);
      expect(Array.isArray(timelines.data[0].timeline)).toBe(true);
      expect('blocks' in timelines.data[0]).toBe(false);
    });
  });

  describe('Progressive 402 cooldown, single-probe recovery & billing cycle reset', () => {
    it('escalates 402 cooldown progressively, enforces single-probe half-open, and resets at cycle boundary', () => {
      let nowMs = 1_000_000;
      const breaker = new DbCircuitBreaker({
        quotaCooldownMs: 60_000,
        maxQuotaCooldownMs: 240_000,
        cooldownJitterRatio: 0,
        now: () => nowMs,
      });

      const err402 = Object.assign(new Error('exceed_egress_quota'), {
        status: 402,
        code: 'exceed_egress_quota',
      });

      // 1st 402 -> 60s cooldown
      breaker.recordFailure(err402);
      expect(breaker.getState().quotaFailures).toBe(1);
      expect(breaker.getState().nextCooldownMs).toBe(60_000);
      expect(breaker.canExecute()).toBe(false);

      // Half-open strictly permits ONLY 1 concurrent probe per runtime instance
      nowMs += 60_000;
      expect(breaker.canExecute()).toBe(true);
      expect(breaker.getState().state).toBe('half_open');
      expect(breaker.canExecute()).toBe(false);

      // Probe fails with 402 -> doubles cooldown to 120s
      breaker.recordFailure(err402);
      expect(breaker.getState().quotaFailures).toBe(2);
      expect(breaker.getState().nextCooldownMs).toBe(120_000);

      // 3rd 402 after 120s -> doubles & caps at 240s (maxQuotaCooldownMs)
      nowMs += 120_000;
      expect(breaker.canExecute()).toBe(true);
      breaker.recordFailure(err402);
      expect(breaker.getState().quotaFailures).toBe(3);
      expect(breaker.getState().nextCooldownMs).toBe(240_000);

      // Crossing verified billing-cycle reset allows an immediate single probe even before 240s
      breaker.setQuotaResetAt(nowMs + 10_000);
      expect(breaker.canExecute()).toBe(false);
      nowMs += 10_000;
      expect(breaker.canExecute()).toBe(true);
      breaker.recordSuccess();
      expect(breaker.getState().state).toBe('closed');
      expect(breaker.getState().failures).toBe(0);
      expect(breaker.getState().quotaFailures).toBe(0);
    });

    it('ignores stale failures during half-open recovery and after the circuit closes', () => {
      let nowMs = 10_000_000;
      const breaker = new DbCircuitBreaker({
        quotaCooldownMs: 10_000,
        maxQuotaCooldownMs: 60_000,
        cooldownJitterRatio: 0,
        now: () => nowMs,
        random: () => 0,
      });
      const staleRequest = breaker.beginAttempt();
      expect(staleRequest).toEqual({ allowed: true, epoch: 0 });

      const quotaError = Object.assign(new Error('exceed_egress_quota'), { status: 402 });
      breaker.recordFailure(quotaError, staleRequest.epoch);
      expect(breaker.getState().state).toBe('open');
      expect(breaker.getState().epoch).toBe(1);

      // Enter a newer half-open epoch after the cooldown expires.
      nowMs += breaker.getState().nextCooldownMs;
      const recoveryProbe = breaker.beginAttempt();
      expect(recoveryProbe).toEqual({ allowed: true, epoch: 2 });
      expect(breaker.getState().state).toBe('half_open');

      // A failure from epoch 0 must not clear the newer probe's in-flight fence.
      const halfOpenSnapshot = breaker.getState();
      const staleTransientError = Object.assign(new Error('upstream unavailable'), { status: 503 });
      breaker.recordFailure(staleTransientError, staleRequest.epoch);
      expect(breaker.getState()).toEqual(halfOpenSnapshot);
      expect(breaker.canExecute()).toBe(false);

      // A late success from epoch 0 must not release the current recovery probe either.
      breaker.recordSuccess(staleRequest.epoch);
      expect(breaker.getState()).toEqual(halfOpenSnapshot);
      expect(breaker.canExecute()).toBe(false);

      // Successful recovery closes the circuit and advances the epoch again.
      breaker.recordSuccess(recoveryProbe.epoch);
      expect(breaker.getState().state).toBe('closed');
      expect(breaker.getState().epoch).toBe(3);

      // A late 402 from the old epoch must not re-open the already recovered circuit.
      const closedSnapshot = breaker.getState();
      breaker.recordFailure(quotaError, staleRequest.epoch);
      expect(breaker.getState()).toEqual(closedSnapshot);
    });

    it('prevents concurrent stale requests from overwriting a newer open 402 epoch and rejects malformed reset timestamps', async () => {
      let nowMs = 5_000_000;
      const breaker = new DbCircuitBreaker({
        quotaCooldownMs: 10_000,
        maxQuotaCooldownMs: 60_000,
        cooldownJitterRatio: 0.15,
        now: () => nowMs,
        random: () => 0,
      });

      // Malformed / past reset dates fail safely without arming early reset
      breaker.setQuotaResetAt('not-a-valid-iso-date');
      expect(breaker.getState().quotaResetAtMs).toBeNull();
      breaker.setQuotaResetAt(nowMs - 1_000);
      expect(breaker.getState().quotaResetAtMs).toBeNull();
      breaker.setQuotaResetAt(-500);
      expect(breaker.getState().quotaResetAtMs).toBeNull();

      // Concurrent Request A enters during closed epoch 0
      const reqA = breaker.beginAttempt();
      expect(reqA).toEqual({ allowed: true, epoch: 0 });

      // Concurrent Request B trips 402 opening the breaker at epoch 1 with non-negative bounded jitter
      const err402 = Object.assign(new Error('exceed_egress_quota'), { status: 402 });
      breaker.recordFailure(err402, reqA.epoch);
      expect(breaker.getState().state).toBe('open');
      expect(breaker.getState().epoch).toBe(1);
      expect(breaker.getState().remainingCooldownMs).toBeGreaterThanOrEqual(8_500);
      expect(breaker.getState().remainingCooldownMs).toBeLessThanOrEqual(11_500);

      // Stale Request A later succeeds and calls recordSuccess(0) -> MUST NOT close open epoch 1
      breaker.recordSuccess(reqA.epoch);
      expect(breaker.getState().state).toBe('open');
      expect(breaker.getState().epoch).toBe(1);

      // Bare HTTP 500 app error does not trigger transient classification or retry
      expect(classifySupabaseError({ status: 500, message: 'Internal Server Error' })).toEqual({
        transient: false,
        quotaRestricted: false,
        rateLimited: false,
        retryable: false,
        reason: 'http_500_internal_error',
      });
    });
  });

  describe('Shared CDN cache isolation & credential safety', () => {
    it('sets public CDN headers ONLY for anonymous public GETs and forces private, no-store on credentials', () => {
      const anonReq = new NextRequest('https://thebreakdown.in/api/stories');
      expect(requestHasCredentials(anonReq)).toBe(false);
      const anonRes = applyPublicApiCacheHeaders(anonReq, NextResponse.json({ ok: true }));
      expect(anonRes.headers.get('Cache-Control')).toBe('public, s-maxage=3600, stale-while-revalidate=86400');
      expect(anonRes.headers.get('Vary')).toBe('Accept-Encoding');

      const authReq = new NextRequest('https://thebreakdown.in/api/stories', {
        headers: { authorization: 'Bearer jwt-token' },
      });
      const apiKeyReq = new NextRequest('https://thebreakdown.in/api/v2/stories', {
        headers: { 'x-api-key': 'tb_live_123' },
      });
      const cookieReq = new NextRequest('https://thebreakdown.in/api/v1/stories', {
        headers: { cookie: 'sb-msky-auth-token=secret' },
      });
      const arbitraryCookieReq = new NextRequest('https://thebreakdown.in/api/stories', {
        headers: { cookie: 'custom_session_id=abc123; prefs=compact' },
      });
      const blankNamedCookieReq = new NextRequest('https://thebreakdown.in/api/v2/topics', {
        headers: { cookie: '__Secure-sid=opaque-value' },
      });

      for (const req of [authReq, apiKeyReq, cookieReq, arbitraryCookieReq, blankNamedCookieReq]) {
        expect(requestHasCredentials(req)).toBe(true);
        const res = applyPublicApiCacheHeaders(req, NextResponse.json({ ok: true }));
        expect(res.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
        expect(res.headers.get('Vary')).toBe('Cookie, Authorization, x-api-key');
      }

      // Search or explicit allowPublic: false also refuses public CDN caching
      const searchRes = applyPublicApiCacheHeaders(anonReq, NextResponse.json({ ok: true }), {
        allowPublic: false,
      });
      expect(searchRes.headers.get('Cache-Control')).toBe(PRIVATE_NO_STORE_HEADER);
    });
  });

  describe('Free-tier registration password policy & Cloudflare scheduler 402 breaker', () => {
    it('rejects weak/common default passwords without falsely claiming HIBP coverage', () => {
      expect(validateRegistrationPassword('short').valid).toBe(false);
      const commonResult = validateRegistrationPassword('password123');
      expect(commonResult.valid).toBe(false);
      expect(commonResult.reason).not.toContain('breach list');
      expect(validateRegistrationPassword('aaaaaaaaaaaa').valid).toBe(false);
      expect(validateRegistrationPassword('reporter-pass-1', 'reporter@thebreakdown.in').valid).toBe(false);
      expect(validateRegistrationPassword('Civic#Evidence-2026!').valid).toBe(true);
    });

    it('Cloudflare scheduler halts immediately on HTTP 402 without retrying and retries bounded 503', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const fetch402 = vi.fn().mockResolvedValue(new Response('exceed_egress_quota', { status: 402 }));
      vi.stubGlobal('fetch', fetch402);

      const quotaRes = await publishDueStories(
        { APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'cron-secret' },
        new Date('2026-12-17T00:00:00Z'),
        { sleep: async () => {} },
      );

      expect(fetch402).toHaveBeenCalledTimes(1);
      expect(quotaRes[0].failedChecks).toEqual(['canonical_quota_restricted']);

      // Subsequent dispatch during cooldown skips fetch altogether
      const skippedRes = await publishDueStories(
        { APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'cron-secret' },
        new Date('2026-12-17T00:01:00Z'),
        { sleep: async () => {} },
      );
      expect(fetch402).toHaveBeenCalledTimes(1);
      expect(skippedRes[0].failedChecks).toEqual(['canonical_quota_restricted']);

      // Reset breaker and verify transient 503 recovers on 2nd attempt while staying DRY_RUN=true preflight
      resetSchedulerCircuitBreaker();
      const fetchFlaky = vi
        .fn()
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true, mode: 'preflight', dryRun: true, results: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      vi.stubGlobal('fetch', fetchFlaky);

      const recovered = await publishDueStories(
        { APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'cron-secret' },
        new Date('2026-12-17T00:02:00Z'),
        { sleep: async () => {}, random: () => 0 },
      );
      expect(fetchFlaky).toHaveBeenCalledTimes(2);
      expect(recovered).toEqual([]);
    });
  });

  it('keeps public health check free of NextRequest crashes', async () => {
    const req = new NextRequest('https://thebreakdown.in/api/health?type=liveness');
    expect(req.nextUrl.pathname).toBe('/api/health');
  });
});
