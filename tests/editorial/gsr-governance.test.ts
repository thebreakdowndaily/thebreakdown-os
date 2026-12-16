import { describe, it, expect } from 'vitest';
import type { Story } from '@/types/canonical';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import { validateGoldStandardAuditRecord } from '@/lib/editorial/gold-standard-review';
import {
  evaluateAuthenticatedGsrQuorum,
  projectAuditRecordFromAuthenticatedQuorum,
  validateReviewerSubmissionEligibility,
  type AppendOnlyReviewEvent,
  type ReviewerProfile,
  type ReviewerProfileType,
  type StoryReviewAssignment,
} from '@/lib/editorial/gsr-governance';
import type { ReviewPhaseId } from '@/lib/editorial/gold-standard-review';

function buildStory(overrides?: Partial<Story & { authorId?: string }>): Story & { authorId?: string } {
  return {
    id: 'story-gsr-gov-001',
    title: 'Authenticated Governance Investigation',
    slug: 'authenticated-governance-investigation',
    summary: 'Primary evidence investigation.',
    author: 'Author One',
    authorId: 'user-author-1',
    status: 'review',
    blocks: [{ id: 'b1', type: 'paragraph', content: 'Verified narrative body.' }],
    sources: [{ id: 's1', title: 'Gazette', url: 'https://egazette.gov.in/1', tier: 1 }],
    claims: [{ id: 'c1', claim: 'Fact A', status: 'verified', sourceId: 's1' }],
    ...overrides,
  } as unknown as Story & { authorId?: string };
}

function makeProfile(
  id: string,
  userId: string,
  profileType: ReviewerProfileType,
  state: ReviewerProfile['verificationState'] = 'active'
): ReviewerProfile {
  return {
    id,
    userId,
    displayName: `Reviewer ${userId}`,
    profileType,
    verificationState: state,
    approvedByUserId: 'user-managing-editor',
    approvedAt: '2026-12-13T00:00:00.000Z',
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
  };
}

function makeAssignment(
  id: string,
  story: Story,
  phaseId: ReviewPhaseId,
  profile: ReviewerProfile
): StoryReviewAssignment {
  return {
    id,
    storyId: story.id,
    phaseId,
    reviewerProfileId: profile.id,
    reviewerUserId: profile.userId,
    assignedByUserId: 'user-managing-editor',
    contentFingerprint: computeStoryContentFingerprint(story),
    reviewedVersion: 1,
    status: 'assigned',
    assignedAt: '2026-12-13T00:00:00.000Z',
  };
}

function makeEvent(
  id: string,
  assignment: StoryReviewAssignment,
  profile: ReviewerProfile,
  decision: AppendOnlyReviewEvent['decision'] = 'pass',
  eventKind: AppendOnlyReviewEvent['eventKind'] = 'submitted',
  supersededEventId?: string
): AppendOnlyReviewEvent {
  return {
    id,
    assignmentId: assignment.id,
    storyId: assignment.storyId,
    phaseId: assignment.phaseId,
    reviewerUserId: profile.userId,
    reviewerProfileId: profile.id,
    profileType: profile.profileType,
    contentFingerprint: assignment.contentFingerprint,
    reviewedVersion: assignment.reviewedVersion,
    decision,
    eventKind,
    criteriaResponses: [{ id: 'c1', passed: decision === 'pass' }],
    conflictOfInterestDeclared: false,
    supersededEventId,
    createdAt: new Date().toISOString(),
  };
}

function buildFullQuorumFixture(story: Story) {
  const profiles: ReviewerProfile[] = [
    makeProfile('p-exp-1', 'u-exp-1', 'external_expert'),
    makeProfile('p-exp-2', 'u-exp-2', 'external_expert'),
    makeProfile('p-rdr-1', 'u-rdr-1', 'upsc_aspirant'),
    makeProfile('p-rdr-2', 'u-rdr-2', 'ma_history_student'),
    makeProfile('p-rdr-3', 'u-rdr-3', 'journalist'),
    makeProfile('p-rdr-4', 'u-rdr-4', 'curious_layperson'),
    makeProfile('p-fc', 'u-fc', 'fact_checker'),
    makeProfile('p-bias', 'u-bias', 'editor'),
    makeProfile('p-vis', 'u-vis', 'visual_reviewer'),
    makeProfile('p-den', 'u-den', 'editor'),
    makeProfile('p-eic', 'u-eic', 'editor_in_chief'),
  ];

  const phaseMap: ReviewPhaseId[] = [1, 1, 2, 2, 2, 2, 3, 4, 5, 6, 7];
  const assignments = profiles.map((p, i) => makeAssignment(`a-${i}`, story, phaseMap[i], p));
  const events = profiles.map((p, i) => makeEvent(`e-${i}`, assignments[i], p, 'pass'));

  return { profiles, assignments, events };
}

describe('Authenticated Gold Standard Review Governance (Workstream A.3)', () => {
  it('approves publication only when all 7 phases satisfy distinct authenticated quorum', () => {
    const story = buildStory();
    const { profiles, assignments, events } = buildFullQuorumFixture(story);

    const quorum = evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events });
    expect(quorum.allPhasesSatisfied).toBe(true);
    expect(quorum.violations).toEqual([]);

    const projected = projectAuditRecordFromAuthenticatedQuorum(story, quorum, profiles);
    expect(projected).not.toBeNull();
    expect(validateGoldStandardAuditRecord(projected, story).valid).toBe(true);
  });

  it('rejects Phase 1 with fewer than 2 distinct independent experts', () => {
    const story = buildStory();
    const { profiles, assignments, events } = buildFullQuorumFixture(story);
    events.splice(1, 1); // remove 2nd expert

    const quorum = evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[1].satisfied).toBe(false);
  });

  it('rejects Phase 2 if a single user holds two reader profiles', () => {
    const story = buildStory();
    const { profiles, assignments, events } = buildFullQuorumFixture(story);
    // Make 4th reader share u-rdr-3's auth userId
    profiles[5] = makeProfile('p-rdr-4', 'u-rdr-3', 'curious_layperson');
    assignments[5] = makeAssignment('a-5', story, 2, profiles[5]);
    events[5] = makeEvent('e-5', assignments[5], profiles[5], 'pass');

    const quorum = evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[2].satisfied).toBe(false);
  });

  it('invalidates prior approvals when story content is materially edited', () => {
    const story = buildStory();
    const { profiles, assignments, events } = buildFullQuorumFixture(story);

    const editedStory = buildStory({
      blocks: [{ id: 'b1', type: 'paragraph', content: 'Materially modified narrative body.' }],
    });

    const quorum = evaluateAuthenticatedGsrQuorum({ story: editedStory, profiles, assignments, events });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[7].satisfied).toBe(false);
  });

  it('blocks author self-review and suspended/revoked reviewers', () => {
    const story = buildStory();
    const authorAsFc = makeProfile('p-author-fc', 'user-author-1', 'fact_checker', 'active');
    const assignment = makeAssignment('a-author', story, 3, authorAsFc);

    const checkAuthor = validateReviewerSubmissionEligibility({
      actorUserId: 'user-author-1',
      profile: authorAsFc,
      assignment,
      story,
    });
    expect(checkAuthor.eligible).toBe(false);
    expect(checkAuthor.reason).toContain('Author independence violation');

    const suspended = makeProfile('p-susp', 'u-susp', 'fact_checker', 'suspended');
    const suspAssign = makeAssignment('a-susp', story, 3, suspended);
    const checkSuspended = validateReviewerSubmissionEligibility({
      actorUserId: 'u-susp',
      profile: suspended,
      assignment: suspAssign,
      story,
    });
    expect(checkSuspended.eligible).toBe(false);
    expect(checkSuspended.reason).toContain('suspended');
  });

  it('invalidates quorum when a required review event is revoked', () => {
    const story = buildStory();
    const { profiles, assignments, events } = buildFullQuorumFixture(story);
    events.push(makeEvent('e-revoke', assignments[10], profiles[10], 'fail', 'revoked', 'e-10'));

    const quorum = evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[7].satisfied).toBe(false);
  });
});
