import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Principal } from '@/features/auth/principal';
import type { Story } from '@/types/canonical';
import type { StoryService } from '@/services/interfaces/story';
import { EvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import { evaluatePublicationContractAsync } from '@/lib/editorial/canonical-publication';
import { supabaseDbCircuitBreaker } from '@/lib/resilience/db-circuit-breaker';
import { createValidGoldStandardAudit } from '@/lib/editorial/gold-standard-review';
import {
  buildPassingChecklistResponses,
  computePhase6MachineOutputDigest,
  createPhase6MachineEvidence,
  verifyPhase6MachineEvidence,
} from '@/lib/editorial/gsr-governance';
import {
  GsrLedgerError,
  GsrLedgerService,
  InMemoryGsrLedgerRepository,
  SupabaseGsrLedgerRepository,
} from '@/services/editorial/gsr-ledger.service';
import {
  handleGsrAssignmentsPost,
  handleGsrEventAdjudicatePost,
  handleGsrEventsPost,
  handleGsrPhase6Post,
  handleGsrProfilesPost,
  handleGsrStatusGet,
} from '@/app/api/editorial/gsr/handlers';
import type { ReviewPhaseId } from '@/lib/editorial/gold-standard-review';

function makePrincipal(userId: string, role: Principal['role']): Principal {
  return {
    userId,
    email: `${userId}@thebreakdown.in`,
    name: `User ${userId}`,
    role,
    isSuperAdmin: role === 'owner',
    status: 'active',
    organizationId: null,
  };
}

function makeStory(overrides?: Partial<Story & { authorId?: string }>): Story & { authorId?: string } {
  return {
    id: 'story-gsr-ledger-001',
    title: 'Parliamentary Committee Expenditure Audit',
    slug: 'parliamentary-committee-expenditure-audit',
    summary: 'Verified primary audit of ministry expenditure.',
    author: 'Reporter One',
    authorId: 'user-author-1',
    status: 'review',
    storyType: 'briefing',
    publishedAt: '2026-12-16T00:00:00.000Z',
    blocks: [{ id: 'b1', type: 'paragraph', content: 'Verified factual findings.' }],
    sources: [
      {
        id: 'src-1',
        title: 'CAG Audit Report',
        url: 'https://cag.gov.in/report/1',
        tier: 1,
      },
    ],
    claims: [
      {
        id: 'clm-1',
        claim: 'Allocation was revised downward by 14%.',
        source: 'CAG Audit Report',
        sourceId: 'src-1',
        sourceUrl: 'https://cag.gov.in/report/1',
        archiveId: 'arch-cag-001',
        status: 'verified',
        tier: 1,
        confidence: 95,
      },
    ],
    ...overrides,
  } as unknown as Story & { authorId?: string };
}

function makeStoryRepo(story: Story): StoryService {
  return {
    getStory: async (id: string) => (id === story.id ? story : undefined),
    getStoryBySlug: async (slug: string) => (slug === story.slug ? story : undefined),
  } as unknown as StoryService;
}

async function completeFullAuthenticatedQuorum(
  ledger: GsrLedgerService,
  story: Story,
  repo?: InMemoryGsrLedgerRepository,
  options?: { skipPhase6?: boolean },
) {
  const managingEditor = makePrincipal('user-me-1', 'managing_editor');
  const reviewerSpecs = [
    { userId: 'u-exp-1', type: 'external_expert' as const, phase: 1 as ReviewPhaseId, perspective: 'Fiscal Policy Analysis' },
    { userId: 'u-exp-2', type: 'external_expert' as const, phase: 1 as ReviewPhaseId, perspective: 'Constitutional & Audit Law' },
    { userId: 'u-rdr-1', type: 'upsc_aspirant' as const, phase: 2 as ReviewPhaseId },
    { userId: 'u-rdr-2', type: 'ma_history_student' as const, phase: 2 as ReviewPhaseId },
    { userId: 'u-rdr-3', type: 'journalist' as const, phase: 2 as ReviewPhaseId },
    { userId: 'u-rdr-4', type: 'curious_layperson' as const, phase: 2 as ReviewPhaseId },
    { userId: 'u-fc-1', type: 'fact_checker' as const, phase: 3 as ReviewPhaseId },
    { userId: 'u-bias-1', type: 'editor' as const, phase: 4 as ReviewPhaseId },
    { userId: 'u-vis-1', type: 'visual_reviewer' as const, phase: 5 as ReviewPhaseId },
    { userId: 'u-den-1', type: 'editor' as const, phase: 6 as ReviewPhaseId },
    { userId: 'u-eic-1', type: 'editor_in_chief' as const, phase: 7 as ReviewPhaseId },
  ];

  const activeRepo = repo ?? ((ledger as unknown as { repo: InMemoryGsrLedgerRepository }).repo);
  if (typeof activeRepo?.upsertProductionRun === 'function') {
    activeRepo.upsertProductionRun({
      id: 'run-gsr-ledger-001',
      storyId: story.id,
      version: 2,
      stage: 'awaiting_human_approval',
      sourcesCount: story.sources.length,
      claimsCount: story.claims.length,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
    });
    activeRepo.setStoryVersion(story.id, story.version ?? 1);
    activeRepo.setStoryContentRevision(story.id, story.contentRevision ?? 1);
  }

  if (!options?.skipPhase6) {
    await ledger.recordPhase6MachineEvidence(managingEditor, story, {
      jobRunId: 'run-gsr-ledger-001',
    });
  }

  const createdProfiles = [];
  for (const spec of reviewerSpecs) {
    const profile = await ledger.approveOrRegisterProfile(managingEditor, {
      userId: spec.userId,
      displayName: `Reviewer ${spec.userId}`,
      profileType: spec.type,
      disciplineOrPerspective: spec.perspective,
    });
    createdProfiles.push({ ...spec, profile });

    const assignment = await ledger.assignReviewer(managingEditor, story, {
      phaseId: spec.phase,
      reviewerProfileId: profile.id,
    });

    const reviewerPrincipal = makePrincipal(spec.userId, spec.type === 'fact_checker' ? 'fact_checker' : 'editor');
    await ledger.submitReviewDecision(reviewerPrincipal, story, {
      assignmentId: assignment.id,
      decision: 'pass',
      criteriaResponses: buildPassingChecklistResponses(spec.phase),
      conflictOfInterestDeclared: false,
      idempotencyKey: `idem-${spec.userId}-${spec.phase}`,
    });
  }

  return createdProfiles;
}

describe('GsrLedgerService & Canonical Publication Integration (Phase 2)', () => {
  it('requires the authenticated reviewer client for append-only event inserts', async () => {
    const adminClient = { schema: vi.fn() } as any;
    const adminOnlyRepo = new SupabaseGsrLedgerRepository(adminClient);
    await expect(
      adminOnlyRepo.insertEvent({
        id: 'event-1',
        assignmentId: 'assignment-1',
        storyId: 'story-1',
        phaseId: 1,
        reviewerUserId: 'reviewer-1',
        reviewerProfileId: 'profile-1',
        profileType: 'external_expert',
        contentFingerprint: 'fingerprint-1',
        reviewedVersion: 1,
        decision: 'pass',
        eventKind: 'submitted',
        criteriaResponses: [],
        conflictOfInterestDeclared: false,
        createdAt: new Date().toISOString(),
      }),
    ).rejects.toThrow(/Authenticated reviewer Supabase session is required/);
    expect(adminClient.schema).not.toHaveBeenCalled();

    const reviewerRow = {
      id: 'event-2',
      assignment_id: 'assignment-1',
      story_id: 'story-1',
      phase_id: 1,
      reviewer_user_id: 'reviewer-1',
      reviewer_profile_id: 'profile-1',
      profile_type: 'external_expert',
      content_fingerprint: 'fingerprint-1',
      reviewed_version: 1,
      decision: 'pass',
      event_kind: 'submitted',
      criteria_responses: [],
      notes: null,
      conflict_of_interest_declared: false,
      superseded_event_id: null,
      created_at: new Date().toISOString(),
    };
    const chain: any = {};
    chain.schema = vi.fn(() => chain);
    chain.from = vi.fn(() => chain);
    chain.insert = vi.fn(() => chain);
    chain.select = vi.fn(() => chain);
    chain.single = vi.fn(async () => ({ data: reviewerRow, error: null }));
    const reviewerClient = chain as any;
    const repo = new SupabaseGsrLedgerRepository(adminClient, reviewerClient);
    const saved = await repo.insertEvent({
      id: 'event-2',
      assignmentId: 'assignment-1',
      storyId: 'story-1',
      phaseId: 1,
      reviewerUserId: 'reviewer-1',
      reviewerProfileId: 'profile-1',
      profileType: 'external_expert',
      contentFingerprint: 'fingerprint-1',
      reviewedVersion: 1,
      decision: 'pass',
      eventKind: 'submitted',
      criteriaResponses: [],
      conflictOfInterestDeclared: false,
      createdAt: new Date().toISOString(),
    });
    expect(saved.id).toBe('event-2');
    expect(reviewerClient.schema).toHaveBeenCalledWith('newsroom');
    expect(reviewerClient.from).toHaveBeenCalledWith('gsr_review_events');
    expect(adminClient.schema).not.toHaveBeenCalled();
  });


  it('preserves reviewer profile identity when the same user/type is registered again', async () => {
    const repository = new InMemoryGsrLedgerRepository();
    const ledger = new GsrLedgerService(repository);
    const manager = makePrincipal('u-manager-reregister', 'managing_editor');

    const first = await ledger.approveOrRegisterProfile(manager, {
      userId: 'u-reviewer-reregister',
      displayName: 'Reviewer One',
      profileType: 'journalist',
    });
    const second = await ledger.approveOrRegisterProfile(manager, {
      userId: 'u-reviewer-reregister',
      displayName: 'Reviewer One Updated',
      profileType: 'journalist',
    });

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.displayName).toBe('Reviewer One Updated');
    expect((await repository.listProfiles()).filter(p =>
      p.userId === 'u-reviewer-reregister' && p.profileType === 'journalist'
    )).toHaveLength(1);
  });

  it('blocks profile self-approval and non-managing-editor profile registration', async () => {
    const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
    const editor = makePrincipal('u-ed-1', 'editor');
    const me = makePrincipal('u-me-1', 'managing_editor');

    await expect(
      ledger.approveOrRegisterProfile(editor, {
        userId: 'u-exp-1',
        displayName: 'Expert',
        profileType: 'external_expert',
      })
    ).rejects.toThrow(GsrLedgerError);

    await expect(
      ledger.approveOrRegisterProfile(me, {
        userId: 'u-me-1',
        displayName: 'Self',
        profileType: 'editor_in_chief',
      })
    ).rejects.toThrow(/self-approved/);
  });

  it('rejects publication when story has forged JSONB audit without authenticated GSR ledger quorum', async () => {
    const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
    const story = makeStory();
    // Attach a valid-looking synthetic JSONB audit, but ledger has zero real approvals
    story.goldStandardAudit = createValidGoldStandardAudit(story);
    story.contentFingerprint = story.goldStandardAudit.contentFingerprint;

    const publisher = makePrincipal('u-pub-1', 'managing_editor');
    const decision = await evaluatePublicationContractAsync(story, story, publisher, {
      vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
      gsrLedger: ledger,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.httpStatus).toBe(422);
    expect(decision.error).toContain('Authenticated Gold Standard Review quorum failed');
  });

  it('allows publication only when full authenticated 7-phase quorum is satisfied, and rejects after revocation or edit', async () => {
    const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
    const story = makeStory();
    const created = await completeFullAuthenticatedQuorum(ledger, story);
    const publisher = makePrincipal('u-pub-1', 'managing_editor');
    const mockVault = {
      getArtifactMetadata: async () => ({
        id: 'arch-cag-001',
        retentionState: 'verified',
        preservationState: 'preserved',
        byteLength: 1024,
      }),
      verifyCryptographicIntegrity: async () => true,
    } as unknown as EvidenceVaultService;

    const passDecision = await evaluatePublicationContractAsync(story, story, publisher, {
      vault: mockVault,
      gsrLedger: ledger,
    });
    expect(passDecision.allowed).toBe(true);
    expect(passDecision.httpStatus).toBe(200);
    expect(passDecision.publicationToken).toBeDefined();

    // Material edit invalidates quorum immediately
    const editedStory = makeStory({
      blocks: [{ id: 'b1', type: 'paragraph', content: 'Altered narrative after review.' }],
    });
    const editDecision = await evaluatePublicationContractAsync(editedStory, editedStory, publisher, {
      vault: mockVault,
      gsrLedger: ledger,
    });
    expect(editDecision.allowed).toBe(false);
    expect(editDecision.httpStatus).toBe(422);

    // Revoking EIC profile invalidates original story quorum
    const eicProfile = created.find(c => c.type === 'editor_in_chief')!.profile;
    await ledger.setProfileVerificationState(publisher, eicProfile.id, 'revoked', 'Conflict discovered');
    const revokedDecision = await evaluatePublicationContractAsync(story, story, publisher, {
      vault: mockVault,
      gsrLedger: ledger,
    });
    expect(revokedDecision.allowed).toBe(false);
    expect(revokedDecision.error).toContain('Phase 7');
  });

  it('API handlers enforce authentication, editorial permissions, and server-derived reviewer identity', async () => {
    const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
    const story = makeStory();
    const depsBase = {
      getLedger: () => ledger,
      getStoryRepo: async () => makeStoryRepo(story),
    };

    // Unauthenticated request rejected 401
    const unauthRes = await handleGsrStatusGet(
      new NextRequest('http://localhost/api/editorial/gsr?storyId=story-gsr-ledger-001'),
      { ...depsBase, getPrincipal: async () => null }
    );
    expect(unauthRes.status).toBe(401);

    // Managing editor registers expert profile
    const me = makePrincipal('u-me-1', 'managing_editor');
    const profRes = await handleGsrProfilesPost(
      new NextRequest('http://localhost/api/editorial/gsr/profiles', {
        method: 'POST',
        body: JSON.stringify({
          userId: 'u-exp-99',
          displayName: 'Dr. Rao',
          profileType: 'external_expert',
          disciplineOrPerspective: 'Administrative History',
        }),
      }),
      { ...depsBase, getPrincipal: async () => me }
    );
    expect(profRes.status).toBe(201);
    const { profile } = await profRes.json();

    // Managing editor assigns expert
    const assignRes = await handleGsrAssignmentsPost(
      new NextRequest('http://localhost/api/editorial/gsr/assignments', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          phaseId: 1,
          reviewerProfileId: profile.id,
        }),
      }),
      { ...depsBase, getPrincipal: async () => me }
    );
    expect(assignRes.status).toBe(201);
    const { assignment } = await assignRes.json();

    // Different user attempting to submit for Dr. Rao's assignment is rejected 403
    const imposter = makePrincipal('u-imposter', 'editor');
    const imposterRes = await handleGsrEventsPost(
      new NextRequest('http://localhost/api/editorial/gsr/events', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          assignmentId: assignment.id,
          decision: 'pass',
          criteriaResponses: buildPassingChecklistResponses(1),
          conflictOfInterestDeclared: false,
        }),
      }),
      { ...depsBase, getPrincipal: async () => imposter }
    );
    expect(imposterRes.status).toBe(403);

    // Actual assigned reviewer submits successfully
    const expert = makePrincipal('u-exp-99', 'analyst');
    const okRes = await handleGsrEventsPost(
      new NextRequest('http://localhost/api/editorial/gsr/events', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          assignmentId: assignment.id,
          decision: 'pass',
          criteriaResponses: buildPassingChecklistResponses(1),
          conflictOfInterestDeclared: false,
        }),
      }),
      { ...depsBase, getPrincipal: async () => expert }
    );
    expect(okRes.status).toBe(201);
  });

  it('rejects incomplete criteria, unexplained negative responses, COI approvals, and missing Phase 6 machine evidence in GsrLedgerService', async () => {
    const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
    const me = makePrincipal('u-me-crit', 'managing_editor');
    const story = makeStory();

    // External expert without disciplineOrPerspective is rejected
    await expect(
      ledger.approveOrRegisterProfile(me, {
        userId: 'u-exp-nopersp',
        displayName: 'Missing Perspective',
        profileType: 'external_expert',
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });

    const expProfile = await ledger.approveOrRegisterProfile(me, {
      userId: 'u-exp-crit',
      displayName: 'Dr. Roy',
      profileType: 'external_expert',
      disciplineOrPerspective: 'Monetary Economics',
    });
    const assignment = await ledger.assignReviewer(me, story, {
      phaseId: 1,
      reviewerProfileId: expProfile.id,
    });
    const reviewer = makePrincipal('u-exp-crit', 'analyst');

    // Missing required checklist criteria on pass -> 422
    await expect(
      ledger.submitReviewDecision(reviewer, story, {
        assignmentId: assignment.id,
        decision: 'pass',
        criteriaResponses: [{ id: '1.1', passed: true }],
        conflictOfInterestDeclared: false,
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });

    // Negative criterion without explanation note -> 422
    await expect(
      ledger.submitReviewDecision(reviewer, story, {
        assignmentId: assignment.id,
        decision: 'revision_required',
        criteriaResponses: [{ id: '1.1', passed: false }],
        conflictOfInterestDeclared: false,
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });

    // COI declared with decision='pass' -> 422
    await expect(
      ledger.submitReviewDecision(reviewer, story, {
        assignmentId: assignment.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: true,
        notes: 'Advisory board tie',
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });

    // COI declared with escalation decision='revision_required' + notes revokes assignment & blocks quorum
    const coiSubmission = await ledger.submitReviewDecision(reviewer, story, {
      assignmentId: assignment.id,
      decision: 'revision_required',
      criteriaResponses: buildPassingChecklistResponses(1).map((c, idx) =>
        idx === 0 ? { id: c.id, passed: false, notes: 'Recused due to COI' } : c,
      ),
      conflictOfInterestDeclared: true,
      notes: 'Reviewer disclosed advisory conflict and recused.',
    });
    expect(coiSubmission.quorum.phases[1].satisfied).toBe(false);
    expect(coiSubmission.quorum.violations.some(v => v.includes('conflict-of-interest'))).toBe(true);

    // Mismatched / drifted DB production-run or story version fails quorum even when human quorum completed
    const repoFull = new InMemoryGsrLedgerRepository();
    const ledgerFull = new GsrLedgerService(repoFull);
    await completeFullAuthenticatedQuorum(ledgerFull, story, repoFull);

    // Reject fabricated jobRunId when recording Phase 6 machine evidence
    await expect(
      ledgerFull.recordPhase6MachineEvidence(me, story, { jobRunId: 'run-fabricated-does-not-exist' }),
    ).rejects.toMatchObject({ httpStatus: 404 });

    // Production run version drift in DB invalidates Phase 6 quorum
    repoFull.upsertProductionRun({
      id: 'run-gsr-ledger-001',
      storyId: story.id,
      version: 99,
      stage: 'awaiting_human_approval',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
    });
    const runDriftEval = await ledgerFull.evaluateStoryQuorum(story);
    expect(runDriftEval.allPhasesSatisfied).toBe(false);
    expect(runDriftEval.phases[6].satisfied).toBe(false);

    // Database story version drift invalidates Phase 6 quorum
    repoFull.upsertProductionRun({
      id: 'run-gsr-ledger-001',
      storyId: story.id,
      version: 2,
      stage: 'awaiting_human_approval',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: new Date().toISOString(),
    });
    repoFull.setStoryVersion(story.id, 7);
    const storyVersionDriftEval = await ledgerFull.evaluateStoryQuorum(story);
    expect(storyVersionDriftEval.allPhasesSatisfied).toBe(false);
    expect(storyVersionDriftEval.phases[6].satisfied).toBe(false);
  });

  it('Second Pass Finding 2 & 3: enforces atomic single-terminal decision, idempotent retry, and full COI adjudication workflow via API', async () => {
    const repo = new InMemoryGsrLedgerRepository();
    const ledger = new GsrLedgerService(repo);
    const story = makeStory();
    await completeFullAuthenticatedQuorum(ledger, story, repo);

    const me = makePrincipal('user-me-1', 'managing_editor');
    const depsBase = {
      getLedger: () => ledger,
      getStoryRepo: async () => makeStoryRepo(story),
    };

    // Add an expert assignment for concurrency & COI resolution tests
    const expProfile = await ledger.approveOrRegisterProfile(me, {
      userId: 'u-exp-coi',
      displayName: 'Dr. Conflict',
      profileType: 'external_expert',
      disciplineOrPerspective: 'Monetary Institutions',
    });
    const coiAssign = await ledger.assignReviewer(me, story, {
      phaseId: 1,
      reviewerProfileId: expProfile.id,
    });
    const coiReviewer = makePrincipal('u-exp-coi', 'analyst');

    // Reviewer declares COI -> revokes assignment and blocks Phase 1 quorum
    const coiSub = await ledger.submitReviewDecision(coiReviewer, story, {
      assignmentId: coiAssign.id,
      decision: 'revision_required',
      criteriaResponses: buildPassingChecklistResponses(1).map((c, idx) =>
        idx === 0 ? { id: c.id, passed: false, notes: 'Conflict disclosed' } : c,
      ),
      conflictOfInterestDeclared: true,
      notes: 'Previously consulted for regulatory panel.',
      idempotencyKey: 'idem-coi-1',
    });
    expect(coiSub.quorum.phases[1].satisfied).toBe(false);
    expect((await repo.getAssignmentById(coiAssign.id))?.status).toBe('revoked');

    // Second submission on already-revoked assignment fails closed (422)
    await expect(
      ledger.submitReviewDecision(coiReviewer, story, {
        assignmentId: coiAssign.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: false,
        idempotencyKey: 'idem-coi-2',
      }),
    ).rejects.toMatchObject({ httpStatus: 422 });

    // Ordinary reviewer cannot adjudicate COI via HTTP API (403)
    const unauthAdj = await handleGsrEventAdjudicatePost(
      new NextRequest('http://localhost/api/editorial/gsr/events/adjudicate', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          targetEventId: coiSub.event.id,
          actionKind: 'superseded',
          reason: 'Ordinary reviewer trying to supersede COI',
        }),
      }),
      { ...depsBase, getPrincipal: async () => makePrincipal('u-exp-1', 'analyst') },
    );
    expect(unauthAdj.status).toBe(403);

    // Conflicted reviewer even with managing_editor role cannot clear their own COI (403)
    const selfAdj = await handleGsrEventAdjudicatePost(
      new NextRequest('http://localhost/api/editorial/gsr/events/adjudicate', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          targetEventId: coiSub.event.id,
          actionKind: 'superseded',
          reason: 'Self-clearance attempt',
        }),
      }),
      { ...depsBase, getPrincipal: async () => makePrincipal('u-exp-coi', 'managing_editor') },
    );
    expect(selfAdj.status).toBe(403);

    // Assign independent replacement expert and test atomic concurrent submissions
    const repProfile = await ledger.approveOrRegisterProfile(me, {
      userId: 'u-exp-rep',
      displayName: 'Dr. Replacement',
      profileType: 'external_expert',
      disciplineOrPerspective: 'Public Finance Governance',
    });
    const repAssign = await ledger.assignReviewer(me, story, {
      phaseId: 1,
      reviewerProfileId: repProfile.id,
    });
    const repReviewer = makePrincipal('u-exp-rep', 'analyst');

    const [s1, s2] = await Promise.allSettled([
      ledger.submitReviewDecision(repReviewer, story, {
        assignmentId: repAssign.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: false,
        idempotencyKey: 'idem-rep-race-1',
      }),
      ledger.submitReviewDecision(repReviewer, story, {
        assignmentId: repAssign.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: false,
        idempotencyKey: 'idem-rep-race-2',
      }),
    ]);
    const settledStatuses = [s1.status, s2.status].sort();
    expect(settledStatuses).toEqual(['fulfilled', 'rejected']);
    const wonEvent = s1.status === 'fulfilled' ? s1.value.event : (s2 as PromiseFulfilledResult<any>).value.event;
    expect((await repo.getAssignmentById(repAssign.id))?.status).toBe('completed');

    // Authorized managing editor adjudicates COI linking replacement event -> Phase 1 resolves cleanly!
    const okAdj = await handleGsrEventAdjudicatePost(
      new NextRequest('http://localhost/api/editorial/gsr/events/adjudicate', {
        method: 'POST',
        body: JSON.stringify({
          storyId: story.id,
          targetEventId: coiSub.event.id,
          actionKind: 'superseded',
          reason: 'Independent external expert replacement verified and approved.',
          replacementEventId: wonEvent.id,
        }),
      }),
      { ...depsBase, getPrincipal: async () => me },
    );
    expect(okAdj.status).toBe(201);
    const adjPayload = await okAdj.json();
    expect(adjPayload.quorum.phases[1].satisfied).toBe(true);
    expect(adjPayload.quorum.allPhasesSatisfied).toBe(true);
  });

  describe('Production Governance Fail-Closed Policy', () => {
    const savedEnv = {
      DATA_PROVIDER: process.env.DATA_PROVIDER,
      ENFORCE_AUTHENTICATED_GSR_LEDGER: process.env.ENFORCE_AUTHENTICATED_GSR_LEDGER,
      VERCEL_ENV: process.env.VERCEL_ENV,
      APP_ENV: process.env.APP_ENV,
      SUPABASE_URL: process.env.SUPABASE_URL,
      NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    };

    afterEach(() => {
      supabaseDbCircuitBreaker.reset();
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
    });

    it('fails closed with explicit release blocker when DATA_PROVIDER=supabase has missing ledger config', async () => {
      process.env.DATA_PROVIDER = 'supabase';
      delete process.env.ENFORCE_AUTHENTICATED_GSR_LEDGER;
      delete process.env.SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;

      const story = makeStory();
      story.goldStandardAudit = createValidGoldStandardAudit(story);
      story.contentFingerprint = story.goldStandardAudit.contentFingerprint;

      const schedulerPrincipal: Principal = {
        userId: 'system-scheduler',
        email: 'scheduler@breakdown.local',
        name: 'Editorial Scheduler',
        role: 'owner',
        isSuperAdmin: true,
        status: 'active',
        organizationId: null,
      };

      const decision = await evaluatePublicationContractAsync(story, story, schedulerPrincipal, {
        triggeredBy: 'cron',
        vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
      });

      expect(decision.allowed).toBe(false);
      expect(decision.httpStatus).toBe(503);
      expect(decision.error).toContain('RELEASE_BLOCKER_GSR_CONFIG_MISSING');
    });

    it('rejects ENFORCE_AUTHENTICATED_GSR_LEDGER=false in production/preview/supabase runtime', async () => {
      process.env.VERCEL_ENV = 'production';
      process.env.ENFORCE_AUTHENTICATED_GSR_LEDGER = 'false';

      const story = makeStory();
      story.goldStandardAudit = createValidGoldStandardAudit(story);
      story.contentFingerprint = story.goldStandardAudit.contentFingerprint;

      const publisher = makePrincipal('u-pub-policy', 'owner');
      const decision = await evaluatePublicationContractAsync(story, story, publisher, {
        vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
      });

      expect(decision.allowed).toBe(false);
      expect(decision.httpStatus).toBe(503);
      expect(decision.error).toContain('RELEASE_BLOCKER_GSR_POLICY_VIOLATION');
    });

    it('fails closed when GSR ledger tables are missing (migration 20261216161804 unapplied)', async () => {
      process.env.DATA_PROVIDER = 'supabase';
      delete process.env.ENFORCE_AUTHENTICATED_GSR_LEDGER;

      const missingSchemaClient = {
        schema: () => ({
          from: () => ({
            select: () => ({
              eq: () => ({
                order: async () => ({
                  data: null,
                  error: {
                    code: '42P01',
                    message: 'relation "newsroom.gsr_reviewer_profiles" does not exist',
                  },
                }),
              }),
              order: async () => ({
                data: null,
                error: {
                  code: '42P01',
                  message: 'relation "newsroom.gsr_reviewer_profiles" does not exist',
                },
              }),
            }),
          }),
        }),
      } as any;

      const ledger = new GsrLedgerService(new SupabaseGsrLedgerRepository(missingSchemaClient));
      const story = makeStory();
      const publisher = makePrincipal('u-pub-schema', 'managing_editor');

      const decision = await evaluatePublicationContractAsync(story, story, publisher, {
        vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
        gsrLedger: ledger,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.httpStatus).toBe(503);
      expect(decision.error).toContain('RELEASE_BLOCKER_GSR_SCHEMA_MISSING');
    });

    it('never treats synthetic schedulerPrincipal owner role as human GSR approval or permits incomplete quorum', async () => {
      const ledger = new GsrLedgerService(new InMemoryGsrLedgerRepository());
      const story = makeStory();
      story.goldStandardAudit = createValidGoldStandardAudit(story);
      story.contentFingerprint = story.goldStandardAudit.contentFingerprint;

      const schedulerPrincipal: Principal = {
        userId: 'system-scheduler',
        email: 'scheduler@breakdown.local',
        name: 'Editorial Scheduler',
        role: 'owner',
        isSuperAdmin: true,
        status: 'active',
        organizationId: null,
      };

      // Under Supabase runtime with empty ledger -> rejected 422 despite schedulerPrincipal.role='owner'
      process.env.DATA_PROVIDER = 'supabase';
      const decision = await evaluatePublicationContractAsync(story, story, schedulerPrincipal, {
        triggeredBy: 'cron',
        vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
        gsrLedger: ledger,
      });

      expect(decision.allowed).toBe(false);
      expect(decision.httpStatus).toBe(422);
      expect(decision.error).toContain('Authenticated Gold Standard Review quorum failed');

      // Even in memory test mode, synthetic scheduler auditor IDs in GSR phases are rejected
      delete process.env.DATA_PROVIDER;
      story.goldStandardAudit.phases.phase7DefensibilityAudit.auditorId = 'system-scheduler';
      const syntheticAuditDecision = await evaluatePublicationContractAsync(
        story,
        story,
        schedulerPrincipal,
        {
          triggeredBy: 'cron',
          vault: new EvidenceVaultService({ allowUnpersistedInTest: true } as any),
        },
      );
      expect(syntheticAuditDecision.allowed).toBe(false);
      expect(syntheticAuditDecision.httpStatus).toBe(422);
      expect(syntheticAuditDecision.error).toContain('Synthetic scheduler principal');
    });

    it('propagates HTTP 402 from SupabaseGsrLedgerRepository with preserved status and opens circuit breaker', async () => {
      let queryCalls = 0;
      const quotaClient = {
        schema: () => ({
          from: () => ({
            select: () => ({
              order: async () => {
                queryCalls += 1;
                return {
                  data: null,
                  error: Object.assign(new Error('exceed_egress_quota'), {
                    status: 402,
                    code: 'exceed_egress_quota',
                  }),
                };
              },
            }),
          }),
        }),
      } as any;

      const repo = new SupabaseGsrLedgerRepository(quotaClient);
      await expect(repo.listProfiles()).rejects.toMatchObject({
        status: 402,
        code: 'exceed_egress_quota',
      });
      expect(queryCalls).toBe(1);
      expect(supabaseDbCircuitBreaker.getState().state).toBe('open');
    });

    it('Third Pass Finding 3, 4 & 5: enforces 5-field adjudication idempotency, server-only Phase 6 API, and immutable perspective history', async () => {
      const repo = new InMemoryGsrLedgerRepository();
      const ledger = new GsrLedgerService(repo);
      const story = makeStory();
      const me = makePrincipal('user-me-tp', 'managing_editor');
      await completeFullAuthenticatedQuorum(ledger, story, repo);

      // Finding 5: Mutating expert 2 profile perspective after review submission does not change event snapshot
      const profiles = await repo.listProfiles();
      const exp2 = profiles.find(p => p.userId === 'u-exp-2')!;
      await repo.upsertProfile({ ...exp2, disciplineOrPerspective: 'Institutional Economics' });
      const quorumAfterProfileEdit = await ledger.evaluateStoryQuorum(story);
      expect(quorumAfterProfileEdit.phases[1].satisfied).toBe(true);

      // Also verify two reviewers with identical snapped perspective stay blocked even if profile changes afterwards
      const story2 = makeStory({ id: 'story-persp-2', slug: 'persp-2', version: 1 });
      const p1 = await ledger.approveOrRegisterProfile(me, {
        userId: 'u-p-a',
        displayName: 'Expert A',
        profileType: 'external_expert',
        disciplineOrPerspective: 'Fiscal Policy',
      });
      const p2 = await ledger.approveOrRegisterProfile(me, {
        userId: 'u-p-b',
        displayName: 'Expert B',
        profileType: 'external_expert',
        disciplineOrPerspective: 'Fiscal Policy',
      });
      const a1 = await ledger.assignReviewer(me, story2, { phaseId: 1, reviewerProfileId: p1.id });
      const a2 = await ledger.assignReviewer(me, story2, { phaseId: 1, reviewerProfileId: p2.id });
      await ledger.submitReviewDecision(makePrincipal('u-p-a', 'analyst'), story2, {
        assignmentId: a1.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: false,
      });
      await ledger.submitReviewDecision(makePrincipal('u-p-b', 'analyst'), story2, {
        assignmentId: a2.id,
        decision: 'pass',
        criteriaResponses: buildPassingChecklistResponses(1),
        conflictOfInterestDeclared: false,
      });
      await repo.upsertProfile({ ...p2, disciplineOrPerspective: 'Environmental Law' });
      const qSameSnap = await ledger.evaluateStoryQuorum(story2);
      expect(qSameSnap.phases[1].satisfied).toBe(false);

      // Finding 4: Adjudication idempotency checks all 5 fields
      const evA = (await repo.listEventsForStory(story2.id))[0];
      const firstAdj = await repo.adjudicateReviewEvent({
        targetEventId: evA.id,
        storyId: story2.id,
        phaseId: 1,
        assignmentId: evA.assignmentId,
        actionKind: 'revoked',
        actorUserId: me.userId,
        actorRole: me.role,
        reason: 'Initial revocation reason',
        idempotencyKey: 'idem-adj-5f',
      });
      expect(firstAdj.idempotent).toBe(false);

      const exactRetry = await repo.adjudicateReviewEvent({
        targetEventId: evA.id,
        storyId: story2.id,
        phaseId: 1,
        assignmentId: evA.assignmentId,
        actionKind: 'revoked',
        actorUserId: me.userId,
        actorRole: me.role,
        reason: 'Initial revocation reason',
        idempotencyKey: 'idem-adj-5f',
      });
      expect(exactRetry.idempotent).toBe(true);
      expect(exactRetry.action.id).toBe(firstAdj.action.id);

      await expect(
        repo.adjudicateReviewEvent({
          targetEventId: evA.id,
          storyId: story2.id,
          phaseId: 1,
          assignmentId: evA.assignmentId,
          actionKind: 'superseded',
          actorUserId: me.userId,
          actorRole: me.role,
          reason: 'Initial revocation reason',
          idempotencyKey: 'idem-adj-5f',
        }),
      ).rejects.toMatchObject({ httpStatus: 409 });

      await expect(
        repo.adjudicateReviewEvent({
          targetEventId: evA.id,
          storyId: story2.id,
          phaseId: 1,
          assignmentId: evA.assignmentId,
          actionKind: 'revoked',
          actorUserId: me.userId,
          actorRole: me.role,
          reason: 'Changed reason text',
          idempotencyKey: 'idem-adj-5f',
        }),
      ).rejects.toMatchObject({ httpStatus: 409 });

      // Finding 3: POST /api/editorial/gsr/phase6 rejects caller-supplied booleans/metrics and computes server evidence
      const forgedRes = await handleGsrPhase6Post(
        new NextRequest('http://localhost/api/editorial/gsr/phase6', {
          method: 'POST',
          body: JSON.stringify({
            storyId: story2.id,
            jobRunId: 'run-p6-api-1',
            passed: true,
            metrics: { claimsCount: 99 },
          }),
        }),
        {
          getPrincipal: async () => me,
          getLedger: () => ledger,
          getStoryRepo: async () => makeStoryRepo(story2),
        },
      );
      expect(forgedRes.status).toBe(400);

      repo.upsertProductionRun({
        id: 'run-p6-api-1',
        storyId: story2.id,
        version: 4,
        stage: 'awaiting_human_approval',
        sourcesCount: story2.sources.length,
        claimsCount: story2.claims.length,
      });
      repo.setStoryVersion(story2.id, story2.version ?? 1);

      const serverP6Res = await handleGsrPhase6Post(
        new NextRequest('http://localhost/api/editorial/gsr/phase6', {
          method: 'POST',
          body: JSON.stringify({ storyId: story2.id, jobRunId: 'run-p6-api-1' }),
        }),
        {
          getPrincipal: async () => me,
          getLedger: () => ledger,
          getStoryRepo: async () => makeStoryRepo(story2),
        },
      );
      expect(serverP6Res.status).toBe(201);
      const serverP6Json = await serverP6Res.json();
      expect(serverP6Json.evidence.executionSource).toBe('server_machine_execution');
      expect(serverP6Json.evidence.jobRunId).toBe('run-p6-api-1');
      expect(serverP6Json.evidence.productionRunVersion).toBe(4);
    });

    it('Fourth Pass Finding 3: restricts normal Phase 6 evidence production strictly to awaiting_human_approval and isolates historical backfill', async () => {
      const repo = new InMemoryGsrLedgerRepository();
      const ledger = new GsrLedgerService(repo);
      const story = makeStory({ id: 'story-p6-chron-1', slug: 'p6-chron-1', version: 1 });
      const editor = makePrincipal('u-ed-p6-chron', 'editor');
      const me = makePrincipal('u-me-p6-chron', 'managing_editor');
      repo.setStoryVersion(story.id, 1);

      for (const disallowedStage of ['draft_compiled', 'gate_evaluated', 'publishing', 'published', 'blocked', 'failed'] as const) {
        const runId = `run-chron-${disallowedStage}`;
        repo.upsertProductionRun({
          id: runId,
          storyId: story.id,
          version: 4,
          stage: disallowedStage,
          sourcesCount: story.sources.length,
          claimsCount: story.claims.length,
        });
        await expect(
          ledger.recordPhase6MachineEvidence(editor, story, { jobRunId: runId }),
        ).rejects.toMatchObject({ httpStatus: 422 });

        const apiRes = await handleGsrPhase6Post(
          new NextRequest('http://localhost/api/editorial/gsr/phase6', {
            method: 'POST',
            body: JSON.stringify({ storyId: story.id, jobRunId: runId }),
          }),
          {
            getPrincipal: async () => editor,
            getLedger: () => ledger,
            getStoryRepo: async () => makeStoryRepo(story),
          },
        );
        expect(apiRes.status).toBe(422);
      }

      // Separate audited backfill works ONLY on eligible legacy runs, stamps executionSource='historical_backfill',
      // and refuses to overwrite/duplicate existing Phase 6 evidence
      const backfilled = await ledger.backfillPhase6MachineEvidence(me, story, {
        jobRunId: 'run-chron-published',
        reason: 'Legacy pre-migration run backfill with verified archive',
      });
      expect(backfilled.executionSource).toBe('historical_backfill');
      expect(backfilled.backfillReason).toBe('Legacy pre-migration run backfill with verified archive');
      expect(backfilled.backfillActorUserId).toBe(me.userId);

      await expect(
        ledger.backfillPhase6MachineEvidence(me, story, {
          jobRunId: 'run-chron-published',
          reason: 'Attempting duplicate backfill overwrite',
        }),
      ).rejects.toMatchObject({ httpStatus: 409 });

      // Normal quorum verification rejects historical_backfill masquerading as live machine execution
      const quorumEval = await ledger.evaluateStoryQuorum(story);
      expect(quorumEval.phases[6].satisfied).toBe(false);
    });

    it('Fifth Pass Tests A-E: Phase 6 evidence passes pre-publication and stays valid via GET /api/editorial/gsr after publishing/published transitions while failing on content edits', async () => {
      const repo = new InMemoryGsrLedgerRepository();
      const ledger = new GsrLedgerService(repo);
      const storyV1 = makeStory({
        id: 'story-p6-lifecycle-1',
        slug: 'p6-lifecycle-1',
        status: 'review',
        version: 1,
        contentRevision: 1,
      });
      const editor = makePrincipal('u-ed-life', 'editor');
      const me = makePrincipal('u-me-life', 'managing_editor');
      await completeFullAuthenticatedQuorum(ledger, storyV1, repo);

      // Test A: Normal creation in awaiting_human_approval + verify pre-publication
      const prePubStatus = await handleGsrStatusGet(
        new NextRequest(`http://localhost/api/editorial/gsr?storyId=${storyV1.id}`),
        {
          getPrincipal: async () => editor,
          getLedger: () => ledger,
          getStoryRepo: async () => makeStoryRepo(storyV1),
        },
      );
      expect(prePubStatus.status).toBe(200);
      const prePubJson = await prePubStatus.json();
      expect(prePubJson.verified).toBe(true);
      expect(prePubJson.quorum.allPhasesSatisfied).toBe(true);

      // Test B: Transition production run awaiting_human_approval (v2) -> publishing (v3) -> published (v4)
      // and update story publication metadata + row version (1 -> 2), leaving contentRevision (1) unchanged
      repo.upsertProductionRun({
        id: 'run-gsr-ledger-001',
        storyId: storyV1.id,
        version: 3,
        stage: 'publishing',
        sourcesCount: storyV1.sources.length,
        claimsCount: storyV1.claims.length,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: new Date().toISOString(),
      });
      const publishingCheck = await ledger.verifyStoryForPublication(storyV1);
      expect(publishingCheck.verified).toBe(true);

      repo.upsertProductionRun({
        id: 'run-gsr-ledger-001',
        storyId: storyV1.id,
        version: 4,
        stage: 'published',
        sourcesCount: storyV1.sources.length,
        claimsCount: storyV1.claims.length,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: new Date().toISOString(),
      });
      const publishedStoryV2: Story = {
        ...storyV1,
        status: 'published',
        publicationStatus: 'published',
        publishedAt: '2026-12-18T12:00:00.000Z',
        updatedAt: '2026-12-18T12:00:00.000Z',
        updatedBy: me.userId,
        version: 2,
        contentRevision: 1,
      };
      repo.setStoryVersion(publishedStoryV2.id, 2);
      repo.setStoryContentRevision(publishedStoryV2.id, 1);

      const postPubStatus = await handleGsrStatusGet(
        new NextRequest(`http://localhost/api/editorial/gsr?storyId=${publishedStoryV2.id}`),
        {
          getPrincipal: async () => editor,
          getLedger: () => ledger,
          getStoryRepo: async () => makeStoryRepo(publishedStoryV2),
        },
      );
      expect(postPubStatus.status).toBe(200);
      const postPubJson = await postPubStatus.json();
      expect(postPubJson.verified).toBe(true);
      expect(postPubJson.violations).toEqual([]);
      expect(postPubJson.quorum.phases[6].satisfied).toBe(true);

      // Test C: Actual material editorial content modification invalidates stale evidence & GSR status fails closed
      const editedStoryV3: Story = {
        ...publishedStoryV2,
        title: 'Edited Post-Publish Headline With New Assertions',
        version: 3,
        contentRevision: 2,
      };
      repo.setStoryVersion(editedStoryV3.id, 3);
      repo.setStoryContentRevision(editedStoryV3.id, 2);

      const postEditStatus = await handleGsrStatusGet(
        new NextRequest(`http://localhost/api/editorial/gsr?storyId=${editedStoryV3.id}`),
        {
          getPrincipal: async () => editor,
          getLedger: () => ledger,
          getStoryRepo: async () => makeStoryRepo(editedStoryV3),
        },
      );
      expect(postEditStatus.status).toBe(200);
      const postEditJson = await postEditStatus.json();
      expect(postEditJson.verified).toBe(false);
      expect(postEditJson.quorum.phases[6].satisfied).toBe(false);
      expect(
        postEditJson.violations.some((v: string) => v.includes('contentRevision') || v.includes('content revision') || v.includes('contentFingerprint')),
      ).toBe(true);
    });

    it('Sixth Pass Tests B & D: rejects unknown NULL provenance in both repos and binds historical_backfill digest across memory and Supabase RPC', async () => {
      // 1. InMemoryGsrLedgerRepository: legacy NULL provenance fails verification & backfill digest binds final fields
      const repo = new InMemoryGsrLedgerRepository();
      const ledger = new GsrLedgerService(repo);
      const story = makeStory({
        id: 'story-sixth-pass-1',
        slug: 'sixth-pass-1',
        status: 'published',
        version: 3,
        contentRevision: 2,
      });
      const editor = makePrincipal('u-ed-sixth', 'editor');
      const me = makePrincipal('u-me-sixth', 'managing_editor');
      repo.setStoryVersion(story.id, 3);
      repo.setStoryContentRevision(story.id, 2);

      // Complete all human review phases 1-7, leaving only legacy NULL Phase 6 evidence
      await completeFullAuthenticatedQuorum(ledger, story, repo, { skipPhase6: true });
      repo.upsertProductionRun({
        id: 'run-legacy-unknown-1',
        storyId: story.id,
        version: 2,
        stage: 'published',
        sourcesCount: story.sources.length,
        claimsCount: story.claims.length,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      });
      const legacyBase = {
        ...createPhase6MachineEvidence(story, {
          jobRunId: 'run-legacy-unknown-1',
          productionRunVersion: 2,
          storyVersion: 3,
          storyContentRevision: 2,
          recordedByUserId: editor.userId,
        }),
        runStageAtExecution: null,
        storyContentRevision: null,
      };
      repo.seedPhase6MachineEvidenceRowForTest({
        ...legacyBase,
        outputDigest: computePhase6MachineOutputDigest(legacyBase),
      });

      const legacyCheck = await ledger.verifyStoryForPublication(story);
      expect(legacyCheck.verified).toBe(false);
      expect(legacyCheck.quorum.phases[6].satisfied).toBe(false);
      expect(
        legacyCheck.violations.some(v => v.includes('unknown execution-stage provenance')),
      ).toBe(true);

      // Backfill against a second published run at version=4, stage='published'
      const pubRunId = 'run-sixth-backfill-pub';
      repo.upsertProductionRun({
        id: pubRunId,
        storyId: story.id,
        version: 4,
        stage: 'published',
        sourcesCount: story.sources.length,
        claimsCount: story.claims.length,
      });
      const backfilled = await ledger.backfillPhase6MachineEvidence(me, story, {
        jobRunId: pubRunId,
        reason: 'Reconciling historical published story v3 rev2 archive',
      });
      expect(backfilled.executionSource).toBe('historical_backfill');
      expect(backfilled.productionRunVersion).toBe(4);
      expect(backfilled.runStageAtExecution).toBe('published');
      expect(backfilled.storyVersion).toBe(3);
      expect(backfilled.storyContentRevision).toBe(2);
      expect(backfilled.backfillActorUserId).toBe(me.userId);
      expect(backfilled.outputDigest).toBe(computePhase6MachineOutputDigest(backfilled));

      // Still cannot satisfy normal Phase 6 quorum
      const afterBackfillCheck = await ledger.verifyStoryForPublication(story);
      expect(afterBackfillCheck.verified).toBe(false);
      expect(afterBackfillCheck.quorum.phases[6].satisfied).toBe(false);

      // 2. SupabaseGsrLedgerRepository: NULL row mapping must preserve null provenance,
      // and backfillServerPhase6MachineEvidence must fetch locked run/story metadata & pass expected args
      let capturedRpcArgs: Record<string, unknown> | null = null;
      const legacyNullDbRow = {
        id: 'ev-legacy-null-1',
        job_run_id: 'run-legacy-db-1',
        production_run_version: 2,
        run_stage_at_execution: null,
        story_id: story.id,
        story_version: 3,
        story_content_revision: null,
        content_fingerprint: 'fp-x',
        ruleset_version: 'phase6-density-v2',
        executed_at: '2026-12-16T01:00:00.000Z',
        output_digest: 'a'.repeat(64),
        passed: true,
        metrics: backfilled.metrics,
        thresholds: backfilled.thresholds,
        execution_source: 'server_machine_execution',
        recorded_by_user_id: editor.userId,
        backfill_reason: null,
        backfill_actor_user_id: null,
      };
      const fakeRunRow = {
        id: pubRunId,
        story_id: story.id,
        version: 4,
        stage: 'published',
        sources_count: story.sources.length,
        claims_count: story.claims.length,
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-17T00:00:00.000Z',
      };
      const fakeStoryRow = {
        id: story.id,
        version: 3,
        content_revision: 2,
      };

      const fakeSupabase = {
        schema: (schemaName: string) => ({
          from: (table: string) => ({
            select: () => ({
              eq: () => ({
                order: async () => ({
                  data: schemaName === 'newsroom' && table === 'gsr_phase6_machine_evidence' ? [legacyNullDbRow] : [],
                  error: null,
                }),
                maybeSingle: async () => {
                  if (schemaName === 'newsroom' && table === 'story_production_runs') {
                    return { data: fakeRunRow, error: null };
                  }
                  if (schemaName === 'public' && table === 'stories') {
                    return { data: fakeStoryRow, error: null };
                  }
                  return { data: null, error: null };
                },
              }),
            }),
          }),
          rpc: async (_fn: string, args: Record<string, unknown>) => {
            capturedRpcArgs = args;
            return {
              data: {
                id: 'ev-backfill-sb-1',
                job_run_id: args.p_job_run_id,
                production_run_version: args.p_expected_run_version,
                run_stage_at_execution: args.p_expected_run_stage,
                story_id: args.p_story_id,
                story_version: args.p_expected_story_version,
                story_content_revision: args.p_expected_story_content_revision,
                content_fingerprint: args.p_content_fingerprint,
                ruleset_version: args.p_ruleset_version,
                executed_at: args.p_executed_at,
                output_digest: args.p_output_digest,
                passed: args.p_passed,
                metrics: args.p_metrics,
                thresholds: args.p_thresholds,
                execution_source: 'historical_backfill',
                recorded_by_user_id: args.p_actor_user_id,
                backfill_reason: args.p_backfill_reason,
                backfill_actor_user_id: args.p_actor_user_id,
              },
              error: null,
            };
          },
        }),
      };

      const sbRepo = new SupabaseGsrLedgerRepository(fakeSupabase as any);
      const sbBundle = await sbRepo.getPhase6MachineEvidenceBundle(story.id, 'fp-x', 3, 2);
      expect(sbBundle.evidence?.runStageAtExecution).toBeNull();
      expect(sbBundle.evidence?.storyContentRevision).toBeNull();

      const sbBackfill = await sbRepo.backfillServerPhase6MachineEvidence({
        story,
        jobRunId: pubRunId,
        actorUserId: me.userId,
        reason: 'Verified archive backfill for Supabase repo',
      });
      expect(capturedRpcArgs?.p_expected_run_version).toBe(4);
      expect(capturedRpcArgs?.p_expected_run_stage).toBe('published');
      expect(capturedRpcArgs?.p_expected_story_version).toBe(3);
      expect(capturedRpcArgs?.p_expected_story_content_revision).toBe(2);
      expect(sbBackfill.executionSource).toBe('historical_backfill');
      expect(sbBackfill.outputDigest).toBe(computePhase6MachineOutputDigest(sbBackfill));
    });

    it('Seventh Pass Tests E-G: Supabase PostgREST timezone reformatting (+05:30 and +00:00) verifies cleanly across normal & backfill round trips and rejects 1ms/malformed tamper', async () => {
      const toOffsetString = (isoUtc: string, offsetMinutes: number, suffix: string): string => {
        const shifted = new Date(Date.parse(isoUtc) + offsetMinutes * 60_000);
        return shifted.toISOString().replace('Z', suffix);
      };

      const story = makeStory({
        id: 'story-seventh-sb-1',
        slug: 'seventh-sb-1',
        status: 'review',
        version: 2,
        contentRevision: 2,
      });
      const editor = makePrincipal('u-ed-seventh', 'editor');
      const me = makePrincipal('u-me-seventh', 'managing_editor');

      const normalRun = {
        id: 'run-seventh-normal-1',
        story_id: story.id,
        version: 2,
        stage: 'awaiting_human_approval',
        sources_count: story.sources.length,
        claims_count: story.claims.length,
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: new Date().toISOString(),
      };
      const pubRun = {
        id: 'run-seventh-pub-1',
        story_id: story.id,
        version: 5,
        stage: 'published',
        sources_count: story.sources.length,
        claims_count: story.claims.length,
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: new Date().toISOString(),
      };
      const storyRow = { id: story.id, version: 2, content_revision: 2 };

      const storedEvidenceRows: any[] = [];
      let readFormatMode:
        | 'utc_plus00'
        | 'utc_zero_padded_micros'
        | 'ist_plus0530'
        | 'tampered_plus1ms'
        | 'subms_utc_nonzero'
        | 'subms_ist_nonzero'
        | 'invalid_ts' = 'utc_plus00';

      const formatPostgrestRow = (row: any) => {
        const utcIso = row._storedUtcIso as string;
        let formattedTs = toOffsetString(utcIso, 0, '+00:00');
        if (readFormatMode === 'utc_zero_padded_micros') {
          formattedTs = toOffsetString(utcIso, 0, '000+00:00');
        } else if (readFormatMode === 'ist_plus0530') {
          formattedTs = toOffsetString(utcIso, 330, '+05:30');
        } else if (readFormatMode === 'tampered_plus1ms') {
          const shifted1ms = new Date(Date.parse(utcIso) + 1).toISOString();
          formattedTs = toOffsetString(shifted1ms, 330, '+05:30');
        } else if (readFormatMode === 'subms_utc_nonzero') {
          formattedTs = toOffsetString(utcIso, 0, '001+00:00');
        } else if (readFormatMode === 'subms_ist_nonzero') {
          formattedTs = toOffsetString(utcIso, 330, '999+05:30');
        } else if (readFormatMode === 'invalid_ts') {
          formattedTs = 'not-a-valid-pg-timestamp';
        }
        const clone = { ...row, executed_at: formattedTs };
        delete clone._storedUtcIso;
        return clone;
      };

      const realisticSupabase = {
        schema: (schemaName: string) => ({
          from: (table: string) => ({
            select: () => ({
              eq: (_col: string, val: unknown) => ({
                order: async () => ({
                  data:
                    schemaName === 'newsroom' && table === 'gsr_phase6_machine_evidence'
                      ? storedEvidenceRows
                          .filter(r => r.story_id === val)
                          .map(formatPostgrestRow)
                      : [],
                  error: null,
                }),
                maybeSingle: async () => {
                  if (schemaName === 'newsroom' && table === 'story_production_runs') {
                    const found = val === normalRun.id ? normalRun : val === pubRun.id ? pubRun : null;
                    return { data: found, error: null };
                  }
                  if (schemaName === 'public' && table === 'stories') {
                    return { data: val === storyRow.id ? storyRow : null, error: null };
                  }
                  return { data: null, error: null };
                },
              }),
            }),
            insert: (payload: any) => ({
              select: () => ({
                single: async () => {
                  // Realistic DB does NOT echo original Z string; returns +05:30 PostgREST TIMESTAMPTZ
                  const dbRow = {
                    id: 'ev-sb-norm-1',
                    ...payload,
                    _storedUtcIso: payload.executed_at,
                    executed_at: toOffsetString(payload.executed_at, 330, '+05:30'),
                    created_at: '2026-12-18T10:00:00+00:00',
                  };
                  storedEvidenceRows.push(dbRow);
                  const clone = { ...dbRow };
                  delete clone._storedUtcIso;
                  return { data: clone, error: null };
                },
              }),
            }),
          }),
          rpc: async (_fn: string, args: Record<string, unknown>) => {
            const dbRow = {
              id: 'ev-sb-bf-1',
              job_run_id: args.p_job_run_id,
              production_run_version: args.p_expected_run_version,
              run_stage_at_execution: args.p_expected_run_stage,
              story_id: args.p_story_id,
              story_version: args.p_expected_story_version,
              story_content_revision: args.p_expected_story_content_revision,
              content_fingerprint: args.p_content_fingerprint,
              ruleset_version: args.p_ruleset_version,
              _storedUtcIso: args.p_executed_at,
              // DB returns +05:30 text instead of input UTC Z
              executed_at: toOffsetString(String(args.p_executed_at), 330, '+05:30'),
              output_digest: args.p_output_digest,
              passed: args.p_passed,
              metrics: args.p_metrics,
              thresholds: args.p_thresholds,
              execution_source: 'historical_backfill',
              recorded_by_user_id: args.p_actor_user_id,
              backfill_reason: args.p_backfill_reason,
              backfill_actor_user_id: args.p_actor_user_id,
            };
            storedEvidenceRows.push(dbRow);
            const clone = { ...dbRow };
            delete clone._storedUtcIso;
            return { data: clone, error: null };
          },
        }),
      };

      const sbRepo = new SupabaseGsrLedgerRepository(realisticSupabase as any);

      // Test E: Normal Supabase round trip (insert returns +05:30, reload returns +00:00 -> verifies!)
      const createdNormal = await sbRepo.recordServerPhase6MachineEvidence({
        story,
        jobRunId: normalRun.id,
        recordedByUserId: editor.userId,
      });
      readFormatMode = 'utc_plus00';
      const reloadedBundleUtc00 = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        createdNormal.contentFingerprint,
        2,
        2,
      );
      expect(reloadedBundleUtc00.evidence?.outputDigest).toBe(createdNormal.outputDigest);
      const checkUtc00 = verifyPhase6MachineEvidence(story, reloadedBundleUtc00.evidence, {
        productionRun: reloadedBundleUtc00.productionRun,
        expectedStoryVersion: reloadedBundleUtc00.expectedStoryVersion,
        expectedContentRevision: reloadedBundleUtc00.expectedContentRevision,
      });
      expect(checkUtc00.valid).toBe(true);
      expect(checkUtc00.violations).toEqual([]);

      // Test E (non-UTC reload): reload returns +05:30 -> still verifies identically
      readFormatMode = 'ist_plus0530';
      const reloadedBundleIst = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        createdNormal.contentFingerprint,
        2,
        2,
      );
      const checkIst = verifyPhase6MachineEvidence(story, reloadedBundleIst.evidence, {
        productionRun: reloadedBundleIst.productionRun,
        expectedStoryVersion: reloadedBundleIst.expectedStoryVersion,
        expectedContentRevision: reloadedBundleIst.expectedContentRevision,
      });
      expect(checkIst.valid).toBe(true);

      // Test G (Tamper detection): +1ms DB shift -> verification MUST reject
      readFormatMode = 'tampered_plus1ms';
      const tamperedBundle = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        createdNormal.contentFingerprint,
        2,
        2,
      );
      const tamperedCheck = verifyPhase6MachineEvidence(story, tamperedBundle.evidence, {
        productionRun: tamperedBundle.productionRun,
        expectedStoryVersion: tamperedBundle.expectedStoryVersion,
        expectedContentRevision: tamperedBundle.expectedContentRevision,
      });
      expect(tamperedCheck.valid).toBe(false);
      expect(tamperedCheck.violations.some(v => v.includes('outputDigest checksum failed'))).toBe(true);

      // Test G (Invalid DB timestamp): malformed executed_at -> mapper preserves invalid raw string & verifier rejects without throwing
      readFormatMode = 'invalid_ts';
      const invalidTsBundle = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        createdNormal.contentFingerprint,
        2,
        2,
      );
      expect(invalidTsBundle.evidence?.executedAt).toBe('not-a-valid-pg-timestamp');
      const invalidTsCheck = verifyPhase6MachineEvidence(story, invalidTsBundle.evidence, {
        productionRun: invalidTsBundle.productionRun,
        expectedStoryVersion: invalidTsBundle.expectedStoryVersion,
        expectedContentRevision: invalidTsBundle.expectedContentRevision,
      });
      expect(invalidTsCheck.valid).toBe(false);
      expect(invalidTsCheck.violations.some(v => v.includes('missing a valid executedAt timestamp'))).toBe(true);

      // Eighth Pass PostgREST sub-millisecond checks: .XXX000+00:00 passes while .XXX001+00:00 and .XXX999+05:30 fail closed
      readFormatMode = 'utc_zero_padded_micros';
      const zeroPaddedBundle = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        createdNormal.contentFingerprint,
        2,
        2,
      );
      expect(
        verifyPhase6MachineEvidence(story, zeroPaddedBundle.evidence, {
          productionRun: zeroPaddedBundle.productionRun,
          expectedStoryVersion: zeroPaddedBundle.expectedStoryVersion,
          expectedContentRevision: zeroPaddedBundle.expectedContentRevision,
        }).valid,
      ).toBe(true);

      for (const mode of ['subms_utc_nonzero', 'subms_ist_nonzero'] as const) {
        readFormatMode = mode;
        const subMsBundle = await sbRepo.getPhase6MachineEvidenceBundle(
          story.id,
          createdNormal.contentFingerprint,
          2,
          2,
        );
        const subMsVerify = verifyPhase6MachineEvidence(story, subMsBundle.evidence, {
          productionRun: subMsBundle.productionRun,
          expectedStoryVersion: subMsBundle.expectedStoryVersion,
          expectedContentRevision: subMsBundle.expectedContentRevision,
        });
        expect(subMsVerify.valid).toBe(false);
        expect(
          subMsVerify.violations.some(v => v.includes('missing a valid executedAt timestamp')),
        ).toBe(true);
      }

      // Test F: Historical-backfill round trip (RPC returns +05:30, reload returns +00:00)
      storedEvidenceRows.length = 0;
      const backfilledSb = await sbRepo.backfillServerPhase6MachineEvidence({
        story,
        jobRunId: pubRun.id,
        actorUserId: me.userId,
        reason: 'Seventh pass timezone canonicalization backfill check',
      });
      expect(backfilledSb.executionSource).toBe('historical_backfill');
      expect(backfilledSb.productionRunVersion).toBe(5);
      expect(backfilledSb.runStageAtExecution).toBe('published');
      expect(backfilledSb.storyVersion).toBe(2);
      expect(backfilledSb.storyContentRevision).toBe(2);
      expect(backfilledSb.backfillActorUserId).toBe(me.userId);
      expect(backfilledSb.outputDigest).toBe(computePhase6MachineOutputDigest(backfilledSb));

      readFormatMode = 'utc_plus00';
      const bfBundle = await sbRepo.getPhase6MachineEvidenceBundle(
        story.id,
        backfilledSb.contentFingerprint,
        2,
        2,
      );
      expect(bfBundle.evidence?.outputDigest).toBe(
        computePhase6MachineOutputDigest(bfBundle.evidence!),
      );
      expect(
        verifyPhase6MachineEvidence(story, bfBundle.evidence, {
          productionRun: bfBundle.productionRun,
          expectedStoryVersion: 2,
          expectedContentRevision: 2,
        }).valid,
      ).toBe(false);
    });
  });
});
