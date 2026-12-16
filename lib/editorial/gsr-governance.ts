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

import type { Story } from '@/types/canonical';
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
  automatedDensityPassed?: boolean;
}): AuthenticatedGsrQuorumResult {
  const { story, profiles, assignments, events, automatedDensityPassed = true } = params;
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
    if (assignment.status === 'revoked' || assignment.status === 'stale') continue;
    if (assignment.contentFingerprint !== currentFingerprint) continue;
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
    // Keep latest decision per distinct authenticated reviewerUserId
    const latestByUser = new Map<string, AppendOnlyReviewEvent>();
    for (const ev of phaseEvents[phaseId]) {
      latestByUser.set(ev.reviewerUserId, ev);
    }

    const activeSubmissions = Array.from(latestByUser.values());
    const blockingDecisions = activeSubmissions.filter(ev => ev.decision !== 'pass');
    const passingSubmissions = activeSubmissions.filter(ev => ev.decision === 'pass');
    const distinctPassingUsers = Array.from(new Set(passingSubmissions.map(ev => ev.reviewerUserId)));
    const reasons: string[] = [];

    if (blockingDecisions.length > 0) {
      reasons.push(
        `Phase ${phaseId} has ${blockingDecisions.length} unresolved fail/revision_required decision(s).`
      );
    }

    if (phaseId === 1) {
      const expertUsers = new Set(
        passingSubmissions
          .filter(ev => ev.profileType === 'external_expert')
          .map(ev => ev.reviewerUserId)
      );
      if (expertUsers.size < 2) {
        reasons.push(
          `Phase 1 requires at least 2 distinct independent external_expert reviewers (found ${expertUsers.size}).`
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
      for (const ev of passingSubmissions) {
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
      if (!automatedDensityPassed) {
        reasons.push('Phase 6 automated knowledge density checks did not pass.');
      }
      const editorUsers = passingSubmissions.filter(ev => ev.profileType === 'editor');
      if (editorUsers.length < 1) {
        reasons.push('Phase 6 requires authenticated editor review.');
      }
    } else {
      const allowedTypes = PHASE_REQUIRED_PROFILE_TYPES[phaseId];
      const eligiblePassing = passingSubmissions.filter(ev => allowedTypes.includes(ev.profileType));
      if (eligiblePassing.length < 1) {
        reasons.push(
          `Phase ${phaseId} requires authenticated approval from: ${allowedTypes.join(' or ')}.`
        );
      }
    }

    const latestTimestamp = passingSubmissions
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
