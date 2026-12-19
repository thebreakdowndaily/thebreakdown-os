import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  CircuitBreakerOpenError,
  DbCircuitBreaker,
  supabaseDbCircuitBreaker,
} from '@/lib/resilience/db-circuit-breaker';
import {
  DEFAULT_STALE_CLAIM_AGE_MINUTES,
  EDITORIAL_SCHEDULE_COLUMNS,
  recoverStaleScheduleClaims,
  validateAndPublishDueStories,
} from '@/services/editorial/schedule';
import { publishDueStories, resetSchedulerCircuitBreaker } from '@/services/editorial/schedule-cf';
import { GET as publishDueRoute } from '@/app/api/editorial/publish-due/route';
import {
  ConcurrentStoryModificationError,
  STORY_DETAIL_COLUMNS,
  STORY_SUMMARY_COLUMNS,
  SupabaseStoryRepository,
} from '@/services/repositories/supabase/story';
import { issuePublicationToken } from '@/lib/editorial/publication-token';
import { TOPIC_COLUMNS, SupabaseTopicRepository } from '@/services/repositories/supabase/topic';
import { FIX_COLUMNS, SupabaseFixRepository } from '@/services/repositories/supabase/fix';
import { ENTITY_DETAIL_COLUMNS } from '@/services/repositories/supabase/entity';
import { TIMELINE_COLUMNS } from '@/services/repositories/supabase/timeline';
import { DATASET_COLUMNS } from '@/services/repositories/supabase/dataset';
import { setServiceClient } from '@/supabase/client';
import {
  buildPassingChecklistResponses,
  type ReviewerProfileType,
} from '@/lib/editorial/gsr-governance';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import type { ReviewPhaseId } from '@/lib/editorial/gold-standard-review';
import { GsrLedgerService, InMemoryGsrLedgerRepository } from '@/services/editorial/gsr-ledger.service';
import type { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import type { Story } from '@/types/canonical';

const mockDbHolder = vi.hoisted(() => ({
  publicDb: null as any,
}));

vi.mock('@/lib/api-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-v2')>();
  return {
    ...actual,
    db: () => mockDbHolder.publicDb || actual.db(),
  };
});

vi.mock('@/supabase/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/supabase/client')>();
  return {
    ...actual,
    getSupabaseClient: () => mockDbHolder.publicDb || actual.getSupabaseClient(),
  };
});

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: () => Promise<unknown>) => fn,
}));

const ORIGINAL_CRON_SECRET = process.env.CRON_SECRET;

function make402Error() {
  return Object.assign(new Error('exceed_egress_quota'), {
    status: 402,
    code: 'exceed_egress_quota',
  });
}

function make503Error() {
  return Object.assign(new Error('Service Unavailable'), {
    status: 503,
  });
}

describe('Scheduled Publishing Polling, HTTP 402 & Recovery Resilience', () => {
  beforeEach(() => {
    supabaseDbCircuitBreaker.reset();
    resetSchedulerCircuitBreaker();
    setServiceClient(null);
    mockDbHolder.publicDb = null;
  });

  afterEach(() => {
    supabaseDbCircuitBreaker.reset();
    resetSchedulerCircuitBreaker();
    setServiceClient(null);
    mockDbHolder.publicDb = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (ORIGINAL_CRON_SECRET === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = ORIGINAL_CRON_SECRET;
    }
  });

  it('uses explicit column projections without select(*) or non-existent publish_at', () => {
    const columnSets = [
      STORY_SUMMARY_COLUMNS,
      STORY_DETAIL_COLUMNS,
      EDITORIAL_SCHEDULE_COLUMNS,
      TOPIC_COLUMNS,
      FIX_COLUMNS,
      ENTITY_DETAIL_COLUMNS,
      TIMELINE_COLUMNS,
      DATASET_COLUMNS,
    ];
    for (const cols of columnSets) {
      expect(cols).not.toContain('*');
      expect(cols).not.toContain('publish_at');
      expect(cols.length).toBeGreaterThan(20);
    }
    expect(STORY_DETAIL_COLUMNS).toContain('scheduled_at');
    expect(EDITORIAL_SCHEDULE_COLUMNS).toContain('slot_date');
  });

  it('halts immediately on HTTP 402 with zero retries and blocks repeat Supabase hits while breaker is open', async () => {
    let queryCount = 0;
    const selectColumns: string[] = [];
    const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });
    const sleep = vi.fn(async () => {});

    const mockClient = {
      from: (table: string) => {
        const chain: any = {
          update: () => ({
            eq: () => ({
              lte: () => ({
                select: async () => ({ data: [], error: null }),
              }),
            }),
          }),
          select: (cols: string) => {
            selectColumns.push(`${table}:${cols}`);
            return chain;
          },
          in: () => chain,
          lte: () => chain,
          order: () => {
            queryCount += 1;
            if (queryCount === 1) {
              // First .order() chains to second .order()
              return {
                order: async () => ({ data: null, error: make402Error() }),
              };
            }
            return {
              order: async () => ({ data: null, error: make402Error() }),
            };
          },
        };
        return chain;
      },
    };
    setServiceClient(mockClient as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'), {
        breaker,
        maxAttempts: 3,
        sleep,
      }),
    ).rejects.toMatchObject({ status: 402 });

    expect(queryCount).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(selectColumns[0]).toBe(`editorial_schedule:${EDITORIAL_SCHEDULE_COLUMNS}`);

    // Second invocation during open cooldown makes 0 DB calls
    await expect(
      validateAndPublishDueStories(new Date('2026-12-17T10:00:05Z'), {
        breaker,
        maxAttempts: 3,
        sleep,
      }),
    ).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    expect(queryCount).toBe(1);
  });

  it('aborts the remaining batch immediately if HTTP 402 occurs mid-entry without attempting reset writes', async () => {
    const ops: string[] = [];
    const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });
    const dueEntries = [
      { id: 'sched-1', story_id: 'story-1', status: 'ready', slot_date: '2026-12-17', slot_position: 1, priority: 10, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
      { id: 'sched-2', story_id: 'story-2', status: 'ready', slot_date: '2026-12-17', slot_position: 2, priority: 9, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
    ];

    const mockClient = {
      from: (table: string) => {
        let isUpdate = false;
        let isRecovery = false;
        const chain: any = {
          select: () => chain,
          in: () => chain,
          lte: (col: string) => {
            if (isUpdate && col === 'updated_at') isRecovery = true;
            return chain;
          },
          eq: () => chain,
          order: () => ({
            order: async () => {
              ops.push(`${table}:fetch_due`);
              return { data: dueEntries, error: null };
            },
          }),
          update: () => {
            isUpdate = true;
            return chain;
          },
          then: (resolve: (val: unknown) => void) => {
            if (isRecovery) {
              return resolve({ data: [], error: null });
            }
            ops.push(`${table}:update`);
            return resolve({ data: null, error: make402Error() });
          },
          single: async () => {
            ops.push(`${table}:update`);
            if (isUpdate) {
              return { data: null, error: make402Error() };
            }
            return { data: null, error: make402Error() };
          },
        };
        return chain;
      },
    };
    setServiceClient(mockClient as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'), {
        breaker,
        maxAttempts: 3,
      }),
    ).rejects.toMatchObject({ status: 402 });

    // Only 1 initial fetch + 1 claim update attempt for sched-1; no reset write and sched-2 never touched
    expect(ops).toEqual(['editorial_schedule:fetch_due', 'editorial_schedule:update']);
  });

  it('returns HTTP 402 with Retry-After from /api/editorial/publish-due and prevents schedule-cf retries', async () => {
    process.env.CRON_SECRET = 'cron-test-secret';
    vi.spyOn(console, 'error').mockImplementation(() => {});

    setServiceClient({
      from: () => ({
        update: () => ({
          eq: () => ({
            lte: () => ({
              select: async () => ({ data: [], error: null }),
            }),
          }),
        }),
        select: () => ({
          in: () => ({
            lte: () => ({
              order: () => ({
                order: async () => ({ data: null, error: make402Error() }),
              }),
            }),
          }),
        }),
      }),
    } as any);

    const routeResponse = await publishDueRoute(
      new NextRequest('https://thebreakdown.in/api/editorial/publish-due', {
        headers: { authorization: 'Bearer cron-test-secret' },
      }),
    );

    expect(routeResponse.status).toBe(402);
    expect(routeResponse.headers.get('Retry-After')).toBe('60');

    // Feed that exact 402 response through schedule-cf dispatch: 1 fetch, 0 retries, breaker opens
    const sleep = vi.fn(async () => {});
    const fetchMock = vi.fn().mockResolvedValue(routeResponse);
    vi.stubGlobal('fetch', fetchMock);
    const cfBreaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });

    const first = await publishDueStories(
      { APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'cron-test-secret', DRY_RUN: 'false' },
      new Date('2026-12-17T10:00:00Z'),
      { maxAttempts: 3, sleep, breaker: cfBreaker },
    );

    expect(first[0].failedChecks).toEqual(['canonical_quota_restricted']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();

    const second = await publishDueStories(
      { APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'cron-test-secret', DRY_RUN: 'false' },
      new Date('2026-12-17T10:00:10Z'),
      { maxAttempts: 3, sleep, breaker: cfBreaker },
    );
    expect(second[0].failedChecks).toEqual(['canonical_quota_restricted']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds transient 503 retries with Full Jitter backoff and recovers on attempt 2', async () => {
    let attempts = 0;
    const sleep = vi.fn(async () => {});
    const breaker = new DbCircuitBreaker({ transientFailureThreshold: 3, transientCooldownMs: 5_000 });

    setServiceClient({
      from: () => ({
        update: () => ({
          eq: () => ({
            lte: () => ({
              select: async () => ({ data: [], error: null }),
            }),
          }),
        }),
        select: () => ({
          in: () => ({
            lte: () => ({
              order: () => ({
                order: async () => {
                  attempts += 1;
                  if (attempts === 1) return { data: null, error: make503Error() };
                  return { data: [], error: null };
                },
              }),
            }),
          }),
        }),
      }),
    } as any);

    const results = await validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'), {
      breaker,
      maxAttempts: 3,
      baseDelayMs: 200,
      maxDelayMs: 400,
      random: () => 0.5,
      sleep,
    });

    expect(results).toEqual([]);
    expect(attempts).toBe(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(100);
  });

  it('prevents duplicate publishing via CAS already_claimed and already-published idempotency while preserving gate blocks', async () => {
    const dueEntries = [
      { id: 'sched-dup', story_id: 'story-dup', status: 'ready', slot_date: '2026-12-17', slot_position: 1, priority: 10, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
      { id: 'sched-pub', story_id: 'story-pub', status: 'validated', slot_date: '2026-12-17', slot_position: 2, priority: 9, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
      { id: 'sched-unapproved', story_id: 'story-unapproved', status: 'ready', slot_date: '2026-12-17', slot_position: 3, priority: 8, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
    ];
    let gateInsertCount = 0;

    setServiceClient({
      from: (table: string) => {
        const filters: Record<string, unknown> = {};
        let updatePayload: Record<string, unknown> | null = null;
        const chain: any = {
          select: () => chain,
          in: () => chain,
          lte: () => chain,
          eq: (col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          },
          neq: () => chain,
          order: () => ({
            order: async () => ({ data: dueEntries, error: null }),
          }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          then: (resolve: (val: unknown) => void) => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'ready' && filters.status === 'in_progress') {
              return resolve({ data: [], error: null });
            }
            return resolve({ data: null, error: null });
          },
          insert: async () => {
            if (table === 'publication_gate_log') gateInsertCount += 1;
            return { error: null };
          },
          single: async () => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              if (filters.id === 'sched-dup') {
                // Concurrent worker already claimed this entry
                return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
              }
              return {
                data: {
                  id: filters.id,
                  status: 'in_progress',
                  block_reason: updatePayload.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories') {
              if (filters.id === 'story-pub') {
                return {
                  data: { id: 'story-pub', slug: 'already-pub', title: 'Published', status: 'published', created_at: '2026-12-17', updated_at: '2026-12-17' },
                  error: null,
                };
              }
              return {
                data: {
                  id: 'story-unapproved',
                  slug: 'missing-audit',
                  title: 'Missing GSR Approval',
                  headline: 'Missing GSR Approval',
                  summary: 'Draft summary',
                  hero_image: '/images/test.jpg',
                  author: 'Reporter',
                  category: 'economy',
                  status: 'scheduled',
                  evidence_score: 80,
                  reading_time: 5,
                  tags: ['economy'],
                  blocks: [],
                  sources: [],
                  claims: [],
                  timeline: [],
                  faq: [],
                  charts: [],
                  related_story_ids: [],
                  related_entity_ids: [],
                  related_topic_ids: [],
                  created_at: '2026-12-17',
                  updated_at: '2026-12-17',
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          maybeSingle: async () => ({
            data: table === 'editorial_schedule' ? { id: filters.id } : null,
            error: null,
          }),
        };
        return chain;
      },
    } as any);

    const results = await validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'));

    expect(results).toHaveLength(3);
    expect(results[0].checks[0].name).toBe('already_claimed');
    expect(results[0].passed).toBe(false);
    expect(results[1].checks[0].name).toBe('already_published');
    expect(results[1].passed).toBe(true);
    // Unapproved story without GSR/evidence remains strictly blocked by publication gates
    expect(results[2].storyId).toBe('story-unapproved');
    expect(results[2].passed).toBe(false);
    expect(gateInsertCount).toBe(2);
  });

  it('halts cleanly on worker shutdown signal, releases interrupted claims, and recovers stale in_progress claims', async () => {
    const controller = new AbortController();
    const dueEntries = [
      { id: 'sched-a', story_id: 'story-a', status: 'ready', slot_date: '2026-12-17', slot_position: 1, priority: 10, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
      { id: 'sched-b', story_id: 'story-b', status: 'ready', slot_date: '2026-12-17', slot_position: 2, priority: 9, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
    ];
    const claimedIds: string[] = [];
    const releasedIds: string[] = [];
    let staleResetCount = 0;

    setServiceClient({
      from: (table: string) => {
        const filters: Record<string, unknown> = {};
        let updatePayload: Record<string, unknown> | null = null;
        const chain: any = {
          select: () => chain,
          in: () => chain,
          lte: (col: string, val: unknown) => {
            if (updatePayload?.status === 'ready') {
              filters[`lte:${col}`] = val;
            }
            return chain;
          },
          eq: (col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          },
          neq: () => chain,
          order: () => ({
            order: async () => ({ data: dueEntries, error: null }),
          }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          insert: async () => ({ error: null }),
          single: async () => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              claimedIds.push(String(filters.id));
              // Simulate shutdown signal arriving while sched-a is claimed
              controller.abort('worker_shutdown');
              return {
                data: {
                  id: filters.id,
                  status: 'in_progress',
                  block_reason: updatePayload.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories') {
              return {
                data: { id: 'story-a', slug: 'a', title: 'A', status: 'published', created_at: '2026-12-17', updated_at: '2026-12-17' },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'ready') {
              if (filters['lte:updated_at']) {
                staleResetCount += 1;
                resolve({ data: [{ id: 'sched-stale-1' }], error: null });
                return;
              }
              if (filters.id) {
                releasedIds.push(String(filters.id));
              }
            }
            resolve({ data: null, error: null });
          },
        };
        return chain;
      },
    } as any);

    const results = await validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'), {
      signal: controller.signal,
    });

    // Mid-entry abort releases the active claim cleanly and never claims sched-b
    expect(claimedIds).toEqual(['sched-a']);
    expect(releasedIds).toEqual(['sched-a']);
    expect(results).toEqual([]);

    const recovered = await recoverStaleScheduleClaims(new Date('2026-12-17T10:20:00Z'), 15);
    expect(recovered).toBe(1);
    expect(staleResetCount).toBe(2);
  });

  it('preserves HTTP 402 error metadata through logGateResult() and halts batch without reset writes or subsequent entries', async () => {
    const ops: string[] = [];
    const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });
    const dueEntries = [
      { id: 'sched-log-1', story_id: 'story-log-1', status: 'ready', slot_date: '2026-12-17', slot_position: 1, priority: 10, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
      { id: 'sched-log-2', story_id: 'story-log-2', status: 'ready', slot_date: '2026-12-17', slot_position: 2, priority: 9, category: 'economy', created_at: '2026-12-17', updated_at: '2026-12-17' },
    ];

    setServiceClient({
      from: (table: string) => {
        const filters: Record<string, unknown> = {};
        let updatePayload: Record<string, unknown> | null = null;
        const chain: any = {
          select: () => chain,
          in: () => chain,
          lte: () => chain,
          eq: (col: string, val: unknown) => {
            filters[col] = val;
            return chain;
          },
          neq: () => chain,
          order: () => ({
            order: async () => {
              ops.push(`${table}:fetch_due`);
              return { data: dueEntries, error: null };
            },
          }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          insert: async () => {
            ops.push(`${table}:insert`);
            return { data: null, error: make402Error() };
          },
          single: async () => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              ops.push(`claim:${filters.id}`);
              return {
                data: {
                  id: filters.id,
                  status: 'in_progress',
                  block_reason: updatePayload.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories') {
              ops.push(`fetch_story:${filters.id}`);
              return {
                data: { id: filters.id, slug: 'log-test', title: 'Published', status: 'published', created_at: '2026-12-17', updated_at: '2026-12-17' },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'ready' && filters.status === 'in_progress') {
              if (filters.id) {
                ops.push(`compensating_reset:${filters.id}`);
              } else {
                ops.push('recovery_preflight');
              }
              return resolve({ data: [], error: null });
            }
            return resolve({ data: null, error: null });
          },
        };
        return chain;
      },
    } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let caughtError: any;
    try {
      await validateAndPublishDueStories(new Date('2026-12-17T10:00:00Z'), { breaker });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect(caughtError.status).toBe(402);
    expect(caughtError.code).toBe('exceed_egress_quota');
    expect((caughtError.cause as { status?: number })?.status).toBe(402);
    expect(breaker.getState().state).toBe('open');
    expect(ops).toEqual([
      'recovery_preflight',
      'editorial_schedule:fetch_due',
      'claim:sched-log-1',
      'fetch_story:story-log-1',
      'publication_gate_log:insert',
    ]);
  });

  it('wires stale in_progress claim recovery into validateAndPublishDueStories without preempting live claims or retrying on 402', async () => {
    const now = new Date('2026-12-17T10:10:00Z');
    expect(DEFAULT_STALE_CLAIM_AGE_MINUTES).toBe(5);

    const scheduleRows = [
      {
        id: 'sched-crashed',
        story_id: 'story-crashed',
        status: 'in_progress',
        slot_date: '2026-12-17',
        slot_position: 1,
        priority: 10,
        category: 'economy',
        created_at: '2026-12-17T10:00:00Z',
        updated_at: '2026-12-17T10:04:00Z', // 6 minutes old -> stale (> 5m)
      },
      {
        id: 'sched-live',
        story_id: 'story-live',
        status: 'in_progress',
        slot_date: '2026-12-17',
        slot_position: 2,
        priority: 9,
        category: 'economy',
        created_at: '2026-12-17T10:08:00Z',
        updated_at: '2026-12-17T10:08:00Z', // 2 minutes old -> live (< 5m)
      },
    ];
    const claimedIds: string[] = [];

    const mockStatefulDb = {
      from: (table: string) => {
        let predicate = (_row: any) => true;
        let updatePayload: Record<string, unknown> | null = null;
        let expectSingle = false;
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            const prev = predicate;
            predicate = (row) => prev(row) && row[col] === val;
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            const prev = predicate;
            predicate = (row) => prev(row) && vals.includes(row[col]);
            return chain;
          },
          lte: (col: string, val: string) => {
            const prev = predicate;
            predicate = (row) => prev(row) && String(row[col] || '') <= val;
            return chain;
          },
          neq: () => chain,
          order: () => chain,
          insert: async () => ({ error: null }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          single: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              const matched = scheduleRows.find(predicate);
              if (!matched) return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
              claimedIds.push(matched.id);
              Object.assign(matched, updatePayload);
              return {
                data: {
                  id: matched.id,
                  status: matched.status,
                  block_reason: matched.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories') {
              const storyRow = {
                id: 'story-crashed',
                slug: 'crashed-story',
                title: 'Recovered From Crash',
                status: 'published',
                created_at: '2026-12-17',
                updated_at: '2026-12-17',
              };
              return { data: storyRow, error: null };
            }
            return { data: null, error: null };
          },
          maybeSingle: async () => {
            expectSingle = true;
            if (table !== 'editorial_schedule') {
              return { data: null, error: null };
            }
            const matched = scheduleRows.find(predicate);
            if (!matched) {
              return { data: null, error: null };
            }
            if (updatePayload) {
              Object.assign(matched, updatePayload);
            }
            return { data: { id: matched.id }, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (expectSingle || table !== 'editorial_schedule') {
              return resolve({ data: null, error: null });
            }
            const matching = scheduleRows.filter(predicate);
            if (updatePayload) {
              for (const row of matching) {
                Object.assign(row, updatePayload);
              }
            }
            return resolve({ data: matching.map(r => ({ ...r })), error: null });
          },
        };
        return chain;
      },
    };

    setServiceClient(mockStatefulDb as any);
    const results = await validateAndPublishDueStories(now);

    expect(claimedIds).toEqual(['sched-crashed']);
    expect(scheduleRows.find(r => r.id === 'sched-live')?.status).toBe('in_progress');
    expect(scheduleRows.find(r => r.id === 'sched-crashed')?.status).toBe('published');
    expect(results).toHaveLength(1);
    expect(results[0].scheduleId).toBe('sched-crashed');

    // Recovery itself halts cleanly on 402 without retrying or fetching dueEntries
    const breaker = new DbCircuitBreaker({ quotaCooldownMs: 60_000, cooldownJitterRatio: 0 });
    const sleep = vi.fn(async () => {});
    let dueQueried = false;
    setServiceClient({
      from: () => ({
        update: () => ({
          eq: () => ({
            lte: () => ({
              select: async () => ({ data: null, error: make402Error() }),
            }),
          }),
        }),
        select: () => {
          dueQueried = true;
          return { in: () => ({ lte: () => ({ order: () => ({ order: async () => ({ data: [], error: null }) }) }) }) };
        },
      }),
    } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      validateAndPublishDueStories(now, { breaker, maxAttempts: 3, sleep }),
    ).rejects.toMatchObject({ status: 402 });
    expect(dueQueried).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('Finding 4: does not release another worker claim when a worker claim attempt fails ambiguously, and prevents stolen-claim completion', async () => {
    const now = new Date('2026-12-18T05:00:00Z');
    const sharedSchedule = [
      {
        id: 'sched-two-worker',
        story_id: 'story-two-worker',
        status: 'ready',
        slot_date: '2026-12-18',
        slot_position: 1,
        priority: 10,
        category: 'economy',
        block_reason: null as string | null,
        published_at: null as string | null,
        created_at: '2026-12-18T04:50:00Z',
        updated_at: '2026-12-18T04:50:00Z',
      },
    ];
    let resetCallsAfterAmbiguousError = 0;

    // Worker B already wins ownership while Worker A's claim HTTP response fails ambiguously (503 timeout)
    const workerB = {
      claimFence: '__claim:worker-b-token',
    };
    setServiceClient({
      from: (table: string) => {
        let predicate = (_row: any) => true;
        let updatePayload: Record<string, unknown> | null = null;
        let filters: Record<string, unknown> = {};
        let isClaimAttempt = false;
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            filters[col] = val;
            const prev = predicate;
            predicate = (row) => prev(row) && row[col] === val;
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            const prev = predicate;
            predicate = (row) => prev(row) && vals.includes(row[col]);
            return chain;
          },
          lte: () => chain,
          order: () => chain,
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            if (payload.status === 'in_progress') {
              isClaimAttempt = true;
            }
            if (payload.status === 'ready' && filters.status === 'in_progress') {
              resetCallsAfterAmbiguousError += 1;
            }
            return chain;
          },
          single: async () => {
            if (table === 'editorial_schedule' && isClaimAttempt) {
              // Simulate race: Worker B commits ownership just before Worker A's response fails ambiguously with 503
              sharedSchedule[0].status = 'in_progress';
              sharedSchedule[0].block_reason = workerB.claimFence;
              sharedSchedule[0].updated_at = now.toISOString();
              return {
                data: null,
                error: Object.assign(new Error('Upstream gateway timeout after claim attempt'), { status: 503 }),
              };
            }
            return { data: null, error: null };
          },
          maybeSingle: async () => {
            const matched = sharedSchedule.find(predicate);
            if (!matched) return { data: null, error: null };
            if (updatePayload) Object.assign(matched, updatePayload);
            return { data: { id: matched.id }, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (table === 'editorial_schedule' && updatePayload?.status === 'ready' && filters.id) {
              resetCallsAfterAmbiguousError += 1;
            }
            return resolve({ data: [{ ...sharedSchedule[0] }], error: null });
          },
        };
        return chain;
      },
    } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const workerAResults = await validateAndPublishDueStories(now, { maxAttempts: 1 });
    expect(workerAResults).toHaveLength(1);
    expect(workerAResults[0].passed).toBe(false);
    // Critical: Worker A MUST NOT reset Worker B's 'in_progress' claim!
    expect(sharedSchedule[0].status).toBe('in_progress');
    expect(sharedSchedule[0].block_reason).toBe(workerB.claimFence);
    expect(resetCallsAfterAmbiguousError).toBe(0);

    // Part 2: Prove stale worker A loses fence check if Worker B takes ownership before finalization
    sharedSchedule[0].status = 'ready';
    sharedSchedule[0].block_reason = null;
    let workerBHasPreempted = false;
    let storyWritesCount = 0;

    setServiceClient({
      from: (table: string) => {
        let predicate = (_row: any) => true;
        let updatePayload: Record<string, unknown> | null = null;
        let expectSingle = false;
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            const prev = predicate;
            predicate = (row) => prev(row) && row[col] === val;
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            const prev = predicate;
            predicate = (row) => prev(row) && vals.includes(row[col]);
            return chain;
          },
          lte: (col: string, val: string) => {
            const prev = predicate;
            predicate = (row) => prev(row) && String(row[col] || '') <= val;
            return chain;
          },
          neq: () => chain,
          order: () => chain,
          insert: async () => ({ error: null }),
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            if (table === 'stories') storyWritesCount += 1;
            return chain;
          },
          single: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              const matched = sharedSchedule.find(predicate);
              if (!matched) return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
              Object.assign(matched, updatePayload);
              return {
                data: {
                  id: matched.id,
                  status: matched.status,
                  block_reason: matched.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories') {
              // Simulate Worker B taking over the claim fence mid-flight while Worker A stalled
              if (!workerBHasPreempted) {
                workerBHasPreempted = true;
                sharedSchedule[0].block_reason = workerB.claimFence;
              }
              return {
                data: { id: 'story-two-worker', slug: 'tw', title: 'Published', status: 'published', created_at: '2026-12-18', updated_at: '2026-12-18' },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          maybeSingle: async () => {
            expectSingle = true;
            const matched = sharedSchedule.find(predicate);
            if (!matched) return { data: null, error: null };
            if (updatePayload) Object.assign(matched, updatePayload);
            return { data: { id: matched.id }, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (expectSingle || table !== 'editorial_schedule') {
              return resolve({ data: null, error: null });
            }
            if (updatePayload?.status === 'ready' && sharedSchedule[0].updated_at <= now.toISOString()) {
              return resolve({ data: [], error: null });
            }
            return resolve({ data: sharedSchedule.filter(predicate).map(r => ({ ...r })), error: null });
          },
        };
        return chain;
      },
    } as any);

    const preemptedRes = await validateAndPublishDueStories(now);
    expect(preemptedRes).toHaveLength(1);
    expect(preemptedRes[0].passed).toBe(false);
    // Worker A failed the fence check, left Worker B's claim untouched, and wrote zero story mutations
    expect(sharedSchedule[0].status).toBe('in_progress');
    expect(sharedSchedule[0].block_reason).toBe(workerB.claimFence);
    expect(storyWritesCount).toBe(0);
  });

  it('stops repository list/taxonomy Supabase queries immediately after HTTP 402 opens the shared circuit breaker', async () => {
    let dbHitCount = 0;
    const makeMockDb = () => ({
      from: () => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          lte: () => chain,
          or: () => chain,
          range: () => chain,
          order: async () => {
            dbHitCount += 1;
            return { data: null, count: null, error: make402Error() };
          },
        };
        return chain;
      },
    });
    mockDbHolder.publicDb = makeMockDb();

    const storyRepo = new SupabaseStoryRepository();
    const topicRepo = new SupabaseTopicRepository();
    const fixRepo = new SupabaseFixRepository();

    await expect(storyRepo.getPublicStorySummaries({ page: 1, pageSize: 10 })).rejects.toMatchObject({ status: 402 });
    expect(dbHitCount).toBe(1);

    // Follow-up calls across stories, topics, and fixes do not even hit Supabase REST during cooldown
    await expect(topicRepo.getTopics({ page: 1, pageSize: 20 })).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    await expect(fixRepo.getFixes({ page: 1, pageSize: 20 })).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    expect(dbHitCount).toBe(1);
  });

  it('Second Pass Finding 4: pauses Worker A after pre-publication checks, lets Worker B reclaim lease, and proves Worker A cannot publish via atomic RPC fence', async () => {
    const t0 = new Date('2026-12-18T10:00:00Z');
    const tReclaim = new Date('2026-12-18T10:06:00Z');

    const storyObj: Story & { authorId?: string } = {
      id: 'story-atomic-fence-1',
      slug: 'atomic-fence-regression',
      title: 'Atomic Scheduler Fence Verification',
      headline: 'Atomic Scheduler Fence Verification',
      summary: 'Verified evidence story for atomic scheduler fence testing.',
      heroImage: '/images/test.jpg',
      author: 'Staff Reporter',
      authorId: 'u-author-fence',
      category: 'economy',
      status: 'scheduled',
      publicationStatus: 'scheduled',
      storyType: 'briefing',
      evidenceScore: 95,
      readingTime: 2,
      version: 1,
      publishedAt: '2026-12-18T09:00:00.000Z',
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T09:00:00.000Z',
      tags: ['economy'],
      blocks: [{ id: 'b1', type: 'paragraph', content: 'Verified primary-source analysis.' }],
      sources: [{ id: 'src-1', title: 'CAG Audit', url: 'https://cag.gov.in/1', tier: 1 }],
      claims: [
        {
          id: 'clm-1',
          claim: 'Verified statutory finding.',
          source: 'CAG Audit',
          sourceId: 'src-1',
          sourceUrl: 'https://cag.gov.in/1',
          archiveId: 'arch-fence-1',
          status: 'verified',
          tier: 1,
          confidence: 95,
        } as any,
      ],
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
    };
    storyObj.contentFingerprint = computeStoryContentFingerprint(storyObj);

    const gsrRepo = new InMemoryGsrLedgerRepository();
    const gsrLedger = new GsrLedgerService(gsrRepo);
    const managingEditor = {
      userId: 'u-me-fence',
      email: 'me@thebreakdown.in',
      name: 'Managing Editor',
      role: 'managing_editor' as const,
      isSuperAdmin: false,
      status: 'active' as const,
      organizationId: null,
    };
    gsrRepo.upsertProductionRun({
      id: 'run-fence-001',
      storyId: storyObj.id,
      version: 2,
      stage: 'awaiting_human_approval',
      sourcesCount: storyObj.sources.length,
      claimsCount: storyObj.claims.length,
      createdAt: '2026-12-18T06:00:00.000Z',
      updatedAt: '2026-12-18T06:30:00.000Z',
    });
    gsrRepo.setStoryVersion(storyObj.id, 1);
    await gsrLedger.recordPhase6MachineEvidence(managingEditor, storyObj, {
      jobRunId: 'run-fence-001',
    });

    const specs: Array<{ userId: string; type: ReviewerProfileType; phase: ReviewPhaseId; perspective?: string }> = [
      { userId: 'u-f-exp1', type: 'external_expert', phase: 1, perspective: 'Macroeconomics' },
      { userId: 'u-f-exp2', type: 'external_expert', phase: 1, perspective: 'Constitutional Law' },
      { userId: 'u-f-r1', type: 'upsc_aspirant', phase: 2 },
      { userId: 'u-f-r2', type: 'ma_history_student', phase: 2 },
      { userId: 'u-f-r3', type: 'journalist', phase: 2 },
      { userId: 'u-f-r4', type: 'curious_layperson', phase: 2 },
      { userId: 'u-f-fc', type: 'fact_checker', phase: 3 },
      { userId: 'u-f-bias', type: 'editor', phase: 4 },
      { userId: 'u-f-vis', type: 'visual_reviewer', phase: 5 },
      { userId: 'u-f-den', type: 'editor', phase: 6 },
      { userId: 'u-f-eic', type: 'editor_in_chief', phase: 7 },
    ];
    for (const s of specs) {
      const profile = await gsrLedger.approveOrRegisterProfile(managingEditor, {
        userId: s.userId,
        displayName: `Rev ${s.userId}`,
        profileType: s.type,
        disciplineOrPerspective: s.perspective,
      });
      const assign = await gsrLedger.assignReviewer(managingEditor, storyObj, {
        phaseId: s.phase,
        reviewerProfileId: profile.id,
      });
      await gsrLedger.submitReviewDecision(
        {
          userId: s.userId,
          email: `${s.userId}@thebreakdown.in`,
          name: `Rev ${s.userId}`,
          role: s.type === 'fact_checker' ? 'fact_checker' : 'editor',
          isSuperAdmin: false,
          status: 'active',
          organizationId: null,
        },
        storyObj,
        {
          assignmentId: assign.id,
          decision: 'pass',
          criteriaResponses: buildPassingChecklistResponses(s.phase),
          conflictOfInterestDeclared: false,
          idempotencyKey: `fence-idem-${s.userId}-${s.phase}`,
        },
      );
    }

    const mockVault = {
      getArtifactMetadata: async () => ({
        id: 'arch-fence-1',
        retentionState: 'verified',
        preservationState: 'preserved',
        byteLength: 2048,
      }),
      verifyCryptographicIntegrity: async () => true,
    } as unknown as EvidenceVaultService;

    // Shared stateful database simulation with deterministic barriers around atomic RPC publish
    const scheduleRow = {
      id: 'sched-fence-1',
      story_id: storyObj.id,
      slot_date: '2026-12-18',
      slot_position: 1,
      priority: 10,
      category: 'economy',
      status: 'ready',
      block_reason: null as string | null,
      published_at: null as string | null,
      created_at: '2026-12-18T08:00:00.000Z',
      updated_at: '2026-12-18T09:59:00.000Z',
    };
    const storyDbRow: Record<string, unknown> = {
      id: storyObj.id,
      slug: storyObj.slug,
      title: storyObj.title,
      headline: storyObj.headline,
      summary: storyObj.summary,
      hero_image: storyObj.heroImage,
      author: storyObj.author,
      category: storyObj.category,
      status: 'scheduled',
      evidence_score: storyObj.evidenceScore,
      reading_time: storyObj.readingTime,
      version: 1,
      published_at: storyObj.publishedAt,
      created_at: storyObj.createdAt,
      updated_at: storyObj.updatedAt,
      tags: storyObj.tags,
      blocks: storyObj.blocks,
      sources: storyObj.sources,
      claims: storyObj.claims,
      timeline: [],
      faq: [],
      charts: [],
      related_story_ids: [],
      related_entity_ids: [],
      related_topic_ids: [],
      content_fingerprint: storyObj.contentFingerprint,
    };

    let workerAArrivedPrePublish!: () => void;
    const workerAAtPrePublish = new Promise<void>(r => { workerAArrivedPrePublish = r; });
    let releaseWorkerA!: () => void;
    const workerACanResume = new Promise<void>(r => { releaseWorkerA = r; });

    let workerBArrivedPrePublish!: () => void;
    const workerBAtPrePublish = new Promise<void>(r => { workerBArrivedPrePublish = r; });
    let releaseWorkerB!: () => void;
    const workerBCanResume = new Promise<void>(r => { releaseWorkerB = r; });

    let gateLogCount = 0;
    const rpcAttempts: Array<{ fence: string; published: boolean; reason?: string }> = [];

    setServiceClient({
      rpc: async (fnName: string, args: Record<string, unknown>) => {
        if (fnName !== 'fn_publish_scheduled_story_fenced') {
          return { data: null, error: new Error(`Unexpected RPC ${fnName}`) };
        }
        const fence = String(args.p_claim_fence || '');
        expect(args.p_expected_story_version).toBe(1);
        if (
          scheduleRow.id !== args.p_schedule_id ||
          scheduleRow.story_id !== args.p_story_id ||
          scheduleRow.status !== 'in_progress' ||
          scheduleRow.block_reason !== fence
        ) {
          rpcAttempts.push({ fence, published: false, reason: 'claim_ownership_lost' });
          return { data: { published: false, reason: 'claim_ownership_lost' }, error: null };
        }
        storyDbRow.status = 'published';
        storyDbRow.published_at = args.p_published_at;
        scheduleRow.status = 'published';
        scheduleRow.block_reason = null;
        scheduleRow.published_at = String(args.p_published_at);
        rpcAttempts.push({ fence, published: true });
        return {
          data: {
            published: true,
            schedule_id: scheduleRow.id,
            story_id: storyObj.id,
            published_at: args.p_published_at,
          },
          error: null,
        };
      },
      from: (table: string) => {
        let predicate = (_row: any) => true;
        let updatePayload: Record<string, unknown> | null = null;
        let expectSingle = false;
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            const prev = predicate;
            predicate = row => prev(row) && row[col] === val;
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            const prev = predicate;
            predicate = row => prev(row) && vals.includes(row[col]);
            return chain;
          },
          lte: (col: string, val: string) => {
            const prev = predicate;
            predicate = row => prev(row) && String(row[col] || '') <= val;
            return chain;
          },
          neq: () => chain,
          order: () => chain,
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          insert: async () => {
            if (table === 'publication_gate_log') {
              gateLogCount += 1;
              if (gateLogCount === 1) {
                // Worker A just completed pre-publication checks + gate logging -> pause before atomic RPC!
                workerAArrivedPrePublish();
                await workerACanResume;
              } else if (gateLogCount === 2) {
                // Worker B reclaimed & passed pre-publication checks -> pause briefly while Worker A resumes!
                workerBArrivedPrePublish();
                await workerBCanResume;
              }
            }
            return { error: null };
          },
          single: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              if (!predicate(scheduleRow)) {
                return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
              }
              Object.assign(scheduleRow, updatePayload);
              return {
                data: {
                  id: scheduleRow.id,
                  status: scheduleRow.status,
                  block_reason: scheduleRow.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories' && predicate(storyDbRow)) {
              return { data: { ...storyDbRow }, error: null };
            }
            return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
          },
          maybeSingle: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && predicate(scheduleRow)) {
              if (updatePayload) Object.assign(scheduleRow, updatePayload);
              return { data: { id: scheduleRow.id }, error: null };
            }
            return { data: null, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (expectSingle || table !== 'editorial_schedule') {
              return resolve({ data: null, error: null });
            }
            const matched = predicate(scheduleRow) ? [scheduleRow] : [];
            if (updatePayload) {
              for (const row of matched) Object.assign(row, updatePayload);
            }
            return resolve({ data: matched.map(r => ({ ...r })), error: null });
          },
        };
        return chain;
      },
    } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. Start Worker A at t0; it claims __claim:A, passes pre-pub checks, and pauses BEFORE atomic publish
    const workerAPromise = validateAndPublishDueStories(t0, { vault: mockVault, gsrLedger });
    await workerAAtPrePublish;
    const workerAFence = scheduleRow.block_reason;
    expect(workerAFence).toMatch(/^__claim:/);
    expect(storyDbRow.status).toBe('scheduled');

    // 2. Worker B starts at tReclaim (+6m > 5m lease); recovers stale claim, reclaims __claim:B, pauses before publish
    const workerBPromise = validateAndPublishDueStories(tReclaim, { vault: mockVault, gsrLedger });
    await workerBAtPrePublish;
    const workerBFence = scheduleRow.block_reason;
    expect(workerBFence).toMatch(/^__claim:/);
    expect(workerBFence).not.toBe(workerAFence);
    expect(storyDbRow.status).toBe('scheduled');

    // 3. Resume Worker A FIRST while story is still unpublished and owned by Worker B!
    releaseWorkerA();
    const workerARes = await workerAPromise;
    expect(workerARes).toHaveLength(1);
    expect(workerARes[0].passed).toBe(false);
    // Worker A failed atomic RPC fence, story remained unpublished, and Worker B's claim stayed intact!
    expect(storyDbRow.status).toBe('scheduled');
    expect(scheduleRow.status).toBe('in_progress');
    expect(scheduleRow.block_reason).toBe(workerBFence);

    // 4. Resume Worker B -> publishes cleanly once via atomic RPC!
    releaseWorkerB();
    const workerBRes = await workerBPromise;
    expect(workerBRes).toHaveLength(1);
    expect(workerBRes[0].checks.filter(c => !c.passed)).toEqual([]);
    expect(workerBRes[0].passed).toBe(true);
    expect(storyDbRow.status).toBe('published');
    expect(scheduleRow.status).toBe('published');
    expect(scheduleRow.block_reason).toBeNull();
    expect(rpcAttempts).toEqual([
      { fence: workerAFence!, published: false, reason: 'claim_ownership_lost' },
      { fence: workerBFence!, published: true },
    ]);
  });

  it('rejects scheduled publication on story_version_mismatch and rejects manual saveStory when DB version changed', async () => {
    const t0 = new Date('2026-12-18T11:00:00.000Z');
    const storyObj: Story & { authorId?: string } = {
      id: 'story-version-mismatch-1',
      slug: 'version-mismatch-regression',
      title: 'Scheduler Story Version Binding',
      headline: 'Scheduler Story Version Binding',
      summary: 'Verified evidence story for version mismatch regression testing.',
      heroImage: '/images/test.jpg',
      author: 'Staff Reporter',
      authorId: 'u-author-ver',
      category: 'economy',
      status: 'scheduled',
      publicationStatus: 'scheduled',
      storyType: 'briefing',
      evidenceScore: 95,
      readingTime: 2,
      version: 1,
      publishedAt: '2026-12-18T09:00:00.000Z',
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T09:00:00.000Z',
      tags: ['economy'],
      blocks: [{ id: 'b1', type: 'paragraph', content: 'Verified primary-source analysis.' }],
      sources: [{ id: 'src-1', title: 'CAG Audit', url: 'https://cag.gov.in/1', tier: 1 }],
      claims: [
        {
          id: 'clm-1',
          claim: 'Verified statutory finding.',
          source: 'CAG Audit',
          sourceId: 'src-1',
          sourceUrl: 'https://cag.gov.in/1',
          archiveId: 'arch-ver-1',
          status: 'verified',
          tier: 1,
          confidence: 95,
        } as any,
      ],
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
    };
    storyObj.contentFingerprint = computeStoryContentFingerprint(storyObj);

    const gsrRepo = new InMemoryGsrLedgerRepository();
    const gsrLedger = new GsrLedgerService(gsrRepo);
    const mePrincipal = {
      userId: 'u-me-ver',
      email: 'me@thebreakdown.in',
      name: 'Managing Editor',
      role: 'managing_editor' as const,
      isSuperAdmin: false,
      status: 'active' as const,
      organizationId: null,
    };
    gsrRepo.upsertProductionRun({
      id: 'run-ver-001',
      storyId: storyObj.id,
      version: 2,
      stage: 'awaiting_human_approval',
      sourcesCount: storyObj.sources.length,
      claimsCount: storyObj.claims.length,
      createdAt: '2026-12-18T06:00:00.000Z',
      updatedAt: '2026-12-18T06:30:00.000Z',
    });
    gsrRepo.setStoryVersion(storyObj.id, 1);
    await gsrLedger.recordPhase6MachineEvidence(mePrincipal, storyObj, {
      jobRunId: 'run-ver-001',
    });

    const specs: Array<{ userId: string; type: ReviewerProfileType; phase: ReviewPhaseId; perspective?: string }> = [
      { userId: 'u-v-exp1', type: 'external_expert', phase: 1, perspective: 'Macroeconomics' },
      { userId: 'u-v-exp2', type: 'external_expert', phase: 1, perspective: 'Constitutional Law' },
      { userId: 'u-v-r1', type: 'upsc_aspirant', phase: 2 },
      { userId: 'u-v-r2', type: 'ma_history_student', phase: 2 },
      { userId: 'u-v-r3', type: 'journalist', phase: 2 },
      { userId: 'u-v-r4', type: 'curious_layperson', phase: 2 },
      { userId: 'u-v-fc', type: 'fact_checker', phase: 3 },
      { userId: 'u-v-bias', type: 'editor', phase: 4 },
      { userId: 'u-v-vis', type: 'visual_reviewer', phase: 5 },
      { userId: 'u-v-den', type: 'editor', phase: 6 },
      { userId: 'u-v-eic', type: 'editor_in_chief', phase: 7 },
    ];
    for (const s of specs) {
      const profile = await gsrLedger.approveOrRegisterProfile(mePrincipal, {
        userId: s.userId,
        displayName: `Rev ${s.userId}`,
        profileType: s.type,
        disciplineOrPerspective: s.perspective,
      });
      const assign = await gsrLedger.assignReviewer(mePrincipal, storyObj, {
        phaseId: s.phase,
        reviewerProfileId: profile.id,
      });
      await gsrLedger.submitReviewDecision(
        {
          userId: s.userId,
          email: `${s.userId}@thebreakdown.in`,
          name: `Rev ${s.userId}`,
          role: s.type === 'fact_checker' ? 'fact_checker' : 'editor',
          isSuperAdmin: false,
          status: 'active',
          organizationId: null,
        },
        storyObj,
        {
          assignmentId: assign.id,
          decision: 'pass',
          criteriaResponses: buildPassingChecklistResponses(s.phase),
          conflictOfInterestDeclared: false,
          idempotencyKey: `ver-idem-${s.userId}-${s.phase}`,
        },
      );
    }

    const mockVault: EvidenceVaultService = {
      verifyCryptographicIntegrity: async () => true,
      getArtifactMetadata: async () => ({ preservationState: 'preserved', retentionState: 'verified', byteLength: 2048 }),
    } as any;

    // 1. Scheduler receives story_version_mismatch when another transaction edited the story mid-flight
    let versionMismatchRejected = false;
    const scheduleRow: Record<string, unknown> = {
      id: 'sched-ver-1',
      story_id: storyObj.id,
      status: 'ready',
      slot_date: '2026-12-18',
      slot_position: 1,
      priority: 10,
      category: 'economy',
      block_reason: null,
      published_at: null,
      created_at: '2026-12-18T08:00:00.000Z',
      updated_at: '2026-12-18T10:59:00.000Z',
    };
    const storyRow: Record<string, unknown> = {
      id: storyObj.id,
      slug: storyObj.slug,
      title: storyObj.title,
      headline: storyObj.headline,
      summary: storyObj.summary,
      hero_image: storyObj.heroImage,
      author: storyObj.author,
      category: storyObj.category,
      status: 'scheduled',
      evidence_score: 95,
      reading_time: 2,
      version: 1,
      published_at: storyObj.publishedAt,
      created_at: storyObj.createdAt,
      updated_at: storyObj.updatedAt,
      tags: storyObj.tags,
      blocks: storyObj.blocks,
      sources: storyObj.sources,
      claims: storyObj.claims,
      timeline: [],
      faq: [],
      charts: [],
      related_story_ids: [],
      related_entity_ids: [],
      related_topic_ids: [],
      content_fingerprint: storyObj.contentFingerprint,
    };
    setServiceClient({
      rpc: async (fnName: string, args: Record<string, unknown>) => {
        expect(fnName).toBe('fn_publish_scheduled_story_fenced');
        expect(args.p_expected_story_version).toBe(storyObj.version ?? 1);
        versionMismatchRejected = true;
        return {
          data: {
            published: false,
            reason: 'story_version_mismatch',
            expected_version: 1,
            actual_version: 2,
          },
          error: null,
        };
      },
      from: (table: string) => {
        let predicate = (_row: any) => true;
        let updatePayload: Record<string, unknown> | null = null;
        let expectSingle = false;
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            const prev = predicate;
            predicate = row => prev(row) && row[col] === val;
            return chain;
          },
          in: (col: string, vals: unknown[]) => {
            const prev = predicate;
            predicate = row => prev(row) && vals.includes(row[col]);
            return chain;
          },
          lte: (col: string, val: string) => {
            const prev = predicate;
            predicate = row => prev(row) && String(row[col] || '') <= val;
            return chain;
          },
          neq: () => chain,
          order: () => chain,
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return chain;
          },
          insert: async () => ({ error: null }),
          single: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && updatePayload?.status === 'in_progress') {
              if (!predicate(scheduleRow)) {
                return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
              }
              Object.assign(scheduleRow, updatePayload);
              return {
                data: {
                  id: scheduleRow.id,
                  status: scheduleRow.status,
                  block_reason: scheduleRow.block_reason,
                },
                error: null,
              };
            }
            if (table === 'stories' && predicate(storyRow)) return { data: { ...storyRow }, error: null };
            return { data: null, error: { code: 'PGRST116', message: '0 rows' } };
          },
          maybeSingle: async () => {
            expectSingle = true;
            if (table === 'editorial_schedule' && predicate(scheduleRow)) {
              if (updatePayload) Object.assign(scheduleRow, updatePayload);
              return { data: { id: scheduleRow.id }, error: null };
            }
            return { data: null, error: null };
          },
          then: (resolve: (val: unknown) => void) => {
            if (expectSingle || table !== 'editorial_schedule') {
              return resolve({ data: null, error: null });
            }
            const matched = predicate(scheduleRow) ? [scheduleRow] : [];
            if (updatePayload) {
              for (const row of matched) Object.assign(row, updatePayload);
            }
            return resolve({ data: matched.map(r => ({ ...r })), error: null });
          },
        };
        return chain;
      },
    } as any);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const schedResults = await validateAndPublishDueStories(t0, { vault: mockVault, gsrLedger });
    expect(versionMismatchRejected).toBe(true);
    expect(schedResults).toHaveLength(1);
    expect(schedResults[0].passed).toBe(false);
    expect(schedResults[0].checks.filter(c => !c.passed).map(c => c.reason)).toEqual([
      expect.stringContaining('story_version_mismatch'),
    ]);

    // 2. Manual/API/CMS publication path (SupabaseStoryRepository.saveStory + publicationToken):
    // must use version-fenced UPDATE and throw ConcurrentStoryModificationError (409) on concurrent bump.
    let updatedVersionFilter: number | null = null;
    const conflictMockClient = {
      from: () => ({
        update: () => ({
          eq: () => ({
            eq: (col: string, val: unknown) => {
              if (col === 'version') updatedVersionFilter = Number(val);
              return {
                or: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: null, error: null }),
                  }),
                }),
              };
            },
          }),
        }),
      }),
    };
    const supaStoryRepo = new SupabaseStoryRepository(conflictMockClient as any);
    const boundToken = issuePublicationToken(storyObj.id, {
      expectedVersion: 1,
      expectedContentFingerprint: storyObj.contentFingerprint,
    });
    await expect(
      supaStoryRepo.saveStory(
        {
          ...storyObj,
          status: 'published',
          publicationStatus: 'published',
          updatedBy: mePrincipal.userId,
        },
        { publicationToken: boundToken },
      ),
    ).rejects.toThrow(ConcurrentStoryModificationError);
    expect(updatedVersionFilter).toBe(1);
  });
});
