/**
 * Editorial Topic-to-Publication Autopilot (Issue #156)
 *
 * Durable StoryProductionRun workflow orchestrating existing canonical subsystems:
 *   Topic Intake -> Research & Sources -> Claims & Corroboration ->
 *   Canonical Draft Story ('review') -> Pre-Flight Gate Preview ->
 *   Awaiting Human Approval -> Canonical Publication (evaluatePublicationContractAsync)
 *
 * Invariants:
 *   - AI/research completion NEVER authorizes publication.
 *   - No fabricated sources, claims, or reviewer identities.
 *   - Durable persistence with unique idempotency_key and OCC versioning.
 *   - Publication delegates exclusively to evaluatePublicationContractAsync + saveStory(publicationToken).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Claim, Source, Story, StoryBlock, StoryType } from '@/types/canonical';
import type { PublicationGateResult } from '@/types/editorial-calendar';
import type { Principal } from '@/features/auth/principal';
import type { StoryService } from '@/services/interfaces/story';
import type { ResearchSourceAdapter } from '@/services/intelligence/research/adapters/interface';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { runResearchPipeline } from '@/services/intelligence/research/pipeline';
import { validateStoryForPublication } from '@/lib/editorial/publication-gate';
import {
  evaluatePublicationContractAsync,
  executePostPublicationEffects,
  type CanonicalPublicationDecision,
  type PublicationOptions,
} from '@/lib/editorial/canonical-publication';

export type AutopilotStage =
  | 'intake'
  | 'research'
  | 'draft_compiled'
  | 'gate_evaluated'
  | 'awaiting_human_approval'
  | 'publishing'
  | 'published'
  | 'blocked'
  | 'failed';

export interface AutopilotAuditEvent {
  id: string;
  runId: string;
  eventType: string;
  actorId: string;
  fromStage: AutopilotStage | null;
  toStage: AutopilotStage;
  runVersion: number;
  payload?: Record<string, unknown>;
  createdAt: string;
}

export interface StoryProductionRun {
  id: string;
  idempotencyKey: string;
  topic: string;
  storyType: StoryType;
  category: string;
  requestedBy: string;
  stage: AutopilotStage;
  version: number;
  attempts: number;
  researchProjectId?: string;
  researchRunId?: string;
  storyId?: string;
  storySlug?: string;
  sourcesCount: number;
  claimsCount: number;
  contradictionsCount: number;
  gatePreview?: {
    passed: boolean;
    failedChecks: string[];
    checkedAt: string;
  };
  approvedBy?: string;
  approvedDecision?: 'approved' | 'rejected';
  approvedAt?: string;
  evidenceVersion?: number;
  publishedAt?: string;
  postEffectsCompletedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export class ConcurrentAutopilotTransitionError extends Error {
  constructor(runId: string, expectedVersion: number) {
    super(`Concurrent modification detected for StoryProductionRun '${runId}' at version ${expectedVersion}.`);
    this.name = 'ConcurrentAutopilotTransitionError';
  }
}

export class AutopilotPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutopilotPersistenceError';
  }
}

export interface TopicAutopilotStore {
  getById(id: string): Promise<StoryProductionRun | undefined>;
  getByIdempotencyKey(key: string): Promise<StoryProductionRun | undefined>;
  getAuditEvents(runId: string): Promise<AutopilotAuditEvent[]>;
  claimOrCreateRun(
    run: StoryProductionRun,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<{ run: StoryProductionRun; created: boolean }>;
  transitionRun(
    runId: string,
    expectedVersion: number,
    patch: Partial<StoryProductionRun>,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<StoryProductionRun>;
}

/** In-memory adapter for unit tests only. */
export class InMemoryTopicAutopilotStore implements TopicAutopilotStore {
  private readonly runs = new Map<string, StoryProductionRun>();
  private readonly events = new Map<string, AutopilotAuditEvent[]>();

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    const r = this.runs.get(id);
    return r ? { ...r } : undefined;
  }

  async getByIdempotencyKey(key: string, requestedBy?: string): Promise<StoryProductionRun | undefined> {
    for (const r of this.runs.values()) {
      if (r.idempotencyKey === key && (requestedBy === undefined || r.requestedBy === requestedBy)) {
        return { ...r };
      }
    }
    return undefined;
  }

  async getAuditEvents(runId: string): Promise<AutopilotAuditEvent[]> {
    return (this.events.get(runId) ?? []).map((e) => ({ ...e }));
  }

  async claimOrCreateRun(
    run: StoryProductionRun,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<{ run: StoryProductionRun; created: boolean }> {
    const existing = await this.getByIdempotencyKey(run.idempotencyKey, run.requestedBy);
    if (existing) {
      return { run: existing, created: false };
    }
    const created: StoryProductionRun = { ...run, version: 1 };
    this.runs.set(created.id, created);
    this.events.set(created.id, [
      { ...auditEvent, id: crypto.randomUUID(), runId: created.id, runVersion: 1 },
    ]);
    return { run: { ...created }, created: true };
  }

  async transitionRun(
    runId: string,
    expectedVersion: number,
    patch: Partial<StoryProductionRun>,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<StoryProductionRun> {
    const current = this.runs.get(runId);
    if (!current) {
      throw new AutopilotPersistenceError(`StoryProductionRun '${runId}' not found.`);
    }
    if (current.version !== expectedVersion) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    const nextVersion = current.version + 1;
    const updated: StoryProductionRun = {
      ...current,
      ...patch,
      id: current.id,
      idempotencyKey: current.idempotencyKey,
      version: nextVersion,
    };
    this.runs.set(runId, updated);
    const list = this.events.get(runId) ?? [];
    list.push({ ...auditEvent, id: crypto.randomUUID(), runId, runVersion: nextVersion });
    this.events.set(runId, list);
    return { ...updated };
  }
}

/** File-backed adapter for local/test durability only. */
export class FileTopicAutopilotStore implements TopicAutopilotStore {
  constructor(private readonly filePath: string) {}

  private readState(): { runs: StoryProductionRun[]; events: AutopilotAuditEvent[] } {
    if (!fs.existsSync(this.filePath)) return { runs: [], events: [] };
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return { runs: [], events: [] };
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { runs: parsed as StoryProductionRun[], events: [] };
    return {
      runs: Array.isArray(parsed.runs) ? (parsed.runs as StoryProductionRun[]) : [],
      events: Array.isArray(parsed.events) ? (parsed.events as AutopilotAuditEvent[]) : [],
    };
  }

  private writeState(state: { runs: StoryProductionRun[]; events: AutopilotAuditEvent[] }): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    return this.readState().runs.find((r) => r.id === id);
  }

  async getByIdempotencyKey(key: string, requestedBy?: string): Promise<StoryProductionRun | undefined> {
    return this.readState().runs.find(
      (r) => r.idempotencyKey === key && (requestedBy === undefined || r.requestedBy === requestedBy),
    );
  }

  async getAuditEvents(runId: string): Promise<AutopilotAuditEvent[]> {
    return this.readState().events.filter((e) => e.runId === runId);
  }

  async claimOrCreateRun(
    run: StoryProductionRun,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<{ run: StoryProductionRun; created: boolean }> {
    const state = this.readState();
    const existing = state.runs.find(
      (r) => r.idempotencyKey === run.idempotencyKey && r.requestedBy === run.requestedBy,
    );
    if (existing) return { run: { ...existing }, created: false };

    const created: StoryProductionRun = { ...run, version: 1 };
    state.runs.push(created);
    state.events.push({ ...auditEvent, id: crypto.randomUUID(), runId: created.id, runVersion: 1 });
    this.writeState(state);
    return { run: { ...created }, created: true };
  }

  async transitionRun(
    runId: string,
    expectedVersion: number,
    patch: Partial<StoryProductionRun>,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<StoryProductionRun> {
    const state = this.readState();
    const idx = state.runs.findIndex((r) => r.id === runId);
    if (idx < 0) throw new AutopilotPersistenceError(`StoryProductionRun '${runId}' not found.`);
    const current = state.runs[idx];
    if (current.version !== expectedVersion) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    const nextVersion = current.version + 1;
    const updated: StoryProductionRun = {
      ...current,
      ...patch,
      id: current.id,
      idempotencyKey: current.idempotencyKey,
      version: nextVersion,
    };
    state.runs[idx] = updated;
    state.events.push({ ...auditEvent, id: crypto.randomUUID(), runId, runVersion: nextVersion });
    this.writeState(state);
    return { ...updated };
  }
}

interface DbRunRow {
  id: string;
  idempotency_key: string;
  topic: string;
  story_type: string;
  category: string;
  requested_by: string;
  stage: AutopilotStage;
  version: number;
  attempts: number;
  research_project_id: string | null;
  research_run_id: string | null;
  story_id: string | null;
  story_slug: string | null;
  sources_count: number;
  claims_count: number;
  contradictions_count: number;
  gate_preview: StoryProductionRun['gatePreview'] | null;
  approved_by: string | null;
  approved_decision: 'approved' | 'rejected' | null;
  approved_at: string | null;
  evidence_version: number | null;
  published_at: string | null;
  post_effects_completed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function rowToRun(row: DbRunRow): StoryProductionRun {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    topic: row.topic,
    storyType: row.story_type as StoryType,
    category: row.category,
    requestedBy: row.requested_by,
    stage: row.stage,
    version: row.version,
    attempts: row.attempts,
    researchProjectId: row.research_project_id ?? undefined,
    researchRunId: row.research_run_id ?? undefined,
    storyId: row.story_id ?? undefined,
    storySlug: row.story_slug ?? undefined,
    sourcesCount: row.sources_count,
    claimsCount: row.claims_count,
    contradictionsCount: row.contradictions_count,
    gatePreview: row.gate_preview ?? undefined,
    approvedBy: row.approved_by ?? undefined,
    approvedDecision: row.approved_decision ?? undefined,
    approvedAt: row.approved_at ?? undefined,
    evidenceVersion: row.evidence_version ?? undefined,
    publishedAt: row.published_at ?? undefined,
    postEffectsCompletedAt: row.post_effects_completed_at ?? undefined,
    lastError: row.last_error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Durable PostgreSQL/Supabase repository for production (newsroom.story_production_runs). */
export class SupabaseTopicAutopilotStore implements TopicAutopilotStore {
  private readonly client: SupabaseClient;

  constructor(client?: SupabaseClient) {
    if (client) {
      this.client = client;
      return;
    }
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      throw new AutopilotPersistenceError(
        'Supabase autopilot store requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
      );
    }
    this.client = createClient(url, key, { auth: { persistSession: false } });
  }

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('story_production_runs')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    if (error) throw new AutopilotPersistenceError(`getById failed: ${error.message}`);
    return data ? rowToRun(data as DbRunRow) : undefined;
  }

  async getByIdempotencyKey(key: string, requestedBy?: string): Promise<StoryProductionRun | undefined> {
    let query = this.client
      .schema('newsroom')
      .from('story_production_runs')
      .select('*')
      .eq('idempotency_key', key);
    if (requestedBy !== undefined) {
      query = query.eq('requested_by', requestedBy);
    }
    const { data, error } = await query.maybeSingle();
    if (error) throw new AutopilotPersistenceError(`getByIdempotencyKey failed: ${error.message}`);
    return data ? rowToRun(data as DbRunRow) : undefined;
  }

  async getAuditEvents(runId: string): Promise<AutopilotAuditEvent[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('story_production_audit_events')
      .select('*')
      .eq('run_id', runId)
      .order('created_at', { ascending: true });
    if (error) throw new AutopilotPersistenceError(`getAuditEvents failed: ${error.message}`);
    return (data ?? []).map((r: any) => ({
      id: r.id,
      runId: r.run_id,
      eventType: r.event_type,
      actorId: r.actor_id,
      fromStage: r.from_stage,
      toStage: r.to_stage,
      runVersion: r.run_version,
      payload: r.payload ?? undefined,
      createdAt: r.created_at,
    }));
  }

  async claimOrCreateRun(
    run: StoryProductionRun,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<{ run: StoryProductionRun; created: boolean }> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_or_create_run', {
        p_id: run.id,
        p_idempotency_key: run.idempotencyKey,
        p_topic: run.topic,
        p_story_type: run.storyType,
        p_category: run.category,
        p_requested_by: run.requestedBy,
        p_stage: run.stage,
        p_attempts: run.attempts,
        p_sources_count: run.sourcesCount,
        p_claims_count: run.claimsCount,
        p_contradictions_count: run.contradictionsCount,
        p_created_at: run.createdAt,
        p_updated_at: run.updatedAt,
        p_event_type: auditEvent.eventType,
        p_actor_id: auditEvent.actorId,
        p_payload: auditEvent.payload ?? {},
      });

    if (error || !data) {
      throw new AutopilotPersistenceError(`claimOrCreateRun failed: ${error?.message ?? 'empty response'}`);
    }

    const result = data as { created: boolean; run: DbRunRow };
    return { run: rowToRun(result.run), created: Boolean(result.created) };
  }

  async transitionRun(
    runId: string,
    expectedVersion: number,
    patch: Partial<StoryProductionRun>,
    auditEvent: Omit<AutopilotAuditEvent, 'id' | 'runVersion'>,
  ): Promise<StoryProductionRun> {
    const updateRow: Record<string, unknown> = {
      updated_at: patch.updatedAt ?? new Date().toISOString(),
    };
    if (patch.stage !== undefined) updateRow.stage = patch.stage;
    if (patch.attempts !== undefined) updateRow.attempts = patch.attempts;
    if (patch.researchProjectId !== undefined) updateRow.research_project_id = patch.researchProjectId;
    if (patch.researchRunId !== undefined) updateRow.research_run_id = patch.researchRunId;
    if (patch.storyId !== undefined) updateRow.story_id = patch.storyId;
    if (patch.storySlug !== undefined) updateRow.story_slug = patch.storySlug;
    if (patch.sourcesCount !== undefined) updateRow.sources_count = patch.sourcesCount;
    if (patch.claimsCount !== undefined) updateRow.claims_count = patch.claimsCount;
    if (patch.contradictionsCount !== undefined) updateRow.contradictions_count = patch.contradictionsCount;
    if (patch.gatePreview !== undefined) updateRow.gate_preview = patch.gatePreview;
    if (patch.approvedBy !== undefined) updateRow.approved_by = patch.approvedBy;
    if (patch.approvedDecision !== undefined) updateRow.approved_decision = patch.approvedDecision;
    if (patch.approvedAt !== undefined) updateRow.approved_at = patch.approvedAt;
    if (patch.evidenceVersion !== undefined) updateRow.evidence_version = patch.evidenceVersion;
    if (patch.publishedAt !== undefined) updateRow.published_at = patch.publishedAt;
    if (patch.postEffectsCompletedAt !== undefined) updateRow.post_effects_completed_at = patch.postEffectsCompletedAt;
    if ('lastError' in patch) updateRow.last_error = patch.lastError ?? null;

    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_transition_run', {
        p_run_id: runId,
        p_expected_version: expectedVersion,
        p_patch: updateRow,
        p_event_type: auditEvent.eventType,
        p_actor_id: auditEvent.actorId,
        p_from_stage: auditEvent.fromStage,
        p_to_stage: auditEvent.toStage,
        p_payload: auditEvent.payload ?? {},
        p_created_at: auditEvent.createdAt,
      });

    if (error) {
      throw new AutopilotPersistenceError(`transitionRun failed: ${error.message}`);
    }
    if (!data) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }

    return rowToRun(data as DbRunRow);
  }
}

export function createTopicAutopilotStore(options?: {
  provider?: 'supabase' | 'memory' | 'file';
  filePath?: string;
}): TopicAutopilotStore {
  const provider =
    options?.provider ??
    (process.env.AUTOPILOT_STATE_PROVIDER as 'supabase' | 'memory' | 'file' | undefined) ??
    (process.env.NODE_ENV === 'production' ? 'supabase' : 'memory');

  if (provider === 'supabase') return new SupabaseTopicAutopilotStore();
  if (provider === 'file') {
    return new FileTopicAutopilotStore(
      options?.filePath || path.join(process.cwd(), '.data', 'topic-autopilot-runs.json'),
    );
  }
  return new InMemoryTopicAutopilotStore();
}

export interface RunTopicAutopilotInput {
  topic: string;
  storyType?: StoryType;
  category?: string;
  requestedBy: string;
  heroImage?: string;
  heroImageAlt?: string;
  adapters: ResearchSourceAdapter[];
  researchCore?: ResearchIntelligenceCore;
  storyRepo: StoryService;
  store: TopicAutopilotStore;
  resume?: boolean;
  now?: Date;
}

export function buildTopicIdempotencyKey(
  topic: string,
  storyType: StoryType,
  category: string,
  requestedBy: string,
): string {
  const normalized = `${requestedBy.trim()}|${topic.trim().toLowerCase()}|${storyType}|${category.trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function slugifyTopic(topic: string): string {
  return (
    topic
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || 'untitled-topic'
  );
}

/**
 * Executes Topic -> Research -> Sources -> Claims -> Corroboration ->
 * Canonical Draft Story ('review') -> Pre-Flight Gate Preview -> Awaiting Human Approval.
 *
 * Idempotent & resumable; NEVER publishes the story.
 */
export async function runTopicAutopilot(
  input: RunTopicAutopilotInput,
): Promise<StoryProductionRun> {
  const topic = input.topic.trim();
  if (!topic) {
    throw new Error('Topic is required for autopilot run.');
  }

  const storyType: StoryType = input.storyType ?? 'analysis';
  const category = (input.category || 'policy').trim();
  const now = input.now ?? new Date();
  const nowIso = now.toISOString();
  const idempotencyKey = buildTopicIdempotencyKey(topic, storyType, category, input.requestedBy);

  const initialRun: StoryProductionRun = {
    id: crypto.randomUUID(),
    idempotencyKey,
    topic,
    storyType,
    category,
    requestedBy: input.requestedBy,
    stage: 'intake',
    version: 1,
    attempts: 1,
    sourcesCount: 0,
    claimsCount: 0,
    contradictionsCount: 0,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  const claimed = await input.store.claimOrCreateRun(initialRun, {
    runId: initialRun.id,
    eventType: 'autopilot.intake',
    actorId: input.requestedBy,
    fromStage: null,
    toStage: 'intake',
    payload: { topic, storyType, category },
    createdAt: nowIso,
  });

  let run = claimed.run;
  const shouldResume = run.stage === 'failed' || (input.resume === true && ['intake', 'research', 'draft_compiled'].includes(run.stage));
  if (!claimed.created && !shouldResume) {
    return run;
  }

  // If resuming an interrupted/failed run, increment attempts atomically via OCC
  if (!claimed.created) {
    run = await input.store.transitionRun(
      run.id,
      run.version,
      { stage: 'research', attempts: run.attempts + 1, lastError: undefined },
      {
        runId: run.id,
        eventType: 'autopilot.resume',
        actorId: input.requestedBy,
        fromStage: run.stage,
        toStage: 'research',
        payload: { attempt: run.attempts + 1 },
        createdAt: new Date().toISOString(),
      },
    );
  } else {
    run = await input.store.transitionRun(
      run.id,
      run.version,
      { stage: 'research' },
      {
        runId: run.id,
        eventType: 'autopilot.research_started',
        actorId: input.requestedBy,
        fromStage: 'intake',
        toStage: 'research',
        createdAt: new Date().toISOString(),
      },
    );
  }

  const core = input.researchCore ?? ResearchIntelligenceCore.getInstance();
  try {
    let projectId = run.researchProjectId;
    if (!projectId || !core.getProject(projectId)) {
      const project = core.createProject({
        title: topic,
        description: `Autopilot research dossier for topic: ${topic}`,
        createdBy: input.requestedBy,
      });
      projectId = project.id;
    }

    const researchRun = await runResearchPipeline(core, projectId, {
      triggeredBy: input.requestedBy,
      trigger: 'MANUAL',
      adapters: input.adapters,
      maxQueries: 6,
      maxSources: 12,
      maxDocuments: 12,
    });

    const sources = core.getSources(projectId);
    const claims = core.getClaims(projectId);
    const contradictions = core.getContradictions(projectId);
    const gaps = core.getGaps(projectId);
    const brief = core.generateStoryBrief(projectId, input.requestedBy);

    if (researchRun.status === 'FAILED' || sources.length === 0 || claims.length === 0) {
      const reason =
        researchRun.errors[0] ||
        'Insufficient verified research output (sources and claims required before drafting).';
      return await input.store.transitionRun(
        run.id,
        run.version,
        {
          stage: 'failed',
          researchProjectId: projectId,
          researchRunId: researchRun.id,
          sourcesCount: sources.length,
          claimsCount: claims.length,
          contradictionsCount: contradictions.length,
          lastError: reason,
        },
        {
          runId: run.id,
          eventType: 'autopilot.research_failed',
          actorId: input.requestedBy,
          fromStage: run.stage,
          toStage: 'failed',
          payload: { reason },
          createdAt: new Date().toISOString(),
        },
      );
    }

    const sourceMap = new Map(sources.map((s) => [s.id, s]));
    const canonicalSources: Source[] = sources.slice(0, 12).map((s) => ({
      id: s.id,
      title: s.title,
      url: s.url,
      accessedAt: s.discoveredAt || nowIso,
      tier: s.authorityScore >= 0.8 ? 1 : s.authorityScore >= 0.6 ? 2 : 3,
      publisher: s.publisher || s.adapter,
      sourceType: 'official',
      publishedAt: s.publishedAt,
    }));

    const canonicalClaims: Claim[] = claims.slice(0, 12).map((c) => {
      const ev = core.getEvidenceByClaim(c.id)[0];
      const src = sourceMap.get(c.sourceId);
      return {
        id: c.id,
        claim: c.claimText,
        data: c.evidenceSpan || c.claimText,
        source: src?.publisher || src?.title || c.sourceId,
        sourceUrl: src?.url || '',
        tier: src && src.authorityScore >= 0.8 ? 1 : 2,
        evidenceId: ev?.id,
        confidence: Math.round((c.extractionConfidence ?? 0.6) * 100),
        status:
          c.verificationState === 'PRIMARY_SOURCE_CONFIRMED' || c.verificationState === 'CORROBORATED'
            ? 'verified'
            : c.verificationState === 'PARTIALLY_CORROBORATED'
              ? 'moderate'
              : 'unverified',
        sourceId: c.sourceId,
        quote: c.evidenceSpan,
      };
    });

    const blocks: StoryBlock[] = [
      {
        id: `blk-lead-${run.id}`,
        type: 'paragraph',
        data: {
          text:
            brief?.summary ||
            `Evidence-backed briefing on ${topic}, compiled from ${canonicalSources.length} sources and ${canonicalClaims.length} extracted claims.`,
        },
      },
      {
        id: `blk-claims-${run.id}`,
        type: 'key_numbers',
        data: {
          items: [
            { label: 'Sources Collected', value: String(canonicalSources.length) },
            { label: 'Claims Extracted', value: String(canonicalClaims.length) },
            { label: 'Contradictions Flagged', value: String(contradictions.length) },
          ],
        },
      },
      ...canonicalClaims.slice(0, 5).map((claim, idx) => ({
        id: `blk-claim-${idx}-${run.id}`,
        type: 'paragraph' as const,
        data: {
          text: `${claim.claim} (Confidence: ${claim.confidence}%, Status: ${claim.status})`,
        },
      })),
    ];

    const storyId = run.storyId ?? `story-${run.id}`;
    const storySlug = run.storySlug ?? `${slugifyTopic(topic)}-${run.id.slice(-6)}`;
    const draftStory: Story = {
      id: storyId,
      title: topic,
      slug: storySlug,
      headline: topic,
      summary: `Research-backed ${storyType} draft on ${topic} awaiting human editorial review.`,
      heroImage: input.heroImage ?? '/images/stories/default-placeholder.svg',
      heroImageAlt: input.heroImageAlt,
      author: input.requestedBy,
      category,
      status: 'review',
      publicationStatus: 'draft',
      storyType,
      evidenceScore: Math.min(100, Math.max(40, canonicalClaims.length * 12)),
      readingTime: Math.max(3, Math.ceil(blocks.length * 0.8)),
      publishedAt: '',
      createdAt: nowIso,
      updatedAt: new Date().toISOString(),
      tags: [category, storyType],
      blocks,
      sources: canonicalSources,
      claims: canonicalClaims,
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
      whatIsUnknown:
        gaps.length > 0
          ? gaps.map((g) => g.title).slice(0, 3).join('; ')
          : contradictions.length > 0
            ? `${contradictions.length} contradiction(s) require human editorial adjudication.`
            : undefined,
    };

    await input.storyRepo.saveStory(draftStory);

    run = await input.store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'draft_compiled',
        researchProjectId: projectId,
        researchRunId: researchRun.id,
        storyId,
        storySlug,
        sourcesCount: sources.length,
        claimsCount: claims.length,
        contradictionsCount: contradictions.length,
      },
      {
        runId: run.id,
        eventType: 'autopilot.draft_compiled',
        actorId: input.requestedBy,
        fromStage: run.stage,
        toStage: 'draft_compiled',
        payload: { storyId, storySlug },
        createdAt: new Date().toISOString(),
      },
    );

    const gateResult: PublicationGateResult = validateStoryForPublication(
      { storyId, triggeredBy: 'manual' },
      draftStory,
      now,
    );

    run = await input.store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'awaiting_human_approval',
        gatePreview: {
          passed: gateResult.passed,
          failedChecks: gateResult.checks.filter((c) => !c.passed).map((c) => c.name),
          checkedAt: gateResult.checkedAt,
        },
      },
      {
        runId: run.id,
        eventType: 'autopilot.awaiting_human_approval',
        actorId: input.requestedBy,
        fromStage: 'draft_compiled',
        toStage: 'awaiting_human_approval',
        payload: { gatePreviewPassed: gateResult.passed },
        createdAt: new Date().toISOString(),
      },
    );

    return run;
  } catch (err) {
    if (err instanceof AutopilotPersistenceError || err instanceof ConcurrentAutopilotTransitionError) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    return await input.store.transitionRun(
      run.id,
      run.version,
      { stage: 'failed', lastError: reason },
      {
        runId: run.id,
        eventType: 'autopilot.failed',
        actorId: input.requestedBy,
        fromStage: run.stage,
        toStage: 'failed',
        payload: { reason },
        createdAt: new Date().toISOString(),
      },
    );
  }
}

export interface AutopilotApproveOptions extends PublicationOptions {
  executeEffects?: (
    story: Story,
    principal: Principal,
    gateResult?: PublicationGateResult,
    effectKey?: string,
  ) => void | Promise<void>;
  dispatchedEffectKeys?: Set<string>;
}

async function dispatchPostEffectsIdempotently(
  run: StoryProductionRun,
  story: Story,
  principal: Principal,
  store: TopicAutopilotStore,
  gateResult: PublicationGateResult | undefined,
  options: AutopilotApproveOptions,
): Promise<StoryProductionRun> {
  const effectKey = `autopilot:post-effects:${story.id}:${story.publishedAt || run.publishedAt || ''}`;
  const runEffects = options.executeEffects ?? executePostPublicationEffects;
  if (options.dispatchedEffectKeys) {
    if (!options.dispatchedEffectKeys.has(effectKey)) {
      await runEffects(story, principal, gateResult, effectKey);
      options.dispatchedEffectKeys.add(effectKey);
    }
  } else {
    await runEffects(story, principal, gateResult, effectKey);
  }
  return await store.transitionRun(
    run.id,
    run.version,
    { postEffectsCompletedAt: new Date().toISOString() },
    {
      runId: run.id,
      eventType: 'autopilot.post_effects_completed',
      actorId: principal.userId,
      fromStage: run.stage,
      toStage: 'published',
      payload: { effectKey },
      createdAt: new Date().toISOString(),
    },
  );
}

/**
 * Consolidated human editorial approval & canonical publication action.
 * Enforces replay protection, OCC version locking, crash-safe 'publishing' -> 'published'
 * ordering, and idempotent post-publication effect completion tracking.
 */
export async function approveAndPublishAutopilotRun(
  runId: string,
  principal: Principal | null | undefined,
  storyRepo: StoryService,
  store: TopicAutopilotStore,
  options: AutopilotApproveOptions = {},
): Promise<{ run: StoryProductionRun; decision: CanonicalPublicationDecision }> {
  const run = await store.getById(runId);
  if (!run) {
    throw new Error(`Autopilot run '${runId}' not found.`);
  }

  if (run.stage === 'published' && run.postEffectsCompletedAt) {
    return {
      run,
      decision: {
        allowed: false,
        httpStatus: 409,
        error: `Conflict: Autopilot run '${runId}' has already been approved and published.`,
      },
    };
  }

  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const story = run.storyId ? await storyRepo.getStory(run.storyId) : undefined;

  // Crash-recovery (Windows C & D): run already transitioned to 'published' after saveStory,
  // but post-publication effects completion was not yet recorded.
  if (run.stage === 'published' && !run.postEffectsCompletedAt) {
    if (!story) {
      throw new Error(`Story '${run.storyId}' not found in repository.`);
    }
    const completedRun = await dispatchPostEffectsIdempotently(
      run,
      story,
      principal!,
      store,
      undefined,
      options,
    );
    return {
      run: completedRun,
      decision: {
        allowed: true,
        httpStatus: 200,
        updatedStory: story,
      },
    };
  }

  // Crash-recovery (Window B): canonical story already saved with status='published'
  // before run transitioned to 'published'. Reconcile without re-saving story.
  if (story && story.status === 'published') {
    const reconciled = await store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'published',
        approvedBy: run.approvedBy ?? principal!.userId,
        approvedDecision: 'approved',
        approvedAt: run.approvedAt ?? nowIso,
        evidenceVersion: story.version ?? 1,
        publishedAt: story.publishedAt || nowIso,
        lastError: undefined,
      },
      {
        runId: run.id,
        eventType: 'autopilot.reconciled_published',
        actorId: principal!.userId,
        fromStage: run.stage,
        toStage: 'published',
        payload: {
          storyId: story.id,
          publishedAt: story.publishedAt || nowIso,
          reconciled: true,
        },
        createdAt: nowIso,
      },
    );
    const completedRun = await dispatchPostEffectsIdempotently(
      reconciled,
      story,
      principal!,
      store,
      undefined,
      options,
    );
    return {
      run: completedRun,
      decision: {
        allowed: true,
        httpStatus: 200,
        updatedStory: story,
      },
    };
  }

  if (run.stage !== 'awaiting_human_approval' && run.stage !== 'blocked' && run.stage !== 'publishing') {
    return {
      run,
      decision: {
        allowed: false,
        httpStatus: 409,
        error: `Conflict: Autopilot run '${runId}' is in stage '${run.stage}' and is not ready for approval.`,
      },
    };
  }

  if (!run.storyId) {
    throw new Error(`Autopilot run '${runId}' has no compiled story.`);
  }

  if (!story) {
    throw new Error(`Story '${run.storyId}' not found in repository.`);
  }

  const targetStory: Story = {
    ...story,
    status: 'published',
    publishedAt: nowIso,
  };

  const decision = await evaluatePublicationContractAsync(story, targetStory, principal, options);
  if (!decision.allowed || !decision.updatedStory || !decision.publicationToken) {
    const blocked = await store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'blocked',
        lastError: decision.error || 'Blocked by canonical publication contract.',
      },
      {
        runId: run.id,
        eventType: 'autopilot.approval_blocked',
        actorId: principal?.userId ?? 'anonymous',
        fromStage: run.stage,
        toStage: 'blocked',
        payload: { httpStatus: decision.httpStatus, error: decision.error },
        createdAt: now.toISOString(),
      },
    );
    return { run: blocked, decision };
  }

  // Step 1: Acquire atomic OCC claim ('publishing') BEFORE saveStory() — never mark 'published' prematurely
  const evidenceVersion = story.version ?? 1;
  const claimingEvent = run.stage === 'publishing' ? 'autopilot.publishing_resumed' : 'autopilot.publishing_claimed';
  const claimedRun = await store.transitionRun(
    run.id,
    run.version,
    {
      stage: 'publishing',
      approvedBy: principal!.userId,
      approvedDecision: 'approved',
      approvedAt: nowIso,
      evidenceVersion,
      lastError: undefined,
    },
    {
      runId: run.id,
      eventType: claimingEvent,
      actorId: principal!.userId,
      fromStage: run.stage,
      toStage: 'publishing',
      payload: {
        approvedBy: principal!.userId,
        evidenceVersion,
      },
      createdAt: nowIso,
    },
  );

  // Step 2: Durably persist canonical published story
  try {
    await storyRepo.saveStory(decision.updatedStory, { publicationToken: decision.publicationToken });
  } catch (saveErr) {
    const reason = saveErr instanceof Error ? saveErr.message : String(saveErr);
    await store.transitionRun(
      claimedRun.id,
      claimedRun.version,
      {
        stage: 'failed',
        lastError: `Publication save failed: ${reason}`,
      },
      {
        runId: claimedRun.id,
        eventType: 'autopilot.publish_save_failed',
        actorId: principal!.userId,
        fromStage: 'publishing',
        toStage: 'failed',
        payload: { error: reason },
        createdAt: new Date().toISOString(),
      },
    );
    throw new AutopilotPersistenceError(`Publication save failed: ${reason}`);
  }

  // Step 3: Transition run to 'published' ONLY AFTER saveStory() succeeds
  const publishedRun = await store.transitionRun(
    claimedRun.id,
    claimedRun.version,
    {
      stage: 'published',
      publishedAt: decision.updatedStory.publishedAt,
      lastError: undefined,
    },
    {
      runId: claimedRun.id,
      eventType: 'autopilot.published',
      actorId: principal!.userId,
      fromStage: 'publishing',
      toStage: 'published',
      payload: {
        approvedBy: principal!.userId,
        evidenceVersion,
        publishedAt: decision.updatedStory.publishedAt,
      },
      createdAt: new Date().toISOString(),
    },
  );

  // Step 4: Execute post-publication effects and durably record completion
  const completedRun = await dispatchPostEffectsIdempotently(
    publishedRun,
    decision.updatedStory,
    principal!,
    store,
    decision.gateResult,
    options,
  );

  return { run: completedRun, decision };
}
