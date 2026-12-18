import { describe, it, expect } from 'vitest';
import type { Story } from '@/types/canonical';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import { validateGoldStandardAuditRecord } from '@/lib/editorial/gold-standard-review';
import {
  buildPassingChecklistResponses,
  canonicalizePhase6UtcTimestamp,
  computePhase6MachineOutputDigest,
  createHistoricalBackfillPhase6Evidence,
  createPhase6MachineEvidence,
  evaluateAuthenticatedGsrQuorum,
  PHASE6_MACHINE_RULESET_VERSION,
  projectAuditRecordFromAuthenticatedQuorum,
  tryCanonicalizePhase6UtcTimestamp,
  validateReviewerSubmissionEligibility,
  verifyPhase6MachineEvidence,
  type AppendOnlyReviewEvent,
  type Phase6MachineEvidenceRecord,
  type Phase6ProductionRunMetadata,
  type ReviewEventAction,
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
    disciplineOrPerspective: profile.disciplineOrPerspective,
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
  const phase6ProductionRun: Phase6ProductionRunMetadata = {
    id: 'run-gov-001',
    storyId: story.id,
    version: 2,
    stage: 'awaiting_human_approval',
    sourcesCount: story.sources.length,
    claimsCount: story.claims.length,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: new Date().toISOString(),
  };
  const phase6MachineEvidence = createPhase6MachineEvidence(story, {
    jobRunId: phase6ProductionRun.id,
    productionRunVersion: phase6ProductionRun.version,
    storyVersion: story.version ?? 1,
    recordedByUserId: 'u-den',
  });

  return { profiles, assignments, events, phase6MachineEvidence, phase6ProductionRun };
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

    // Missing perspective at submission time
    const missingFixture = buildFullQuorumFixture(story);
    missingFixture.profiles[1] = {
      ...missingFixture.profiles[1],
      disciplineOrPerspective: '   ',
    };
    missingFixture.events[1] = {
      ...missingFixture.events[1],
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
    dupPerspFixture.events[1] = {
      ...dupPerspFixture.events[1],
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

  it('Second Pass Finding 1: rejects forged Phase 6 metrics, forged pass booleans, fabricated production run IDs, and DB version mismatches', () => {
    const story = buildStory();
    const { profiles, assignments, events, phase6MachineEvidence, phase6ProductionRun } =
      buildFullQuorumFixture(story);

    // 1. Forged metrics with recomputed SHA-256 digest (e.g. inflated claim/word count) fails closed
    const forgedMetricsBase: Omit<Phase6MachineEvidenceRecord, 'outputDigest'> = {
      ...phase6MachineEvidence,
      metrics: {
        ...phase6MachineEvidence.metrics,
        claimsCount: 99,
        verifiedClaimsCount: 99,
      },
    };
    const forgedMetrics: Phase6MachineEvidenceRecord = {
      ...forgedMetricsBase,
      outputDigest: computePhase6MachineOutputDigest(forgedMetricsBase),
    };
    const forgedMetricsRes = evaluateAuthenticatedGsrQuorum({
      story,
      profiles,
      assignments,
      events,
      phase6MachineEvidence: forgedMetrics,
      phase6ProductionRun,
    });
    expect(forgedMetricsRes.phases[6].satisfied).toBe(false);
    expect(forgedMetricsRes.violations.some(v => v.includes('contradicts recomputed story value'))).toBe(true);

    // 2. Forged passed=true on an unverified claim or undersized explainer fails closed on threshold recomputation
    const failingExplainer = buildStory({ storyType: 'explainer' }); // 3 words < 1800-word editorial target
    const failingFixture = buildFullQuorumFixture(failingExplainer);
    const forgedPassBase: Omit<Phase6MachineEvidenceRecord, 'outputDigest'> = {
      ...failingFixture.phase6MachineEvidence,
      passed: true,
    };
    const forgedPass: Phase6MachineEvidenceRecord = {
      ...forgedPassBase,
      outputDigest: computePhase6MachineOutputDigest(forgedPassBase),
    };
    const forgedPassRes = evaluateAuthenticatedGsrQuorum({
      story: failingExplainer,
      ...failingFixture,
      phase6MachineEvidence: forgedPass,
    });
    expect(forgedPassRes.phases[6].satisfied).toBe(false);
    expect(forgedPassRes.violations.some(v => v.includes('1800 narrative words'))).toBe(true);

    // 3. Fabricated/missing production run row or run version mismatch fails closed
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        profiles,
        assignments,
        events,
        phase6MachineEvidence,
        phase6ProductionRun: null,
      }).phases[6].satisfied,
    ).toBe(false);
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        profiles,
        assignments,
        events,
        phase6MachineEvidence,
        phase6ProductionRun: { ...phase6ProductionRun, version: 99 },
      }).phases[6].satisfied,
    ).toBe(false);
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        profiles,
        assignments,
        events,
        phase6MachineEvidence,
        phase6ProductionRun: { ...phase6ProductionRun, stage: 'failed' },
      }).phases[6].satisfied,
    ).toBe(false);

    // 4. Database story.version mismatch fails closed
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        profiles,
        assignments,
        events,
        phase6MachineEvidence,
        phase6ProductionRun,
        expectedStoryVersion: 3,
      }).phases[6].satisfied,
    ).toBe(false);
  });

  it('Second Pass Finding 2: resolves COI via authorized adjudication action + independent replacement while blocking self-clearance', () => {
    const story = buildStory();
    const fixture = buildFullQuorumFixture(story);
    // Reviewer u-bias-1 declares COI on phase 4
    fixture.events[7] = {
      ...fixture.events[7],
      decision: 'revision_required',
      criteriaResponses: buildPassingChecklistResponses(4).map((c, idx) =>
        idx === 0 ? { id: c.id, passed: false, notes: 'Recused for conflict' } : c,
      ),
      conflictOfInterestDeclared: true,
      notes: 'Previously advised body examined in section 2.',
    };
    fixture.assignments[7] = { ...fixture.assignments[7], status: 'revoked' };

    // Replacement independent editor approves phase 4, but COI event is NOT yet adjudicated -> STILL fails closed!
    const repProfile = makeProfile('p-bias-rep', 'u-bias-rep', 'editor', 'active');
    const repAssign = makeAssignment('a-bias-rep', story, 4, repProfile);
    const repEvent = makeEvent('e-bias-rep', repAssign, repProfile, 'pass');
    fixture.profiles.push(repProfile);
    fixture.assignments.push(repAssign);
    fixture.events.push(repEvent);

    const beforeAdj = evaluateAuthenticatedGsrQuorum({
      story,
      ...fixture,
      eventActions: [],
    });
    expect(beforeAdj.phases[4].satisfied).toBe(false);

    // Ordinary reviewer or conflicted reviewer attempting self-clearance action is ignored
    const selfAction: ReviewEventAction = {
      id: 'act-self',
      targetEventId: fixture.events[7].id,
      storyId: story.id,
      phaseId: 4,
      assignmentId: fixture.assignments[7].id,
      actionKind: 'superseded',
      actorUserId: 'u-bias',
      actorRole: 'managing_editor',
      reason: 'Attempting to clear own conflict',
      replacementEventId: repEvent.id,
      createdAt: new Date().toISOString(),
    };
    const unauthorizedRoleAction: ReviewEventAction = {
      ...selfAction,
      id: 'act-unauth',
      actorUserId: 'u-exp-1',
      actorRole: 'researcher',
    };
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        ...fixture,
        eventActions: [selfAction, unauthorizedRoleAction],
      }).phases[4].satisfied,
    ).toBe(false);

    // Authorized managing editor records append-only adjudication action -> Phase 4 resolves cleanly!
    const validAction: ReviewEventAction = {
      ...selfAction,
      id: 'act-me-1',
      actorUserId: 'user-managing-editor',
      actorRole: 'managing_editor',
      reason: 'COI accepted and superseded by independent editor assignment.',
    };
    const afterAdj = evaluateAuthenticatedGsrQuorum({
      story,
      ...fixture,
      eventActions: [validAction],
    });
    expect(afterAdj.phases[4].satisfied).toBe(true);
    expect(afterAdj.allPhasesSatisfied).toBe(true);
    expect(afterAdj.phases[4].acceptedReviewerUserIds).toEqual(['u-bias-rep']);
  });

  it('Third Pass Finding 5: evaluates Phase 1 diversity from immutable event snapshot rather than later mutable profile edits', () => {
    const story = buildStory();
    const fixture = buildFullQuorumFixture(story);

    // Both Phase 1 external_expert submissions snapped 'Institutional Economics' at submission time
    fixture.events[0] = { ...fixture.events[0], disciplineOrPerspective: 'Institutional Economics' };
    fixture.events[1] = { ...fixture.events[1], disciplineOrPerspective: 'Institutional Economics' };

    // Later mutating expert 2's profile to a different perspective MUST NOT alter historical review diversity
    fixture.profiles[1] = {
      ...fixture.profiles[1],
      disciplineOrPerspective: 'Constitutional History',
    };

    const afterProfileMutation = evaluateAuthenticatedGsrQuorum({ story, ...fixture });
    expect(afterProfileMutation.phases[1].satisfied).toBe(false);
    expect(afterProfileMutation.allPhasesSatisfied).toBe(false);
    expect(afterProfileMutation.violations.some(v => v.includes('distinct verified disciplinary'))).toBe(true);

    // Submitting with missing perspective at submission time also cannot be fixed retroactively by editing profile
    fixture.events[1] = { ...fixture.events[1], disciplineOrPerspective: undefined };
    const afterMissingAtSubmit = evaluateAuthenticatedGsrQuorum({ story, ...fixture });
    expect(afterMissingAtSubmit.phases[1].satisfied).toBe(false);
    expect(afterMissingAtSubmit.violations.some(v => v.includes('missing verified disciplineOrPerspective'))).toBe(true);
  });

  it('Fifth Pass Lifecycle: preserves valid pre-publication evidence after publication metadata/stage advances while failing closed on content edits or bad creation stage', () => {
    const story = buildStory({ version: 1, contentRevision: 1 });
    const fixture = buildFullQuorumFixture(story);

    // 1. Tampered runStageAtExecution fails closed even if digest recomputed
    const badStageBase = {
      ...fixture.phase6MachineEvidence,
      runStageAtExecution: 'published',
    };
    const badStageEv: Phase6MachineEvidenceRecord = {
      ...badStageBase,
      outputDigest: computePhase6MachineOutputDigest(badStageBase),
    };
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        ...fixture,
        phase6MachineEvidence: badStageEv,
      }).phases[6].satisfied,
    ).toBe(false);

    // 2. Post-publication advance: run moves to 'publishing' -> 'published' (version 2 -> 4)
    // and story metadata updates (version 1 -> 2) with unchanged contentRevision (1)
    const publishedStory: Story = {
      ...story,
      status: 'published',
      publicationStatus: 'published',
      publishedAt: '2026-12-18T12:00:00.000Z',
      version: 2,
      contentRevision: 1,
    };
    const afterPublish = evaluateAuthenticatedGsrQuorum({
      story: publishedStory,
      ...fixture,
      phase6ProductionRun: {
        ...fixture.phase6ProductionRun,
        stage: 'published',
        version: 4,
      },
      expectedStoryVersion: 2,
      expectedContentRevision: 1,
    });
    expect(afterPublish.phases[6].satisfied).toBe(true);
    expect(afterPublish.allPhasesSatisfied).toBe(true);

    // 3. Genuine editorial modification bumps contentRevision (1 -> 2) & fingerprint -> FAILS closed
    const editedPublishedStory: Story = {
      ...publishedStory,
      title: 'Materially Altered Post-Approval Title',
      version: 3,
      contentRevision: 2,
    };
    const afterContentEdit = evaluateAuthenticatedGsrQuorum({
      story: editedPublishedStory,
      ...fixture,
      phase6ProductionRun: {
        ...fixture.phase6ProductionRun,
        stage: 'published',
        version: 4,
      },
      expectedStoryVersion: 3,
      expectedContentRevision: 2,
    });
    expect(afterContentEdit.phases[6].satisfied).toBe(false);
    expect(afterContentEdit.allPhasesSatisfied).toBe(false);
  });

  it('Sixth Pass Tests B & D: rejects null/unknown legacy provenance and binds historical_backfill digest to final backfill fields', () => {
    const story = buildStory({ version: 2, contentRevision: 2 });
    const fixture = buildFullQuorumFixture(story);

    // Test B: Unknown legacy execution-stage provenance (runStageAtExecution = null) MUST fail closed
    const unknownStageBase = {
      ...fixture.phase6MachineEvidence,
      executionSource: 'server_machine_execution' as const,
      runStageAtExecution: null,
      storyVersion: 2,
      storyContentRevision: 2,
    };
    const unknownStageEvidence: Phase6MachineEvidenceRecord = {
      ...unknownStageBase,
      outputDigest: computePhase6MachineOutputDigest(unknownStageBase),
    };
    const unknownStageQuorum = evaluateAuthenticatedGsrQuorum({
      story,
      ...fixture,
      phase6MachineEvidence: unknownStageEvidence,
      expectedStoryVersion: 2,
      expectedContentRevision: 2,
    });
    expect(unknownStageQuorum.phases[6].satisfied).toBe(false);
    expect(
      unknownStageQuorum.violations.some(v => v.includes('unknown execution-stage provenance')),
    ).toBe(true);

    // Legacy null storyContentRevision also fails closed
    const unknownRevBase = {
      ...fixture.phase6MachineEvidence,
      runStageAtExecution: 'awaiting_human_approval',
      storyVersion: 2,
      storyContentRevision: null,
    };
    const unknownRevEvidence: Phase6MachineEvidenceRecord = {
      ...unknownRevBase,
      outputDigest: computePhase6MachineOutputDigest(unknownRevBase),
    };
    expect(
      evaluateAuthenticatedGsrQuorum({
        story,
        ...fixture,
        phase6MachineEvidence: unknownRevEvidence,
        expectedStoryVersion: 2,
        expectedContentRevision: 2,
      }).phases[6].satisfied,
    ).toBe(false);

    // Test D: Historical backfill digest reflects final persisted historical_backfill metadata & still fails Phase 6 quorum
    const backfillRecord = createHistoricalBackfillPhase6Evidence(story, {
      jobRunId: 'run-legacy-pub-3',
      productionRunVersion: 3,
      runStageAtExecution: 'published',
      storyVersion: 2,
      storyContentRevision: 2,
      actorUserId: 'me-backfill-1',
      backfillReason: 'Audit archive reconciliation for pre-fifth-pass story',
    });
    expect(backfillRecord.executionSource).toBe('historical_backfill');
    expect(backfillRecord.productionRunVersion).toBe(3);
    expect(backfillRecord.runStageAtExecution).toBe('published');
    expect(backfillRecord.storyVersion).toBe(2);
    expect(backfillRecord.storyContentRevision).toBe(2);
    expect(backfillRecord.backfillActorUserId).toBe('me-backfill-1');
    expect(backfillRecord.outputDigest).toBe(computePhase6MachineOutputDigest(backfillRecord));

    const backfillQuorum = evaluateAuthenticatedGsrQuorum({
      story,
      ...fixture,
      phase6MachineEvidence: backfillRecord,
      phase6ProductionRun: {
        ...fixture.phase6ProductionRun,
        id: 'run-legacy-pub-3',
        version: 3,
        stage: 'published',
      },
      expectedStoryVersion: 2,
      expectedContentRevision: 2,
    });
    expect(backfillQuorum.phases[6].satisfied).toBe(false);
    expect(backfillQuorum.allPhasesSatisfied).toBe(false);
  });

  it('Seventh Pass Tests A-D: canonicalizes equivalent UTC/offset timestamps, distinguishes 1ms deltas, and fails closed on invalid timestamps', () => {
    const story = buildStory({ version: 1, contentRevision: 1 });
    const utcZ = '2026-12-18T10:00:00.123Z';
    const utcPlus00 = '2026-12-18T10:00:00.123+00:00';
    const istPlus0530 = '2026-12-18T15:30:00.123+05:30';
    const pgTextMicros = '2026-12-18 10:00:00.123000+00';
    const shifted1Ms = '2026-12-18T10:00:00.124Z';
    const evaluationNow = new Date('2026-12-18T10:05:00.000Z');

    const baseEvidence = createPhase6MachineEvidence(story, {
      jobRunId: 'run-tz-canon-1',
      productionRunVersion: 1,
      storyVersion: 1,
      storyContentRevision: 1,
      executedAt: utcZ,
      recordedByUserId: 'u-editor-tz',
    });

    // Test A: Equivalent UTC representations produce identical digests & pass verification
    const digestUtcZ = computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: utcZ });
    const digestUtcPlus00 = computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: utcPlus00 });
    const digestPgText = computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: pgTextMicros });
    expect(digestUtcPlus00).toBe(digestUtcZ);
    expect(digestPgText).toBe(digestUtcZ);
    expect(
      verifyPhase6MachineEvidence(story, { ...baseEvidence, executedAt: utcPlus00 }, evaluationNow).valid,
    ).toBe(true);

    // Test B: Equivalent non-UTC timezone (+05:30) produces the exact same digest & passes verification
    const digestIst = computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: istPlus0530 });
    expect(digestIst).toBe(digestUtcZ);
    expect(
      verifyPhase6MachineEvidence(story, { ...baseEvidence, executedAt: istPlus0530 }, evaluationNow).valid,
    ).toBe(true);

    // Test C: Genuinely different instant (+1ms) changes digest & fails verification
    const digestShifted = computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: shifted1Ms });
    expect(digestShifted).not.toBe(digestUtcZ);
    const tamperedVerify = verifyPhase6MachineEvidence(
      story,
      { ...baseEvidence, executedAt: shifted1Ms },
      evaluationNow,
    );
    expect(tamperedVerify.valid).toBe(false);
    expect(tamperedVerify.violations.some(v => v.includes('outputDigest checksum failed'))).toBe(true);

    // Test D: Invalid / empty / offset-less / calendar-overflow / sub-ms non-zero timestamps fail closed everywhere
    for (const badTs of [
      '',
      '   ',
      'not-a-timestamp',
      '2026',
      '2026-12-18',
      '2026-12-18T10:00:00',
      '2026-02-30T10:00:00Z',
      '2026-12-18T10:00:00.123001+00:00',
      '2026-12-18T15:30:00.123999+05:30',
      '2026-12-18T10:00:00.0001Z',
    ]) {
      expect(tryCanonicalizePhase6UtcTimestamp(badTs)).toBeNull();
      expect(() => canonicalizePhase6UtcTimestamp(badTs)).toThrow(/Invalid Phase 6 executedAt timestamp/);
      expect(() => computePhase6MachineOutputDigest({ ...baseEvidence, executedAt: badTs })).toThrow();
      expect(() =>
        createPhase6MachineEvidence(story, { jobRunId: 'run-tz-bad', executedAt: badTs }),
      ).toThrow();
      expect(() =>
        createHistoricalBackfillPhase6Evidence(story, {
          jobRunId: 'run-tz-bad',
          productionRunVersion: 1,
          runStageAtExecution: 'published',
          storyVersion: 1,
          storyContentRevision: 1,
          actorUserId: 'u-me-bad',
          backfillReason: 'Invalid timestamp backfill check',
          executedAt: badTs,
        }),
      ).toThrow();

      const invalidVerify = verifyPhase6MachineEvidence(
        story,
        { ...baseEvidence, executedAt: badTs },
        evaluationNow,
      );
      expect(invalidVerify.valid).toBe(false);
      expect(invalidVerify.violations.some(v => v.includes('missing a valid executedAt timestamp'))).toBe(true);
    }
  });

  it('Eighth Pass: accepts zero-padded sub-millisecond digits (.123000+00:00) while rejecting non-zero sub-millisecond precision (.123001+00:00, .123999+05:30)', () => {
    const story = buildStory({ version: 1, contentRevision: 1 });
    const msZ = '2026-12-18T10:00:00.123Z';
    const zeroPaddedUtc = '2026-12-18T10:00:00.123000+00:00';
    const zeroPaddedIst = '2026-12-18T15:30:00.123000+05:30';
    const plus1Ms = '2026-12-18T10:00:00.124Z';
    const subMsUtc = '2026-12-18T10:00:00.123001+00:00';
    const subMsIst = '2026-12-18T15:30:00.123999+05:30';

    expect(tryCanonicalizePhase6UtcTimestamp(zeroPaddedUtc)).toBe(msZ);
    expect(tryCanonicalizePhase6UtcTimestamp(zeroPaddedIst)).toBe(msZ);
    expect(tryCanonicalizePhase6UtcTimestamp(subMsUtc)).toBeNull();
    expect(tryCanonicalizePhase6UtcTimestamp(subMsIst)).toBeNull();

    const baseEv = createPhase6MachineEvidence(story, {
      jobRunId: 'run-eighth-1',
      executedAt: msZ,
      recordedByUserId: 'u-ed-eighth',
    });
    expect(computePhase6MachineOutputDigest({ ...baseEv, executedAt: zeroPaddedUtc })).toBe(
      baseEv.outputDigest,
    );
    expect(computePhase6MachineOutputDigest({ ...baseEv, executedAt: zeroPaddedIst })).toBe(
      baseEv.outputDigest,
    );
    expect(computePhase6MachineOutputDigest({ ...baseEv, executedAt: plus1Ms })).not.toBe(
      baseEv.outputDigest,
    );
    expect(() => computePhase6MachineOutputDigest({ ...baseEv, executedAt: subMsUtc })).toThrow();
    expect(() => computePhase6MachineOutputDigest({ ...baseEv, executedAt: subMsIst })).toThrow();
  });
});
