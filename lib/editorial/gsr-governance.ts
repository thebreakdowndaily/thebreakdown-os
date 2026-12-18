/**
 * ─── The Breakdown OS — Authenticated Gold Standard Review Governance ──────────
 * Implements the authenticated reviewer governance model from
 * `docs/editorial/gsr-authenticated-review-ledger-design.md` (Issue #181).
 *
 * Guarantees:
 * 1. Reviewer identity is bound to verified Supabase Auth UUID (`userId`).
 * 2. Reviewer qualification (`ReviewerProfileType`) is separate from app role (`IntelRole`)
 *    and requires explicit editorial approval (`verificationState === 'active'`).
 * 3. Assignments bind one reviewer profile to one story, one phase, and one exact
 *    content fingerprint. Material edits invalidate prior approvals.
 * 4. Quorum is enforced by distinct authenticated `userId`s, not profile labels:
 *    - Phase 1: >= 2 distinct independent `external_expert` reviewers
 *    - Phase 2: 4 distinct independent reader perspectives
 *      (`upsc_aspirant`, `ma_history_student`, `journalist`, `curious_layperson`)
 *    - Phase 3: Independent `fact_checker`
 *    - Phase 4: Independent `editor`
 *    - Phase 5: Verified `visual_reviewer` (or assigned `editor`)
 *    - Phase 6: Automated density check + authenticated `editor` review
 *    - Phase 7: Independent `editor_in_chief` sign-off
 * 5. Review events are append-only (`submitted`, `superseded`, `revoked`).
 */

import crypto from 'node:crypto';
import type { Story } from '@/types/canonical';
import { countNarrativeWords } from '@/lib/story/narrative-metrics';
import { computeStoryContentFingerprint } from './content-fingerprint';
import {
  PHASE_CONFIG,
  type GoldStandardAuditRecord,
  type ReviewPhaseId,
} from './gold-standard-review';

export type ReviewerProfileType =
  | 'external_expert'
  | 'upsc_aspirant'
  | 'ma_history_student'
  | 'journalist'
  | 'curious_layperson'
  | 'fact_checker'
  | 'editor'
  | 'visual_reviewer'
  | 'editor_in_chief';

export type ReviewerVerificationState = 'pending' | 'active' | 'suspended' | 'revoked';

export type ReviewAssignmentStatus = 'assigned' | 'completed' | 'stale' | 'revoked';

export type ReviewDecision = 'pass' | 'fail' | 'revision_required';

export type ReviewEventKind = 'submitted' | 'superseded' | 'revoked';

export interface ReviewerProfile {
  id: string;
  userId: string;
  displayName: string;
  profileType: ReviewerProfileType;
  disciplineOrPerspective?: string;
  verificationState: ReviewerVerificationState;
  approvedByUserId?: string;
  approvedAt?: string;
  revokedByUserId?: string;
  revokedAt?: string;
  revocationReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoryReviewAssignment {
  id: string;
  storyId: string;
  phaseId: ReviewPhaseId;
  reviewerProfileId: string;
  reviewerUserId: string;
  assignedByUserId: string;
  contentFingerprint: string;
  reviewedVersion: number;
  status: ReviewAssignmentStatus;
  assignedAt: string;
  expiresAt?: string;
}

export interface AppendOnlyReviewEvent {
  id: string;
  assignmentId: string;
  storyId: string;
  phaseId: ReviewPhaseId;
  reviewerUserId: string;
  reviewerProfileId: string;
  profileType: ReviewerProfileType;
  contentFingerprint: string;
  reviewedVersion: number;
  decision: ReviewDecision;
  eventKind: ReviewEventKind;
  criteriaResponses: Array<{ id: string; passed: boolean; notes?: string }>;
  notes?: string;
  conflictOfInterestDeclared: boolean;
  supersededEventId?: string;
  createdAt: string;
}

export interface PhaseQuorumStatus {
  phaseId: ReviewPhaseId;
  satisfied: boolean;
  reasons: string[];
  acceptedReviewerUserIds: string[];
  latestDecisionTimestamp?: string;
}

export interface AuthenticatedGsrQuorumResult {
  storyId: string;
  contentFingerprint: string;
  allPhasesSatisfied: boolean;
  phases: Record<ReviewPhaseId, PhaseQuorumStatus>;
  violations: string[];
}

export interface PhaseCriterionDefinition {
  id: string;
  description: string;
}

export type CriteriaResponseInput = {
  id: string;
  passed: boolean;
  notes?: string;
};

/**
 * Authoritative 7-phase checklist criterion catalog matching
 * `docs/editorial/editorial-review-checklist.md`.
 */
export const PHASE_CHECKLIST_CRITERIA: Record<ReviewPhaseId, readonly PhaseCriterionDefinition[]> = {
  1: [
    { id: '1.1', description: 'Factual claims accurate according to subject-matter expertise' },
    { id: '1.2', description: 'Scholarly interpretations presented fairly' },
    { id: '1.3', description: 'Cited scholars correctly attributed with their actual positions' },
    { id: '1.4', description: 'No significant omissions of primary evidence, arguments, or sources' },
    { id: '1.5', description: 'Free of embarrassing factual errors' },
    { id: '1.6', description: 'Meets professional scholarly standards for accuracy' },
    { id: '1.7', description: 'No claim contradicted by the weight of primary evidence' },
    { id: '1.8', description: 'Areas of scholarly disagreement documented' },
  ],
  2: [
    { id: '2.1', description: 'UPSC aspirant report reviewed and confusion points documented' },
    { id: '2.2', description: 'MA History student report reviewed and confusion points documented' },
    { id: '2.3', description: 'Journalist report reviewed and confusion points documented' },
    { id: '2.4', description: 'Curious layperson report reviewed and confusion points documented' },
    { id: '2.5', description: 'Confusion points analysed and categorised' },
    { id: '2.6', description: 'Revision or documented justification recorded in response to confusion' },
  ],
  3: [
    { id: '3.1', description: 'Every claim links to a valid Claim Registry entry' },
    { id: '3.2', description: 'Every claim cites evidence from the Evidence Hierarchy' },
    { id: '3.3', description: 'Evidence references correctly support cited claims against original sources' },
    { id: '3.4', description: 'No evidence cited out of surrounding source context' },
    { id: '3.5', description: 'Level 1 primary citations verified against original documents' },
    { id: '3.6', description: 'Counterarguments documented for contested/weak claims' },
    { id: '3.7', description: 'Confidence scores match available evidence strength' },
    { id: '3.8', description: 'No claim contradicts its cited evidence' },
    { id: '3.9', description: 'Established claims supported by multiple independent Level 1-2 sources' },
    { id: '3.10', description: 'All listed sources are real, accessible, and correctly cited' },
  ],
  4: [
    { id: '4.1', description: 'Nationalist bias: no nation perspective privileged without evidence' },
    { id: '4.2', description: 'Nationalist bias: all relevant parties scrutinised equally' },
    { id: '4.3', description: 'Imperial bias: avoids coloniser framing as neutral default' },
    { id: '4.4', description: 'Imperial bias: colonial sources contextualised institutionally' },
    { id: '4.5', description: 'Presentism: historical actors judged in historical context' },
    { id: '4.6', description: 'Presentism: contemporary comparisons explicitly signposted' },
    { id: '4.7', description: 'Hindsight bias: outcomes not framed as inevitable without contingencies' },
    { id: '4.8', description: 'Hindsight bias: counterfactuals and contingencies represented alongside narrative' },
    { id: '4.9', description: 'Selection bias: evidence drawn across multiple perspectives' },
    { id: '4.10', description: 'Selection bias: dissenting sources cited and engaged with' },
    { id: '4.11', description: 'Confirmation bias: dissenting position fairly recognisable' },
    { id: '4.12', description: 'Confirmation bias: reviewer actively searched for contradicting evidence' },
  ],
  5: [
    { id: '5.1', description: 'Documented visual provenance (creator, date, location)' },
    { id: '5.2', description: 'Confirmed license or copyright status permitting publication' },
    { id: '5.3', description: 'Editorial caption explains historical/explanatory significance' },
    { id: '5.4', description: 'Pedagogical purpose verified (non-decorative visuals only)' },
    { id: '5.5', description: 'WCAG accessible alt text conveys visual information' },
    { id: '5.6', description: 'Visual links to supporting Claim Registry entries' },
    { id: '5.7', description: 'Charts include source data and methodology' },
    { id: '5.8', description: 'Maps include scale, projection, and legend' },
    { id: '5.9', description: 'No AI-generated images used for historical/primary reporting' },
    { id: '5.10', description: 'AI-generated explanatory diagrams explicitly labelled' },
    { id: '5.11', description: 'WCAG AA colour contrast verified' },
    { id: '5.12', description: 'All planned visuals are curated verified assets (no placeholders)' },
  ],
  6: [
    { id: '6.1', description: 'Claims density target evaluated' },
    { id: '6.2', description: 'Evidence entries density target evaluated' },
    { id: '6.3', description: 'Sources density target evaluated' },
    { id: '6.4', description: 'Primary/historical documents target evaluated' },
    { id: '6.5', description: 'Archival/verified visual assets target evaluated' },
    { id: '6.6', description: 'Maps/spatial visuals target evaluated' },
    { id: '6.7', description: 'Thinker/actor profiles target evaluated' },
    { id: '6.8', description: 'Historiographical/interpretive perspectives evaluated' },
    { id: '6.9', description: 'Learning objectives / reader takeaways evaluated' },
    { id: '6.10', description: 'Glossary terms / definitions evaluated' },
    { id: '6.11', description: 'Content block types appropriately used' },
    { id: '6.12', description: 'Word count and analytical depth match scope' },
  ],
  7: [
    { id: '7.1', description: 'Major interpretive claims explicitly identified' },
    { id: '7.2', description: 'Evidence backing every major claim identified and verifiable' },
    { id: '7.3', description: 'Primary source behind cited evidence identified' },
    { id: '7.4', description: 'Scholarly disagreement documented with grounds and counter-evidence' },
    { id: '7.5', description: 'Editorial reasoning for chosen framing documented' },
    { id: '7.6', description: 'Public scholarly/tribunal defensibility articulated' },
    { id: '7.7', description: 'No major claim rests on a single easily contested source' },
    { id: '7.8', description: 'Overall interpretive arc supported by cumulative evidence' },
    { id: '7.9', description: 'Distinguishes established facts, scholarly interpretation, and analysis' },
    { id: '7.10', description: 'Limitations, open questions, and disagreements explicitly acknowledged' },
  ],
};

export function buildPassingChecklistResponses(
  phaseId: ReviewPhaseId,
  notes?: string,
): CriteriaResponseInput[] {
  return PHASE_CHECKLIST_CRITERIA[phaseId].map((criterion) => ({
    id: criterion.id,
    passed: true,
    ...(notes ? { notes } : {}),
  }));
}

export function validatePhaseCriteriaResponses(
  phaseId: ReviewPhaseId,
  decision: ReviewDecision,
  responses: readonly CriteriaResponseInput[] | undefined | null,
): { valid: boolean; errors: string[] } {
  const expected = PHASE_CHECKLIST_CRITERIA[phaseId];
  if (!expected) {
    return { valid: false, errors: [`Unknown review phase "${phaseId}".`] };
  }
  const errors: string[] = [];
  const expectedIds = new Set(expected.map((c) => c.id));
  const seenIds = new Set<string>();
  const failedIds: string[] = [];

  if (!Array.isArray(responses) || responses.length === 0) {
    return {
      valid: false,
      errors: [`Phase ${phaseId} requires checklist criteria responses for: ${Array.from(expectedIds).join(', ')}.`],
    };
  }

  for (const item of responses) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      errors.push(`Phase ${phaseId} contains malformed criterion response entry.`);
      continue;
    }
    const id = item.id.trim();
    if (!expectedIds.has(id)) {
      errors.push(`Unknown criterion ID "${id}" for Phase ${phaseId}.`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate criterion ID "${id}" in Phase ${phaseId} submission.`);
      continue;
    }
    seenIds.add(id);

    if (typeof item.passed !== 'boolean') {
      errors.push(`Criterion "${id}" in Phase ${phaseId} must specify boolean passed.`);
      continue;
    }
    if (!item.passed) {
      failedIds.push(id);
      if (!item.notes || item.notes.trim().length === 0) {
        errors.push(`Negative response for criterion "${id}" in Phase ${phaseId} requires an explanatory note.`);
      }
    }
  }

  const missingIds = expected.map((c) => c.id).filter((id) => !seenIds.has(id));
  if (decision === 'pass') {
    if (missingIds.length > 0) {
      errors.push(
        `Phase ${phaseId} passing decision is missing required checklist criteria: ${missingIds.join(', ')}.`
      );
    }
    if (failedIds.length > 0) {
      errors.push(
        `Phase ${phaseId} passing decision cannot accept failed criteria: ${failedIds.join(', ')}.`
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validateConflictOfInterestDeclaration(params: {
  decision: ReviewDecision;
  conflictOfInterestDeclared: boolean;
  notes?: string;
}): { valid: boolean; reason?: string } {
  if (!params.conflictOfInterestDeclared) {
    return { valid: true };
  }
  if (!params.notes || params.notes.trim().length === 0) {
    return {
      valid: false,
      reason: 'Conflict-of-interest disclosure requires an explanation in review notes.',
    };
  }
  if (params.decision === 'pass') {
    return {
      valid: false,
      reason:
        'A reviewer with a declared conflict of interest cannot submit an approving ("pass") decision; recuse with revision_required/fail for independent replacement.',
    };
  }
  return { valid: true };
}

export const PHASE6_MACHINE_RULESET_VERSION = 'phase6-density-v1';
export const PHASE6_MACHINE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface Phase6MachineMetrics {
  claimsCount: number;
  verifiedClaimsCount: number;
  sourcesCount: number;
  primarySourcesCount: number;
  narrativeWordCount: number;
}

export interface Phase6MachineEvidenceRecord {
  jobRunId: string;
  storyId: string;
  storyVersion: number;
  contentFingerprint: string;
  rulesetVersion: string;
  executedAt: string;
  outputDigest: string;
  passed: boolean;
  metrics: Phase6MachineMetrics;
}

function stableDigestPayload(record: Omit<Phase6MachineEvidenceRecord, 'outputDigest'>): string {
  return JSON.stringify({
    jobRunId: record.jobRunId,
    storyId: record.storyId,
    storyVersion: record.storyVersion,
    contentFingerprint: record.contentFingerprint,
    rulesetVersion: record.rulesetVersion,
    executedAt: record.executedAt,
    passed: record.passed,
    metrics: {
      claimsCount: record.metrics.claimsCount,
      verifiedClaimsCount: record.metrics.verifiedClaimsCount,
      sourcesCount: record.metrics.sourcesCount,
      primarySourcesCount: record.metrics.primarySourcesCount,
      narrativeWordCount: record.metrics.narrativeWordCount,
    },
  });
}

export function computePhase6MachineOutputDigest(
  record: Omit<Phase6MachineEvidenceRecord, 'outputDigest'>,
): string {
  return crypto.createHash('sha256').update(stableDigestPayload(record)).digest('hex');
}

/**
 * Evaluates objective Phase 6 machine density/provenance metrics for a story
 * and signs the record digest bound to exact story ID, version, fingerprint, jobRunId,
 * ruleset version, and timestamp. Does NOT replace human editor review in Phase 6.
 */
export function createPhase6MachineEvidence(
  story: Story,
  options: {
    jobRunId: string;
    executedAt?: string;
    rulesetVersion?: string;
  },
): Phase6MachineEvidenceRecord {
  const claims = Array.isArray(story.claims) ? story.claims : [];
  const sources = Array.isArray(story.sources) ? story.sources : [];
  const verifiedClaimsCount = claims.filter((c) => {
    const status = String((c as { status?: string; verificationStatus?: string }).status ||
      (c as { verificationStatus?: string }).verificationStatus || '').toLowerCase();
    return status !== 'unverified' && status !== 'unsupported' && status !== 'rejected' && status !== 'disputed';
  }).length;
  const primarySourcesCount = sources.filter((s) => Number((s as { tier?: unknown }).tier) === 1).length;
  const narrativeWordCount = countNarrativeWords(story.blocks as any);

  const metrics: Phase6MachineMetrics = {
    claimsCount: claims.length,
    verifiedClaimsCount,
    sourcesCount: sources.length,
    primarySourcesCount,
    narrativeWordCount,
  };

  const passed =
    metrics.claimsCount >= 1 &&
    metrics.verifiedClaimsCount === metrics.claimsCount &&
    metrics.sourcesCount >= 1 &&
    Array.isArray(story.blocks) &&
    story.blocks.length > 0;

  const base: Omit<Phase6MachineEvidenceRecord, 'outputDigest'> = {
    jobRunId: options.jobRunId,
    storyId: story.id,
    storyVersion: story.version || 1,
    contentFingerprint: computeStoryContentFingerprint(story),
    rulesetVersion: options.rulesetVersion ?? PHASE6_MACHINE_RULESET_VERSION,
    executedAt: options.executedAt ?? new Date().toISOString(),
    passed,
    metrics,
  };

  return {
    ...base,
    outputDigest: computePhase6MachineOutputDigest(base),
  };
}

export function verifyPhase6MachineEvidence(
  story: Story,
  evidence: Phase6MachineEvidenceRecord | null | undefined,
  now: Date = new Date(),
): { valid: boolean; violations: string[] } {
  if (!evidence || typeof evidence !== 'object') {
    return {
      valid: false,
      violations: ['Phase 6 missing authoritative machine evidence record for knowledge density verification.'],
    };
  }

  const violations: string[] = [];
  const expectedFingerprint = computeStoryContentFingerprint(story);
  const expectedVersion = story.version || 1;

  if (!evidence.jobRunId || typeof evidence.jobRunId !== 'string' || evidence.jobRunId.trim().length === 0) {
    violations.push('Phase 6 machine evidence is missing a valid jobRunId.');
  }
  if (evidence.storyId !== story.id) {
    violations.push(`Phase 6 machine evidence storyId mismatch (expected "${story.id}", found "${evidence.storyId}").`);
  }
  if (evidence.storyVersion !== expectedVersion) {
    violations.push(
      `Phase 6 machine evidence is stale for story version ${expectedVersion} (recorded version ${evidence.storyVersion}).`
    );
  }
  if (evidence.contentFingerprint !== expectedFingerprint) {
    violations.push('Phase 6 machine evidence contentFingerprint does not match the current story content.');
  }
  if (evidence.rulesetVersion !== PHASE6_MACHINE_RULESET_VERSION) {
    violations.push(
      `Phase 6 machine evidence rulesetVersion "${evidence.rulesetVersion}" does not match required "${PHASE6_MACHINE_RULESET_VERSION}".`
    );
  }

  const executedMs = Date.parse(evidence.executedAt);
  if (!evidence.executedAt || Number.isNaN(executedMs)) {
    violations.push('Phase 6 machine evidence is missing a valid executedAt timestamp.');
  } else {
    if (executedMs > now.getTime() + 60_000) {
      violations.push('Phase 6 machine evidence executedAt timestamp is in the future.');
    }
    if (now.getTime() - executedMs > PHASE6_MACHINE_MAX_AGE_MS) {
      violations.push('Phase 6 machine evidence executedAt timestamp has expired and must be re-run.');
    }
  }

  if (!evidence.metrics || typeof evidence.metrics !== 'object') {
    violations.push('Phase 6 machine evidence is missing density metrics.');
  } else {
    if (!/^[a-f0-9]{64}$/i.test(evidence.outputDigest || '')) {
      violations.push('Phase 6 machine evidence outputDigest must be a valid SHA-256 hex digest.');
    } else {
      const expectedDigest = computePhase6MachineOutputDigest({
        jobRunId: evidence.jobRunId,
        storyId: evidence.storyId,
        storyVersion: evidence.storyVersion,
        contentFingerprint: evidence.contentFingerprint,
        rulesetVersion: evidence.rulesetVersion,
        executedAt: evidence.executedAt,
        passed: evidence.passed,
        metrics: evidence.metrics,
      });
      if (evidence.outputDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
        violations.push('Phase 6 machine evidence outputDigest failed integrity verification.');
      }
    }
  }

  if (evidence.passed !== true) {
    violations.push('Phase 6 automated knowledge density machine run did not pass.');
  }

  return { valid: violations.length === 0, violations };
}

export function normalizeDisciplinePerspective(value?: string | null): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return normalized.length > 0 ? normalized : null;
}

export const PHASE_REQUIRED_PROFILE_TYPES: Record<ReviewPhaseId, ReviewerProfileType[]> = {
  1: ['external_expert'],
  2: ['upsc_aspirant', 'ma_history_student', 'journalist', 'curious_layperson'],
  3: ['fact_checker'],
  4: ['editor'],
  5: ['visual_reviewer', 'editor'],
  6: ['editor'],
  7: ['editor_in_chief'],
};

export const AUTHOR_INDEPENDENT_PHASES = new Set<ReviewPhaseId>([1, 2, 3, 4, 7]);

function isAuthorSelfReview(story: Story, actorUserId: string, actorDisplayName?: string): boolean {
  const actorIdNorm = actorUserId.trim().toLowerCase();
  const storyAuthorId = (story as Story & { authorId?: string }).authorId;
  if (storyAuthorId && storyAuthorId.trim().toLowerCase() === actorIdNorm) {
    return true;
  }
  const storyAuthorNorm = (story.author || '').trim().toLowerCase();
  if (storyAuthorNorm && storyAuthorNorm === actorIdNorm) {
    return true;
  }
  if (actorDisplayName && storyAuthorNorm && actorDisplayName.trim().toLowerCase() === storyAuthorNorm) {
    return true;
  }
  return false;
}

/**
 * Validates that an authenticated user + profile + assignment may submit a review
 * event for the given story and phase.
 */
export function validateReviewerSubmissionEligibility(params: {
  actorUserId: string;
  profile: ReviewerProfile;
  assignment: StoryReviewAssignment;
  story: Story;
  now?: Date;
}): { eligible: boolean; reason?: string } {
  const { actorUserId, profile, assignment, story, now = new Date() } = params;

  if (!actorUserId || actorUserId.trim().length === 0) {
    return { eligible: false, reason: 'Authenticated user ID is required.' };
  }

  if (profile.userId !== actorUserId) {
    return { eligible: false, reason: 'Reviewer profile does not belong to the authenticated user.' };
  }

  if (profile.verificationState !== 'active') {
    return {
      eligible: false,
      reason: `Reviewer profile is "${profile.verificationState}" and cannot submit reviews.`,
    };
  }

  if (assignment.reviewerProfileId !== profile.id || assignment.reviewerUserId !== actorUserId) {
    return { eligible: false, reason: 'Assignment is bound to a different reviewer identity.' };
  }

  if (assignment.storyId !== story.id) {
    return { eligible: false, reason: 'Assignment belongs to a different story.' };
  }

  if (assignment.status !== 'assigned') {
    return { eligible: false, reason: `Assignment status "${assignment.status}" is not open for submission.` };
  }

  if (assignment.expiresAt && Date.parse(assignment.expiresAt) < now.getTime()) {
    return { eligible: false, reason: 'Review assignment has expired.' };
  }

  const currentFingerprint = computeStoryContentFingerprint(story);
  if (assignment.contentFingerprint !== currentFingerprint) {
    return {
      eligible: false,
      reason: 'Story content changed after assignment; assignment is stale and must be re-issued.',
    };
  }

  const allowedProfiles = PHASE_REQUIRED_PROFILE_TYPES[assignment.phaseId];
  if (!allowedProfiles.includes(profile.profileType)) {
    return {
      eligible: false,
      reason: `Profile type "${profile.profileType}" is not eligible for Phase ${assignment.phaseId}.`,
    };
  }

  if (
    assignment.phaseId === 1 &&
    normalizeDisciplinePerspective(profile.disciplineOrPerspective) === null
  ) {
    return {
      eligible: false,
      reason: 'Phase 1 external_expert profile must declare a verified disciplineOrPerspective.',
    };
  }

  if (
    AUTHOR_INDEPENDENT_PHASES.has(assignment.phaseId) &&
    isAuthorSelfReview(story, actorUserId, profile.displayName)
  ) {
    return {
      eligible: false,
      reason: `Author independence violation: story author cannot review Phase ${assignment.phaseId}.`,
    };
  }

  return { eligible: true };
}

/**
 * Evaluates full 7-phase quorum from append-only review events, verified profiles,
 * and story assignments bound to the exact current content fingerprint.
 */
export function evaluateAuthenticatedGsrQuorum(params: {
  story: Story;
  profiles: ReviewerProfile[];
  assignments: StoryReviewAssignment[];
  events: AppendOnlyReviewEvent[];
  phase6MachineEvidence?: Phase6MachineEvidenceRecord | null;
  now?: Date;
}): AuthenticatedGsrQuorumResult {
  const { story, profiles, assignments, events, phase6MachineEvidence, now = new Date() } = params;
  const currentFingerprint = computeStoryContentFingerprint(story);
  const profileMap = new Map(profiles.map(p => [p.id, p]));
  const assignmentMap = new Map(assignments.map(a => [a.id, a]));

  const revokedEventIds = new Set<string>();
  const supersededEventIds = new Set<string>();
  for (const ev of events) {
    if (ev.eventKind === 'revoked' && ev.supersededEventId) {
      revokedEventIds.add(ev.supersededEventId);
    }
    if (ev.eventKind === 'superseded' && ev.supersededEventId) {
      supersededEventIds.add(ev.supersededEventId);
    }
  }

  // Group active, fingerprint-matched, eligible submitted events by phase
  const phaseEvents: Record<ReviewPhaseId, AppendOnlyReviewEvent[]> = {
    1: [],
    2: [],
    3: [],
    4: [],
    5: [],
    6: [],
    7: [],
  };

  const sortedEvents = [...events].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );

  for (const ev of sortedEvents) {
    if (ev.eventKind !== 'submitted') continue;
    if (revokedEventIds.has(ev.id) || supersededEventIds.has(ev.id)) continue;
    if (ev.storyId !== story.id) continue;
    if (ev.contentFingerprint !== currentFingerprint) continue;

    const profile = profileMap.get(ev.reviewerProfileId);
    const assignment = assignmentMap.get(ev.assignmentId);
    if (!profile || profile.verificationState !== 'active') continue;
    if (profile.userId !== ev.reviewerUserId) continue;
    if (!assignment || assignment.storyId !== story.id) continue;
    if (assignment.contentFingerprint !== currentFingerprint) continue;
    // Retain COI events on non-stale assignments so unresolved COI disclosures are flagged
    // explicitly below until superseded/revoked; non-COI revoked/stale assignments are excluded.
    if (assignment.status === 'stale' || (assignment.status === 'revoked' && !ev.conflictOfInterestDeclared)) {
      continue;
    }
    if (
      AUTHOR_INDEPENDENT_PHASES.has(ev.phaseId) &&
      isAuthorSelfReview(story, ev.reviewerUserId, profile.displayName)
    ) {
      continue;
    }

    phaseEvents[ev.phaseId].push(ev);
  }

  const phases = {} as Record<ReviewPhaseId, PhaseQuorumStatus>;
  const violations: string[] = [];

  for (const phaseId of [1, 2, 3, 4, 5, 6, 7] as ReviewPhaseId[]) {
    const reasons: string[] = [];

    // Explicit unresolved conflict-of-interest check: any active event declaring a COI
    // prevents independent approval until formally superseded/revoked and replaced.
    const unresolvedConflicts = phaseEvents[phaseId].filter(ev => ev.conflictOfInterestDeclared);
    for (const conflictEv of unresolvedConflicts) {
      reasons.push(
        `Phase ${phaseId} has an unresolved conflict-of-interest disclosure from reviewer "${conflictEv.reviewerUserId}"; independent replacement review required.`
      );
    }

    // Keep latest unconflicted decision per distinct authenticated reviewerUserId
    const latestByUser = new Map<string, AppendOnlyReviewEvent>();
    for (const ev of phaseEvents[phaseId]) {
      if (ev.conflictOfInterestDeclared) continue;
      latestByUser.set(ev.reviewerUserId, ev);
    }

    const activeSubmissions = Array.from(latestByUser.values());
    const blockingDecisions = activeSubmissions.filter(ev => ev.decision !== 'pass');
    const validatedPassingSubmissions: AppendOnlyReviewEvent[] = [];

    for (const ev of activeSubmissions) {
      const criteriaCheck = validatePhaseCriteriaResponses(phaseId, ev.decision, ev.criteriaResponses);
      if (!criteriaCheck.valid) {
        reasons.push(
          `Phase ${phaseId} submission "${ev.id}" failed checklist validation: ${criteriaCheck.errors.join(' ')}`
        );
        continue;
      }
      if (ev.decision === 'pass') {
        validatedPassingSubmissions.push(ev);
      }
    }

    const distinctPassingUsers = Array.from(new Set(validatedPassingSubmissions.map(ev => ev.reviewerUserId)));

    if (blockingDecisions.length > 0) {
      reasons.push(
        `Phase ${phaseId} has ${blockingDecisions.length} unresolved fail/revision_required decision(s).`
      );
    }

    if (phaseId === 1) {
      const expertPassing = validatedPassingSubmissions.filter(ev => ev.profileType === 'external_expert');
      const expertUsers = new Set(expertPassing.map(ev => ev.reviewerUserId));
      const distinctPerspectives = new Set<string>();
      const missingPerspectiveReviewers: string[] = [];

      for (const ev of expertPassing) {
        const prof = profileMap.get(ev.reviewerProfileId);
        const normPerspective = normalizeDisciplinePerspective(prof?.disciplineOrPerspective);
        if (!normPerspective) {
          missingPerspectiveReviewers.push(ev.reviewerUserId);
        } else {
          distinctPerspectives.add(normPerspective);
        }
      }

      if (missingPerspectiveReviewers.length > 0) {
        reasons.push(
          `Phase 1 external_expert profile(s) missing verified disciplineOrPerspective: ${missingPerspectiveReviewers.join(', ')}.`
        );
      }
      if (expertUsers.size < 2) {
        reasons.push(
          `Phase 1 requires at least 2 distinct independent external_expert reviewers (found ${expertUsers.size}).`
        );
      }
      if (distinctPerspectives.size < 2) {
        reasons.push(
          `Phase 1 requires at least 2 distinct verified disciplinary or interpretive perspectives across external experts (found ${distinctPerspectives.size}).`
        );
      }
    } else if (phaseId === 2) {
      const requiredPerspectives: ReviewerProfileType[] = [
        'upsc_aspirant',
        'ma_history_student',
        'journalist',
        'curious_layperson',
      ];
      const perspectiveUsers = new Map<ReviewerProfileType, string>();
      for (const ev of validatedPassingSubmissions) {
        if (requiredPerspectives.includes(ev.profileType)) {
          perspectiveUsers.set(ev.profileType, ev.reviewerUserId);
        }
      }
      const missingPerspectives = requiredPerspectives.filter(p => !perspectiveUsers.has(p));
      if (missingPerspectives.length > 0) {
        reasons.push(
          `Phase 2 missing required reader perspectives: ${missingPerspectives.join(', ')}.`
        );
      }
      const uniqueReaderUsers = new Set(perspectiveUsers.values());
      if (uniqueReaderUsers.size < 4 && missingPerspectives.length === 0) {
        reasons.push(
          `Phase 2 requires 4 distinct authenticated users across the 4 reader perspectives (found ${uniqueReaderUsers.size}).`
        );
      }
    } else if (phaseId === 6) {
      const machineCheck = verifyPhase6MachineEvidence(story, phase6MachineEvidence, now);
      if (!machineCheck.valid) {
        reasons.push(...machineCheck.violations);
      }
      const editorUsers = validatedPassingSubmissions.filter(ev => ev.profileType === 'editor');
      if (editorUsers.length < 1) {
        reasons.push('Phase 6 requires authenticated editor review.');
      }
    } else {
      const allowedTypes = PHASE_REQUIRED_PROFILE_TYPES[phaseId];
      const eligiblePassing = validatedPassingSubmissions.filter(ev => allowedTypes.includes(ev.profileType));
      if (eligiblePassing.length < 1) {
        reasons.push(
          `Phase ${phaseId} requires authenticated approval from: ${allowedTypes.join(' or ')}.`
        );
      }
    }

    const latestTimestamp = validatedPassingSubmissions
      .map(ev => ev.createdAt)
      .sort()
      .at(-1);

    const satisfied = reasons.length === 0;
    if (!satisfied) {
      violations.push(...reasons);
    }

    phases[phaseId] = {
      phaseId,
      satisfied,
      reasons,
      acceptedReviewerUserIds: distinctPassingUsers,
      latestDecisionTimestamp: latestTimestamp,
    };
  }

  return {
    storyId: story.id,
    contentFingerprint: currentFingerprint,
    allPhasesSatisfied: violations.length === 0,
    phases,
    violations,
  };
}

/**
 * Projects a canonical `GoldStandardAuditRecord` from an authenticated quorum evaluation.
 * Returns null if any phase is unsatisfied.
 */
export function projectAuditRecordFromAuthenticatedQuorum(
  story: Story,
  quorum: AuthenticatedGsrQuorumResult,
  profiles: ReviewerProfile[]
): GoldStandardAuditRecord | null {
  if (!quorum.allPhasesSatisfied) return null;

  const profileByUser = new Map(profiles.map(p => [p.userId, p]));
  const phaseKeyById: Record<ReviewPhaseId, keyof GoldStandardAuditRecord['phases']> = {
    1: 'phase1ExpertReview',
    2: 'phase2ReaderReview',
    3: 'phase3EvidenceAudit',
    4: 'phase4BiasAudit',
    5: 'phase5VisualAudit',
    6: 'phase6KnowledgeDensityAudit',
    7: 'phase7DefensibilityAudit',
  };

  const buildPhase = (phaseId: ReviewPhaseId) => {
    const key = phaseKeyById[phaseId];
    const cfg = PHASE_CONFIG[key];
    const status = quorum.phases[phaseId];
    const primaryUserId = status.acceptedReviewerUserIds[0];
    const profile = profileByUser.get(primaryUserId);
    const roleForLegacyRecord =
      profile?.profileType === 'visual_reviewer' ? 'visual_editor' : (profile?.profileType || 'editor');

    return {
      phaseId,
      phaseName: cfg.phaseName,
      passed: true,
      auditorId: primaryUserId,
      auditorName: profile?.displayName || primaryUserId,
      auditorRole: roleForLegacyRecord,
      auditDate: status.latestDecisionTimestamp || new Date().toISOString(),
      notes: `Verified via authenticated GSR ledger (${status.acceptedReviewerUserIds.length} reviewer(s)).`,
      blockingIssuesCount: 0,
    };
  };

  return {
    storyId: story.id,
    contentFingerprint: quorum.contentFingerprint,
    reviewedVersion: story.version || 1,
    overallPassed: true,
    completedPhasesCount: 7,
    phases: {
      phase1ExpertReview: buildPhase(1),
      phase2ReaderReview: buildPhase(2),
      phase3EvidenceAudit: buildPhase(3),
      phase4BiasAudit: buildPhase(4),
      phase5VisualAudit: buildPhase(5),
      phase6KnowledgeDensityAudit: buildPhase(6),
      phase7DefensibilityAudit: buildPhase(7),
    },
    lastAuditTimestamp: new Date().toISOString(),
  };
}
