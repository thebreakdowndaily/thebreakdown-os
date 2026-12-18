/**
 * ─── The Breakdown OS — Canonical Publication Authority ─────────────────────
 * Governing Documents:
 *   - Level 1 Editorial Constitution v1.1 (Articles I, III, IV, XI, XIII)
 *   - AGENTS.md (Platform Beta v1.0 — Fail-Closed Publication Authority)
 *
 * Consolidates all publication authority behind ONE server-side contract:
 *   1. Authorization verification ('story.publish')
 *   2. State machine transition verification (canTransition)
 *   3. Publication gate evaluation (11 fail-closed checks)
 *   4. Immutable audit logging
 *   5. Event emission & cache invalidation
 */

import type { Story, StoryStatus } from '@/types/canonical';
import type { Principal } from '@/features/auth/principal';
import { can } from '@/features/auth/policy';
import { canTransition, transitionEditorialState, type EditorialStateRecord } from './workflow-state-machine';
import { validateStoryForPublication, validateStoryForPublicationAsync } from './publication-gate';
import type { PublicationGateResult } from '@/types/editorial-calendar';
import { eventBus } from '@/lib/events/event-bus';
import { getEvidenceVaultService, type EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import {
  CircuitBreakerOpenError,
  classifySupabaseError,
} from '@/lib/resilience/db-circuit-breaker';
import {
  createProductionGsrLedgerService,
  GsrLedgerError,
  type GsrLedgerService,
} from '@/services/editorial/gsr-ledger.service';
import type { GoldStandardAuditRecord } from './gold-standard-review';
import { issuePublicationToken, consumePublicationToken } from './publication-token';

export { issuePublicationToken, consumePublicationToken };

const SYNTHETIC_SCHEDULER_AUDITOR_IDS = new Set([
  'system-scheduler',
  'scheduler@breakdown.local',
  'editorial scheduler',
]);

function hasSyntheticSchedulerAudit(audit?: GoldStandardAuditRecord): boolean {
  if (!audit?.phases) return false;
  return Object.values(audit.phases).some((phase) => {
    const auditorId = phase?.auditorId?.trim().toLowerCase();
    const auditorName = phase?.auditorName?.trim().toLowerCase();
    return Boolean(
      (auditorId && SYNTHETIC_SCHEDULER_AUDITOR_IDS.has(auditorId)) ||
      (auditorName && SYNTHETIC_SCHEDULER_AUDITOR_IDS.has(auditorName))
    );
  });
}

function isMissingGsrSchemaError(err: unknown): boolean {
  const raw = err as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const code = typeof raw?.code === 'string' ? raw.code : undefined;
  const causeCode =
    raw?.cause && typeof (raw.cause as { code?: unknown }).code === 'string'
      ? (raw.cause as { code: string }).code
      : undefined;
  const message = (err instanceof Error ? err.message : String(err || '')).toLowerCase();

  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42703' ||
    causeCode === '42P01' ||
    causeCode === 'PGRST205' ||
    (message.includes('gsr_') && (message.includes('does not exist') || message.includes('schema cache'))) ||
    (message.includes('relation') && message.includes('does not exist'))
  );
}

/**
 * Determines whether publication must verify an authenticated human quorum in the
 * GSR database ledger. Fail-closed across Supabase, preview, staging, and production
 * runtimes even if ENFORCE_AUTHENTICATED_GSR_LEDGER is unset or attempts 'false'.
 */
export function resolveAuthenticatedGsrPolicy(
  options: Pick<PublicationOptions, 'gsrLedger' | 'requireAuthenticatedGsrLedger'> = {},
): {
  enforced: boolean;
  reason: string;
  policyOverrideBlocked: boolean;
} {
  const isSupabaseProvider = process.env.DATA_PROVIDER === 'supabase';
  const isPlatformRuntime =
    process.env.VERCEL_ENV === 'production' ||
    process.env.VERCEL_ENV === 'preview' ||
    process.env.APP_ENV === 'production' ||
    process.env.APP_ENV === 'staging' ||
    (process.env.NODE_ENV === 'production' && !process.env.VITEST);
  const explicitFlag = process.env.ENFORCE_AUTHENTICATED_GSR_LEDGER;

  if (options.gsrLedger || options.requireAuthenticatedGsrLedger) {
    return { enforced: true, reason: 'caller_required', policyOverrideBlocked: false };
  }
  if (explicitFlag === 'true') {
    return { enforced: true, reason: 'env_flag_enabled', policyOverrideBlocked: false };
  }
  if (isSupabaseProvider || isPlatformRuntime) {
    return {
      enforced: true,
      reason: isPlatformRuntime ? 'mandatory_platform_policy' : 'mandatory_supabase_policy',
      policyOverrideBlocked: explicitFlag === 'false',
    };
  }
  return { enforced: false, reason: 'in_memory_test_runtime', policyOverrideBlocked: false };
}

export interface CanonicalPublicationDecision {
  allowed: boolean;
  httpStatus: 200 | 401 | 403 | 409 | 422 | 500 | 503;
  error?: string;
  gateResult?: PublicationGateResult;
  updatedStory?: Story;
  auditRecord?: EditorialStateRecord;
  publicationToken?: string;
}

export interface PublicationOptions {
  scheduleId?: string;
  notes?: string;
  now?: Date;
  triggeredBy?: 'manual' | 'cron' | 'fallback';
  vault?: EvidenceVaultService;
  gsrLedger?: GsrLedgerService;
  requireAuthenticatedGsrLedger?: boolean;
}

/**
 * Evaluates whether a story can transition to 'published' under the canonical publication contract.
 * Asynchronously checks all 12 publication gates AND Gate 13 (Evidence Vault Reconstructibility).
 */
export async function evaluatePublicationContractAsync(
  existingStory: Story | undefined,
  targetStory: Story,
  principal: Principal | null | undefined,
  options: PublicationOptions = {}
): Promise<CanonicalPublicationDecision> {
  const now = options.now || new Date();

  // 1. Authentication Check
  if (!principal) {
    return {
      allowed: false,
      httpStatus: 401,
      error: 'Authentication required to publish stories.',
    };
  }

  // 2. Authorization Check (Role must hold 'story.publish')
  if (!can(principal, 'story.publish')) {
    return {
      allowed: false,
      httpStatus: 403,
      error: `Forbidden: Principal with role '${principal.role}' cannot publish stories. Editor role or higher required.`,
    };
  }

  // 3. Workflow State Transition Check
  const fromStatus: StoryStatus = existingStory?.status || (targetStory.status !== 'published' ? targetStory.status : 'draft');
  const isEligiblePrePublication = fromStatus === 'scheduled' || fromStatus === 'review' || fromStatus === 'fact_check' || fromStatus === 'published';
  const isValidTransition = isEligiblePrePublication || canTransition(fromStatus as any, 'published');

  if (!isValidTransition) {
    return {
      allowed: false,
      httpStatus: 409,
      error: `Invalid workflow transition: Cannot transition story from '${fromStatus}' to 'published'. Story must pass through editorial review and approval before publication.`,
    };
  }

  // 4. Publication Gate Check (All 12 editorial gates + Gate 13 Evidence Vault)
  let effectiveTargetStory: Story = targetStory;
  if (hasSyntheticSchedulerAudit(targetStory.goldStandardAudit)) {
    return {
      allowed: false,
      httpStatus: 422,
      error: 'Synthetic scheduler principal cannot satisfy human Gold Standard Review approval.',
    };
  }

  const gsrPolicy = resolveAuthenticatedGsrPolicy(options);
  if (gsrPolicy.policyOverrideBlocked) {
    return {
      allowed: false,
      httpStatus: 503,
      error:
        'RELEASE_BLOCKER_GSR_POLICY_VIOLATION: Authenticated GSR reviewer ledger cannot be disabled in Supabase, staging, or production runtimes.',
    };
  }

  if (gsrPolicy.enforced) {
    let gsrLedger = options.gsrLedger;
    if (!gsrLedger) {
      try {
        gsrLedger = createProductionGsrLedgerService();
      } catch (err: any) {
        return {
          allowed: false,
          httpStatus: 503,
          error: `RELEASE_BLOCKER_GSR_CONFIG_MISSING: Authenticated GSR ledger unavailable: ${err?.message || 'configuration error'}`,
        };
      }
    }

    let ledgerVerification: Awaited<ReturnType<GsrLedgerService['verifyStoryForPublication']>>;
    try {
      ledgerVerification = await gsrLedger.verifyStoryForPublication(targetStory);
    } catch (err) {
      const classification = classifySupabaseError(err);
      if (err instanceof CircuitBreakerOpenError || classification.quotaRestricted) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err || 'unknown');
      if (isMissingGsrSchemaError(err)) {
        return {
          allowed: false,
          httpStatus: 503,
          error: `RELEASE_BLOCKER_GSR_SCHEMA_MISSING: Required authenticated GSR ledger tables (migrations 20261216161710 / 20261216161804) are unavailable: ${message}`,
        };
      }
      if (err instanceof GsrLedgerError && err.httpStatus >= 400 && err.httpStatus < 500) {
        if (err.httpStatus === 402) {
          throw err;
        }
        const mappedStatus: CanonicalPublicationDecision['httpStatus'] =
          err.httpStatus === 401 || err.httpStatus === 403 || err.httpStatus === 409 || err.httpStatus === 422
            ? err.httpStatus
            : 422;
        return {
          allowed: false,
          httpStatus: mappedStatus,
          error: `Authenticated Gold Standard Review verification rejected: ${message}`,
        };
      }
      return {
        allowed: false,
        httpStatus: 503,
        error: `RELEASE_BLOCKER_GSR_LEDGER_UNAVAILABLE: Authenticated GSR ledger verification failed: ${message}`,
      };
    }

    if (!ledgerVerification.verified || !ledgerVerification.projectedAuditRecord) {
      return {
        allowed: false,
        httpStatus: 422,
        error: `Authenticated Gold Standard Review quorum failed: ${ledgerVerification.violations.join('; ')}`,
      };
    }

    effectiveTargetStory = {
      ...targetStory,
      goldStandardAudit: ledgerVerification.projectedAuditRecord,
      contentFingerprint: ledgerVerification.projectedAuditRecord.contentFingerprint,
    };
  }

  const storyToValidate: Story = {
    ...effectiveTargetStory,
    status: fromStatus === 'draft' ? 'draft' : (fromStatus === 'published' ? 'scheduled' : fromStatus),
  };

  const gateInput = {
    storyId: targetStory.id,
    scheduleId: options.scheduleId,
    triggeredBy: options.triggeredBy || ('manual' as const),
  };

  let vault = options.vault;
  let vaultInitError: string | undefined;
  if (!vault) {
    try {
      vault = getEvidenceVaultService();
    } catch (err: any) {
      vaultInitError = err?.message || 'Evidence Vault service failed to initialize';
    }
  }

  const gateResult = await validateStoryForPublicationAsync(
    gateInput,
    storyToValidate,
    vault,
    now,
    vaultInitError ? { vaultInitError } : undefined
  );

  if (!gateResult.passed) {
    const failedChecks = gateResult.checks.filter(c => !c.passed);
    const failureSummary = failedChecks.map(c => `${c.name}: ${c.reason}`).join('; ');
    return {
      allowed: false,
      httpStatus: 422,
      error: `Publication gate failed: ${failureSummary}`,
      gateResult,
    };
  }

  // 5. Build Audited Story & Record State Machine Transition
  const publishedAt = targetStory.publishedAt || existingStory?.publishedAt || now.toISOString();

  const updatedStory: Story = {
    ...effectiveTargetStory,
    status: 'published',
    publicationStatus: 'published',
    publishedAt,
    updatedAt: now.toISOString(),
    updatedBy: principal.userId,
  };

  const initialRecord: EditorialStateRecord = {
    storyId: targetStory.id,
    currentStage: (fromStatus === 'review' || fromStatus === 'fact_check') ? 'gold_standard_review' : (fromStatus as any),
    ownerId: targetStory.author || principal.userId,
    auditTrail: [],
    blockingIssues: [],
    updatedAt: now.toISOString(),
  };

  const transitionRes = transitionEditorialState(
    initialRecord,
    'published' as any,
    principal.userId,
    principal.role,
    options.notes || `Published via Canonical Publication Contract by ${principal.name}`
  );

  const publicationToken = issuePublicationToken(targetStory.id, {
    expectedVersion: existingStory?.version,
    expectedContentFingerprint: updatedStory.contentFingerprint,
  });

  return {
    allowed: true,
    httpStatus: 200,
    gateResult,
    updatedStory,
    auditRecord: transitionRes.record,
    publicationToken,
  };
}

/**
 * Synchronous backward-compatible evaluator (runs synchronous gates 1-12).
 * Note: evaluatePublicationContractAsync should be preferred to enforce Evidence Gate 13.
 */
export function evaluatePublicationContract(
  existingStory: Story | undefined,
  targetStory: Story,
  principal: Principal | null | undefined,
  options: PublicationOptions = {}
): CanonicalPublicationDecision {
  const now = options.now || new Date();

  // 1. Authentication Check
  if (!principal) {
    return {
      allowed: false,
      httpStatus: 401,
      error: 'Authentication required to publish stories.',
    };
  }

  // 2. Authorization Check (Role must hold 'story.publish')
  if (!can(principal, 'story.publish')) {
    return {
      allowed: false,
      httpStatus: 403,
      error: `Forbidden: Principal with role '${principal.role}' cannot publish stories. Editor role or higher required.`,
    };
  }

  // 3. Workflow State Transition Check
  const fromStatus: StoryStatus = existingStory?.status || (targetStory.status !== 'published' ? targetStory.status : 'draft');
  const isEligiblePrePublication = fromStatus === 'scheduled' || fromStatus === 'review' || fromStatus === 'fact_check' || fromStatus === 'published';
  const isValidTransition = isEligiblePrePublication || canTransition(fromStatus as any, 'published');

  if (!isValidTransition) {
    return {
      allowed: false,
      httpStatus: 409,
      error: `Invalid workflow transition: Cannot transition story from '${fromStatus}' to 'published'. Story must pass through editorial review and approval before publication.`,
    };
  }

  // 4. Publication Gate Check (Gates 1-12)
  const storyToValidate: Story = {
    ...targetStory,
    status: fromStatus === 'draft' ? 'draft' : (fromStatus === 'published' ? 'scheduled' : fromStatus),
  };

  const gateInput = {
    storyId: targetStory.id,
    scheduleId: options.scheduleId,
    triggeredBy: options.triggeredBy || ('manual' as const),
  };

  const gateResult = validateStoryForPublication(gateInput, storyToValidate, now);

  if (!gateResult.passed) {
    const failedChecks = gateResult.checks.filter(c => !c.passed);
    const failureSummary = failedChecks.map(c => `${c.name}: ${c.reason}`).join('; ');
    return {
      allowed: false,
      httpStatus: 422,
      error: `Publication gate failed: ${failureSummary}`,
      gateResult,
    };
  }

  const publishedAt = targetStory.publishedAt || existingStory?.publishedAt || now.toISOString();

  const updatedStory: Story = {
    ...targetStory,
    status: 'published',
    publicationStatus: 'published',
    publishedAt,
    updatedAt: now.toISOString(),
    updatedBy: principal.userId,
  };

  const initialRecord: EditorialStateRecord = {
    storyId: targetStory.id,
    currentStage: (fromStatus === 'review' || fromStatus === 'fact_check') ? 'gold_standard_review' : (fromStatus as any),
    ownerId: targetStory.author || principal.userId,
    auditTrail: [],
    blockingIssues: [],
    updatedAt: now.toISOString(),
  };

  const transitionRes = transitionEditorialState(
    initialRecord,
    'published' as any,
    principal.userId,
    principal.role,
    options.notes || `Published via Canonical Publication Contract by ${principal.name}`
  );

  // Synchronous evaluator is a pre-flight / dry-run check only (Gates 1-12).
  // It does NOT evaluate Gate 13 (Evidence Vault) and must NEVER issue a
  // publication token. Authoritative publication transitions require
  // evaluatePublicationContractAsync.
  return {
    allowed: true,
    httpStatus: 200,
    gateResult,
    updatedStory,
    auditRecord: transitionRes.record,
    publicationToken: undefined,
  };
}

/**
 * Executes post-publication side-effects (eventBus emission, ISR cache invalidation).
 */
export function executePostPublicationEffects(
  story: Story,
  principal: Principal,
  gateResult?: PublicationGateResult
): void {
  // 1. Emit publication event
  try {
    eventBus.publish({
      type: 'story:published',
      payload: {
        storyId: story.id,
        slug: story.slug,
        title: story.title,
        publishedAt: story.publishedAt,
        author: story.author,
        publisherId: principal.userId,
        gatePassed: gateResult?.passed ?? true,
      },
    });
  } catch (err) {
    console.error('[CanonicalPublication] Failed to publish event:', err);
  }

  // 2. Best-effort asynchronous Next.js ISR cache invalidation (not a durable retry queue;
  // publication has already committed above, so failures are logged structurally without failing the HTTP response)
  void (async () => {
    try {
      const { invalidatePublicStoryCaches } = await import('@/lib/cache/revalidation');
      await invalidatePublicStoryCaches({
        slug: story.slug,
        relatedTopicIds: story.relatedTopicIds,
        category: story.category,
      });
    } catch (err) {
      console.error('[CanonicalPublication] Post-publication cache invalidation failed:', {
        storyId: story.id,
        slug: story.slug,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
