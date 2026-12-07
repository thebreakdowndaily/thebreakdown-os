/**
 * Editorial Topic-to-Publication Autopilot (Issue #156 — Vertical Slice)
 *
 * Orchestrates a single durable StoryProductionRun across existing canonical subsystems:
 *   Topic Intake -> Research & Sources -> Claims & Corroboration ->
 *   Canonical Draft Story ('review') -> Pre-Flight Gate Preview ->
 *   Awaiting Human Approval -> Canonical Publication (evaluatePublicationContractAsync)
 *
 * Invariants:
 *   - AI/research completion NEVER authorizes publication.
 *   - No fabricated sources, claims, or reviewer identities.
 *   - Every run is persisted durably with deterministic idempotency keys.
 *   - Publication delegates exclusively to evaluatePublicationContractAsync + saveStory(publicationToken).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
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
  | 'published'
  | 'blocked'
  | 'failed';

export interface StoryProductionRun {
  id: string;
  idempotencyKey: string;
  topic: string;
  storyType: StoryType;
  category: string;
  requestedBy: string;
  stage: AutopilotStage;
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
  approvedAt?: string;
  publishedAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TopicAutopilotStore {
  getById(id: string): Promise<StoryProductionRun | undefined>;
  getByIdempotencyKey(key: string): Promise<StoryProductionRun | undefined>;
  save(run: StoryProductionRun): Promise<void>;
}

export class InMemoryTopicAutopilotStore implements TopicAutopilotStore {
  private readonly runs = new Map<string, StoryProductionRun>();

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    const r = this.runs.get(id);
    return r ? { ...r } : undefined;
  }

  async getByIdempotencyKey(key: string): Promise<StoryProductionRun | undefined> {
    for (const r of this.runs.values()) {
      if (r.idempotencyKey === key) return { ...r };
    }
    return undefined;
  }

  async save(run: StoryProductionRun): Promise<void> {
    this.runs.set(run.id, { ...run });
  }
}

export class FileTopicAutopilotStore implements TopicAutopilotStore {
  constructor(private readonly filePath: string) {}

  private readAll(): StoryProductionRun[] {
    if (!fs.existsSync(this.filePath)) return [];
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoryProductionRun[]) : [];
  }

  private writeAll(runs: StoryProductionRun[]): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(runs, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    return this.readAll().find((r) => r.id === id);
  }

  async getByIdempotencyKey(key: string): Promise<StoryProductionRun | undefined> {
    return this.readAll().find((r) => r.idempotencyKey === key);
  }

  async save(run: StoryProductionRun): Promise<void> {
    const all = this.readAll();
    const idx = all.findIndex((r) => r.id === run.id);
    if (idx >= 0) all[idx] = { ...run };
    else all.push({ ...run });
    this.writeAll(all);
  }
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
  now?: Date;
}

export function buildTopicIdempotencyKey(
  topic: string,
  storyType: StoryType,
  category: string,
): string {
  const normalized = `${topic.trim().toLowerCase()}|${storyType}|${category.trim().toLowerCase()}`;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function slugifyTopic(topic: string): string {
  return topic
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || 'untitled-topic';
}

/**
 * Executes Topic -> Research -> Sources -> Claims -> Corroboration ->
 * Canonical Draft Story ('review') -> Pre-Flight Gate Preview -> Awaiting Human Approval.
 *
 * NEVER publishes the story.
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
  const idempotencyKey = buildTopicIdempotencyKey(topic, storyType, category);

  const existing = await input.store.getByIdempotencyKey(idempotencyKey);
  if (existing && existing.stage !== 'failed') {
    return existing;
  }

  const run: StoryProductionRun = {
    id: existing?.id ?? `spr-${crypto.randomUUID()}`,
    idempotencyKey,
    topic,
    storyType,
    category,
    requestedBy: input.requestedBy,
    stage: 'intake',
    attempts: (existing?.attempts ?? 0) + 1,
    sourcesCount: 0,
    claimsCount: 0,
    contradictionsCount: 0,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
  await input.store.save(run);

  const core = input.researchCore ?? ResearchIntelligenceCore.getInstance();
  try {
    run.stage = 'research';
    run.updatedAt = new Date().toISOString();

    const project = core.createProject({
      title: topic,
      description: `Autopilot research dossier for topic: ${topic}`,
      createdBy: input.requestedBy,
    });
    run.researchProjectId = project.id;
    await input.store.save(run);

    const researchRun = await runResearchPipeline(core, project.id, {
      triggeredBy: input.requestedBy,
      trigger: 'MANUAL',
      adapters: input.adapters,
      maxQueries: 6,
      maxSources: 12,
      maxDocuments: 12,
    });
    run.researchRunId = researchRun.id;

    const sources = core.getSources(project.id);
    const claims = core.getClaims(project.id);
    const contradictions = core.getContradictions(project.id);
    const gaps = core.getGaps(project.id);
    const brief = core.generateStoryBrief(project.id, input.requestedBy);

    run.sourcesCount = sources.length;
    run.claimsCount = claims.length;
    run.contradictionsCount = contradictions.length;

    if (researchRun.status === 'FAILED' || sources.length === 0 || claims.length === 0) {
      run.stage = 'failed';
      run.lastError =
        researchRun.errors[0] ||
        'Insufficient verified research output (sources and claims required before drafting).';
      run.updatedAt = new Date().toISOString();
      await input.store.save(run);
      return run;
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

    const storyId = `story-${run.id}`;
    const storySlug = `${slugifyTopic(topic)}-${run.id.slice(-6)}`;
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
    run.storyId = storyId;
    run.storySlug = storySlug;
    run.stage = 'draft_compiled';
    run.updatedAt = new Date().toISOString();
    await input.store.save(run);

    const gateResult: PublicationGateResult = validateStoryForPublication(
      { storyId, triggeredBy: 'manual' },
      draftStory,
      now,
    );
    run.gatePreview = {
      passed: gateResult.passed,
      failedChecks: gateResult.checks.filter((c) => !c.passed).map((c) => c.name),
      checkedAt: gateResult.checkedAt,
    };
    run.stage = 'awaiting_human_approval';
    run.updatedAt = new Date().toISOString();
    await input.store.save(run);
    return run;
  } catch (err) {
    run.stage = 'failed';
    run.lastError = err instanceof Error ? err.message : String(err);
    run.updatedAt = new Date().toISOString();
    await input.store.save(run);
    return run;
  }
}

/**
 * Consolidated human editorial approval & canonical publication action.
 * Delegates exclusively to evaluatePublicationContractAsync + saveStory(publicationToken).
 * Fails closed if principal is unauthenticated/unauthorized or any publication gate fails.
 */
export async function approveAndPublishAutopilotRun(
  runId: string,
  principal: Principal | null | undefined,
  storyRepo: StoryService,
  store: TopicAutopilotStore,
  options: PublicationOptions = {},
): Promise<{ run: StoryProductionRun; decision: CanonicalPublicationDecision }> {
  const run = await store.getById(runId);
  if (!run || !run.storyId) {
    throw new Error(`Autopilot run '${runId}' not found or has no compiled story.`);
  }

  const story = await storyRepo.getStory(run.storyId);
  if (!story) {
    throw new Error(`Story '${run.storyId}' not found in repository.`);
  }

  const targetStory: Story = {
    ...story,
    status: 'published',
    publishedAt: (options.now ?? new Date()).toISOString(),
  };

  const decision = await evaluatePublicationContractAsync(story, targetStory, principal, options);
  if (!decision.allowed || !decision.updatedStory || !decision.publicationToken) {
    run.stage = 'blocked';
    run.lastError = decision.error || 'Blocked by canonical publication contract.';
    run.updatedAt = new Date().toISOString();
    await store.save(run);
    return { run, decision };
  }

  await storyRepo.saveStory(decision.updatedStory, { publicationToken: decision.publicationToken });
  executePostPublicationEffects(decision.updatedStory, principal!, decision.gateResult);

  const nowIso = (options.now ?? new Date()).toISOString();
  run.stage = 'published';
  run.approvedBy = principal!.userId;
  run.approvedAt = nowIso;
  run.publishedAt = decision.updatedStory.publishedAt;
  run.lastError = undefined;
  run.updatedAt = nowIso;
  await store.save(run);

  return { run, decision };
}
