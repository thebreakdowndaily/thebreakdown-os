/**
 * Editorial Schedule Service — manages the calendar and orchestrates publishing.
 *
 * Governing document: AGENTS.md (Editorial Calendar + Autonomous Weekly Publishing)
 *
 * Core principle: scheduled timestamp alone NEVER causes publication.
 * Every publish goes through the publication gate. Every gate check is logged.
 *
 * Concurrency safety: every publish uses an atomic WHERE status='scheduled'
 * update. If another worker already published, the update affects 0 rows
 * and we skip. This prevents duplicate publication without distributed locks.
 *
 * Idempotency: already-published stories are detected and skipped.
 */

import crypto from 'node:crypto';
import { getServiceClient } from '@/supabase/client';
import { STORY_DETAIL_COLUMNS } from '@/services/repositories/supabase/story';
import {
  CircuitBreakerOpenError,
  classifySupabaseError,
  DbCircuitBreaker,
  supabaseDbCircuitBreaker,
  withBoundedBackoff,
  withSupabaseBreaker,
} from '@/lib/resilience/db-circuit-breaker';

export const EDITORIAL_SCHEDULE_COLUMNS =
  'id, story_id, slot_date, slot_position, priority, category, rationale, notes, status, validated_at, published_at, blocked_at, block_reason, fallback_schedule_id, created_at, updated_at';

/**
 * Vercel /api/editorial/publish-due has maxDuration=30s and Cloudflare cron
 * dispatch has a 10s request timeout. A 5-minute claim expiry provides a 10x
 * safety margin so live workers are never preempted while stalled crashes recover.
 */
export const DEFAULT_STALE_CLAIM_AGE_MINUTES = 5;

export interface ValidateAndPublishOptions {
  breaker?: DbCircuitBreaker;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  staleClaimMaxAgeMinutes?: number;
  vault?: import('@/services/intelligence/evidence-vault.service').EvidenceVaultService;
  gsrLedger?: import('@/services/editorial/gsr-ledger.service').GsrLedgerService;
}
import { validateStoryForPublication } from '@/lib/editorial/publication-gate';
import type {
  EditorialScheduleEntry,
  PublicationGateResult,
  ScheduleStatus,
  WeeklyPlan,
  WeeklySlot,
} from '@/types/editorial-calendar';

// ─── Schedule CRUD ───────────────────────────────────────────────────────────

export async function createScheduleEntry(
  entry: Omit<EditorialScheduleEntry, 'id' | 'createdAt' | 'updatedAt'>,
): Promise<EditorialScheduleEntry> {
  const db = getServiceClient();

  const { data, error } = await db
    .from('editorial_schedule')
    .insert({
      story_id: entry.storyId,
      slot_date: entry.slotDate,
      slot_position: entry.slotPosition,
      priority: entry.priority,
      category: entry.category,
      rationale: entry.rationale || null,
      notes: entry.notes || null,
      status: entry.status,
    })
    .select()
    .single();

  if (error) throw error;
  return rowToEntry(data);
}

export async function updateScheduleEntry(
  id: string,
  updates: Partial<Pick<EditorialScheduleEntry, 'status' | 'priority' | 'rationale' | 'notes' | 'blockReason'>>,
): Promise<EditorialScheduleEntry> {
  const db = getServiceClient();
  const now = new Date().toISOString();

  const updatePayload: Record<string, string | number | null> = { updated_at: now };
  if (updates.status !== undefined) updatePayload.status = updates.status;
  if (updates.priority !== undefined) updatePayload.priority = updates.priority;
  if (updates.rationale !== undefined) updatePayload.rationale = updates.rationale;
  if (updates.notes !== undefined) updatePayload.notes = updates.notes;
  if (updates.blockReason !== undefined) {
    updatePayload.block_reason = updates.blockReason;
    updatePayload.blocked_at = now;
  }

  const { data, error } = await db
    .from('editorial_schedule')
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .update(updatePayload as any)
    .eq('id', id)
    .select()
    .single();

  if (error) throw error;
  return rowToEntry(data);
}

export async function getScheduleEntries(
  weekStart: string,
): Promise<EditorialScheduleEntry[]> {
  const db = getServiceClient();
  const weekEnd = getWeekEnd(weekStart);

  const { data, error } = await db
    .from('editorial_schedule')
    .select(EDITORIAL_SCHEDULE_COLUMNS)
    .gte('slot_date', weekStart)
    .lte('slot_date', weekEnd)
    .order('slot_date', { ascending: true })
    .order('slot_position', { ascending: true });

  if (error) throw error;
  return (data || []).map(rowToEntry);
}

export async function getEntryByStoryId(
  storyId: string,
): Promise<EditorialScheduleEntry | null> {
  const db = getServiceClient();

  const { data, error } = await db
    .from('editorial_schedule')
    .select(EDITORIAL_SCHEDULE_COLUMNS)
    .eq('story_id', storyId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;
  return data ? rowToEntry(data) : null;
}

// ─── Validation & Publishing ─────────────────────────────────────────────────

export class ScheduleClaimOwnershipError extends Error {
  constructor(
    message: string,
    public readonly ownershipConfirmed: boolean,
  ) {
    super(message);
    this.name = 'ScheduleClaimOwnershipError';
  }
}

export async function recoverStaleScheduleClaims(
  now: Date = new Date(),
  maxAgeMinutes = DEFAULT_STALE_CLAIM_AGE_MINUTES,
  options: ValidateAndPublishOptions = {},
): Promise<number> {
  if (options.signal?.aborted) {
    return 0;
  }

  const db = getServiceClient();
  const cutoffIso = new Date(now.getTime() - Math.max(1, maxAgeMinutes) * 60_000).toISOString();
  const breaker = options.breaker ?? supabaseDbCircuitBreaker;

  return withBoundedBackoff(
    async () => {
      const { data, error } = await db
        .from('editorial_schedule')
        .update({ status: 'ready', block_reason: null, updated_at: now.toISOString() } as never)
        .eq('status', 'in_progress')
        .lte('updated_at', cutoffIso)
        .select('id');
      if (error) throw error;
      return Array.isArray(data) ? data.length : 0;
    },
    {
      maxAttempts: options.maxAttempts ?? 2,
      baseDelayMs: options.baseDelayMs ?? 150,
      maxDelayMs: options.maxDelayMs ?? 1_000,
      breaker,
      sleep: options.sleep,
      random: options.random,
      signal: options.signal,
    },
  );
}

export async function validateAndPublishDueStories(
  now: Date = new Date(),
  options: ValidateAndPublishOptions = {},
): Promise<PublicationGateResult[]> {
  if (options.signal?.aborted) {
    return [];
  }

  const db = getServiceClient();
  const results: PublicationGateResult[] = [];
  const breaker = options.breaker ?? supabaseDbCircuitBreaker;
  const backoffOptions = {
    maxAttempts: options.maxAttempts ?? 2,
    baseDelayMs: options.baseDelayMs ?? 150,
    maxDelayMs: options.maxDelayMs ?? 1_000,
    breaker,
    sleep: options.sleep,
    random: options.random,
    signal: options.signal,
  };

  await recoverStaleScheduleClaims(
    now,
    options.staleClaimMaxAgeMinutes ?? DEFAULT_STALE_CLAIM_AGE_MINUTES,
    options,
  );

  const today = formatDate(now);

  // Only pick entries with status 'validated' or 'ready' (ready = re-validate on cron).
  // 'planned', 'in_progress', 'blocked', 'skipped', 'published' are NOT eligible.
  const dueEntries = await withBoundedBackoff(async () => {
    const { data, error: fetchError } = await db
      .from('editorial_schedule')
      .select(EDITORIAL_SCHEDULE_COLUMNS)
      .in('status', ['validated', 'ready'])
      .lte('slot_date', today)
      .order('slot_date', { ascending: true })
      .order('priority', { ascending: false });

    if (fetchError) throw fetchError;
    return (data || []) as Record<string, unknown>[];
  }, backoffOptions);

  for (const entry of dueEntries) {
    if (options.signal?.aborted) {
      break;
    }

    const claimContext: { ownedClaimFence: string | null } = { ownedClaimFence: null };

    try {
      const result = await validateAndPublishEntry(entry, now, options, claimContext);
      results.push(result);
    } catch (error) {
      const classification = classifySupabaseError(error);
      const isAborted =
        options.signal?.aborted || (error instanceof Error && error.name === 'AbortError');
      const isQuotaOrCircuitOpen =
        classification.quotaRestricted || error instanceof CircuitBreakerOpenError;

      const storyId = String(entry.story_id || '');
      const scheduleId = String(entry.id || '');
      const message = error instanceof Error ? error.message : 'Unknown publication workflow error';

      // If Supabase returned HTTP 402 or opened the circuit breaker, halt immediately
      // without issuing additional recovery writes or continuing the batch.
      if (isQuotaOrCircuitOpen) {
        console.error('[Editorial Gate] Quota/circuit restriction interrupted scheduled batch', {
          storyId,
          scheduleId,
          reason: classification.reason,
        });
        throw error;
      }

      console.error('[Editorial Gate] Scheduled entry processing failed; publication was not authorized', {
        storyId,
        scheduleId,
        message,
      });

      const ownershipConfirmed =
        Boolean(claimContext.ownedClaimFence) &&
        !(error instanceof ScheduleClaimOwnershipError && !error.ownershipConfirmed);

      if (ownershipConfirmed && claimContext.ownedClaimFence) {
        const ownedFence = claimContext.ownedClaimFence;
        // Release ONLY the claim whose unique fence token this worker proved it owns.
        const { error: resetError } = await withSupabaseBreaker(
          async () => {
            const response = await db
              .from('editorial_schedule')
              .update({ status: 'ready', block_reason: null, updated_at: now.toISOString() } as never)
              .eq('id', scheduleId)
              .eq('status', 'in_progress')
              .eq('block_reason', ownedFence);
            if (response.error) {
              const resetClassification = classifySupabaseError(response.error);
              if (resetClassification.quotaRestricted) {
                throw response.error;
              }
            }
            return response;
          },
          { breaker },
        );
        if (resetError) {
          console.error('[Editorial Gate] Failed to release owned schedule claim after processing error', {
            storyId,
            scheduleId,
            message: resetError.message,
          });
        }
      } else {
        // Conservative ambiguous-failure rule: never release an 'in_progress' claim
        // without proven ownership, so another live worker's active claim cannot be clobbered.
        console.warn('[Editorial Gate] Leaving schedule entry untouched because claim ownership could not be proven', {
          storyId,
          scheduleId,
        });
      }

      if (isAborted) {
        break;
      }

      results.push({
        storyId,
        scheduleId,
        passed: false,
        checks: [{
          name: 'publication_workflow_error',
          passed: false,
          reason: ownershipConfirmed
            ? 'The publication workflow failed before a completed gate decision could be recorded. The entry was returned to ready for a later retry.'
            : 'The publication workflow encountered an unconfirmed claim/ownership failure and left any active claim untouched for lease-expiry recovery.',
        }],
        checkedAt: now.toISOString(),
        triggeredBy: 'cron',
      });
    }
  }

  return results;
}

/**
 * Validate and publish a single schedule entry.
 *
 * Concurrency safety: uses atomic WHERE status='...' on both the schedule
 * update and the story update. If another worker already processed this
 * entry, the updates affect 0 rows and we skip.
 */
async function updateOwnedScheduleRow(
  db: ReturnType<typeof getServiceClient>,
  scheduleId: string,
  ownedFence: string,
  patch: Record<string, unknown>,
  contextLabel: string,
  claimContext: { ownedClaimFence: string | null },
  breaker: DbCircuitBreaker,
  signal?: AbortSignal,
): Promise<void> {
  const updatedRow = await withSupabaseBreaker(
    async () => {
      const { data, error } = await db
        .from('editorial_schedule')
        .update(patch as never)
        .eq('id', scheduleId)
        .eq('status', 'in_progress')
        .eq('block_reason', ownedFence)
        .select('id')
        .maybeSingle();
      if (error) {
        throw error;
      }
      return data ?? null;
    },
    { breaker, signal },
  );

  if (!updatedRow) {
    claimContext.ownedClaimFence = null;
    throw new ScheduleClaimOwnershipError(
      `Lost scheduler claim ownership before ${contextLabel} for schedule entry ${scheduleId}`,
      false,
    );
  }
}

async function validateAndPublishEntry(
  entry: Record<string, unknown>,
  now: Date,
  options: ValidateAndPublishOptions = {},
  claimContext: { ownedClaimFence: string | null } = { ownedClaimFence: null },
): Promise<PublicationGateResult> {
  const db = getServiceClient();
  const storyId = entry.story_id as string;
  const scheduleId = entry.id as string;
  const currentScheduleStatus = entry.status as string;
  const breaker = options.breaker ?? supabaseDbCircuitBreaker;
  const backoffOptions = {
    maxAttempts: options.maxAttempts ?? 2,
    baseDelayMs: options.baseDelayMs ?? 150,
    maxDelayMs: options.maxDelayMs ?? 1_000,
    breaker,
    sleep: options.sleep,
    random: options.random,
    signal: options.signal,
  };

  // ── ATOMIC FENCED CLAIM: transition to 'in_progress' bound to a unique claim token.
  // Only one worker can win WHERE status=currentScheduleStatus AND retrieve the exact
  // fence token back from PostgreSQL. Ambiguous failures leave ownedClaimFence null so
  // this worker cannot clear or overwrite another worker's active claim.
  const claimToken = crypto.randomUUID();
  const claimFence = `__claim:${claimToken}`;
  const claimedEntry = await withBoundedBackoff(async () => {
    const { data, error: claimError } = await db
      .from('editorial_schedule')
      .update({
        status: 'in_progress',
        block_reason: claimFence,
        updated_at: now.toISOString(),
      } as never)
      .eq('id', scheduleId)
      .eq('status', currentScheduleStatus)  // atomic: only if still in expected state
      .select('id, status, block_reason')
      .single();

    if (claimError) {
      // PGRST116 (0 rows updated) means another worker won the CAS transition.
      // Any other error (e.g. HTTP 402, 503, network timeout) propagates ambiguously
      // without setting ownedClaimFence.
      if ((claimError as { code?: string }).code === 'PGRST116') {
        return null;
      }
      throw claimError;
    }
    return (data as { id?: string; status?: string; block_reason?: string | null } | null) ?? null;
  }, backoffOptions);

  if (
    !claimedEntry ||
    claimedEntry.status !== 'in_progress' ||
    claimedEntry.block_reason !== claimFence
  ) {
    // Another worker already claimed, status changed, or returned row did not prove our fence token.
    return {
      storyId,
      scheduleId,
      passed: false,
      checks: [{
        name: 'already_claimed',
        passed: false,
        reason: `Schedule entry already processed by another worker (current status: ${currentScheduleStatus})`,
      }],
      checkedAt: now.toISOString(),
      triggeredBy: 'cron',
    };
  }

  claimContext.ownedClaimFence = claimFence;

  // ── Fetch the story (explicit detail columns + bounded backoff / 402 abort)
  const storyRow = await withBoundedBackoff(async () => {
    const { data, error: storyError } = await db
      .from('stories')
      .select(STORY_DETAIL_COLUMNS)
      .eq('id', storyId)
      .single();
    if (storyError) {
      if ((storyError as { code?: string }).code === 'PGRST116') {
        return null;
      }
      throw storyError;
    }
    return (data as Record<string, unknown> | null) ?? null;
  }, backoffOptions);

  if (!storyRow) {
    const result: PublicationGateResult = {
      storyId,
      scheduleId,
      passed: false,
      checks: [{
        name: 'story_exists',
        passed: false,
        reason: 'Story not found in database',
      }],
      checkedAt: now.toISOString(),
      triggeredBy: 'cron',
    };
    await logGateResult(result, options);
    await updateOwnedScheduleRow(
      db,
      scheduleId,
      claimFence,
      {
        status: 'blocked',
        block_reason: 'Story not found in database',
        blocked_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      'blocking missing story',
      claimContext,
      breaker,
      options.signal,
    );
    return result;
  }

  // ── IDEMPOTENCY GUARD: skip if already published
  if (storyRow.status === 'published') {
    const result: PublicationGateResult = {
      storyId,
      scheduleId,
      passed: true,
      checks: [{
        name: 'already_published',
        passed: true,
        reason: 'Story is already published — skipping',
      }],
      checkedAt: now.toISOString(),
      triggeredBy: 'cron',
    };
    await logGateResult(result, options);
    // Update schedule to 'published' while proving ownership of the claim fence
    await updateOwnedScheduleRow(
      db,
      scheduleId,
      claimFence,
      { status: 'published', block_reason: null, published_at: now.toISOString(), updated_at: now.toISOString() },
      'marking already-published schedule',
      claimContext,
      breaker,
      options.signal,
    );
    return result;
  }

  // ── Convert story row to canonical Story shape for validation
  const story = rowToStory(storyRow);

  // ── Run Canonical Publication Contract (All 12 Gates + Gate 13 Evidence Vault)
  const {
    consumePublicationToken,
    evaluatePublicationContractAsync,
    executePostPublicationEffects,
  } = await import('@/lib/editorial/canonical-publication');

  const schedulerPrincipal = {
    userId: 'system-scheduler',
    email: 'scheduler@breakdown.local',
    name: 'Editorial Scheduler',
    role: 'owner' as const,
    isSuperAdmin: true,
    status: 'active' as const,
    organizationId: null,
  };

  const decision = await evaluatePublicationContractAsync(
    story,
    story,
    schedulerPrincipal,
    {
      scheduleId,
      triggeredBy: 'cron',
      now,
      ...(options.vault ? { vault: options.vault } : {}),
      ...(options.gsrLedger ? { gsrLedger: options.gsrLedger } : {}),
    }
  );

  const result: PublicationGateResult = decision.gateResult || {
    storyId,
    scheduleId,
    passed: decision.allowed,
    checks: decision.allowed
      ? []
      : [
          {
            name: decision.httpStatus === 503 ? 'gsr_ledger_unavailable' : 'canonical_publication_rejected',
            passed: false,
            reason: decision.error || 'Canonical publication contract rejected publication',
          },
        ],
    checkedAt: now.toISOString(),
    triggeredBy: 'cron',
  };

  // ── Log the gate check
  await logGateResult(result, options);

  if (decision.allowed) {
    // Consume any in-process capability token if issued, while relying strictly
    // on the atomic PostgreSQL RPC claim fence rather than an in-memory token.
    if (decision.publicationToken) {
      consumePublicationToken(decision.publicationToken, storyId);
    }

    const publishedAt = now.toISOString();
    const expectedStoryVersion = typeof story.version === 'number' && story.version >= 1 ? story.version : 1;
    const approvedFingerprint =
      decision.updatedStory?.contentFingerprint ??
      story.contentFingerprint ??
      null;

    try {
      const rpcResult = await withSupabaseBreaker(
        async () => {
          const { data, error } = await db.rpc('fn_publish_scheduled_story_fenced', {
            p_schedule_id: scheduleId,
            p_story_id: storyId,
            p_claim_fence: claimFence,
            p_expected_story_version: expectedStoryVersion,
            p_published_at: publishedAt,
            p_updated_by: null,
            p_gold_standard_audit: decision.updatedStory?.goldStandardAudit ?? null,
            p_content_fingerprint: approvedFingerprint,
          });
          if (error) {
            throw error;
          }
          return (data as {
            published?: boolean;
            reason?: string;
            published_at?: string;
          } | null) ?? null;
        },
        { breaker, signal: options.signal },
      );

      if (!rpcResult || (!rpcResult.published && rpcResult.reason === 'claim_ownership_lost')) {
        claimContext.ownedClaimFence = null;
        throw new ScheduleClaimOwnershipError(
          `Lost scheduler claim ownership during atomic story publication for schedule entry ${scheduleId}`,
          false,
        );
      }

      if (!rpcResult.published && rpcResult.reason === 'already_published') {
        result.publishedAt = rpcResult.published_at || publishedAt;
        return result;
      }

      if (!rpcResult.published) {
        throw new Error(`Atomic publication rejected (${rpcResult.reason || 'unknown_reason'})`);
      }

      const effectivePublishedAt = rpcResult.published_at || publishedAt;
      result.publishedAt = effectivePublishedAt;

      executePostPublicationEffects(
        {
          ...(decision.updatedStory ?? story),
          status: 'published',
          publicationStatus: 'published',
          publishedAt: effectivePublishedAt,
          updatedAt: effectivePublishedAt,
        },
        schedulerPrincipal,
        result,
      );
    } catch (publishErr: any) {
      const errClassification = classifySupabaseError(publishErr);
      if (
        publishErr instanceof ScheduleClaimOwnershipError ||
        errClassification.quotaRestricted ||
        publishErr instanceof CircuitBreakerOpenError ||
        options.signal?.aborted ||
        (publishErr instanceof Error && publishErr.name === 'AbortError')
      ) {
        throw publishErr;
      }

      result.passed = false;
      result.checks.push({
        name: 'repository_publish_failed',
        passed: false,
        reason: publishErr?.message || 'Repository rejected publication',
      });
      await logGateResult(result, options);

      await updateOwnedScheduleRow(
        db,
        scheduleId,
        claimFence,
        {
          status: 'blocked',
          block_reason: publishErr?.message || 'Repository rejected publication',
          blocked_at: now.toISOString(),
          updated_at: now.toISOString(),
        },
        'blocking failed repository publish',
        claimContext,
        breaker,
        options.signal,
      );
      return result;
    }
  } else {
    // ── BLOCK the schedule entry (fenced by claim ownership)
    const failedChecks = result.checks.filter(c => !c.passed);
    const blockReason = failedChecks.map(c => c.reason).join('; ') || decision.error || 'Publication gate failed';

    await updateOwnedScheduleRow(
      db,
      scheduleId,
      claimFence,
      {
        status: 'blocked',
        block_reason: blockReason,
        blocked_at: now.toISOString(),
        updated_at: now.toISOString(),
      },
      'blocking failed publication gate',
      claimContext,
      breaker,
      options.signal,
    );

    // Also block the story (revert to review) only after proving schedule claim ownership
    await runBreakerMutation(
      () =>
        db
          .from('stories')
          .update({
            status: 'review',
            block_reason: blockReason,
            blocked_at: now.toISOString(),
            updated_at: now.toISOString(),
          } as never)
          .eq('id', storyId)
          .neq('status', 'published'),  // never un-publish
      breaker,
      options.signal,
    );
  }

  return result;
}

// ─── Weekly Plan ─────────────────────────────────────────────────────────────

export async function getWeeklyPlan(weekStart: string): Promise<WeeklyPlan> {
  const entries = await getScheduleEntries(weekStart);
  const weekEnd = getWeekEnd(weekStart);

  const dayNames = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const slots: WeeklySlot[] = [];

  for (let i = 0; i < 7; i++) {
    const date = addDays(weekStart, i);
    const dayEntries = entries.filter(e => e.slotDate === date);
    slots.push({
      date,
      dayName: dayNames[i],
      dayIndex: i,
      entry: dayEntries[0] || undefined,
    });
  }

  const publishedCount = entries.filter(e => e.status === 'published').length;
  const blockedCount = entries.filter(e => e.status === 'blocked').length;
  const pendingCount = entries.filter(e =>
    ['planned', 'in_progress', 'ready', 'validated'].includes(e.status),
  ).length;

  return {
    weekStart,
    weekEnd,
    slots,
    totalEntries: entries.length,
    publishedCount,
    blockedCount,
    pendingCount,
  };
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function rowToEntry(row: Record<string, unknown>): EditorialScheduleEntry {
  return {
    id: row.id as string,
    storyId: row.story_id as string,
    slotDate: row.slot_date as string,
    slotPosition: row.slot_position as number,
    priority: row.priority as number,
    category: row.category as string,
    rationale: (row.rationale as string) || undefined,
    notes: (row.notes as string) || undefined,
    status: row.status as ScheduleStatus,
    validatedAt: (row.validated_at as string) || undefined,
    publishedAt: (row.published_at as string) || undefined,
    blockedAt: (row.blocked_at as string) || undefined,
    blockReason: (row.block_reason as string) || undefined,
    fallbackScheduleId: (row.fallback_schedule_id as string) || undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function rowToStory(row: Record<string, unknown>) {
  const status = (row.status as string) || 'draft';
  const publicationStatus =
    status === 'published' ? 'published'
    : status === 'scheduled' ? 'scheduled'
    : status === 'review' ? 'review'
    : 'draft';

  return {
    id: row.id as string,
    slug: row.slug as string,
    title: row.title as string,
    headline: (row.headline as string) || (row.title as string),
    summary: (row.summary as string) || '',
    heroImage: (row.hero_image as string) || '',
    author: (row.author as string) || '',
    category: (row.category as string) || '',
    status: status as import('@/types/canonical').StoryStatus,
    publicationStatus: publicationStatus as import('@/types/canonical').PublicationStatus,
    storyType: 'standard' as import('@/types/canonical').StoryType,
    evidenceScore: (row.evidence_score as number) || 0,
    readingTime: (row.reading_time as number) || 0,
    version: typeof row.version === 'number' ? row.version : 1,
    publishedAt: (row.published_at as string) || '',
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
    updatedBy: (row.updated_by as string) || undefined,
    tags: (row.tags as string[]) || [],
    blocks: (row.blocks as import('@/types/canonical').StoryBlock[]) || [],
    sources: (row.sources as import('@/types/canonical').Source[]) || [],
    claims: (row.claims as import('@/types/canonical').Claim[]) || [],
    timeline: (row.timeline as import('@/types/canonical').TimelineEvent[]) || [],
    faq: (row.faq as import('@/types/canonical').FAQItem[]) || [],
    charts: (row.charts as import('@/types/canonical').ChartDef[]) || [],
    relatedStoryIds: (row.related_story_ids as string[]) || [],
    relatedEntityIds: (row.related_entity_ids as string[]) || [],
    relatedTopicIds: (row.related_topic_ids as string[]) || [],
    blockReason: (row.block_reason as string) || undefined,
    goldStandardAudit: (row.gold_standard_audit as any) || undefined,
    contentFingerprint: (row.content_fingerprint as string) || undefined,
  } as import('@/types/canonical').Story;
}

function preserveSupabaseError(prefix: string, err: unknown): Error {
  if (err instanceof CircuitBreakerOpenError) {
    return err;
  }

  const raw = err as {
    message?: unknown;
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    details?: unknown;
    hint?: unknown;
  } | null;

  const baseMessage =
    err instanceof Error
      ? err.message
      : typeof raw?.message === 'string'
        ? raw.message
        : String(err);

  const wrapped = new Error(`${prefix}: ${baseMessage}`, { cause: err });
  if (raw && typeof raw === 'object') {
    if (typeof raw.status === 'number') (wrapped as any).status = raw.status;
    if (typeof raw.statusCode === 'number') (wrapped as any).statusCode = raw.statusCode;
    if (typeof raw.code === 'string') (wrapped as any).code = raw.code;
    if (typeof raw.details === 'string') (wrapped as any).details = raw.details;
    if (typeof raw.hint === 'string') (wrapped as any).hint = raw.hint;
  }
  return wrapped;
}

async function runBreakerMutation(
  mutation: () => PromiseLike<{ error?: unknown } | null | undefined>,
  breaker: DbCircuitBreaker,
  signal?: AbortSignal,
): Promise<void> {
  await withSupabaseBreaker(
    async () => {
      const response = await mutation();
      if (response && response.error) {
        throw response.error;
      }
      return response;
    },
    { breaker, signal },
  );
}

async function logGateResult(
  result: PublicationGateResult,
  options: ValidateAndPublishOptions = {},
): Promise<void> {
  const db = getServiceClient();
  const breaker = options.breaker ?? supabaseDbCircuitBreaker;

  try {
    await withSupabaseBreaker(
      async () => {
        const { error } = await db.from('publication_gate_log').insert({
          story_id: result.storyId,
          schedule_id: result.scheduleId || null,
          gate_result: result.passed ? 'pass' : 'fail',
          checks: result.checks,
          checked_at: result.checkedAt,
          published_at: result.publishedAt || null,
          triggered_by: result.triggeredBy,
        });
        if (error) {
          throw error;
        }
      },
      { breaker, signal: options.signal },
    );
  } catch (err) {
    // A passing gate without a durable audit row is not a publishable decision.
    // Fail closed while preserving HTTP status/code/cause so 402 halts the batch.
    const classification = classifySupabaseError(err);
    const wrapped = preserveSupabaseError(
      `Publication gate audit logging failed for story ${result.storyId}`,
      err,
    );
    const rawErr = err as { status?: unknown; code?: unknown } | null;
    console.error('[Editorial Gate] Failed to persist publication gate result', {
      storyId: result.storyId,
      scheduleId: result.scheduleId || null,
      passed: result.passed,
      status: typeof rawErr?.status === 'number' ? rawErr.status : undefined,
      code: typeof rawErr?.code === 'string' ? rawErr.code : undefined,
      reason: classification.reason,
      quotaRestricted: classification.quotaRestricted,
      message: wrapped.message,
    });
    throw wrapped;
  }
}

function formatDate(d: Date): string {
  return d.toISOString().split('T')[0];
}

function getWeekEnd(weekStart: string): string {
  return addDays(weekStart, 6);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return formatDate(d);
}
