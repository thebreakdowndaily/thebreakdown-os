/**
 * ─── Newsroom Specialist Agent Handoff Pipeline ───────────────────────────────
 * Defines the 5 Newsroom Desks, specialist agent contracts, allowed permissions,
 * self-approval restrictions, 16-stage end-to-end production sequence, and
 * fail-closed handoff validation with immutable audit logging.
 */

export type NewsroomDeskId =
  | 'editorial_desk'
  | 'reporting_desk'
  | 'verification_desk'
  | 'editorial_review_desk'
  | 'production_desk';

export type SpecialistAgentId =
  // Editorial desk
  | 'editor_in_chief'
  | 'managing_editor'
  | 'assignment_editor'
  // Reporting desk
  | 'desk_researcher'
  | 'reporter'
  | 'investigative_reporter'
  | 'data_journalist'
  | 'live_desk_editor'
  // Verification desk
  | 'independent_fact_checker'
  | 'evidence_researcher'
  | 'claim_verification_specialist'
  | 'source_verification_specialist'
  // Editorial review desk
  | 'copy_editor'
  | 'standards_ethics_editor'
  | 'legal_risk_reviewer'
  | 'independent_editorial_reviewer'
  // Production desk
  | 'publishing_producer'
  | 'multimedia_producer'
  | 'seo_geo_editor'
  | 'audience_editor'
  | 'corrections_editor';

export type ProductionWorkflowStage =
  | 'topic'
  | 'editorial_assignment'
  | 'research'
  | 'source_collection'
  | 'claim_extraction'
  | 'fact_verification'
  | 'counter_evidence_check'
  | 'story_draft'
  | 'data_and_media_production'
  | 'seo_and_geo'
  | 'independent_editorial_review'
  | 'human_approval'
  | 'canonical_publication_gate'
  | 'publish'
  | 'public_url_verification'
  | 'post_publication_monitoring';

export interface SpecialistAgentContract {
  id: SpecialistAgentId;
  desk: NewsroomDeskId;
  stage: ProductionWorkflowStage;
  nextAgent: SpecialistAgentId | null;
  canPublishDirectly: false;
  canApproveOwnWork: false;
  requiresHumanIdentity: boolean;
  inputContract: string;
  outputContract: string;
  escalationCondition: string;
}

export const NEWSROOM_WORKFLOW_ORDER: ProductionWorkflowStage[] = [
  'topic',
  'editorial_assignment',
  'research',
  'source_collection',
  'claim_extraction',
  'fact_verification',
  'counter_evidence_check',
  'story_draft',
  'data_and_media_production',
  'seo_and_geo',
  'independent_editorial_review',
  'human_approval',
  'canonical_publication_gate',
  'publish',
  'public_url_verification',
  'post_publication_monitoring',
];

export const SPECIALIST_AGENT_CONTRACTS: Record<SpecialistAgentId, SpecialistAgentContract> = {
  assignment_editor: {
    id: 'assignment_editor',
    desk: 'editorial_desk',
    stage: 'editorial_assignment',
    nextAgent: 'desk_researcher',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Validated topic intake & category',
    outputContract: 'Scoped StoryProductionRun assignment + Six Questions brief',
    escalationCondition: 'Duplicate or policy-prohibited topic -> block and notify managing_editor',
  },
  desk_researcher: {
    id: 'desk_researcher',
    desk: 'reporting_desk',
    stage: 'research',
    nextAgent: 'source_verification_specialist',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Scoped assignment brief',
    outputContract: 'Candidate primary-source URLs & discovery telemetry',
    escalationCondition: 'Zero sources discovered -> halt run as insufficient_evidence',
  },
  source_verification_specialist: {
    id: 'source_verification_specialist',
    desk: 'verification_desk',
    stage: 'source_collection',
    nextAgent: 'evidence_researcher',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Candidate source URLs',
    outputContract: 'SSRF-validated, SHA-256 archived Evidence Vault artifacts',
    escalationCondition: 'Source unreachable or SSRF blocked -> mark source failed & report',
  },
  evidence_researcher: {
    id: 'evidence_researcher',
    desk: 'verification_desk',
    stage: 'claim_extraction',
    nextAgent: 'independent_fact_checker',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Archived source artifacts',
    outputContract: 'Atomic claims linked to archiveId and verbatim quotes',
    escalationCondition: 'Zero verifiable claims extracted -> stop workflow',
  },
  independent_fact_checker: {
    id: 'independent_fact_checker',
    desk: 'verification_desk',
    stage: 'fact_verification',
    nextAgent: 'claim_verification_specialist',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Atomic claims + archive artifacts',
    outputContract: 'Verified/disputed claim status (author != fact-checker)',
    escalationCondition: 'Unverified material claim -> fail closed',
  },
  claim_verification_specialist: {
    id: 'claim_verification_specialist',
    desk: 'verification_desk',
    stage: 'counter_evidence_check',
    nextAgent: 'reporter',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Verified claim set',
    outputContract: 'Contradiction & counter-evidence dossier',
    escalationCondition: 'Unresolved contradiction -> surface contradiction to editor',
  },
  reporter: {
    id: 'reporter',
    desk: 'reporting_desk',
    stage: 'story_draft',
    nextAgent: 'data_journalist',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Verified claims & counter-evidence dossier',
    outputContract: 'Canonical Story draft (status=review) with inline citations',
    escalationCondition: 'Missing evidence citation -> reject draft',
  },
  investigative_reporter: {
    id: 'investigative_reporter',
    desk: 'reporting_desk',
    stage: 'story_draft',
    nextAgent: 'data_journalist',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Long-form dossier & diff tables',
    outputContract: 'Deep-dive investigative Story draft',
    escalationCondition: 'Insufficient primary corroboration -> halt',
  },
  data_journalist: {
    id: 'data_journalist',
    desk: 'reporting_desk',
    stage: 'data_and_media_production',
    nextAgent: 'multimedia_producer',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Structured datasets & financial outturns',
    outputContract: 'Validated chart/timeline blocks',
    escalationCondition: 'Mathematical inconsistency -> fail visual check',
  },
  multimedia_producer: {
    id: 'multimedia_producer',
    desk: 'production_desk',
    stage: 'data_and_media_production',
    nextAgent: 'seo_geo_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Story draft & media manifest',
    outputContract: 'WCAG AA alt-text + context-aligned non-placeholder hero asset',
    escalationCondition: 'Placeholder or unapproved asset -> block gate 15',
  },
  seo_geo_editor: {
    id: 'seo_geo_editor',
    desk: 'production_desk',
    stage: 'seo_and_geo',
    nextAgent: 'copy_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Story draft + citations',
    outputContract: 'JSON-LD structured data & canonical URL metadata',
    escalationCondition: 'Missing canonical URL -> block SEO metadata',
  },
  copy_editor: {
    id: 'copy_editor',
    desk: 'editorial_review_desk',
    stage: 'independent_editorial_review',
    nextAgent: 'standards_ethics_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Compiled draft',
    outputContract: 'Clarity & style check record',
    escalationCondition: 'Editorial quality defect -> return to draft',
  },
  standards_ethics_editor: {
    id: 'standards_ethics_editor',
    desk: 'editorial_review_desk',
    stage: 'independent_editorial_review',
    nextAgent: 'legal_risk_reviewer',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Draft + bias/conflict audit',
    outputContract: 'Phase 4 Bias & Ethics sign-off',
    escalationCondition: 'Ethical or COI concern -> escalate to managing_editor',
  },
  legal_risk_reviewer: {
    id: 'legal_risk_reviewer',
    desk: 'editorial_review_desk',
    stage: 'independent_editorial_review',
    nextAgent: 'independent_editorial_reviewer',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Draft + defamation/legal exposure check',
    outputContract: 'Legal risk clearance or human escalation hold',
    escalationCondition: 'High legal risk -> hard editorial hold',
  },
  independent_editorial_reviewer: {
    id: 'independent_editorial_reviewer',
    desk: 'editorial_review_desk',
    stage: 'independent_editorial_review',
    nextAgent: 'managing_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Story + GSR Phase 1-6 records',
    outputContract: 'Pre-approval GSR readiness summary',
    escalationCondition: 'Quorum unmet -> keep in review',
  },
  managing_editor: {
    id: 'managing_editor',
    desk: 'editorial_desk',
    stage: 'human_approval',
    nextAgent: 'editor_in_chief',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Verified GSR Phases 1-6',
    outputContract: 'Editorial board readiness confirmation',
    escalationCondition: 'Any unresolved gate -> block',
  },
  editor_in_chief: {
    id: 'editor_in_chief',
    desk: 'editorial_desk',
    stage: 'canonical_publication_gate',
    nextAgent: 'publishing_producer',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Complete 7-phase GSR ledger + canonical story',
    outputContract: 'Phase 7 Defensibility sign-off + Publication Token',
    escalationCondition: 'Content drift or missing quorum -> fail closed',
  },
  publishing_producer: {
    id: 'publishing_producer',
    desk: 'production_desk',
    stage: 'publish',
    nextAgent: 'live_desk_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'CanonicalPublicationDecision (publicationToken)',
    outputContract: 'Saved published story + outbox effects',
    escalationCondition: 'Save failure -> mark failed & preserve state for recovery',
  },
  live_desk_editor: {
    id: 'live_desk_editor',
    desk: 'reporting_desk',
    stage: 'public_url_verification',
    nextAgent: 'audience_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Published story slug',
    outputContract: 'HTTP 200 public URL & JSON-LD verification',
    escalationCondition: 'Public URL != 200 -> alert platform_operations',
  },
  audience_editor: {
    id: 'audience_editor',
    desk: 'production_desk',
    stage: 'post_publication_monitoring',
    nextAgent: 'corrections_editor',
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: false,
    inputContract: 'Outbox ISR & RSS feed delivery receipts',
    outputContract: 'Distribution & sitemap verification',
    escalationCondition: 'Outbox dead-letter -> surface to recovery queue',
  },
  corrections_editor: {
    id: 'corrections_editor',
    desk: 'production_desk',
    stage: 'post_publication_monitoring',
    nextAgent: null,
    canPublishDirectly: false,
    canApproveOwnWork: false,
    requiresHumanIdentity: true,
    inputContract: 'Reader correction reports & source drift alerts',
    outputContract: 'Durable correction record + versioned audit entry',
    escalationCondition: 'Material factual error -> retract/correct immediately',
  },
};

export type SpecialistPolicyBinding = {
  profile: 'newsroom';
  version: '1.0';
  policyPaths: readonly string[];
};

/**
 * Exhaustive policy map for the independent 21-role newsroom handoff system.
 * A model host must load these files before specialist model work. This map
 * does not, by itself, prove prompt injection in an external host.
 */
const NEWSROOM_BASE_POLICY_PATHS = [
  '.opencode/policies/universal-agent-integrity.md',
  '.opencode/policies/editorial-constitution-inheritance.md',
] as const;

const NEWSROOM_NARRATIVE_POLICY_PATHS = [
  ...NEWSROOM_BASE_POLICY_PATHS,
  '.opencode/policies/narrative-style-guide.md',
] as const;

export const SPECIALIST_AGENT_POLICY_BINDINGS = {
  editor_in_chief: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  managing_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  assignment_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  desk_researcher: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  reporter: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  investigative_reporter: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  data_journalist: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  live_desk_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  independent_fact_checker: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  evidence_researcher: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  claim_verification_specialist: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  source_verification_specialist: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  copy_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  standards_ethics_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  legal_risk_reviewer: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  independent_editorial_reviewer: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_NARRATIVE_POLICY_PATHS },
  publishing_producer: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  multimedia_producer: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  seo_geo_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  audience_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
  corrections_editor: { profile: 'newsroom', version: '1.0', policyPaths: NEWSROOM_BASE_POLICY_PATHS },
} satisfies Record<SpecialistAgentId, SpecialistPolicyBinding>;

export interface AgentHandoffEvent {
  id: string;
  runId: string;
  fromAgent: SpecialistAgentId;
  toAgent: SpecialistAgentId;
  fromStage: ProductionWorkflowStage;
  toStage: ProductionWorkflowStage;
  actorId: string;
  authorId?: string;
  policyBindings: { version: '1.0'; from: readonly string[]; to: readonly string[] };
  status: 'accepted' | 'blocked' | 'escalated';
  reason?: string;
  timestamp: string;
}

export function executeAgentHandoff(params: {
  runId: string;
  fromAgent: SpecialistAgentId;
  toAgent: SpecialistAgentId;
  actorId: string;
  authorId?: string;
  evidenceSufficient?: boolean;
  legalRiskHigh?: boolean;
}): { allowed: boolean; event: AgentHandoffEvent; error?: string } {
  const fromContract = SPECIALIST_AGENT_CONTRACTS[params.fromAgent];
  const toContract = SPECIALIST_AGENT_CONTRACTS[params.toAgent];
  const ts = new Date().toISOString();

  if (!fromContract || !toContract) {
    throw new Error('Unknown specialist agent in handoff.');
  }

  const fromPolicy = SPECIALIST_AGENT_POLICY_BINDINGS[params.fromAgent];
  const toPolicy = SPECIALIST_AGENT_POLICY_BINDINGS[params.toAgent];
  if (!fromPolicy || !toPolicy) {
    throw new Error('Missing mandatory newsroom policy binding; handoff blocked.');
  }
  const policyBindings = {
    version: '1.0' as const,
    from: fromPolicy.policyPaths,
    to: toPolicy.policyPaths,
  };

  // Prevent author self-approval on independent verification/review/approval stages
  if (
    toContract.requiresHumanIdentity &&
    params.authorId &&
    params.actorId === params.authorId &&
    ['verification_desk', 'editorial_review_desk', 'editorial_desk'].includes(toContract.desk)
  ) {
    const event: AgentHandoffEvent = {
      id: `handoff-${Date.now()}`,
      runId: params.runId,
      fromAgent: params.fromAgent,
      toAgent: params.toAgent,
      fromStage: fromContract.stage,
      toStage: toContract.stage,
      policyBindings,
      actorId: params.actorId,
      authorId: params.authorId,
      status: 'blocked',
      reason: `Author self-approval prohibited for ${toContract.id}.`,
      timestamp: ts,
    };
    return { allowed: false, event, error: event.reason };
  }

  if (params.evidenceSufficient === false) {
    const event: AgentHandoffEvent = {
      id: `handoff-${Date.now()}`,
      runId: params.runId,
      fromAgent: params.fromAgent,
      toAgent: params.toAgent,
      fromStage: fromContract.stage,
      toStage: toContract.stage,
      policyBindings,
      actorId: params.actorId,
      authorId: params.authorId,
      status: 'blocked',
      reason: 'Insufficient verified evidence to proceed.',
      timestamp: ts,
    };
    return { allowed: false, event, error: event.reason };
  }

  if (params.legalRiskHigh === true) {
    const event: AgentHandoffEvent = {
      id: `handoff-${Date.now()}`,
      runId: params.runId,
      fromAgent: params.fromAgent,
      toAgent: params.toAgent,
      fromStage: fromContract.stage,
      toStage: toContract.stage,
      policyBindings,
      actorId: params.actorId,
      authorId: params.authorId,
      status: 'escalated',
      reason: 'High legal or ethical risk escalated to human editorial review.',
      timestamp: ts,
    };
    return { allowed: false, event, error: event.reason };
  }

  const event: AgentHandoffEvent = {
    id: `handoff-${Date.now()}`,
    runId: params.runId,
    fromAgent: params.fromAgent,
    toAgent: params.toAgent,
    fromStage: fromContract.stage,
    toStage: toContract.stage,
    policyBindings,
    actorId: params.actorId,
    authorId: params.authorId,
    status: 'accepted',
    timestamp: ts,
  };
  return { allowed: true, event };
}
