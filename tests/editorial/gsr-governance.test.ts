import { describe, it, expect } from 'vitest';
import type { Story } from '@/types/canonical';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import { validateGoldStandardAuditRecord } from '@/lib/editorial/gold-standard-review';
import {
  buildPassingChecklistResponses,
  createPhase6MachineEvidence,
  evaluateAuthenticatedGsrQuorum,
  PHASE6_MACHINE_RULESET_VERSION,
  projectAuditRecordFromAuthenticatedQuorum,
  validateReviewerSubmissionEligibility,
  type AppendOnlyReviewEvent,
  type Phase6MachineEvidenceRecord,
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
  state: ReviewerProfile['verificationState'] = 'active',
  disciplineOrPerspective?: string
): ReviewerProfile {
  return {
    id,
    userId,
    displayName: `Reviewer ${userId}`,
    profileType,
    disciplineOrPerspective:
      disciplineOrPerspective ?? (profileType === 'external_expert' ? `Discipline ${userId}` : undefined),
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
    criteriaResponses:
      decision === 'pass'
        ? buildPassingChecklistResponses(assignment.phaseId)
        : buildPassingChecklistResponses(assignment.phaseId).map((c, idx) =>
            idx === 0 ? { id: c.id, passed: false, notes: 'Issue identified during review' } : c
          ),
    conflictOfInterestDeclared: false,
    supersededEventId,
    createdAt: new Date().toISOString(),
  };
}

function buildFullQuorumFixture(story: Story) {
  const profiles: ReviewerProfile[] = [
    makeProfile('p-exp-1', 'u-exp-1', 'external_expert', 'active', 'Institutional Economics'),
    makeProfile('p-exp-2', 'u-exp-2', 'external_expert', 'active', 'Constitutional History'),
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
  const phase6MachineEvidence = createPhase6MachineEvidence(story, { jobRunId: 'run-gov-001' });

  return { profiles, assignments, events, phase6MachineEvidence };
}

describe('Authenticated Gold Standard Review Governance (Workstream A.3)', () => {
  it('approves publication only when all 7 phases satisfy distinct authenticated quorum', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);

    const quorum = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence,
    });
    expect(quorum.allPhasesSatisfied).toBe(true);
    expect(quorum.violations).toEqual([]);

    const projected = projectAuditRecordFromAuthenticatedQuorum(story, quorum, profiles);
    expect(projected).not.toBeNull();
    expect(validateGoldStandardAuditRecord(projected, story).valid).toBe(true);
  });

  it('rejects Phase 1 with fewer than 2 distinct independent experts', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);
    events.splice(1, 1); // remove 2nd expert

    const quorum = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence,
    });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[1].satisfied).toBe(false);
  });

  it('rejects Phase 2 if a single user holds two reader profiles', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);
    // Make 4th reader share u-rdr-3's auth userId
    profiles[5] = makeProfile('p-rdr-4', 'u-rdr-3', 'curious_layperson');
    assignments[5] = makeAssignment('a-5', story, 2, profiles[5]);
    events[5] = makeEvent('e-5', assignments[5], profiles[5], 'pass');

    const quorum = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence,
    });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[2].satisfied).toBe(false);
  });

  it('invalidates prior approvals when story content is materially edited', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);

    const editedStory = buildStory({
      blocks: [{ id: 'b1', type: 'paragraph', content: 'Materially modified narrative body.' }],
    });

    const quorum = evaluateAuthenticatedGsrQuorum({
      story: editedStory,
      profiles,
      assignments,
      events,
      phase6MachineEvidence,
    });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[7].satisfied).toBe(false);
    expect(quorum.phases[6].satisfied).toBe(false);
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
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);
    events.push(makeEvent('e-revoke', assignments[10], profiles[10], 'fail', 'revoked', 'e-10'));

    const quorum = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence,
    });
    expect(quorum.allPhasesSatisfied).toBe(false);
    expect(quorum.phases[7].satisfied).toBe(false);
  });

  it('Finding 1: fails closed on missing, stale, mismatched, tampered, or failing Phase 6 machine evidence and keeps human editor mandatory', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence } = buildFullQuorumFixture(story);

    // 1. Missing machine evidence fails closed even when human editor signed off
    const missing = evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events });
    expect(missing.allPhasesSatisfied).toBe(false);
    expect(missing.phases[6].satisfied).toBe(false);

    // 2. Wrong story version
    const staleVersion: Phase6MachineEvidenceRecord = { ...phase6MachineEvidence, storyVersion: 99 };
    expect(
      evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events, phase6MachineEvidence: staleVersion }).phases[6].satisfied
    ).toBe(false);

    // 3. Mismatched ruleset version
    const wrongRuleset: Phase6MachineEvidenceRecord = {
      ...phase6MachineEvidence,
      rulesetVersion: 'legacy-v0',
    };
    expect(
      evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events, phase6MachineEvidence: wrongRuleset }).phases[6].satisfied
    ).toBe(false);

    // 4. Tampered outputDigest
    const tamperedDigest: Phase6MachineEvidenceRecord = {
      ...phase6MachineEvidence,
      outputDigest: 'f'.repeat(64),
    };
    expect(
      evaluateAuthenticatedGsrQuorum({ story, profiles, assignments, events, phase6MachineEvidence: tamperedDigest }).phases[6].satisfied
    ).toBe(false);

    // 5. Stale executedAt timestamp (> 30 days)
    const oldEvidence = createPhase6MachineEvidence(story, {
      jobRunId: 'run-old',
      executedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        profiles,
        assignments,
        events,
        phase6MachineEvidence: oldEvidence,
        now: new Date('2026-12-18T00:00:00.000Z'),
      }).phases[6].satisfied
    ).toBe(false);

    // 6. Valid machine evidence alone WITHOUT authenticated editor approval STILL fails closed
    expect(phase6MachineEvidence.rulesetVersion).toBe(PHASE6_MACHINE_RULESET_VERSION);
    const eventsWithoutPhase6Editor = events.filter(ev => ev.phaseId !== 6);
    const noEditorRes = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events: eventsWithoutPhase6Editor,
      phase6MachineEvidence,
    });
    expect(noEditorRes.allPhasesSatisfied).toBe(false);
    expect(noEditorRes.phases[6].satisfied).toBe(false);
  });

  it('Finding 2: enforces Phase 1 expert diversity (rejects missing perspectives, duplicate perspectives, and duplicate users)', () => {
    const story = buildStory();

    // Missing perspective
    const missingFixture = buildFullQuorumFixture(story);
    missingFixture.profiles[1] = {
      ...missingFixture.profiles[1],
      disciplineOrPerspective: '   ',
    };
    const missingRes = evaluateAuthenticatedGsrQuorum({ story, ...missingFixture });
    expect(missingRes.phases[1].satisfied).toBe(false);
    expect(missingRes.violations.some(v => v.includes('disciplineOrPerspective'))).toBe(true);

    // Duplicate perspective across two distinct users (case/whitespace differences normalized)
    const dupPerspFixture = buildFullQuorumFixture(story);
    dupPerspFixture.profiles[1] = {
      ...dupPerspFixture.profiles[1],
      disciplineOrPerspective: '  institutional   economics ',
    };
    const dupPerspRes = evaluateAuthenticatedGsrQuorum({ story, ...dupPerspFixture });
    expect(dupPerspRes.phases[1].satisfied).toBe(false);
    expect(dupPerspRes.violations.some(v => v.includes('2 distinct verified disciplinary'))).toBe(true);

    // Duplicate user holding two expert profiles
    const dupUserFixture = buildFullQuorumFixture(story);
    dupUserFixture.profiles[1] = makeProfile('p-exp-2', 'u-exp-1', 'external_expert', 'active', 'Public Law');
    dupUserFixture.assignments[1] = makeAssignment('a-1', story, 1, dupUserFixture.profiles[1]);
    dupUserFixture.events[1] = makeEvent('e-1', dupUserFixture.assignments[1], dupUserFixture.profiles[1], 'pass');
    const dupUserRes = evaluateAuthenticatedGsrQuorum({ story, ...dupUserFixture });
    expect(dupUserRes.phases[1].satisfied).toBe(false);
  });

  it('Finding 3: enforces exact checklist completeness, negative-note explanations, and conflict-of-interest exclusion at quorum time', () => {
    const story = buildStory();

    // Incomplete criteria in a passing event fails quorum
    const incompleteFixture = buildFullQuorumFixture(story);
    incompleteFixture.events[6] = {
      ...incompleteFixture.events[6],
      criteriaResponses: [{ id: '3.1', passed: true }],
    };
    const incompleteRes = evaluateAuthenticatedGsrQuorum({ story, ...incompleteFixture });
    expect(incompleteRes.allPhasesSatisfied).toBe(false);
    expect(incompleteRes.phases[3].satisfied).toBe(false);

    // Conflict of interest declared is NEVER counted as independent approval
    const coiFixture = buildFullQuorumFixture(story);
    coiFixture.events[7] = {
      ...coiFixture.events[7],
      conflictOfInterestDeclared: true,
      notes: 'Reviewer previously consulted for named agency',
    };
    const coiRes = evaluateAuthenticatedGsrQuorum({ story, ...coiFixture });
    expect(coiRes.allPhasesSatisfied).toBe(false);
    expect(coiRes.phases[4].satisfied).toBe(false);
    expect(coiRes.violations.some(v => v.includes('unresolved conflict-of-interest'))).toBe(true);
  });
});
