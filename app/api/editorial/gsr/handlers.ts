import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCurrentPrincipal, type Principal } from '@/features/auth/principal';
import { getSupabaseAuth } from '@/features/auth/auth-server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { bootstrapServices } from '@/services/bootstrap';
import type { StoryService } from '@/services/interfaces/story';
import {
  createProductionGsrLedgerService,
  GsrLedgerError,
  type GsrLedgerService,
} from '@/services/editorial/gsr-ledger.service';
import type { ReviewPhaseId } from '@/lib/editorial/gold-standard-review';

export interface GsrRouteDeps {
  getPrincipal?: () => Promise<Principal | null>;
  getLedger?: () => GsrLedgerService;
  getReviewerClient?: () => Promise<SupabaseClient>;
  getStoryRepo?: () => Promise<StoryService>;
}

const ProfileTypeSchema = z.enum([
  'external_expert',
  'upsc_aspirant',
  'ma_history_student',
  'journalist',
  'curious_layperson',
  'fact_checker',
  'editor',
  'visual_reviewer',
  'editor_in_chief',
]);

const VerificationStateSchema = z.enum(['pending', 'active', 'suspended', 'revoked']);

const CreateProfileSchema = z.object({
  userId: z.string().min(1),
  displayName: z.string().min(1).max(200),
  profileType: ProfileTypeSchema,
  disciplineOrPerspective: z.string().max(300).optional(),
  verificationState: VerificationStateSchema.optional(),
});

const PatchProfileSchema = z.object({
  profileId: z.string().min(1),
  verificationState: VerificationStateSchema,
  reason: z.string().max(1000).optional(),
});

const CreateAssignmentSchema = z.object({
  storyId: z.string().min(1),
  phaseId: z.number().int().min(1).max(7),
  reviewerProfileId: z.string().min(1),
  expiresAt: z.string().datetime().optional(),
});

const SubmitEventSchema = z.object({
  storyId: z.string().min(1),
  assignmentId: z.string().min(1),
  decision: z.enum(['pass', 'fail', 'revision_required']),
  criteriaResponses: z
    .array(
      z.object({
        id: z.string().min(1),
        passed: z.boolean(),
        notes: z.string().max(2000).optional(),
      })
    )
    .default([]),
  notes: z.string().max(10000).optional(),
  conflictOfInterestDeclared: z.boolean(),
  idempotencyKey: z.string().max(200).optional(),
});

const AdjudicateEventSchema = z.object({
  storyId: z.string().min(1),
  targetEventId: z.string().min(1),
  actionKind: z.enum(['superseded', 'revoked']),
  reason: z.string().trim().min(3).max(5000),
  replacementEventId: z.string().min(1).optional(),
  idempotencyKey: z.string().max(200).optional(),
});

const RecordPhase6EvidenceSchema = z
  .object({
    storyId: z.string().min(1),
    jobRunId: z.string().min(1),
  })
  .strict();

function handleGsrError(err: unknown): NextResponse {
  if (err instanceof GsrLedgerError) {
    return NextResponse.json({ error: err.message }, { status: err.httpStatus });
  }
  const msg = err instanceof Error ? err.message : 'Internal server error';
  return NextResponse.json({ error: msg }, { status: 500 });
}

async function resolveDeps(deps: GsrRouteDeps, options: { requireReviewerClient?: boolean } = {}) {
  const principal = await (deps.getPrincipal ? deps.getPrincipal() : getCurrentPrincipal());
  let ledger: GsrLedgerService;
  if (deps.getLedger) {
    ledger = deps.getLedger();
  } else {
    const reviewerClient = options.requireReviewerClient
      ? await (deps.getReviewerClient ? deps.getReviewerClient() : getSupabaseAuth())
      : undefined;
    ledger = createProductionGsrLedgerService({ reviewerClient });
  }
  return { principal, ledger };
}

export async function handleGsrStatusGet(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    if (!principal) return NextResponse.json({ error: 'Authentication required.' }, { status: 401 });
    if (principal.status === 'suspended') return NextResponse.json({ error: 'Account suspended.' }, { status: 403 });

    const storyId = req.nextUrl.searchParams.get('storyId');
    if (!storyId) return NextResponse.json({ error: 'storyId query parameter is required.' }, { status: 400 });

    const storyRepo = deps.getStoryRepo ? await deps.getStoryRepo() : (await bootstrapServices()).stories;
    const story = await storyRepo.getStory(storyId);
    if (!story) return NextResponse.json({ error: 'Story not found.' }, { status: 404 });

    const isEditorial = ['editor', 'managing_editor', 'owner'].includes(principal.role) || principal.isSuperAdmin;
    const verification = await ledger.verifyStoryForPublication(story);
    if (!isEditorial) {
      return NextResponse.json({
        storyId: story.id,
        allPhasesSatisfied: verification.quorum.allPhasesSatisfied,
      });
    }

    return NextResponse.json({
      storyId: story.id,
      verified: verification.verified,
      quorum: verification.quorum,
      violations: verification.violations,
    });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrProfilesGet(_req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    const profiles = await ledger.listProfiles(principal);
    return NextResponse.json({ profiles });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrProfilesPost(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    const body = await req.json();
    const parsed = CreateProfileSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid profile payload', details: parsed.error.flatten() }, { status: 400 });
    }
    const profile = await ledger.approveOrRegisterProfile(principal, parsed.data);
    return NextResponse.json({ profile }, { status: 201 });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrProfilesPatch(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    const body = await req.json();
    const parsed = PatchProfileSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid profile update payload', details: parsed.error.flatten() }, { status: 400 });
    }
    const profile = await ledger.setProfileVerificationState(
      principal,
      parsed.data.profileId,
      parsed.data.verificationState,
      parsed.data.reason
    );
    return NextResponse.json({ profile });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrAssignmentsPost(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    const body = await req.json();
    const parsed = CreateAssignmentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid assignment payload', details: parsed.error.flatten() }, { status: 400 });
    }

    const storyRepo = deps.getStoryRepo ? await deps.getStoryRepo() : (await bootstrapServices()).stories;
    const story = await storyRepo.getStory(parsed.data.storyId);
    if (!story) return NextResponse.json({ error: 'Story not found.' }, { status: 404 });

    const assignment = await ledger.assignReviewer(principal, story, {
      phaseId: parsed.data.phaseId as ReviewPhaseId,
      reviewerProfileId: parsed.data.reviewerProfileId,
      expiresAt: parsed.data.expiresAt,
    });
    return NextResponse.json({ assignment }, { status: 201 });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrEventsPost(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps, { requireReviewerClient: true });
    const body = await req.json();
    const parsed = SubmitEventSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid review event payload', details: parsed.error.flatten() }, { status: 400 });
    }

    const storyRepo = deps.getStoryRepo ? await deps.getStoryRepo() : (await bootstrapServices()).stories;
    const story = await storyRepo.getStory(parsed.data.storyId);
    if (!story) return NextResponse.json({ error: 'Story not found.' }, { status: 404 });

    const result = await ledger.submitReviewDecision(principal, story, {
      assignmentId: parsed.data.assignmentId,
      decision: parsed.data.decision,
      criteriaResponses: parsed.data.criteriaResponses,
      notes: parsed.data.notes,
      conflictOfInterestDeclared: parsed.data.conflictOfInterestDeclared,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleGsrError(err);
  }
}

export async function handleGsrEventAdjudicatePost(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps, { requireReviewerClient: true });
    const body = await req.json();
    const parsed = AdjudicateEventSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid event adjudication payload', details: parsed.error.flatten() }, { status: 400 });
    }

    const storyRepo = deps.getStoryRepo ? await deps.getStoryRepo() : (await bootstrapServices()).stories;
    const story = await storyRepo.getStory(parsed.data.storyId);
    if (!story) return NextResponse.json({ error: 'Story not found.' }, { status: 404 });

    const result = await ledger.adjudicateReviewEvent(principal, story, {
      targetEventId: parsed.data.targetEventId,
      actionKind: parsed.data.actionKind,
      reason: parsed.data.reason,
      replacementEventId: parsed.data.replacementEventId,
      idempotencyKey: parsed.data.idempotencyKey,
    });
    return NextResponse.json(result, { status: 201 });
  } catch (err) {
    return handleGsrError(err);
  }
}

/**
 * Server-side Phase 6 machine knowledge-density producer endpoint.
 * Strictly accepts only `{ storyId, jobRunId }`, recomputes all Phase 6
 * metrics from the authoritative stored story, and binds the evidence row
 * to the persisted `story_production_runs` row and story version.
 */
export async function handleGsrPhase6Post(req: NextRequest, deps: GsrRouteDeps = {}): Promise<NextResponse> {
  try {
    const { principal, ledger } = await resolveDeps(deps);
    const body = await req.json();
    const parsed = RecordPhase6EvidenceSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: 'Invalid Phase 6 evidence request: only { storyId, jobRunId } may be supplied',
          details: parsed.error.flatten(),
        },
        { status: 400 },
      );
    }

    const storyRepo = deps.getStoryRepo ? await deps.getStoryRepo() : (await bootstrapServices()).stories;
    const story = await storyRepo.getStory(parsed.data.storyId);
    if (!story) return NextResponse.json({ error: 'Story not found.' }, { status: 404 });

    const evidence = await ledger.recordPhase6MachineEvidence(principal, story, {
      jobRunId: parsed.data.jobRunId,
    });
    const quorum = await ledger.evaluateStoryQuorum(story);
    return NextResponse.json({ evidence, quorum }, { status: 201 });
  } catch (err) {
    return handleGsrError(err);
  }
}
