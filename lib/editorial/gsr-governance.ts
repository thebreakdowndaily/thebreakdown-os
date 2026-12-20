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
import { countNarrativeWords, getEditorialNarrativeTarget } from '@/lib/story/narrative-metrics';
import { getSource } from '@/lib/knowledge/source-registry';
import { computeStoryContentFingerprint } from './content-fingerprint';
import { EDITORIAL_RELEASE_HOLDS } from './release-holds';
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
  disciplineOrPerspective?: string;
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

export interface ReviewEventAction {
  id: string;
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
  createdAt: string;
}

const ADJUDICATION_AUTHORITY_ROLES = new Set(['managing_editor', 'owner']);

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

export const PHASE6_MACHINE_RULESET_VERSION = 'phase6-density-v2';
export const PHASE6_MACHINE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const PHASE6_EVIDENCE_CREATION_STAGES = new Set([
  'awaiting_human_approval',
]);
export const PHASE6_EVIDENCE_VERIFICATION_RUN_STAGES = new Set([
  'awaiting_human_approval',
  'blocked',
  'publishing',
  'published',
]);
export const VALID_PHASE6_RUN_STAGES = PHASE6_EVIDENCE_CREATION_STAGES;

export interface Phase6MachineMetrics {
  blocksCount: number;
  claimsCount: number;
  verifiedClaimsCount: number;
  sourcedClaimsCount: number;
  sourcesCount: number;
  primarySourcesCount: number;
  retractedSourcesCount: number;
  narrativeWordCount: number;
}

export interface Phase6ObjectiveThresholds {
  minBlocks: number;
  minSources: number;
  minClaims: number;
  requireAllClaimsVerified: boolean;
  maxRetractedSources: number;
  minNarrativeWords: number | null;
  requireClaimSourceLinks: boolean;
  sourceDocumentBasis: string;
}

export interface Phase6ProductionRunMetadata {
  id: string;
  storyId?: string;
  version: number;
  stage: string;
  sourcesCount?: number;
  claimsCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface Phase6MachineEvidenceRecord {
  executionSource: 'server_machine_execution' | 'historical_backfill';
  jobRunId: string;
  productionRunVersion: number;
  /** Execution stage captured by the DB insert trigger; `null` for legacy pre-migration rows with unknown provenance. */
  runStageAtExecution: string | null;
  storyId: string;
  storyVersion: number;
  /** Story content revision captured by the DB insert trigger; `null` for legacy pre-migration rows. */
  storyContentRevision: number | null;
  contentFingerprint: string;
  rulesetVersion: string;
  executedAt: string;
  outputDigest: string;
  passed: boolean;
  metrics: Phase6MachineMetrics;
  thresholds: Phase6ObjectiveThresholds;
  recordedByUserId?: string;
  backfillReason?: string;
  backfillActorUserId?: string;
}

const ENFORCED_LONG_FORM_STORY_TYPES = new Set([
  'feature',
  'explainer',
  'analysis',
  'investigation_chapter',
]);

/**
 * Derives Phase 6 objective thresholds strictly from codified editorial standards:
 * - `lib/editorial/publication-gate.ts` Gates 5, 6, 7, 7b, 12 (structural & claim verification baseline)
 * - `lib/story/narrative-metrics.ts` & Gate 16 (minimum narrative word targets for feature/explainer/analysis/investigation_chapter)
 * Does not invent quantitative thresholds where editorial documents do not define them.
 */
export function getPhase6ObjectiveThresholds(story: Story): Phase6ObjectiveThresholds {
  const isEnforcedFeature = Boolean(
    (story as { isFeatureStory?: boolean }).isFeatureStory ||
    ENFORCED_LONG_FORM_STORY_TYPES.has(String(story.storyType || '')) ||
    Object.prototype.hasOwnProperty.call(EDITORIAL_RELEASE_HOLDS, story.slug || '')
  );

  return {
    minBlocks: 1,
    minSources: 1,
    minClaims: 1,
    requireAllClaimsVerified: true,
    maxRetractedSources: 0,
    minNarrativeWords: isEnforcedFeature ? getEditorialNarrativeTarget(story) : null,
    requireClaimSourceLinks: isEnforcedFeature,
    sourceDocumentBasis: isEnforcedFeature
      ? 'publication-gate.ts(5,6,7,7b,12,16)+narrative-metrics.ts'
      : 'publication-gate.ts(5,6,7,7b,12)',
  };
}

export function computePhase6MachineMetrics(story: Story): Phase6MachineMetrics {
  const blocks = Array.isArray(story.blocks) ? story.blocks : [];
  const claims = Array.isArray(story.claims) ? story.claims : [];
  const sources = Array.isArray(story.sources) ? story.sources : [];

  const verifiedClaimsCount = claims.filter((c) => {
    const status = String(
      (c as { status?: string; verificationStatus?: string }).status ||
      (c as { verificationStatus?: string }).verificationStatus ||
      ''
    ).toLowerCase();
    return !['unverified', 'unsupported', 'not_supported', 'rejected', 'disputed'].includes(status);
  }).length;

  const sourcedClaimsCount = claims.filter((c) => {
    const item = c as { source?: unknown; sourceId?: unknown; sourceUrl?: unknown };
    return Boolean(item.source || item.sourceId || item.sourceUrl);
  }).length;

  const primarySourcesCount = sources.filter(
    (s) => Number((s as { tier?: unknown }).tier) === 1
  ).length;

  const retractedSourcesCount = sources.filter((s) => {
    const item = s as { id?: string; status?: string; verificationStatus?: string };
    if (item.status === 'retracted' || item.verificationStatus === 'retracted') return true;
    if (item.id) {
      const canonical = getSource(item.id);
      if (canonical && canonical.verificationStatus === 'retracted') return true;
    }
    return false;
  }).length;

  const narrativeWordCount = countNarrativeWords(blocks as any);

  return {
    blocksCount: blocks.length,
    claimsCount: claims.length,
    verifiedClaimsCount,
    sourcedClaimsCount,
    sourcesCount: sources.length,
    primarySourcesCount,
    retractedSourcesCount,
    narrativeWordCount,
  };
}

export function evaluatePhase6ObjectiveThresholds(
  story: Story,
  metrics: Phase6MachineMetrics,
): { passed: boolean; violations: string[]; thresholds: Phase6ObjectiveThresholds } {
  const thresholds = getPhase6ObjectiveThresholds(story);
  const violations: string[] = [];

  if (metrics.blocksCount < thresholds.minBlocks) {
    violations.push(`Phase 6 requires at least ${thresholds.minBlocks} content block(s) (found ${metrics.blocksCount}).`);
  }
  if (metrics.sourcesCount < thresholds.minSources) {
    violations.push(`Phase 6 requires at least ${thresholds.minSources} source(s) (found ${metrics.sourcesCount}).`);
  }
  if (metrics.claimsCount < thresholds.minClaims) {
    violations.push(`Phase 6 requires at least ${thresholds.minClaims} claim(s) (found ${metrics.claimsCount}).`);
  }
  if (thresholds.requireAllClaimsVerified && metrics.verifiedClaimsCount !== metrics.claimsCount) {
    violations.push(
      `Phase 6 requires all ${metrics.claimsCount} claims to be verified (found ${metrics.verifiedClaimsCount} verified).`
    );
  }
  if (thresholds.requireClaimSourceLinks && metrics.sourcedClaimsCount !== metrics.claimsCount) {
    violations.push(
      `Phase 6 requires all ${metrics.claimsCount} feature claims to cite a source link (found ${metrics.sourcedClaimsCount}).`
    );
  }
  if (metrics.retractedSourcesCount > thresholds.maxRetractedSources) {
    violations.push(`Phase 6 detected ${metrics.retractedSourcesCount} retracted source(s).`);
  }
  if (thresholds.minNarrativeWords !== null && metrics.narrativeWordCount < thresholds.minNarrativeWords) {
    violations.push(
      `Phase 6 requires at least ${thresholds.minNarrativeWords} narrative words for ${story.storyType || 'feature'} (found ${metrics.narrativeWordCount}).`
    );
  }

  return {
    passed: violations.length === 0,
    violations,
    thresholds,
  };
}

const ISO_OR_POSTGREST_TIMESTAMPTZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/i;

/**
 * Parses an explicit ISO-8601 / PostgreSQL TIMESTAMPTZ string (with required timezone offset)
 * into a canonical millisecond-precision UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 * Zero-padded fractional digits beyond 3 decimal places (e.g. `.123000`) are accepted; any
 * non-zero sub-millisecond digit (e.g. `.123001`) is rejected rather than silently truncated.
 * Returns `null` for empty, offset-less, calendar-invalid, sub-millisecond-nonzero, or unparseable inputs.
 */
export function tryCanonicalizePhase6UtcTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const match = ISO_OR_POSTGREST_TIMESTAMPTZ_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fractionRaw = match[7] ?? '';
  const tzToken = match[8];
  const tzSign = match[9];
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return null;
  }

  const calendarProbe = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarProbe.getUTCFullYear() !== year ||
    calendarProbe.getUTCMonth() !== month - 1 ||
    calendarProbe.getUTCDate() !== day
  ) {
    return null;
  }

  if (fractionRaw.length > 3 && !/^0+$/.test(fractionRaw.slice(3))) {
    // Reject non-zero sub-millisecond precision rather than truncating it away.
    return null;
  }

  const millisecond = Number(fractionRaw.slice(0, 3).padEnd(3, '0'));
  const offsetSign = tzToken.toUpperCase() === 'Z' ? 0 : tzSign === '-' ? -1 : 1;
  const offsetMs = offsetSign * (tzHour * 60 + tzMinute) * 60_000;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMs;
  if (!Number.isFinite(utcMs)) return null;

  return new Date(utcMs).toISOString();
}

export function canonicalizePhase6UtcTimestamp(value: string): string {
  const canonical = tryCanonicalizePhase6UtcTimestamp(value);
  if (!canonical) {
    throw new Error(
      `Invalid Phase 6 executedAt timestamp "${String(value)}": expected millisecond-precision ISO-8601/TIMESTAMPTZ timestamp with timezone offset (non-zero sub-millisecond precision is rejected).`,
    );
  }
  return canonical;
}

function stableDigestPayload(record: Omit<Phase6MachineEvidenceRecord, 'outputDigest'>): string {
  const canonicalExecutedAt = canonicalizePhase6UtcTimestamp(record.executedAt);
  const payload: Record<string, unknown> = {
    executionSource: record.executionSource,
    jobRunId: record.jobRunId,
    productionRunVersion: record.productionRunVersion,
    runStageAtExecution: record.runStageAtExecution ?? null,
    storyId: record.storyId,
    storyVersion: record.storyVersion,
    storyContentRevision: record.storyContentRevision ?? null,
    contentFingerprint: record.contentFingerprint,
    rulesetVersion: record.rulesetVersion,
    executedAt: canonicalExecutedAt,
    passed: record.passed,
    recordedByUserId: record.recordedByUserId ?? null,
    metrics: {
      blocksCount: record.metrics.blocksCount,
      claimsCount: record.metrics.claimsCount,
      verifiedClaimsCount: record.metrics.verifiedClaimsCount,
      sourcedClaimsCount: record.metrics.sourcedClaimsCount,
      sourcesCount: record.metrics.sourcesCount,
      primarySourcesCount: record.metrics.primarySourcesCount,
      retractedSourcesCount: record.metrics.retractedSourcesCount,
      narrativeWordCount: record.metrics.narrativeWordCount,
    },
    thresholds: {
      minBlocks: record.thresholds.minBlocks,
      minSources: record.thresholds.minSources,
      minClaims: record.thresholds.minClaims,
      requireAllClaimsVerified: record.thresholds.requireAllClaimsVerified,
      maxRetractedSources: record.thresholds.maxRetractedSources,
      minNarrativeWords: record.thresholds.minNarrativeWords,
      requireClaimSourceLinks: record.thresholds.requireClaimSourceLinks,
      sourceDocumentBasis: record.thresholds.sourceDocumentBasis,
    },
  };
  if (record.executionSource === 'historical_backfill') {
    payload.backfillActorUserId = record.backfillActorUserId ?? record.recordedByUserId ?? null;
    payload.backfillReason = record.backfillReason ?? null;
  }
  return JSON.stringify(payload);
}

/**
 * Computes an unkeyed SHA-256 integrity checksum over the Phase 6 record.
 * Note: A plain SHA-256 digest is NOT a cryptographic signature or proof of origin;
 * origin authenticity rests on trusted server-side DB persistence bound to
 * `newsroom.story_production_runs` and `public.stories`.
 */
export function computePhase6MachineOutputDigest(
  record: Omit<Phase6MachineEvidenceRecord, 'outputDigest'>,
): string {
  return crypto.createHash('sha256').update(stableDigestPayload(record)).digest('hex');
}

/**
 * Computes Phase 6 metrics and objective threshold evaluation for a story, bound to
 * an authoritative production run row (`jobRunId`, `productionRunVersion`),
 * database story version, content fingerprint, ruleset version, and timestamp.
 * Does NOT replace human editor review in Phase 6.
 */
export function createPhase6MachineEvidence(
  story: Story,
  options: {
    jobRunId: string;
    productionRunVersion?: number;
    runStageAtExecution?: string;
    storyVersion?: number;
    storyContentRevision?: number;
    executedAt?: string;
    rulesetVersion?: string;
    recordedByUserId?: string;
  },
): Phase6MachineEvidenceRecord {
  const metrics = computePhase6MachineMetrics(story);
  const evaluation = evaluatePhase6ObjectiveThresholds(story, metrics);

  const base: Omit<Phase6MachineEvidenceRecord, 'outputDigest'> = {
    executionSource: 'server_machine_execution',
    jobRunId: options.jobRunId,
    productionRunVersion: options.productionRunVersion ?? 1,
    runStageAtExecution: options.runStageAtExecution ?? 'awaiting_human_approval',
    storyId: story.id,
    storyVersion: options.storyVersion ?? story.version ?? 1,
    storyContentRevision: options.storyContentRevision ?? story.contentRevision ?? 1,
    contentFingerprint: computeStoryContentFingerprint(story),
    rulesetVersion: options.rulesetVersion ?? PHASE6_MACHINE_RULESET_VERSION,
    executedAt: canonicalizePhase6UtcTimestamp(options.executedAt ?? new Date().toISOString()),
    passed: evaluation.passed,
    metrics,
    thresholds: evaluation.thresholds,
    ...(options.recordedByUserId ? { recordedByUserId: options.recordedByUserId } : {}),
  };

  return {
    ...base,
    outputDigest: computePhase6MachineOutputDigest(base),
  };
}

/**
 * Constructs an audited historical backfill record whose `outputDigest` binds the
 * actual locked production-run version/stage, story version/content revision, actor,
 * reason, metrics, and thresholds under `executionSource: 'historical_backfill'`.
 */
export function createHistoricalBackfillPhase6Evidence(
  story: Story,
  options: {
    jobRunId: string;
    productionRunVersion: number;
    runStageAtExecution: string;
    storyVersion: number;
    storyContentRevision: number;
    actorUserId: string;
    backfillReason: string;
    executedAt?: string;
    rulesetVersion?: string;
  },
): Phase6MachineEvidenceRecord {
  const metrics = computePhase6MachineMetrics(story);
  const evaluation = evaluatePhase6ObjectiveThresholds(story, metrics);

  const base: Omit<Phase6MachineEvidenceRecord, 'outputDigest'> = {
    executionSource: 'historical_backfill',
    jobRunId: options.jobRunId,
    productionRunVersion: options.productionRunVersion,
    runStageAtExecution: options.runStageAtExecution,
    storyId: story.id,
    storyVersion: options.storyVersion,
    storyContentRevision: options.storyContentRevision,
    contentFingerprint: computeStoryContentFingerprint(story),
    rulesetVersion: options.rulesetVersion ?? PHASE6_MACHINE_RULESET_VERSION,
    executedAt: canonicalizePhase6UtcTimestamp(options.executedAt ?? new Date().toISOString()),
    passed: evaluation.passed,
    metrics,
    thresholds: evaluation.thresholds,
    recordedByUserId: options.actorUserId,
    backfillActorUserId: options.actorUserId,
    backfillReason: options.backfillReason.trim(),
  };

  return {
    ...base,
    outputDigest: computePhase6MachineOutputDigest(base),
  };
}

export function verifyPhase6MachineEvidence(
  story: Story,
  evidence: Phase6MachineEvidenceRecord | null | undefined,
  nowOrOptions:
    | Date
    | {
        now?: Date;
        productionRun?: Phase6ProductionRunMetadata | null;
        expectedStoryVersion?: number;
        expectedContentRevision?: number;
      } = new Date(),
): { valid: boolean; violations: string[] } {
  const now = nowOrOptions instanceof Date ? nowOrOptions : (nowOrOptions.now ?? new Date());
  const productionRun = nowOrOptions instanceof Date ? undefined : nowOrOptions.productionRun;
  const expectedVersion =
    (nowOrOptions instanceof Date ? undefined : nowOrOptions.expectedStoryVersion) ??
    story.version ??
    1;
  const expectedContentRevision =
    (nowOrOptions instanceof Date ? undefined : nowOrOptions.expectedContentRevision) ??
    story.contentRevision ??
    1;

  if (!evidence || typeof evidence !== 'object') {
    return {
      valid: false,
      violations: ['Phase 6 missing authoritative machine evidence record for knowledge density verification.'],
    };
  }

  const violations: string[] = [];
  const expectedFingerprint = computeStoryContentFingerprint(story);

  if (evidence.executionSource !== 'server_machine_execution') {
    violations.push('Phase 6 machine evidence must originate from a trusted server_machine_execution.');
  }
  if (!evidence.runStageAtExecution) {
    violations.push(
      'Phase 6 machine evidence has unknown execution-stage provenance (runStageAtExecution is null) and cannot satisfy normal Phase 6 verification.',
    );
  } else if (!PHASE6_EVIDENCE_CREATION_STAGES.has(evidence.runStageAtExecution)) {
    violations.push(
      `Phase 6 machine evidence was recorded at disallowed run stage "${String(evidence.runStageAtExecution)}"; creation requires "awaiting_human_approval".`,
    );
  }
  if (!evidence.jobRunId || typeof evidence.jobRunId !== 'string' || evidence.jobRunId.trim().length === 0) {
    violations.push('Phase 6 machine evidence is missing a valid jobRunId.');
  }
  if (!Number.isInteger(evidence.productionRunVersion) || evidence.productionRunVersion < 1) {
    violations.push('Phase 6 machine evidence is missing a valid productionRunVersion.');
  }
  if (!Number.isInteger(evidence.storyVersion) || evidence.storyVersion < 1) {
    violations.push('Phase 6 machine evidence is missing a valid storyVersion.');
  }
  if (
    typeof evidence.storyContentRevision !== 'number' ||
    !Number.isInteger(evidence.storyContentRevision) ||
    evidence.storyContentRevision < 1
  ) {
    violations.push('Phase 6 machine evidence is missing a valid storyContentRevision.');
  }
  if (evidence.storyId !== story.id) {
    violations.push(`Phase 6 machine evidence storyId mismatch (expected "${story.id}", found "${evidence.storyId}").`);
  }

  const allowPostEvidenceRowAdvance =
    Boolean(productionRun && (productionRun.stage === 'publishing' || productionRun.stage === 'published' || productionRun.stage === 'blocked')) ||
    story.status === 'published' ||
    story.publicationStatus === 'published';

  if (allowPostEvidenceRowAdvance) {
    if (evidence.storyVersion > expectedVersion) {
      violations.push(
        `Phase 6 machine evidence recorded storyVersion (${evidence.storyVersion}) exceeds current story version (${expectedVersion}).`,
      );
    }
  } else if (evidence.storyVersion !== expectedVersion) {
    violations.push(
      `Phase 6 machine evidence is stale for story version ${expectedVersion} (recorded version ${evidence.storyVersion}).`
    );
  }

  if (evidence.storyContentRevision !== expectedContentRevision) {
    violations.push(
      `Phase 6 machine evidence is stale for story content revision ${expectedContentRevision} (recorded content revision ${evidence.storyContentRevision}).`,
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

  const canonicalExecutedAt = tryCanonicalizePhase6UtcTimestamp(evidence.executedAt);
  const executedMs = canonicalExecutedAt ? Date.parse(canonicalExecutedAt) : Number.NaN;
  if (!canonicalExecutedAt || Number.isNaN(executedMs)) {
    violations.push('Phase 6 machine evidence is missing a valid executedAt timestamp.');
  } else {
    if (executedMs > now.getTime() + 60_000) {
      violations.push('Phase 6 machine evidence executedAt timestamp is in the future.');
    }
    if (now.getTime() - executedMs > PHASE6_MACHINE_MAX_AGE_MS) {
      violations.push('Phase 6 machine evidence executedAt timestamp has expired and must be re-run.');
    }
  }

  // Verify actual production-run row metadata when supplied (mandatory in server/DB checks).
  if (productionRun !== undefined) {
    if (!productionRun) {
      violations.push(
        `Phase 6 machine evidence references missing or unverifiable production run "${evidence.jobRunId}".`
      );
    } else {
      if (productionRun.id !== evidence.jobRunId) {
        violations.push(
          `Phase 6 production run metadata ID mismatch (expected "${evidence.jobRunId}", found "${productionRun.id}").`
        );
      }
      if (productionRun.storyId && productionRun.storyId !== story.id) {
        violations.push(
          `Phase 6 production run "${productionRun.id}" belongs to story "${productionRun.storyId}", not "${story.id}".`
        );
      }
      if (!PHASE6_EVIDENCE_VERIFICATION_RUN_STAGES.has(productionRun.stage)) {
        violations.push(
          `Phase 6 production run stage "${productionRun.stage}" is not eligible for Phase 6 verification.`
        );
      }
      if (productionRun.stage === 'awaiting_human_approval') {
        if (productionRun.version !== evidence.productionRunVersion) {
          violations.push(
            `Phase 6 production run row version mismatch (expected ${productionRun.version}, recorded ${evidence.productionRunVersion}).`
          );
        }
      } else if (productionRun.version < evidence.productionRunVersion) {
        violations.push(
          `Phase 6 production run row version regression (current ${productionRun.version} < recorded ${evidence.productionRunVersion}).`
        );
      }
      const runCreatedMs = Date.parse(productionRun.createdAt);
      if (!Number.isNaN(executedMs) && !Number.isNaN(runCreatedMs) && executedMs < runCreatedMs - 1_000) {
        violations.push('Phase 6 machine evidence executedAt predates the production run creation timestamp.');
      }
    }
  }

  // Independently recompute metrics and thresholds from authoritative story content.
  const recomputedMetrics = computePhase6MachineMetrics(story);
  const thresholdEval = evaluatePhase6ObjectiveThresholds(story, recomputedMetrics);

  if (productionRun) {
    if (
      typeof productionRun.claimsCount === 'number' &&
      productionRun.claimsCount > 0 &&
      productionRun.claimsCount !== recomputedMetrics.claimsCount
    ) {
      violations.push(
        `Phase 6 production run claims_count (${productionRun.claimsCount}) mismatches story claims (${recomputedMetrics.claimsCount}).`
      );
    }
    if (
      typeof productionRun.sourcesCount === 'number' &&
      productionRun.sourcesCount > 0 &&
      productionRun.sourcesCount !== recomputedMetrics.sourcesCount
    ) {
      violations.push(
        `Phase 6 production run sources_count (${productionRun.sourcesCount}) mismatches story sources (${recomputedMetrics.sourcesCount}).`
      );
    }
  }

  if (!evidence.metrics || typeof evidence.metrics !== 'object') {
    violations.push('Phase 6 machine evidence is missing density metrics.');
  } else {
    const metricKeys = Object.keys(recomputedMetrics) as Array<keyof Phase6MachineMetrics>;
    for (const key of metricKeys) {
      if (evidence.metrics[key] !== recomputedMetrics[key]) {
        violations.push(
          `Phase 6 machine evidence metric "${key}" (${String(evidence.metrics[key])}) contradicts recomputed story value (${recomputedMetrics[key]}).`
        );
      }
    }
  }

  if (!evidence.thresholds || typeof evidence.thresholds !== 'object') {
    violations.push('Phase 6 machine evidence is missing objective threshold definitions.');
  } else {
    const thresholdKeys = Object.keys(thresholdEval.thresholds) as Array<keyof Phase6ObjectiveThresholds>;
    for (const key of thresholdKeys) {
      if (evidence.thresholds[key] !== thresholdEval.thresholds[key]) {
        violations.push(
          `Phase 6 machine evidence threshold "${key}" does not match authoritative editorial standard.`
        );
      }
    }
  }

  if (!evidence.metrics || !evidence.thresholds || !/^[a-f0-9]{64}$/i.test(evidence.outputDigest || '')) {
    violations.push('Phase 6 machine evidence outputDigest must be a valid SHA-256 hex checksum.');
  } else if (canonicalExecutedAt) {
    const expectedDigest = computePhase6MachineOutputDigest({
      executionSource: evidence.executionSource,
      jobRunId: evidence.jobRunId,
      productionRunVersion: evidence.productionRunVersion,
      runStageAtExecution: evidence.runStageAtExecution,
      storyId: evidence.storyId,
      storyVersion: evidence.storyVersion,
      storyContentRevision: evidence.storyContentRevision,
      contentFingerprint: evidence.contentFingerprint,
      rulesetVersion: evidence.rulesetVersion,
      executedAt: canonicalExecutedAt,
      passed: evidence.passed,
      metrics: evidence.metrics,
      thresholds: evidence.thresholds,
      ...(evidence.recordedByUserId ? { recordedByUserId: evidence.recordedByUserId } : {}),
      ...(evidence.executionSource === 'historical_backfill'
        ? {
            backfillActorUserId: evidence.backfillActorUserId,
            backfillReason: evidence.backfillReason,
          }
        : {}),
    });
    if (evidence.outputDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
      violations.push('Phase 6 machine evidence outputDigest checksum failed integrity verification.');
    }
  }

  if (!thresholdEval.passed) {
    violations.push(...thresholdEval.violations);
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
  eventActions?: ReviewEventAction[];
  phase6MachineEvidence?: Phase6MachineEvidenceRecord | null;
  phase6ProductionRun?: Phase6ProductionRunMetadata | null;
  expectedStoryVersion?: number;
  expectedContentRevision?: number;
  now?: Date;
}): AuthenticatedGsrQuorumResult {
  const {
    story,
    profiles,
    assignments,
    events,
    eventActions = [],
    phase6MachineEvidence,
    phase6ProductionRun,
    expectedStoryVersion,
    expectedContentRevision,
    now = new Date(),
  } = params;
  const currentFingerprint = computeStoryContentFingerprint(story);
  const profileMap = new Map(profiles.map(p => [p.id, p]));
  const assignmentMap = new Map(assignments.map(a => [a.id, a]));
  const eventById = new Map(events.map(ev => [ev.id, ev]));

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

  const sortedActions = [...eventActions].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
  for (const action of sortedActions) {
    if (action.storyId !== story.id) continue;
    const targetEvent = eventById.get(action.targetEventId);
    if (!targetEvent || targetEvent.storyId !== story.id || targetEvent.phaseId !== action.phaseId) continue;
    if (!ADJUDICATION_AUTHORITY_ROLES.has(action.actorRole)) continue;
    if (action.actorUserId === targetEvent.reviewerUserId) continue;
    if (!action.reason || action.reason.trim().length === 0) continue;

    if (action.actionKind === 'revoked') {
      revokedEventIds.add(action.targetEventId);
    } else if (action.actionKind === 'superseded') {
      supersededEventIds.add(action.targetEventId);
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
        const normPerspective = normalizeDisciplinePerspective(ev.disciplineOrPerspective);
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
      const machineCheck = verifyPhase6MachineEvidence(story, phase6MachineEvidence, {
        now,
        productionRun: phase6ProductionRun,
        expectedStoryVersion,
        expectedContentRevision,
      });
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
