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
  createPhase6MachineEvidence,
  evaluateAuthenticatedGsrQuorum,
  normalizeDisciplinePerspective,
  PHASE_REQUIRED_PROFILE_TYPES,
  projectAuditRecordFromAuthenticatedQuorum,
  validateConflictOfInterestDeclaration,
  validatePhaseCriteriaResponses,
  validateReviewerSubmissionEligibility,
  type AppendOnlyReviewEvent,
  type AuthenticatedGsrQuorumResult,
  type Phase6MachineEvidenceRecord,
  type ReviewAssignmentStatus,
  type ReviewDecision,
  type ReviewerProfile,
  type ReviewerProfileType,
  type ReviewerVerificationState,
  type StoryReviewAssignment,
} from '@/lib/editorial/gsr-governance';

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
  insertEvent(event: AppendOnlyReviewEvent & { idempotencyKey?: string }): Promise<AppendOnlyReviewEvent>;
  getLatestPhase6MachineEvidence?(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
  ): Promise<Phase6MachineEvidenceRecord | null>;
  recordPhase6MachineEvidence?(
    record: Phase6MachineEvidenceRecord,
  ): Promise<Phase6MachineEvidenceRecord>;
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
  'id, assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, event_kind, criteria_responses, notes, conflict_of_interest_declared, superseded_event_id, created_at';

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
  private phase6Evidence: Phase6MachineEvidenceRecord[] = [];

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

  async insertEvent(
    event: AppendOnlyReviewEvent & { idempotencyKey?: string }
  ): Promise<AppendOnlyReviewEvent> {
    if (event.idempotencyKey) {
      const existing = this.events.find(e => e.idempotencyKey === event.idempotencyKey);
      if (existing) return { ...existing };
    }
    this.events.push({ ...event });
    return { ...event };
  }

  async getLatestPhase6MachineEvidence(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
  ): Promise<Phase6MachineEvidenceRecord | null> {
    const matching = this.phase6Evidence
      .filter(
        r =>
          r.storyId === storyId &&
          r.contentFingerprint === contentFingerprint &&
          r.storyVersion === storyVersion,
      )
      .sort((a, b) => Date.parse(b.executedAt) - Date.parse(a.executedAt));
    if (matching.length > 0) {
      return { ...matching[0], metrics: { ...matching[0].metrics } };
    }
    const latestForStory = this.phase6Evidence
      .filter(r => r.storyId === storyId)
      .sort((a, b) => Date.parse(b.executedAt) - Date.parse(a.executedAt));
    return latestForStory[0]
      ? { ...latestForStory[0], metrics: { ...latestForStory[0].metrics } }
      : null;
  }

  async recordPhase6MachineEvidence(
    record: Phase6MachineEvidenceRecord,
  ): Promise<Phase6MachineEvidenceRecord> {
    const copy: Phase6MachineEvidenceRecord = { ...record, metrics: { ...record.metrics } };
    this.phase6Evidence.push(copy);
    return { ...copy, metrics: { ...copy.metrics } };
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
      throwGsrSupabaseError('Failed to record GSR review event', error || new Error('unknown'));
    }
    return this.mapEvent(data);
  }

  async getLatestPhase6MachineEvidence(
    storyId: string,
    contentFingerprint: string,
    storyVersion: number,
  ): Promise<Phase6MachineEvidenceRecord | null> {
    try {
      const rows = await withSupabaseBreaker(
        async () => {
          const { data, error } = await this.client
            .schema('newsroom')
            .from('story_production_runs')
            .select('id, story_id, version, evidence_version, gate_preview, updated_at')
            .eq('story_id', storyId)
            .order('updated_at', { ascending: false });
          if (error) throw error;
          return data || [];
        },
        { breaker: supabaseDbCircuitBreaker },
      );

      for (const row of rows as Array<{ gate_preview?: Record<string, unknown> | null }>) {
        const candidate = row?.gate_preview?.phase6MachineEvidence as Phase6MachineEvidenceRecord | undefined;
        if (
          candidate &&
          candidate.storyId === storyId &&
          candidate.storyVersion === storyVersion &&
          candidate.contentFingerprint === contentFingerprint
        ) {
          return candidate;
        }
      }
      // Return latest present machine record even if stale/mismatched so caller
      // classifies stale/mismatched evidence explicitly rather than hiding it.
      for (const row of rows as Array<{ gate_preview?: Record<string, unknown> | null }>) {
        const candidate = row?.gate_preview?.phase6MachineEvidence as Phase6MachineEvidenceRecord | undefined;
        if (candidate) {
          return candidate;
        }
      }
      return null;
    } catch (err) {
      throwGsrSupabaseError('Failed to load Phase 6 machine evidence', err);
    }
  }

  async recordPhase6MachineEvidence(
    record: Phase6MachineEvidenceRecord,
  ): Promise<Phase6MachineEvidenceRecord> {
    try {
      const { data: existing, error: fetchError } = await this.client
        .schema('newsroom')
        .from('story_production_runs')
        .select('id, gate_preview')
        .eq('id', record.jobRunId)
        .eq('story_id', record.storyId)
        .maybeSingle();

      if (fetchError) {
        throw fetchError;
      }
      if (!existing) {
        throw new GsrLedgerError(
          `Production run "${record.jobRunId}" not found for recording Phase 6 machine evidence.`,
          404,
        );
      }

      const prevPreview = (existing.gate_preview as Record<string, unknown> | null) ?? {};
      const { error: updateError } = await this.client
        .schema('newsroom')
        .from('story_production_runs')
        .update({
          gate_preview: {
            ...prevPreview,
            phase6MachineEvidence: record,
          },
          updated_at: new Date().toISOString(),
        })
        .eq('id', record.jobRunId)
        .eq('story_id', record.storyId);

      if (updateError) throw updateError;
      return record;
    } catch (err) {
      if (err instanceof GsrLedgerError) throw err;
      throwGsrSupabaseError('Failed to persist Phase 6 machine evidence', err);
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

    const event: AppendOnlyReviewEvent & { idempotencyKey?: string } = {
      id: crypto.randomUUID(),
      assignmentId: assignment.id,
      storyId: story.id,
      phaseId: assignment.phaseId,
      reviewerUserId: actor.userId,
      reviewerProfileId: profile.id,
      profileType: profile.profileType,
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

    const persisted = await this.repo.insertEvent(event);
    if (event.conflictOfInterestDeclared) {
      await this.repo.updateAssignmentStatus(assignment.id, 'revoked');
    } else if (input.decision === 'pass') {
      await this.repo.updateAssignmentStatus(assignment.id, 'completed');
    }

    const quorum = await this.evaluateStoryQuorum(story);
    return { event: persisted, quorum };
  }

  async recordPhase6MachineEvidence(
    actor: Principal | null | undefined,
    story: Story,
    options?: { jobRunId?: string; evidence?: Phase6MachineEvidenceRecord },
  ): Promise<Phase6MachineEvidenceRecord> {
    assertEditorialAuthority(actor);
    if (!this.repo.recordPhase6MachineEvidence) {
      throw new GsrLedgerError(
        'Phase 6 machine evidence persistence is not supported by this repository.',
        503,
      );
    }
    const record =
      options?.evidence ??
      createPhase6MachineEvidence(story, {
        jobRunId: options?.jobRunId || crypto.randomUUID(),
      });
    return this.repo.recordPhase6MachineEvidence(record);
  }

  async evaluateStoryQuorum(
    story: Story,
    phase6MachineEvidence?: Phase6MachineEvidenceRecord | null,
  ): Promise<AuthenticatedGsrQuorumResult> {
    const fingerprint = computeStoryContentFingerprint(story);
    const storyVersion = story.version || 1;
    const [profiles, assignments, events, loadedEvidence] = await Promise.all([
      this.repo.listProfiles(),
      this.repo.listAssignmentsForStory(story.id),
      this.repo.listEventsForStory(story.id),
      phase6MachineEvidence !== undefined
        ? Promise.resolve(phase6MachineEvidence)
        : this.repo.getLatestPhase6MachineEvidence
          ? this.repo.getLatestPhase6MachineEvidence(story.id, fingerprint, storyVersion)
          : Promise.resolve(null),
    ]);

    return evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence: loadedEvidence,
    });
  }

  async verifyStoryForPublication(story: Story): Promise<{
    verified: boolean;
    quorum: AuthenticatedGsrQuorumResult;
    projectedAuditRecord: GoldStandardAuditRecord | null;
    violations: string[];
  }> {
    const fingerprint = computeStoryContentFingerprint(story);
    const storyVersion = story.version || 1;
    const [profiles, assignments, events, machineEvidence] = await Promise.all([
      this.repo.listProfiles(),
      this.repo.listAssignmentsForStory(story.id),
      this.repo.listEventsForStory(story.id),
      this.repo.getLatestPhase6MachineEvidence
        ? this.repo.getLatestPhase6MachineEvidence(story.id, fingerprint, storyVersion)
        : Promise.resolve(null),
    ]);

    const quorum = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence: machineEvidence,
    });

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
