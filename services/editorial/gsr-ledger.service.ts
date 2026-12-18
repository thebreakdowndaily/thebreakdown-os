/**
 * ─── The Breakdown OS — Authenticated GSR Ledger Service (Issue #181) ──────────
 * Server-side service binding Gold Standard Review profiles, story assignments,
 * and append-only review events to authenticated Supabase Auth principals.
 *
 * Security invariants:
 * - Reviewer identity (`reviewerUserId`) is derived strictly from server-verified `Principal.userId`.
 * - Reviewer profile approval/suspension/revocation requires `managing_editor` or `owner`.
 * - Self-approval of one's own reviewer profile is strictly rejected.
 * - Material edits invalidate prior assignments and review events via `contentFingerprint`.
 * - Production mode fails closed if Supabase credentials are missing (never uses memory fallback).
 */

import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { resolveServerSupabaseConfig } from '@/supabase/client';
import {
  CircuitBreakerOpenError,
  classifySupabaseError,
  supabaseDbCircuitBreaker,
  withSupabaseBreaker,
} from '@/lib/resilience/db-circuit-breaker';
import type { Principal } from '@/features/auth/principal';
import type { Story } from '@/types/canonical';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import type { GoldStandardAuditRecord, ReviewPhaseId } from '@/lib/editorial/gold-standard-review';
import {
  createHistoricalBackfillPhase6Evidence,
  createPhase6MachineEvidence,
  evaluateAuthenticatedGsrQuorum,
  normalizeDisciplinePerspective,
  PHASE6_EVIDENCE_CREATION_STAGES,
  PHASE_REQUIRED_PROFILE_TYPES,
  projectAuditRecordFromAuthenticatedQuorum,
  tryCanonicalizePhase6UtcTimestamp,
  validateConflictOfInterestDeclaration,
  validatePhaseCriteriaResponses,
  validateReviewerSubmissionEligibility,
  type AppendOnlyReviewEvent,
  type AuthenticatedGsrQuorumResult,
  type Phase6MachineEvidenceRecord,
  type Phase6ProductionRunMetadata,
  type ReviewAssignmentStatus,
  type ReviewDecision,
  type ReviewEventAction,
  type ReviewerProfile,
  type ReviewerProfileType,
  type ReviewerVerificationState,
  type StoryReviewAssignment,
} from '@/lib/editorial/gsr-governance';

export interface Phase6EvidenceBundle {
  evidence: Phase6MachineEvidenceRecord | null;
  productionRun: Phase6ProductionRunMetadata | null;
  expectedStoryVersion: number;
  expectedContentRevision: number;
}

export interface GsrLedgerRepository {
  listProfiles(): Promise<ReviewerProfile[]>;
  getProfileById(id: string): Promise<ReviewerProfile | null>;
  upsertProfile(profile: ReviewerProfile): Promise<ReviewerProfile>;
  listAssignmentsForStory(storyId: string): Promise<StoryReviewAssignment[]>;
  getAssignmentById(id: string): Promise<StoryReviewAssignment | null>;
  createAssignment(assignment: StoryReviewAssignment): Promise<StoryReviewAssignment>;
  updateAssignmentStatus(id: string, status: ReviewAssignmentStatus): Promise<void>;
  revokeAssignmentsForProfile(profileId: string): Promise<void>;
  listEventsForStory(storyId: string): Promise<AppendOnlyReviewEvent[]>;
  listEventActionsForStory?(storyId: string): Promise<ReviewEventAction[]>;
  insertEvent(event: AppendOnlyReviewEvent & { idempotencyKey?: string }): Promise<AppendOnlyReviewEvent>;
  submitAssignmentEvent?(params: {
    event: AppendOnlyReviewEvent & { idempotencyKey?: string };
    nextAssignmentStatus: ReviewAssignmentStatus;
    expectedStoryId: string;
    expectedFingerprint: string;
  }): Promise<{
    event: AppendOnlyReviewEvent;
    idempotent: boolean;
    assignmentStatus: ReviewAssignmentStatus;
  }>;
  adjudicateReviewEvent?(params: {
    targetEventId: string;
    storyId: string;
    phaseId: ReviewPhaseId;
    assignmentId: string;
    actionKind: 'superseded' | 'revoked';
    actorUserId: string;
    actorRole: string;
    reason: string;
    replacementEventId?: string;
    idempotencyKey?: string;
  }): Promise<{ action: ReviewEventAction; idempotent: boolean }>;
  getPhase6MachineEvidenceBundle?(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
    storyContentRevision?: number,
  ): Promise<Phase6EvidenceBundle>;
  recordServerPhase6MachineEvidence?(params: {
    story: Story;
    jobRunId: string;
    recordedByUserId: string;
  }): Promise<Phase6MachineEvidenceRecord>;
  backfillServerPhase6MachineEvidence?(params: {
    story: Story;
    jobRunId: string;
    actorUserId: string;
    reason: string;
  }): Promise<Phase6MachineEvidenceRecord>;
}

export class GsrLedgerError extends Error {
  public readonly status?: number;
  public readonly statusCode?: number;
  public readonly code?: string;

  constructor(
    message: string,
    public readonly httpStatus: 400 | 401 | 402 | 403 | 404 | 409 | 422 | 503,
    options?: { cause?: unknown; code?: string; status?: number }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'GsrLedgerError';
    this.code = options?.code;
    this.status = options?.status ?? httpStatus;
    this.statusCode = this.status;
  }
}

export const GSR_PROFILE_COLUMNS =
  'id, user_id, display_name, profile_type, discipline_or_perspective, verification_state, approved_by_user_id, approved_at, revoked_by_user_id, revoked_at, revocation_reason, created_at, updated_at';

export const GSR_ASSIGNMENT_COLUMNS =
  'id, story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status, assigned_at, expires_at';

export const GSR_EVENT_COLUMNS =
  'id, assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, discipline_or_perspective, content_fingerprint, reviewed_version, decision, event_kind, criteria_responses, notes, conflict_of_interest_declared, superseded_event_id, created_at';

export const GSR_EVENT_ACTION_COLUMNS =
  'id, target_event_id, story_id, phase_id, assignment_id, action_kind, actor_user_id, actor_role, reason, replacement_event_id, idempotency_key, created_at';

export const GSR_PHASE6_EVIDENCE_COLUMNS =
  'id, job_run_id, production_run_version, run_stage_at_execution, story_id, story_version, story_content_revision, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics, thresholds, execution_source, recorded_by_user_id, backfill_reason, backfill_actor_user_id, created_at';

function mapRpcError(prefix: string, err: unknown): never {
  if (err instanceof GsrLedgerError || err instanceof CircuitBreakerOpenError) {
    throw err;
  }
  const raw = err as { message?: unknown; code?: unknown; status?: unknown } | null;
  const code = typeof raw?.code === 'string' ? raw.code : undefined;
  const message =
    err instanceof Error
      ? err.message
      : typeof raw?.message === 'string'
        ? raw.message
        : String(err || 'unknown');

  if (code === '42501') {
    throw new GsrLedgerError(`${prefix}: ${message}`, 403, { cause: err, code, status: 403 });
  }
  if (code === 'P0002') {
    throw new GsrLedgerError(`${prefix}: ${message}`, 404, { cause: err, code, status: 404 });
  }
  if (code === '23505' || code === '40001') {
    throw new GsrLedgerError(`${prefix}: ${message}`, 409, { cause: err, code, status: 409 });
  }
  if (code === '23514' || code === '22000' || code === '22023' || code === '23503') {
    throw new GsrLedgerError(`${prefix}: ${message}`, 422, { cause: err, code, status: 422 });
  }
  throwGsrSupabaseError(prefix, err);
}

function throwGsrSupabaseError(prefix: string, err: unknown): never {
  if (err instanceof CircuitBreakerOpenError) {
    throw err;
  }
  const classification = classifySupabaseError(err);
  const raw = err as { message?: unknown; code?: unknown; status?: unknown } | null;
  const message =
    err instanceof Error
      ? err.message
      : typeof raw?.message === 'string'
        ? raw.message
        : String(err || 'unknown');
  const code = typeof raw?.code === 'string' ? raw.code : undefined;
  const status = typeof raw?.status === 'number' ? raw.status : undefined;
  const httpStatus = classification.quotaRestricted ? 402 : 503;
  throw new GsrLedgerError(`${prefix}: ${message}`, httpStatus, {
    cause: err,
    code,
    status: status ?? httpStatus,
  });
}

/**
 * In-memory GSR ledger repository for unit/integration tests ONLY.
 */
export class InMemoryGsrLedgerRepository implements GsrLedgerRepository {
  private profiles = new Map<string, ReviewerProfile>();
  private assignments = new Map<string, StoryReviewAssignment>();
  private events: Array<AppendOnlyReviewEvent & { idempotencyKey?: string }> = [];
  private eventActions: ReviewEventAction[] = [];
  private productionRuns = new Map<string, Phase6ProductionRunMetadata>();
  private storyVersions = new Map<string, number>();
  private storyContentRevisions = new Map<string, number>();
  private phase6Evidence: Phase6MachineEvidenceRecord[] = [];

  upsertProductionRun(run: Phase6ProductionRunMetadata): Phase6ProductionRunMetadata {
    const saved = { ...run };
    this.productionRuns.set(saved.id, saved);
    return { ...saved };
  }

  getProductionRun(jobRunId: string): Phase6ProductionRunMetadata | null {
    const found = this.productionRuns.get(jobRunId);
    return found ? { ...found } : null;
  }

  setStoryVersion(storyId: string, version: number): void {
    this.storyVersions.set(storyId, version);
  }

  getStoryVersion(storyId: string, fallback = 1): number {
    return this.storyVersions.get(storyId) ?? fallback;
  }

  setStoryContentRevision(storyId: string, contentRevision: number): void {
    this.storyContentRevisions.set(storyId, contentRevision);
  }

  getStoryContentRevision(storyId: string, fallback = 1): number {
    return this.storyContentRevisions.get(storyId) ?? fallback;
  }

  async listProfiles(): Promise<ReviewerProfile[]> {
    return Array.from(this.profiles.values());
  }

  async getProfileById(id: string): Promise<ReviewerProfile | null> {
    return this.profiles.get(id) ?? null;
  }

  async upsertProfile(profile: ReviewerProfile): Promise<ReviewerProfile> {
    const existing = Array.from(this.profiles.values()).find(
      candidate => candidate.userId === profile.userId && candidate.profileType === profile.profileType,
    );
    const saved: ReviewerProfile = existing
      ? { ...profile, id: existing.id, createdAt: existing.createdAt }
      : { ...profile };
    this.profiles.set(saved.id, saved);
    return { ...saved };
  }

  async listAssignmentsForStory(storyId: string): Promise<StoryReviewAssignment[]> {
    return Array.from(this.assignments.values()).filter(a => a.storyId === storyId);
  }

  async getAssignmentById(id: string): Promise<StoryReviewAssignment | null> {
    return this.assignments.get(id) ?? null;
  }

  async createAssignment(assignment: StoryReviewAssignment): Promise<StoryReviewAssignment> {
    this.assignments.set(assignment.id, { ...assignment });
    return { ...assignment };
  }

  async updateAssignmentStatus(id: string, status: ReviewAssignmentStatus): Promise<void> {
    const existing = this.assignments.get(id);
    if (existing) {
      this.assignments.set(id, { ...existing, status });
    }
  }

  async revokeAssignmentsForProfile(profileId: string): Promise<void> {
    for (const [id, assignment] of this.assignments.entries()) {
      if (assignment.reviewerProfileId === profileId && assignment.status === 'assigned') {
        this.assignments.set(id, { ...assignment, status: 'revoked' });
      }
    }
  }

  async listEventsForStory(storyId: string): Promise<AppendOnlyReviewEvent[]> {
    return this.events.filter(e => e.storyId === storyId).map(e => ({ ...e }));
  }

  async listEventActionsForStory(storyId: string): Promise<ReviewEventAction[]> {
    return this.eventActions.filter(a => a.storyId === storyId).map(a => ({ ...a }));
  }

  async insertEvent(
    event: AppendOnlyReviewEvent & { idempotencyKey?: string }
  ): Promise<AppendOnlyReviewEvent> {
    if (event.idempotencyKey) {
      const existing = this.events.find(e => e.idempotencyKey === event.idempotencyKey);
      if (existing) return { ...existing };
    }
    const profile = this.profiles.get(event.reviewerProfileId);
    const persisted: AppendOnlyReviewEvent & { idempotencyKey?: string } = {
      ...event,
      disciplineOrPerspective: event.disciplineOrPerspective ?? profile?.disciplineOrPerspective,
    };
    this.events.push(persisted);
    return { ...persisted };
  }

  async submitAssignmentEvent(params: {
    event: AppendOnlyReviewEvent & { idempotencyKey?: string };
    nextAssignmentStatus: ReviewAssignmentStatus;
    expectedStoryId: string;
    expectedFingerprint: string;
  }): Promise<{
    event: AppendOnlyReviewEvent;
    idempotent: boolean;
    assignmentStatus: ReviewAssignmentStatus;
  }> {
    const { event, nextAssignmentStatus, expectedStoryId, expectedFingerprint } = params;
    const assignment = this.assignments.get(event.assignmentId);
    if (!assignment) {
      throw new GsrLedgerError('Review assignment not found.', 404);
    }
    if (assignment.reviewerUserId !== event.reviewerUserId) {
      throw new GsrLedgerError('Assignment is bound to a different reviewer identity.', 403);
    }

    if (event.idempotencyKey) {
      const existing = this.events.find(e => e.idempotencyKey === event.idempotencyKey);
      if (existing) {
        if (existing.assignmentId !== event.assignmentId || existing.reviewerUserId !== event.reviewerUserId) {
          throw new GsrLedgerError('Idempotency key already used for another assignment or reviewer.', 409);
        }
        if (
          existing.decision !== event.decision ||
          existing.conflictOfInterestDeclared !== event.conflictOfInterestDeclared
        ) {
          throw new GsrLedgerError('Idempotency key payload mismatch for existing submission.', 409);
        }
        return {
          event: { ...existing },
          idempotent: true,
          assignmentStatus: assignment.status,
        };
      }
    }

    if (assignment.status !== 'assigned') {
      throw new GsrLedgerError(`Assignment status "${assignment.status}" is not open for submission.`, 409);
    }
    if (assignment.storyId !== expectedStoryId || assignment.contentFingerprint !== expectedFingerprint) {
      throw new GsrLedgerError('Assignment no longer matches story or content fingerprint.', 409);
    }

    const isTerminal = event.decision === 'pass' || event.decision === 'fail' || event.conflictOfInterestDeclared;
    if (
      isTerminal &&
      this.events.some(
        e =>
          e.assignmentId === event.assignmentId &&
          e.eventKind === 'submitted' &&
          (e.decision === 'pass' || e.decision === 'fail' || e.conflictOfInterestDeclared)
      )
    ) {
      throw new GsrLedgerError('Assignment already has a terminal review event.', 409);
    }

    const profile = this.profiles.get(assignment.reviewerProfileId);
    const persisted: AppendOnlyReviewEvent & { idempotencyKey?: string } = {
      ...event,
      disciplineOrPerspective: event.disciplineOrPerspective ?? profile?.disciplineOrPerspective,
    };
    this.events.push(persisted);
    if (nextAssignmentStatus !== assignment.status) {
      this.assignments.set(assignment.id, { ...assignment, status: nextAssignmentStatus });
    }
    return {
      event: { ...persisted },
      idempotent: false,
      assignmentStatus: nextAssignmentStatus,
    };
  }

  async adjudicateReviewEvent(params: {
    targetEventId: string;
    storyId: string;
    phaseId: ReviewPhaseId;
    assignmentId: string;
    actionKind: 'superseded' | 'revoked';
    actorUserId: string;
    actorRole: string;
    reason: string;
    replacementEventId?: string;
    idempotencyKey?: string;
  }): Promise<{ action: ReviewEventAction; idempotent: boolean }> {
    const target = this.events.find(e => e.id === params.targetEventId);
    if (!target) {
      throw new GsrLedgerError('Target review event not found.', 404);
    }
    if (target.reviewerUserId === params.actorUserId) {
      throw new GsrLedgerError('Reviewers cannot adjudicate or clear their own review event.', 403);
    }
    if (params.idempotencyKey) {
      const existing = this.eventActions.find(a => a.idempotencyKey === params.idempotencyKey);
      if (existing) {
        const cleanReason = params.reason.trim();
        if (
          existing.targetEventId !== params.targetEventId ||
          existing.actorUserId !== params.actorUserId ||
          existing.actionKind !== params.actionKind ||
          existing.reason.trim() !== cleanReason ||
          (existing.replacementEventId ?? undefined) !== (params.replacementEventId ?? undefined)
        ) {
          throw new GsrLedgerError(
            'Idempotency key already used for a different adjudication payload.',
            409,
          );
        }
        return { action: { ...existing }, idempotent: true };
      }
    }

    const action: ReviewEventAction = {
      id: crypto.randomUUID(),
      targetEventId: target.id,
      storyId: target.storyId,
      phaseId: target.phaseId,
      assignmentId: target.assignmentId,
      actionKind: params.actionKind,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      reason: params.reason.trim(),
      replacementEventId: params.replacementEventId,
      idempotencyKey: params.idempotencyKey,
      createdAt: new Date().toISOString(),
    };
    this.eventActions.push(action);

    const assignment = this.assignments.get(target.assignmentId);
    if (assignment && assignment.status !== 'revoked') {
      this.assignments.set(assignment.id, { ...assignment, status: 'revoked' });
    }

    return { action: { ...action }, idempotent: false };
  }

  async getPhase6MachineEvidenceBundle(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
    storyContentRevision = 1,
  ): Promise<Phase6EvidenceBundle> {
    const effectiveStoryVersion = this.storyVersions.get(storyId) ?? storyVersion;
    const effectiveContentRevision = this.storyContentRevisions.get(storyId) ?? storyContentRevision;
    const matching = this.phase6Evidence
      .filter(
        r =>
          r.storyId === storyId &&
          r.contentFingerprint === contentFingerprint &&
          r.storyContentRevision === effectiveContentRevision,
      )
      .sort((a, b) => {
        const aTrusted =
          a.executionSource === 'server_machine_execution' && a.runStageAtExecution === 'awaiting_human_approval';
        const bTrusted =
          b.executionSource === 'server_machine_execution' && b.runStageAtExecution === 'awaiting_human_approval';
        if (aTrusted !== bTrusted) return aTrusted ? -1 : 1;
        if (a.executionSource !== b.executionSource) {
          return a.executionSource === 'server_machine_execution' ? -1 : 1;
        }
        return Date.parse(b.executedAt) - Date.parse(a.executedAt);
      });
    const latestForStory = this.phase6Evidence
      .filter(r => r.storyId === storyId)
      .sort((a, b) => Date.parse(b.executedAt) - Date.parse(a.executedAt));

    const selected = matching[0] ?? latestForStory[0] ?? null;
    if (!selected) {
      return {
        evidence: null,
        productionRun: null,
        expectedStoryVersion: effectiveStoryVersion,
        expectedContentRevision: effectiveContentRevision,
      };
    }

    const run = this.productionRuns.get(selected.jobRunId) ?? null;
    return {
      evidence: {
        ...selected,
        metrics: { ...selected.metrics },
        thresholds: { ...selected.thresholds },
      },
      productionRun: run ? { ...run } : null,
      expectedStoryVersion: effectiveStoryVersion,
      expectedContentRevision: effectiveContentRevision,
    };
  }

  async recordServerPhase6MachineEvidence(params: {
    story: Story;
    jobRunId: string;
    recordedByUserId: string;
  }): Promise<Phase6MachineEvidenceRecord> {
    const { story, jobRunId, recordedByUserId } = params;
    const run = this.productionRuns.get(jobRunId);
    if (!run) {
      throw new GsrLedgerError(
        `Production run "${jobRunId}" not found for recording Phase 6 machine evidence.`,
        404,
      );
    }
    if (run.storyId && run.storyId !== story.id) {
      throw new GsrLedgerError(
        `Production run "${jobRunId}" belongs to story "${run.storyId}", not "${story.id}".`,
        422,
      );
    }
    if (!PHASE6_EVIDENCE_CREATION_STAGES.has(run.stage)) {
      throw new GsrLedgerError(
        `Production run "${jobRunId}" in stage "${run.stage}" is not eligible for Phase 6 evidence.`,
        422,
      );
    }

    const storyVersion = this.storyVersions.get(story.id) ?? story.version ?? 1;
    const storyContentRevision = this.storyContentRevisions.get(story.id) ?? story.contentRevision ?? 1;
    const record = createPhase6MachineEvidence(story, {
      jobRunId: run.id,
      productionRunVersion: run.version,
      runStageAtExecution: run.stage,
      storyVersion,
      storyContentRevision,
      recordedByUserId,
    });
    const copy: Phase6MachineEvidenceRecord = {
      ...record,
      metrics: { ...record.metrics },
      thresholds: { ...record.thresholds },
    };
    this.phase6Evidence.push(copy);
    return { ...copy, metrics: { ...copy.metrics }, thresholds: { ...copy.thresholds } };
  }

  async backfillServerPhase6MachineEvidence(params: {
    story: Story;
    jobRunId: string;
    actorUserId: string;
    reason: string;
  }): Promise<Phase6MachineEvidenceRecord> {
    const { story, jobRunId, actorUserId, reason } = params;
    const cleanReason = reason.trim();
    if (cleanReason.length < 5) {
      throw new GsrLedgerError('Historical Phase 6 backfill requires an explanatory reason (>= 5 characters).', 422);
    }
    const run = this.productionRuns.get(jobRunId);
    if (!run) {
      throw new GsrLedgerError(`Production run "${jobRunId}" not found for historical Phase 6 backfill.`, 404);
    }
    if (run.storyId && run.storyId !== story.id) {
      throw new GsrLedgerError(`Production run "${jobRunId}" belongs to story "${run.storyId}", not "${story.id}".`, 422);
    }
    if (!['awaiting_human_approval', 'published', 'blocked'].includes(run.stage)) {
      throw new GsrLedgerError(`Production run "${jobRunId}" in stage "${run.stage}" cannot be backfilled.`, 422);
    }
    const storyVersion = this.storyVersions.get(story.id) ?? story.version ?? 1;
    const storyContentRevision = this.storyContentRevisions.get(story.id) ?? story.contentRevision ?? 1;
    if (this.phase6Evidence.some(e => e.jobRunId === jobRunId && e.storyVersion === storyVersion)) {
      throw new GsrLedgerError(
        `Historical Phase 6 backfill cannot overwrite or duplicate existing evidence for run "${jobRunId}" story version ${storyVersion}.`,
        409,
      );
    }
    const record = createHistoricalBackfillPhase6Evidence(story, {
      jobRunId: run.id,
      productionRunVersion: run.version,
      runStageAtExecution: run.stage,
      storyVersion,
      storyContentRevision,
      actorUserId,
      backfillReason: cleanReason,
    });
    this.phase6Evidence.push(record);
    return {
      ...record,
      metrics: { ...record.metrics },
      thresholds: { ...record.thresholds },
    };
  }

  /** Test helper ONLY for seeding pre-existing/tampered DB rows to test fail-closed verification. */
  seedPhase6MachineEvidenceRowForTest(record: Phase6MachineEvidenceRecord): void {
    this.phase6Evidence.push({
      ...record,
      metrics: { ...record.metrics },
      thresholds: { ...record.thresholds },
    });
  }
}

/**
 * Authoritative Supabase-backed GSR ledger repository querying `newsroom.gsr_*` tables.
 */
export class SupabaseGsrLedgerRepository implements GsrLedgerRepository {
  private readonly client: SupabaseClient;
  private readonly reviewerClient?: SupabaseClient;

  constructor(client?: SupabaseClient, reviewerClient?: SupabaseClient) {
    this.reviewerClient = reviewerClient;
    if (client) {
      this.client = client;
      return;
    }
    let resolved: ReturnType<typeof resolveServerSupabaseConfig>;
    try {
      resolved = resolveServerSupabaseConfig();
    } catch (err) {
      throw new GsrLedgerError(
        err instanceof Error ? err.message : 'Supabase GSR ledger configuration error.',
        503
      );
    }
    if (resolved.isMockFallback) {
      throw new GsrLedgerError(
        'Supabase GSR ledger unavailable: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.',
        503
      );
    }
    this.client = createClient(resolved.url, resolved.serviceRoleKey, { auth: { persistSession: false } });
  }

  private mapProfile(row: any): ReviewerProfile {
    return {
      id: row.id,
      userId: row.user_id,
      displayName: row.display_name,
      profileType: row.profile_type,
      disciplineOrPerspective: row.discipline_or_perspective ?? undefined,
      verificationState: row.verification_state,
      approvedByUserId: row.approved_by_user_id ?? undefined,
      approvedAt: row.approved_at ?? undefined,
      revokedByUserId: row.revoked_by_user_id ?? undefined,
      revokedAt: row.revoked_at ?? undefined,
      revocationReason: row.revocation_reason ?? undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapAssignment(row: any): StoryReviewAssignment {
    return {
      id: row.id,
      storyId: row.story_id,
      phaseId: Number(row.phase_id) as ReviewPhaseId,
      reviewerProfileId: row.reviewer_profile_id,
      reviewerUserId: row.reviewer_user_id,
      assignedByUserId: row.assigned_by_user_id,
      contentFingerprint: row.content_fingerprint,
      reviewedVersion: Number(row.reviewed_version),
      status: row.status,
      assignedAt: row.assigned_at,
      expiresAt: row.expires_at ?? undefined,
    };
  }

  private mapEvent(row: any): AppendOnlyReviewEvent {
    return {
      id: row.id,
      assignmentId: row.assignment_id,
      storyId: row.story_id,
      phaseId: Number(row.phase_id) as ReviewPhaseId,
      reviewerUserId: row.reviewer_user_id,
      reviewerProfileId: row.reviewer_profile_id,
      profileType: row.profile_type,
      disciplineOrPerspective: row.discipline_or_perspective ?? undefined,
      contentFingerprint: row.content_fingerprint,
      reviewedVersion: Number(row.reviewed_version),
      decision: row.decision,
      eventKind: row.event_kind,
      criteriaResponses: Array.isArray(row.criteria_responses) ? row.criteria_responses : [],
      notes: row.notes ?? undefined,
      conflictOfInterestDeclared: Boolean(row.conflict_of_interest_declared),
      supersededEventId: row.superseded_event_id ?? undefined,
      createdAt: row.created_at,
    };
  }

  async listProfiles(): Promise<ReviewerProfile[]> {
    try {
      const rows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_reviewer_profiles')
            .select(GSR_PROFILE_COLUMNS)
            .order('created_at', { ascending: true });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return rows.map(r => this.mapProfile(r));
    } catch (err) {
      throwGsrSupabaseError('Failed to list GSR reviewer profiles', err);
    }
  }

  async getProfileById(id: string): Promise<ReviewerProfile | null> {
    try {
      const row = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_reviewer_profiles')
            .select(GSR_PROFILE_COLUMNS)
            .eq('id', id)
            .maybeSingle();
          if (error) throw error;
          return data ?? null;
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return row ? this.mapProfile(row) : null;
    } catch (err) {
      throwGsrSupabaseError('Failed to load GSR reviewer profile', err);
    }
  }

  async upsertProfile(profile: ReviewerProfile): Promise<ReviewerProfile> {
    const table = this.client.schema('newsroom').from('gsr_reviewer_profiles');
    const { data: existing, error: lookupError } = await table
      .select(GSR_PROFILE_COLUMNS)
      .eq('user_id', profile.userId)
      .eq('profile_type', profile.profileType)
      .maybeSingle();

    if (lookupError) {
      throwGsrSupabaseError('Failed to look up GSR reviewer profile', lookupError);
    }

    const mutableFields = {
      display_name: profile.displayName,
      discipline_or_perspective: profile.disciplineOrPerspective ?? null,
      verification_state: profile.verificationState,
      approved_by_user_id: profile.approvedByUserId ?? null,
      approved_at: profile.approvedAt ?? null,
      revoked_by_user_id: profile.revokedByUserId ?? null,
      revoked_at: profile.revokedAt ?? null,
      revocation_reason: profile.revocationReason ?? null,
      updated_at: profile.updatedAt,
    };

    const result = existing
      ? await table.update(mutableFields).eq('id', existing.id).select(GSR_PROFILE_COLUMNS).single()
      : await table.insert({
          id: profile.id,
          user_id: profile.userId,
          display_name: profile.displayName,
          profile_type: profile.profileType,
          discipline_or_perspective: profile.disciplineOrPerspective ?? null,
          verification_state: profile.verificationState,
          approved_by_user_id: profile.approvedByUserId ?? null,
          approved_at: profile.approvedAt ?? null,
          revoked_by_user_id: profile.revokedByUserId ?? null,
          revoked_at: profile.revokedAt ?? null,
          revocation_reason: profile.revocationReason ?? null,
          created_at: profile.createdAt,
          updated_at: profile.updatedAt,
        }).select(GSR_PROFILE_COLUMNS).single();

    if (result.error || !result.data) {
      throwGsrSupabaseError('Failed to persist GSR reviewer profile', result.error || new Error('unknown'));
    }
    return this.mapProfile(result.data);
  }

  async listAssignmentsForStory(storyId: string): Promise<StoryReviewAssignment[]> {
    try {
      const rows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_review_assignments')
            .select(GSR_ASSIGNMENT_COLUMNS)
            .eq('story_id', storyId)
            .order('assigned_at', { ascending: true });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return rows.map(r => this.mapAssignment(r));
    } catch (err) {
      throwGsrSupabaseError('Failed to load GSR assignments', err);
    }
  }

  async getAssignmentById(id: string): Promise<StoryReviewAssignment | null> {
    try {
      const row = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_review_assignments')
            .select(GSR_ASSIGNMENT_COLUMNS)
            .eq('id', id)
            .maybeSingle();
          if (error) throw error;
          return data ?? null;
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return row ? this.mapAssignment(row) : null;
    } catch (err) {
      throwGsrSupabaseError('Failed to load GSR assignment', err);
    }
  }

  async createAssignment(assignment: StoryReviewAssignment): Promise<StoryReviewAssignment> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('gsr_review_assignments')
      .insert({
        id: assignment.id,
        story_id: assignment.storyId,
        phase_id: assignment.phaseId,
        reviewer_profile_id: assignment.reviewerProfileId,
        reviewer_user_id: assignment.reviewerUserId,
        assigned_by_user_id: assignment.assignedByUserId,
        content_fingerprint: assignment.contentFingerprint,
        reviewed_version: assignment.reviewedVersion,
        status: assignment.status,
        assigned_at: assignment.assignedAt,
        expires_at: assignment.expiresAt ?? null,
      })
      .select(GSR_ASSIGNMENT_COLUMNS)
      .single();
    if (error || !data) {
      throwGsrSupabaseError('Failed to create GSR assignment', error || new Error('unknown'));
    }
    return this.mapAssignment(data);
  }

  async updateAssignmentStatus(id: string, status: ReviewAssignmentStatus): Promise<void> {
    const { error } = await this.client
      .schema('newsroom')
      .from('gsr_review_assignments')
      .update({ status })
      .eq('id', id);
    if (error) throwGsrSupabaseError('Failed to update GSR assignment status', error);
  }

  async revokeAssignmentsForProfile(profileId: string): Promise<void> {
    const { error } = await this.client
      .schema('newsroom')
      .from('gsr_review_assignments')
      .update({ status: 'revoked' })
      .eq('reviewer_profile_id', profileId)
      .eq('status', 'assigned');
    if (error) throwGsrSupabaseError('Failed to revoke profile assignments', error);
  }

  private mapEventAction(row: any): ReviewEventAction {
    return {
      id: row.id,
      targetEventId: row.target_event_id,
      storyId: row.story_id,
      phaseId: Number(row.phase_id) as ReviewPhaseId,
      assignmentId: row.assignment_id,
      actionKind: row.action_kind,
      actorUserId: row.actor_user_id,
      actorRole: row.actor_role,
      reason: row.reason,
      replacementEventId: row.replacement_event_id ?? undefined,
      idempotencyKey: row.idempotency_key ?? undefined,
      createdAt: row.created_at,
    };
  }

  private mapPhase6EvidenceRow(row: any): Phase6MachineEvidenceRecord {
    const rawExecutedAt = row.executed_at;
    const canonicalExecutedAt =
      tryCanonicalizePhase6UtcTimestamp(rawExecutedAt) ??
      (rawExecutedAt instanceof Date && !Number.isNaN(rawExecutedAt.getTime())
        ? rawExecutedAt.toISOString()
        : typeof rawExecutedAt === 'string'
          ? rawExecutedAt
          : '');

    return {
      executionSource: row.execution_source,
      jobRunId: row.job_run_id,
      productionRunVersion: Number(row.production_run_version),
      runStageAtExecution:
        typeof row.run_stage_at_execution === 'string' && row.run_stage_at_execution.trim().length > 0
          ? row.run_stage_at_execution
          : null,
      storyId: row.story_id,
      storyVersion: Number(row.story_version),
      storyContentRevision:
        row.story_content_revision === null || row.story_content_revision === undefined
          ? null
          : Number(row.story_content_revision),
      contentFingerprint: row.content_fingerprint,
      rulesetVersion: row.ruleset_version,
      executedAt: canonicalExecutedAt,
      outputDigest: row.output_digest,
      passed: Boolean(row.passed),
      metrics: row.metrics,
      thresholds: row.thresholds,
      recordedByUserId: row.recorded_by_user_id ?? undefined,
      backfillReason: row.backfill_reason ?? undefined,
      backfillActorUserId: row.backfill_actor_user_id ?? undefined,
    };
  }

  async listEventsForStory(storyId: string): Promise<AppendOnlyReviewEvent[]> {
    try {
      const rows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_review_events')
            .select(GSR_EVENT_COLUMNS)
            .eq('story_id', storyId)
            .order('created_at', { ascending: true });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return rows.map(r => this.mapEvent(r));
    } catch (err) {
      throwGsrSupabaseError('Failed to load GSR events', err);
    }
  }

  async listEventActionsForStory(storyId: string): Promise<ReviewEventAction[]> {
    try {
      const rows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_review_event_actions')
            .select(GSR_EVENT_ACTION_COLUMNS)
            .eq('story_id', storyId)
            .order('created_at', { ascending: true });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );
      return rows.map(r => this.mapEventAction(r));
    } catch (err) {
      throwGsrSupabaseError('Failed to load GSR event actions', err);
    }
  }

  async insertEvent(
    event: AppendOnlyReviewEvent & { idempotencyKey?: string }
  ): Promise<AppendOnlyReviewEvent> {
    // The database trigger requires auth.uid() and re-derives reviewer identity
    // from the caller's active assignment. A service-role JWT has no reviewer
    // identity, so never fall back to the administrative client for this write.
    const reviewerClient = this.reviewerClient;
    if (!reviewerClient) {
      throw new GsrLedgerError(
        'Authenticated reviewer Supabase session is required to submit a GSR review event.',
        401,
      );
    }

    if (event.idempotencyKey) {
      const { data: existing, error: lookupError } = await reviewerClient
        .schema('newsroom')
        .from('gsr_review_events')
        .select(GSR_EVENT_COLUMNS)
        .eq('idempotency_key', event.idempotencyKey)
        .maybeSingle();
      if (lookupError) {
        throwGsrSupabaseError('Failed to check GSR review idempotency key', lookupError);
      }
      if (existing) return this.mapEvent(existing);
    }

    const { data, error } = await reviewerClient
      .schema('newsroom')
      .from('gsr_review_events')
      .insert({
        id: event.id,
        assignment_id: event.assignmentId,
        story_id: event.storyId,
        phase_id: event.phaseId,
        reviewer_user_id: event.reviewerUserId,
        reviewer_profile_id: event.reviewerProfileId,
        profile_type: event.profileType,
        content_fingerprint: event.contentFingerprint,
        reviewed_version: event.reviewedVersion,
        decision: event.decision,
        event_kind: event.eventKind,
        criteria_responses: event.criteriaResponses,
        notes: event.notes ?? null,
        conflict_of_interest_declared: event.conflictOfInterestDeclared,
        superseded_event_id: event.supersededEventId ?? null,
        idempotency_key: event.idempotencyKey ?? null,
        created_at: event.createdAt,
      })
      .select(GSR_EVENT_COLUMNS)
      .single();
    if (error || !data) {
      mapRpcError('Failed to record GSR review event', error || new Error('unknown'));
    }
    return this.mapEvent(data);
  }

  async submitAssignmentEvent(params: {
    event: AppendOnlyReviewEvent & { idempotencyKey?: string };
    nextAssignmentStatus: ReviewAssignmentStatus;
    expectedStoryId: string;
    expectedFingerprint: string;
  }): Promise<{
    event: AppendOnlyReviewEvent;
    idempotent: boolean;
    assignmentStatus: ReviewAssignmentStatus;
  }> {
    const reviewerClient = this.reviewerClient;
    if (!reviewerClient) {
      throw new GsrLedgerError(
        'Authenticated reviewer Supabase session is required to submit a GSR review decision.',
        401,
      );
    }

    const { data, error } = await reviewerClient
      .schema('newsroom')
      .rpc('fn_gsr_submit_review_decision', {
        p_assignment_id: params.event.assignmentId,
        p_decision: params.event.decision,
        p_criteria_responses: params.event.criteriaResponses,
        p_notes: params.event.notes ?? null,
        p_conflict_of_interest_declared: params.event.conflictOfInterestDeclared,
        p_idempotency_key: params.event.idempotencyKey ?? null,
        p_expected_story_id: params.expectedStoryId,
        p_expected_fingerprint: params.expectedFingerprint,
      });

    if (error || !data) {
      mapRpcError('Failed to submit atomic GSR review decision', error || new Error('unknown'));
    }

    const payload = data as {
      idempotent?: boolean;
      event: unknown;
      assignment_status: ReviewAssignmentStatus;
    };
    return {
      event: this.mapEvent(payload.event),
      idempotent: Boolean(payload.idempotent),
      assignmentStatus: payload.assignment_status,
    };
  }

  async adjudicateReviewEvent(params: {
    targetEventId: string;
    storyId: string;
    phaseId: ReviewPhaseId;
    assignmentId: string;
    actionKind: 'superseded' | 'revoked';
    actorUserId: string;
    actorRole: string;
    reason: string;
    replacementEventId?: string;
    idempotencyKey?: string;
  }): Promise<{ action: ReviewEventAction; idempotent: boolean }> {
    const reviewerClient = this.reviewerClient;
    if (!reviewerClient) {
      throw new GsrLedgerError(
        'Authenticated managing_editor or owner Supabase session is required to adjudicate a GSR review event.',
        401,
      );
    }

    const { data, error } = await reviewerClient
      .schema('newsroom')
      .rpc('fn_gsr_adjudicate_review_event', {
        p_target_event_id: params.targetEventId,
        p_action_kind: params.actionKind,
        p_reason: params.reason,
        p_replacement_event_id: params.replacementEventId ?? null,
        p_idempotency_key: params.idempotencyKey ?? null,
      });

    if (error || !data) {
      mapRpcError('Failed to record GSR event adjudication action', error || new Error('unknown'));
    }

    const payload = data as { idempotent?: boolean; action: unknown };
    return {
      action: this.mapEventAction(payload.action),
      idempotent: Boolean(payload.idempotent),
    };
  }

  async getPhase6MachineEvidenceBundle(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
    storyContentRevision = 1,
  ): Promise<Phase6EvidenceBundle> {
    try {
      const evidenceRows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('gsr_phase6_machine_evidence')
            .select(GSR_PHASE6_EVIDENCE_COLUMNS)
            .eq('story_id', storyId)
            .order('executed_at', { ascending: false });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );

      if (evidenceRows.length === 0) {
        return {
          evidence: null,
          productionRun: null,
          expectedStoryVersion: storyVersion,
          expectedContentRevision: storyContentRevision,
        };
      }

      const storyDbRow = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('public')
            .from('stories')
            .select('id, version, content_revision')
            .eq('id', storyId)
            .maybeSingle();
          if (error) throw error;
          return data ?? null;
        },
        { breaker: supabaseDbCircuitBreaker },
      );

      const expectedStoryVersion =
        storyDbRow && typeof storyDbRow.version === 'number' ? storyDbRow.version : storyVersion;
      const expectedContentRevision =
        storyDbRow && typeof (storyDbRow as { content_revision?: unknown }).content_revision === 'number'
          ? Number((storyDbRow as { content_revision: number }).content_revision)
          : storyContentRevision;

      const mapped = evidenceRows.map(r => this.mapPhase6EvidenceRow(r));
      const matched = mapped.find(
        c =>
          c.executionSource === 'server_machine_execution' &&
          c.runStageAtExecution === 'awaiting_human_approval' &&
          c.storyId === storyId &&
          c.storyContentRevision === expectedContentRevision &&
          c.contentFingerprint === contentFingerprint,
      );
      const selected = matched ?? mapped[0];

      const runRow = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('story_production_runs')
            .select('id, story_id, version, stage, sources_count, claims_count, created_at, updated_at')
            .eq('id', selected.jobRunId)
            .maybeSingle();
          if (error) throw error;
          return data ?? null;
        },
        { breaker: supabaseDbCircuitBreaker },
      );

      const productionRun: Phase6ProductionRunMetadata | null = runRow
        ? {
            id: runRow.id,
            storyId: runRow.story_id ?? undefined,
            version: Number(runRow.version),
            stage: runRow.stage,
            sourcesCount: typeof runRow.sources_count === 'number' ? runRow.sources_count : undefined,
            claimsCount: typeof runRow.claims_count === 'number' ? runRow.claims_count : undefined,
            createdAt: runRow.created_at,
            updatedAt: runRow.updated_at,
          }
        : null;

      return {
        evidence: selected,
        productionRun,
        expectedStoryVersion,
        expectedContentRevision,
      };
    } catch (err) {
      throwGsrSupabaseError('Failed to load Phase 6 machine evidence', err);
    }
  }

  async recordServerPhase6MachineEvidence(params: {
    story: Story;
    jobRunId: string;
    recordedByUserId: string;
  }): Promise<Phase6MachineEvidenceRecord> {
    const { story, jobRunId, recordedByUserId } = params;
    try {
      const { data: runRow, error: runErr } = await this.client
        .schema('newsroom')
        .from('story_production_runs')
        .select('id, story_id, version, stage, sources_count, claims_count, created_at, updated_at')
        .eq('id', jobRunId)
        .maybeSingle();

      if (runErr) throw runErr;
      if (!runRow) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" not found for recording Phase 6 machine evidence.`,
          404,
        );
      }
      if (runRow.story_id !== story.id) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" belongs to story "${runRow.story_id}", not "${story.id}".`,
          422,
        );
      }
      if (!PHASE6_EVIDENCE_CREATION_STAGES.has(runRow.stage)) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" in stage "${runRow.stage}" is not eligible for Phase 6 machine evidence.`,
          422,
        );
      }

      const { data: storyRow, error: storyErr } = await this.client
        .schema('public')
        .from('stories')
        .select('id, version, content_revision')
        .eq('id', story.id)
        .maybeSingle();

      if (storyErr) throw storyErr;
      if (!storyRow) {
        throw new GsrLedgerError(`Story "${story.id}" not found for Phase 6 machine evidence.`, 404);
      }

      const record = createPhase6MachineEvidence(story, {
        jobRunId: runRow.id,
        productionRunVersion: Number(runRow.version),
        runStageAtExecution: runRow.stage,
        storyVersion: Number(storyRow.version),
        storyContentRevision: Number((storyRow as { content_revision?: unknown }).content_revision ?? 1),
        recordedByUserId,
      });

      const { data: inserted, error: insertErr } = await this.client
        .schema('newsroom')
        .from('gsr_phase6_machine_evidence')
        .insert({
          job_run_id: record.jobRunId,
          production_run_version: record.productionRunVersion,
          run_stage_at_execution: record.runStageAtExecution,
          story_id: record.storyId,
          story_version: record.storyVersion,
          story_content_revision: record.storyContentRevision,
          content_fingerprint: record.contentFingerprint,
          ruleset_version: record.rulesetVersion,
          executed_at: record.executedAt,
          output_digest: record.outputDigest,
          passed: record.passed,
          metrics: record.metrics,
          thresholds: record.thresholds,
          execution_source: record.executionSource,
          recorded_by_user_id: recordedByUserId,
        })
        .select(GSR_PHASE6_EVIDENCE_COLUMNS)
        .single();

      if (insertErr || !inserted) {
        mapRpcError('Failed to persist Phase 6 machine evidence', insertErr || new Error('unknown'));
      }

      return this.mapPhase6EvidenceRow(inserted);
    } catch (err) {
      if (err instanceof GsrLedgerError) throw err;
      throwGsrSupabaseError('Failed to persist Phase 6 machine evidence', err);
    }
  }

  async backfillServerPhase6MachineEvidence(params: {
    story: Story;
    jobRunId: string;
    actorUserId: string;
    reason: string;
  }): Promise<Phase6MachineEvidenceRecord> {
    const { story, jobRunId, actorUserId, reason } = params;
    const cleanReason = reason.trim();
    if (cleanReason.length < 5) {
      throw new GsrLedgerError('Historical Phase 6 backfill requires an explanatory reason (>= 5 characters).', 422);
    }
    try {
      const { data: runRow, error: runErr } = await this.client
        .schema('newsroom')
        .from('story_production_runs')
        .select('id, story_id, version, stage')
        .eq('id', jobRunId)
        .maybeSingle();

      if (runErr) throw runErr;
      if (!runRow) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" not found for historical Phase 6 backfill.`,
          404,
        );
      }
      if (runRow.story_id !== story.id) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" belongs to story "${runRow.story_id}", not "${story.id}".`,
          422,
        );
      }
      if (!['awaiting_human_approval', 'published', 'blocked'].includes(runRow.stage)) {
        throw new GsrLedgerError(
          `Production run "${jobRunId}" in stage "${runRow.stage}" cannot be backfilled.`,
          422,
        );
      }

      const { data: storyRow, error: storyErr } = await this.client
        .schema('public')
        .from('stories')
        .select('id, version, content_revision')
        .eq('id', story.id)
        .maybeSingle();

      if (storyErr) throw storyErr;
      if (!storyRow) {
        throw new GsrLedgerError(`Story "${story.id}" not found for historical Phase 6 backfill.`, 404);
      }

      const actualRunVersion = Number(runRow.version);
      const actualRunStage = String(runRow.stage);
      const actualStoryVersion = Number(storyRow.version);
      const actualStoryContentRevision = Number(
        (storyRow as { content_revision?: unknown }).content_revision ?? 1,
      );

      const record = createHistoricalBackfillPhase6Evidence(story, {
        jobRunId: runRow.id,
        productionRunVersion: actualRunVersion,
        runStageAtExecution: actualRunStage,
        storyVersion: actualStoryVersion,
        storyContentRevision: actualStoryContentRevision,
        actorUserId,
        backfillReason: cleanReason,
      });
      const { data, error } = await this.client
        .schema('newsroom')
        .rpc('fn_gsr_backfill_phase6_machine_evidence', {
          p_job_run_id: jobRunId,
          p_story_id: story.id,
          p_content_fingerprint: record.contentFingerprint,
          p_ruleset_version: record.rulesetVersion,
          p_executed_at: record.executedAt,
          p_output_digest: record.outputDigest,
          p_passed: record.passed,
          p_metrics: record.metrics,
          p_thresholds: record.thresholds,
          p_actor_user_id: actorUserId,
          p_backfill_reason: cleanReason,
          p_expected_run_version: actualRunVersion,
          p_expected_run_stage: actualRunStage,
          p_expected_story_version: actualStoryVersion,
          p_expected_story_content_revision: actualStoryContentRevision,
        });
      if (error || !data) {
        mapRpcError('Failed to backfill Phase 6 machine evidence', error || new Error('unknown'));
      }
      return this.mapPhase6EvidenceRow(data);
    } catch (err) {
      if (err instanceof GsrLedgerError) throw err;
      throwGsrSupabaseError('Failed to backfill Phase 6 machine evidence', err);
    }
  }
}

function assertManagingAuthority(principal: Principal | null | undefined): asserts principal is Principal {
  if (!principal) throw new GsrLedgerError('Authentication required.', 401);
  if (principal.status === 'suspended') throw new GsrLedgerError('Account suspended.', 403);
  if (principal.role !== 'managing_editor' && principal.role !== 'owner' && !principal.isSuperAdmin) {
    throw new GsrLedgerError('Managing Editor or Owner authority required.', 403);
  }
}

function assertEditorialAuthority(principal: Principal | null | undefined): asserts principal is Principal {
  if (!principal) throw new GsrLedgerError('Authentication required.', 401);
  if (principal.status === 'suspended') throw new GsrLedgerError('Account suspended.', 403);
  if (
    principal.role !== 'editor' &&
    principal.role !== 'managing_editor' &&
    principal.role !== 'owner' &&
    !principal.isSuperAdmin
  ) {
    throw new GsrLedgerError('Editor authority or higher required.', 403);
  }
}

export class GsrLedgerService {
  constructor(private readonly repo: GsrLedgerRepository) {}

  async listProfiles(actor: Principal | null | undefined): Promise<ReviewerProfile[]> {
    if (!actor) throw new GsrLedgerError('Authentication required.', 401);
    const all = await this.repo.listProfiles();
    if (actor.role === 'editor' || actor.role === 'managing_editor' || actor.role === 'owner' || actor.isSuperAdmin) {
      return all;
    }
    return all.filter(p => p.userId === actor.userId);
  }

  async approveOrRegisterProfile(
    actor: Principal | null | undefined,
    input: {
      userId: string;
      displayName: string;
      profileType: ReviewerProfileType;
      disciplineOrPerspective?: string;
      verificationState?: ReviewerVerificationState;
    }
  ): Promise<ReviewerProfile> {
    assertManagingAuthority(actor);
    if (!input.userId || !input.displayName || !input.profileType) {
      throw new GsrLedgerError('userId, displayName, and profileType are required.', 400);
    }
    if (
      input.profileType === 'external_expert' &&
      normalizeDisciplinePerspective(input.disciplineOrPerspective) === null
    ) {
      throw new GsrLedgerError(
        'external_expert profiles require a non-empty disciplineOrPerspective for Phase 1 diversity verification.',
        422,
      );
    }
    if (input.userId === actor.userId && (input.verificationState ?? 'active') === 'active') {
      throw new GsrLedgerError('Reviewer profiles cannot be self-approved.', 403);
    }
    const now = new Date().toISOString();
    const state = input.verificationState ?? 'active';
    return this.repo.upsertProfile({
      id: crypto.randomUUID(),
      userId: input.userId,
      displayName: input.displayName.trim(),
      profileType: input.profileType,
      disciplineOrPerspective: input.disciplineOrPerspective?.trim(),
      verificationState: state,
      approvedByUserId: state === 'active' ? actor.userId : undefined,
      approvedAt: state === 'active' ? now : undefined,
      createdAt: now,
      updatedAt: now,
    });
  }

  async setProfileVerificationState(
    actor: Principal | null | undefined,
    profileId: string,
    state: ReviewerVerificationState,
    reason?: string
  ): Promise<ReviewerProfile> {
    assertManagingAuthority(actor);
    const existing = await this.repo.getProfileById(profileId);
    if (!existing) throw new GsrLedgerError('Reviewer profile not found.', 404);
    if (existing.userId === actor.userId && state === 'active') {
      throw new GsrLedgerError('Reviewer profiles cannot be self-approved.', 403);
    }
    const now = new Date().toISOString();
    const updated: ReviewerProfile = {
      ...existing,
      verificationState: state,
      approvedByUserId: state === 'active' ? actor.userId : existing.approvedByUserId,
      approvedAt: state === 'active' ? now : existing.approvedAt,
      revokedByUserId: state === 'revoked' || state === 'suspended' ? actor.userId : undefined,
      revokedAt: state === 'revoked' || state === 'suspended' ? now : undefined,
      revocationReason: reason,
      updatedAt: now,
    };
    const saved = await this.repo.upsertProfile(updated);
    if (state === 'revoked' || state === 'suspended') {
      await this.repo.revokeAssignmentsForProfile(profileId);
    }
    return saved;
  }

  async assignReviewer(
    actor: Principal | null | undefined,
    story: Story,
    input: {
      phaseId: ReviewPhaseId;
      reviewerProfileId: string;
      expiresAt?: string;
    }
  ): Promise<StoryReviewAssignment> {
    assertEditorialAuthority(actor);
    const profile = await this.repo.getProfileById(input.reviewerProfileId);
    if (!profile) throw new GsrLedgerError('Reviewer profile not found.', 404);
    if (profile.verificationState !== 'active') {
      throw new GsrLedgerError(
        `Cannot assign reviewer profile in state "${profile.verificationState}".`,
        422
      );
    }

    const allowedProfiles = PHASE_REQUIRED_PROFILE_TYPES[input.phaseId];
    if (!allowedProfiles || !allowedProfiles.includes(profile.profileType)) {
      throw new GsrLedgerError(
        `Profile type "${profile.profileType}" is not eligible for Phase ${input.phaseId}.`,
        422
      );
    }

    const fingerprint = computeStoryContentFingerprint(story);
    const existingAssignments = await this.repo.listAssignmentsForStory(story.id);
    const duplicate = existingAssignments.find(
      a =>
        a.phaseId === input.phaseId &&
        a.reviewerUserId === profile.userId &&
        a.contentFingerprint === fingerprint &&
        a.status === 'assigned'
    );
    if (duplicate) {
      throw new GsrLedgerError(
        'An active assignment already exists for this reviewer, phase, and story fingerprint.',
        409
      );
    }

    const assignment: StoryReviewAssignment = {
      id: crypto.randomUUID(),
      storyId: story.id,
      phaseId: input.phaseId,
      reviewerProfileId: profile.id,
      reviewerUserId: profile.userId,
      assignedByUserId: actor.userId,
      contentFingerprint: fingerprint,
      reviewedVersion: story.version || 1,
      status: 'assigned',
      assignedAt: new Date().toISOString(),
      expiresAt: input.expiresAt,
    };

    const eligibility = validateReviewerSubmissionEligibility({
      actorUserId: profile.userId,
      profile,
      assignment,
      story,
    });
    if (!eligibility.eligible) {
      throw new GsrLedgerError(eligibility.reason || 'Reviewer is not eligible for this assignment.', 422);
    }

    return this.repo.createAssignment(assignment);
  }

  async submitReviewDecision(
    actor: Principal | null | undefined,
    story: Story,
    input: {
      assignmentId: string;
      decision: ReviewDecision;
      criteriaResponses: Array<{ id: string; passed: boolean; notes?: string }>;
      notes?: string;
      conflictOfInterestDeclared: boolean;
      idempotencyKey?: string;
    }
  ): Promise<{ event: AppendOnlyReviewEvent; quorum: AuthenticatedGsrQuorumResult }> {
    if (!actor) throw new GsrLedgerError('Authentication required.', 401);
    if (actor.status === 'suspended') throw new GsrLedgerError('Account suspended.', 403);

    const assignment = await this.repo.getAssignmentById(input.assignmentId);
    if (!assignment) throw new GsrLedgerError('Review assignment not found.', 404);

    const profile = await this.repo.getProfileById(assignment.reviewerProfileId);
    if (!profile) throw new GsrLedgerError('Reviewer profile not found.', 404);

    const eligibility = validateReviewerSubmissionEligibility({
      actorUserId: actor.userId,
      profile,
      assignment,
      story,
    });
    if (!eligibility.eligible) {
      const status = assignment.reviewerUserId !== actor.userId ? 403 : 422;
      throw new GsrLedgerError(eligibility.reason || 'Reviewer not eligible.', status);
    }

    const conflictValidation = validateConflictOfInterestDeclaration({
      decision: input.decision,
      conflictOfInterestDeclared: Boolean(input.conflictOfInterestDeclared),
      notes: input.notes,
    });
    if (!conflictValidation.valid) {
      throw new GsrLedgerError(
        conflictValidation.reason || 'Invalid conflict-of-interest submission.',
        422,
      );
    }

    const criteriaValidation = validatePhaseCriteriaResponses(
      assignment.phaseId,
      input.decision,
      input.criteriaResponses,
    );
    if (!criteriaValidation.valid) {
      throw new GsrLedgerError(
        `Checklist criteria validation failed: ${criteriaValidation.errors.join(' ')}`,
        422,
      );
    }

    const nextStatus: ReviewAssignmentStatus = input.conflictOfInterestDeclared
      ? 'revoked'
      : input.decision === 'pass' || input.decision === 'fail'
        ? 'completed'
        : 'assigned';

    const event: AppendOnlyReviewEvent & { idempotencyKey?: string } = {
      id: crypto.randomUUID(),
      assignmentId: assignment.id,
      storyId: story.id,
      phaseId: assignment.phaseId,
      reviewerUserId: actor.userId,
      reviewerProfileId: profile.id,
      profileType: profile.profileType,
      disciplineOrPerspective: profile.disciplineOrPerspective,
      contentFingerprint: computeStoryContentFingerprint(story),
      reviewedVersion: assignment.reviewedVersion,
      decision: input.decision,
      eventKind: 'submitted',
      criteriaResponses: input.criteriaResponses || [],
      notes: input.notes,
      conflictOfInterestDeclared: Boolean(input.conflictOfInterestDeclared),
      idempotencyKey: input.idempotencyKey,
      createdAt: new Date().toISOString(),
    };

    let persisted: AppendOnlyReviewEvent;
    if (this.repo.submitAssignmentEvent) {
      const atomic = await this.repo.submitAssignmentEvent({
        event,
        nextAssignmentStatus: nextStatus,
        expectedStoryId: story.id,
        expectedFingerprint: event.contentFingerprint,
      });
      persisted = atomic.event;
    } else {
      persisted = await this.repo.insertEvent(event);
      if (nextStatus !== 'assigned') {
        await this.repo.updateAssignmentStatus(assignment.id, nextStatus);
      }
    }

    const quorum = await this.evaluateStoryQuorum(story);
    return { event: persisted, quorum };
  }

  async adjudicateReviewEvent(
    actor: Principal | null | undefined,
    story: Story,
    input: {
      targetEventId: string;
      actionKind: 'superseded' | 'revoked';
      reason: string;
      replacementEventId?: string;
      idempotencyKey?: string;
    },
  ): Promise<{ action: ReviewEventAction; quorum: AuthenticatedGsrQuorumResult }> {
    assertManagingAuthority(actor);
    if (!this.repo.adjudicateReviewEvent) {
      throw new GsrLedgerError(
        'GSR event adjudication persistence is not supported by this repository.',
        503,
      );
    }

    const reason = (input.reason || '').trim();
    if (reason.length < 3) {
      throw new GsrLedgerError('Adjudication reason must be at least 3 characters.', 422);
    }

    const events = await this.repo.listEventsForStory(story.id);
    const target = events.find(e => e.id === input.targetEventId);
    if (!target || target.storyId !== story.id) {
      throw new GsrLedgerError('Target GSR review event not found for this story.', 404);
    }
    if (target.reviewerUserId === actor.userId) {
      throw new GsrLedgerError('Reviewers cannot supersede or clear their own review event.', 403);
    }

    if (input.replacementEventId) {
      const replacement = events.find(e => e.id === input.replacementEventId);
      if (!replacement) {
        throw new GsrLedgerError('Replacement review event not found.', 404);
      }
      if (
        replacement.storyId !== target.storyId ||
        replacement.phaseId !== target.phaseId ||
        replacement.contentFingerprint !== target.contentFingerprint ||
        replacement.eventKind !== 'submitted' ||
        replacement.decision !== 'pass' ||
        replacement.conflictOfInterestDeclared ||
        replacement.reviewerUserId === target.reviewerUserId
      ) {
        throw new GsrLedgerError(
          'Replacement event must be a non-conflicted approving review by an independent reviewer for the same phase and fingerprint.',
          422,
        );
      }
    }

    const { action } = await this.repo.adjudicateReviewEvent({
      targetEventId: target.id,
      storyId: target.storyId,
      phaseId: target.phaseId,
      assignmentId: target.assignmentId,
      actionKind: input.actionKind,
      actorUserId: actor.userId,
      actorRole: actor.role,
      reason,
      replacementEventId: input.replacementEventId,
      idempotencyKey: input.idempotencyKey,
    });

    const quorum = await this.evaluateStoryQuorum(story);
    return { action, quorum };
  }

  async recordPhase6MachineEvidence(
    actor: Principal | null | undefined,
    story: Story,
    options: { jobRunId: string },
  ): Promise<Phase6MachineEvidenceRecord> {
    assertEditorialAuthority(actor);
    const jobRunId = typeof options?.jobRunId === 'string' ? options.jobRunId.trim() : '';
    if (!jobRunId) {
      throw new GsrLedgerError(
        'Phase 6 machine evidence requires a real server-side story_production_runs jobRunId.',
        422,
      );
    }
    if (!this.repo.recordServerPhase6MachineEvidence) {
      throw new GsrLedgerError(
        'Server-side Phase 6 machine evidence persistence is not supported by this repository.',
        503,
      );
    }
    return this.repo.recordServerPhase6MachineEvidence({
      story,
      jobRunId,
      recordedByUserId: actor.userId,
    });
  }

  /**
   * Separate audited historical backfill operation for legacy/pre-migration runs.
   * Explicitly classifies records as `historical_backfill`, requires managing_editor/owner,
   * and refuses to overwrite or duplicate existing Phase 6 evidence.
   */
  async backfillPhase6MachineEvidence(
    actor: Principal | null | undefined,
    story: Story,
    options: { jobRunId: string; reason: string },
  ): Promise<Phase6MachineEvidenceRecord> {
    assertManagingAuthority(actor);
    const jobRunId = typeof options?.jobRunId === 'string' ? options.jobRunId.trim() : '';
    const reason = typeof options?.reason === 'string' ? options.reason.trim() : '';
    if (!jobRunId) {
      throw new GsrLedgerError('Historical Phase 6 backfill requires a real story_production_runs jobRunId.', 422);
    }
    if (reason.length < 5) {
      throw new GsrLedgerError('Historical Phase 6 backfill requires an explanatory reason (>= 5 characters).', 422);
    }
    if (!this.repo.backfillServerPhase6MachineEvidence) {
      throw new GsrLedgerError(
        'Historical Phase 6 backfill persistence is not supported by this repository.',
        503,
      );
    }
    return this.repo.backfillServerPhase6MachineEvidence({
      story,
      jobRunId,
      actorUserId: actor.userId,
      reason,
    });
  }

  async evaluateStoryQuorum(story: Story): Promise<AuthenticatedGsrQuorumResult> {
    const fingerprint = computeStoryContentFingerprint(story);
    const storyVersion = story.version || 1;
    const storyContentRevision = story.contentRevision || 1;
    const [profiles, assignments, events, eventActions, phase6Bundle] = await Promise.all([
      this.repo.listProfiles(),
      this.repo.listAssignmentsForStory(story.id),
      this.repo.listEventsForStory(story.id),
      this.repo.listEventActionsForStory
        ? this.repo.listEventActionsForStory(story.id)
        : Promise.resolve([]),
      this.repo.getPhase6MachineEvidenceBundle
        ? this.repo.getPhase6MachineEvidenceBundle(
            story.id,
            fingerprint,
            storyVersion,
            storyContentRevision,
          )
        : Promise.resolve({
            evidence: null,
            productionRun: null,
            expectedStoryVersion: storyVersion,
            expectedContentRevision: storyContentRevision,
          }),
    ]);

    return evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      eventActions,
      phase6MachineEvidence: phase6Bundle.evidence,
      phase6ProductionRun: phase6Bundle.productionRun,
      expectedStoryVersion: phase6Bundle.expectedStoryVersion,
      expectedContentRevision: phase6Bundle.expectedContentRevision,
    });
  }

  async verifyStoryForPublication(story: Story): Promise<{
    verified: boolean;
    quorum: AuthenticatedGsrQuorumResult;
    projectedAuditRecord: GoldStandardAuditRecord | null;
    violations: string[];
  }> {
    const [profiles, quorum] = await Promise.all([
      this.repo.listProfiles(),
      this.evaluateStoryQuorum(story),
    ]);

    const projectedAuditRecord = projectAuditRecordFromAuthenticatedQuorum(story, quorum, profiles);
    return {
      verified: quorum.allPhasesSatisfied && projectedAuditRecord !== null,
      quorum,
      projectedAuditRecord,
      violations: quorum.violations,
    };
  }
}

export function createProductionGsrLedgerService(options: { reviewerClient?: SupabaseClient } = {}): GsrLedgerService {
  return new GsrLedgerService(new SupabaseGsrLedgerRepository(undefined, options.reviewerClient));
}
