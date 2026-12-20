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
import { resolveServerSupabaseConfig } from '@/supabase/client';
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
  type CanonicalPublicationDecision,
  type PublicationOptions,
} from '@/lib/editorial/canonical-publication';
import { consumePublicationToken } from '@/lib/editorial/publication-token';
import { computeStoryContentFingerprint } from '@/lib/editorial/content-fingerprint';
import {
  InMemoryGsrLedgerRepository,
  SupabaseGsrLedgerRepository,
  type GsrLedgerRepository,
} from './gsr-ledger.service';
import { eventBus } from '@/lib/events/event-bus';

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
  publishClaimToken?: string;
  publishClaimExpiresAt?: string;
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

export type AutopilotOutboxEffectType = 'event_bus_story_published' | 'isr_revalidate_paths';

export type AutopilotOutboxStatus = 'pending' | 'claimed' | 'completed' | 'failed' | 'dead_letter';

export interface OutboxFencingOptions {
  leaseToken?: string;
  expectedAttempts?: number;
  expectedGeneration?: number;
}

/**
 * Shared fail-closed lease fencing check matching the PostgreSQL RPC contract:
 *  - requires non-empty supplied leaseToken
 *  - requires entry status === 'claimed'
 *  - requires stored non-empty entry.leaseToken === supplied leaseToken
 *  - requires valid non-expired leaseExpiresAt > nowMs
 *  - requires expectedAttempts / expectedGeneration match when supplied
 */
function canMutateClaimedOutboxEntry(
  entry: AutopilotOutboxEntry,
  fencing: OutboxFencingOptions | undefined,
  nowMs: number,
): boolean {
  const suppliedToken = fencing?.leaseToken;
  if (typeof suppliedToken !== 'string' || suppliedToken.trim().length === 0) {
    return false;
  }
  if (entry.status !== 'claimed') {
    return false;
  }
  if (typeof entry.leaseToken !== 'string' || entry.leaseToken.trim().length === 0) {
    return false;
  }
  if (entry.leaseToken !== suppliedToken) {
    return false;
  }
  if (!entry.leaseExpiresAt) {
    return false;
  }
  const leaseExpiresMs = Date.parse(entry.leaseExpiresAt);
  if (!Number.isFinite(leaseExpiresMs) || leaseExpiresMs <= nowMs) {
    return false;
  }
  if (fencing?.expectedAttempts !== undefined && entry.attempts !== fencing.expectedAttempts) {
    return false;
  }
  if (
    fencing?.expectedGeneration !== undefined &&
    (entry.claimGeneration ?? 0) !== fencing.expectedGeneration
  ) {
    return false;
  }
  return true;
}

export interface AutopilotOutboxEntry {
  id: string;
  runId: string;
  storyId: string;
  effectType: AutopilotOutboxEffectType;
  effectKey: string;
  payload: Record<string, unknown>;
  status: AutopilotOutboxStatus;
  attempts: number;
  maxAttempts: number;
  leaseExpiresAt?: string;
  leaseToken?: string;
  claimGeneration?: number;
  lastError?: string;
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type AutopilotOutboxEffectInput = Pick<
  AutopilotOutboxEntry,
  'storyId' | 'effectType' | 'effectKey' | 'payload'
>;

export interface AutopilotTransitionOptions {
  expectedPublishClaimToken?: string;
}

export interface ClaimPublishRunParams {
  runId: string;
  expectedVersion?: number;
  leaseSeconds?: number;
  actorId: string;
  approvedBy: string;
  approvedDecision: 'approved' | 'rejected';
  approvedAt: string;
  evidenceVersion: number;
  payload?: Record<string, unknown>;
  now?: Date;
}

export type ClaimPublishRunResult =
  | {
      claimed: true;
      claimToken: string;
      leaseExpiresAt: string;
      run: StoryProductionRun;
    }
  | {
      claimed: false;
      reason: string;
      run?: StoryProductionRun;
    };

export interface PublishFencedStoryParams {
  runId: string;
  expectedRunVersion: number;
  claimToken: string;
  storyId: string;
  expectedStoryVersion: number;
  contentFingerprint: string;
  publishedAt: string;
  updatedBy?: string | null;
  goldStandardAudit?: unknown;
  actorId: string;
  payload?: Record<string, unknown>;
  outboxEffects: AutopilotOutboxEffectInput[];
  now?: Date;
  operationId?: string;
  publicationExecutor?: import('@/lib/editorial/canonical-publication-broker').CanonicalPublicationExecutor;
}

export type PublishFencedStoryResult =
  | {
      published: true;
      publishedAt: string;
      storyVersion: number;
      run: StoryProductionRun;
    }
  | {
      published: false;
      reason: string;
    };

export interface TopicAutopilotStore {
  getById(id: string): Promise<StoryProductionRun | undefined>;
  listRuns?(limit?: number): Promise<StoryProductionRun[]>;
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
    outboxEffects?: AutopilotOutboxEffectInput[],
    transitionOptions?: AutopilotTransitionOptions,
  ): Promise<StoryProductionRun>;
  claimPublishRun?(params: ClaimPublishRunParams): Promise<ClaimPublishRunResult>;
  publishFencedStory?(params: PublishFencedStoryParams): Promise<PublishFencedStoryResult>;
  getOutboxEffects(runId: string): Promise<AutopilotOutboxEntry[]>;
  claimOutboxEffects(
    runId: string,
    options?: { leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]>;
  claimPendingOutboxBatch?(
    options?: { limit?: number; leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]>;
  completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined>;
  failOutboxEffect(
    effectId: string,
    error: string,
    now?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined>;
  listDeadLetterOutboxEffects?(limit?: number): Promise<AutopilotOutboxEntry[]>;
  requeueOutboxEffect?(effectId: string, actorId: string, now?: Date): Promise<AutopilotOutboxEntry | undefined>;
  recordConsumerReceipt?(
    consumerName: string,
    effectKey: string,
    runId?: string,
    now?: Date,
  ): Promise<boolean>;
}

/** In-memory adapter for unit tests only. */
export class InMemoryTopicAutopilotStore implements TopicAutopilotStore {
  private readonly runs = new Map<string, StoryProductionRun>();
  private readonly events = new Map<string, AutopilotAuditEvent[]>();
  private readonly outbox = new Map<string, AutopilotOutboxEntry[]>();
  private readonly consumptions = new Set<string>();

  async getById(id: string): Promise<StoryProductionRun | undefined> {
    const r = this.runs.get(id);
    return r ? { ...r } : undefined;
  }

  async listRuns(limit = 50): Promise<StoryProductionRun[]> {
    return Array.from(this.runs.values())
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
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
    outboxEffects?: AutopilotOutboxEffectInput[],
    transitionOptions?: AutopilotTransitionOptions,
  ): Promise<StoryProductionRun> {
    const current = this.runs.get(runId);
    if (!current) {
      throw new AutopilotPersistenceError(`StoryProductionRun '${runId}' not found.`);
    }
    if (current.version !== expectedVersion) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    if (
      transitionOptions?.expectedPublishClaimToken !== undefined &&
      current.publishClaimToken !== transitionOptions.expectedPublishClaimToken
    ) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    const nextVersion = current.version + 1;
    const clearClaim =
      patch.stage !== undefined && patch.stage !== 'publishing' && !('publishClaimToken' in patch);
    const updated: StoryProductionRun = {
      ...current,
      ...patch,
      ...(clearClaim ? { publishClaimToken: undefined, publishClaimExpiresAt: undefined } : {}),
      id: current.id,
      idempotencyKey: current.idempotencyKey,
      version: nextVersion,
    };
    this.runs.set(runId, updated);
    const list = this.events.get(runId) ?? [];
    list.push({ ...auditEvent, id: crypto.randomUUID(), runId, runVersion: nextVersion });
    this.events.set(runId, list);
    if (outboxEffects && outboxEffects.length > 0) {
      const box = this.outbox.get(runId) ?? [];
      for (const eff of outboxEffects) {
        if (!box.some((e) => e.effectType === eff.effectType)) {
          box.push({
            id: crypto.randomUUID(),
            runId,
            storyId: eff.storyId,
            effectType: eff.effectType,
            effectKey: eff.effectKey,
            payload: eff.payload,
            status: 'pending',
            attempts: 0,
            maxAttempts: 5,
            createdAt: auditEvent.createdAt,
            updatedAt: auditEvent.createdAt,
          });
        }
      }
      this.outbox.set(runId, box);
    }
    return { ...updated };
  }

  async claimPublishRun(params: ClaimPublishRunParams): Promise<ClaimPublishRunResult> {
    const nowDate = params.now ?? new Date();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const current = this.runs.get(params.runId);
    if (!current) return { claimed: false, reason: 'run_not_found' };
    if (params.expectedVersion !== undefined && current.version !== params.expectedVersion) {
      return { claimed: false, reason: 'concurrent_run_transition', run: { ...current } };
    }
    if (current.stage === 'published') {
      return { claimed: false, reason: 'already_published', run: { ...current } };
    }
    if (current.stage !== 'awaiting_human_approval' && current.stage !== 'blocked' && current.stage !== 'publishing') {
      return { claimed: false, reason: 'invalid_stage', run: { ...current } };
    }
    if (
      current.stage === 'publishing' &&
      current.publishClaimToken &&
      current.publishClaimExpiresAt &&
      Date.parse(current.publishClaimExpiresAt) > nowMs
    ) {
      return { claimed: false, reason: 'active_publish_claim_held', run: { ...current } };
    }

    const leaseSeconds = Math.max(1, params.leaseSeconds ?? 60);
    const claimToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();
    const nextVersion = current.version + 1;
    const prevStage = current.stage;
    const updated: StoryProductionRun = {
      ...current,
      stage: 'publishing',
      version: nextVersion,
      publishClaimToken: claimToken,
      publishClaimExpiresAt: leaseExpiresAt,
      approvedBy: params.approvedBy,
      approvedDecision: params.approvedDecision,
      approvedAt: params.approvedAt,
      evidenceVersion: params.evidenceVersion,
      lastError: undefined,
      updatedAt: nowIso,
    };
    this.runs.set(current.id, updated);
    const list = this.events.get(current.id) ?? [];
    list.push({
      id: crypto.randomUUID(),
      runId: current.id,
      eventType: prevStage === 'publishing' ? 'autopilot.publishing_resumed' : 'autopilot.publishing_claimed',
      actorId: params.actorId,
      fromStage: prevStage,
      toStage: 'publishing',
      runVersion: nextVersion,
      payload: { ...(params.payload ?? {}), claimTokenIssued: true, leaseExpiresAt },
      createdAt: nowIso,
    });
    this.events.set(current.id, list);
    return { claimed: true, claimToken, leaseExpiresAt, run: { ...updated } };
  }

  async getOutboxEffects(runId: string): Promise<AutopilotOutboxEntry[]> {
    return (this.outbox.get(runId) ?? []).map((e) => ({ ...e }));
  }

  async claimOutboxEffects(
    runId: string,
    options?: { leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + (options?.leaseSeconds ?? 60) * 1000).toISOString();
    const box = this.outbox.get(runId) ?? [];
    const claimed: AutopilotOutboxEntry[] = [];
    for (const entry of box) {
      if (entry.attempts >= entry.maxAttempts) continue;
      const expired = entry.status === 'claimed' && (!entry.leaseExpiresAt || Date.parse(entry.leaseExpiresAt) <= nowMs);
      if (entry.status === 'pending' || entry.status === 'failed' || expired) {
        entry.status = 'claimed';
        entry.attempts += 1;
        entry.claimGeneration = (entry.claimGeneration ?? 0) + 1;
        entry.leaseToken = crypto.randomUUID();
        entry.leaseExpiresAt = leaseIso;
        entry.updatedAt = nowIso;
        claimed.push({ ...entry });
      }
    }
    return claimed;
  }

  async completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const nowDate = completedAt ?? new Date();
    const nowMs = nowDate.getTime();
    const ts = nowDate.toISOString();
    for (const [runId, box] of this.outbox.entries()) {
      const entry = box.find((e) => e.id === effectId);
      if (!entry) continue;
      if (!canMutateClaimedOutboxEntry(entry, fencing, nowMs)) return undefined;
      entry.status = 'completed';
      entry.completedAt = ts;
      entry.leaseExpiresAt = undefined;
      entry.leaseToken = undefined;
      entry.lastError = undefined;
      entry.updatedAt = ts;
      if (box.every((e) => e.status === 'completed')) {
        const run = this.runs.get(runId);
        if (run && !run.postEffectsCompletedAt) {
          run.postEffectsCompletedAt = ts;
          run.updatedAt = ts;
        }
      }
      return { ...entry };
    }
    return undefined;
  }

  async failOutboxEffect(
    effectId: string,
    error: string,
    now?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const nowDate = now ?? new Date();
    const nowMs = nowDate.getTime();
    const ts = nowDate.toISOString();
    for (const [runId, box] of this.outbox.entries()) {
      const entry = box.find((e) => e.id === effectId);
      if (!entry) continue;
      if (!canMutateClaimedOutboxEntry(entry, fencing, nowMs)) return undefined;
      entry.status = entry.attempts >= entry.maxAttempts ? 'dead_letter' : 'failed';
      entry.lastError = error;
      entry.leaseExpiresAt = undefined;
      entry.leaseToken = undefined;
      entry.updatedAt = ts;
      if (entry.status === 'dead_letter') {
        const list = this.events.get(runId) ?? [];
        list.push({
          id: crypto.randomUUID(),
          runId,
          eventType: 'autopilot.outbox_dead_lettered',
          actorId: 'system:outbox-worker',
          fromStage: 'published',
          toStage: 'published',
          runVersion: this.runs.get(runId)?.version ?? 1,
          payload: { effectId: entry.id, effectType: entry.effectType, attempts: entry.attempts, error },
          createdAt: ts,
        });
        this.events.set(runId, list);
      }
      return { ...entry };
    }
    return undefined;
  }

  async claimPendingOutboxBatch(
    options?: { limit?: number; leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + (options?.leaseSeconds ?? 60) * 1000).toISOString();
    const limit = Math.max(1, Math.min(options?.limit ?? 25, 200));
    const claimed: AutopilotOutboxEntry[] = [];
    for (const box of this.outbox.values()) {
      for (const entry of box) {
        if (claimed.length >= limit) return claimed;
        if (entry.attempts >= entry.maxAttempts) continue;
        const expired = entry.status === 'claimed' && (!entry.leaseExpiresAt || Date.parse(entry.leaseExpiresAt) <= nowMs);
        if (entry.status === 'pending' || entry.status === 'failed' || expired) {
          entry.status = 'claimed';
          entry.attempts += 1;
          entry.claimGeneration = (entry.claimGeneration ?? 0) + 1;
          entry.leaseToken = crypto.randomUUID();
          entry.leaseExpiresAt = leaseIso;
          entry.updatedAt = nowIso;
          claimed.push({ ...entry });
        }
      }
    }
    return claimed;
  }

  async listDeadLetterOutboxEffects(limit = 50): Promise<AutopilotOutboxEntry[]> {
    const res: AutopilotOutboxEntry[] = [];
    for (const box of this.outbox.values()) {
      for (const entry of box) {
        if (entry.status === 'dead_letter') res.push({ ...entry });
      }
    }
    return res.slice(0, limit);
  }

  async requeueOutboxEffect(effectId: string, actorId: string, now?: Date): Promise<AutopilotOutboxEntry | undefined> {
    const ts = (now ?? new Date()).toISOString();
    for (const [runId, box] of this.outbox.entries()) {
      const entry = box.find((e) => e.id === effectId && (e.status === 'dead_letter' || e.status === 'failed'));
      if (!entry) continue;
      entry.status = 'pending';
      entry.attempts = 0;
      entry.lastError = undefined;
      entry.leaseExpiresAt = undefined;
      entry.leaseToken = undefined;
      entry.updatedAt = ts;
      const list = this.events.get(runId) ?? [];
      list.push({
        id: crypto.randomUUID(),
        runId,
        eventType: 'autopilot.outbox_requeued',
        actorId,
        fromStage: 'published',
        toStage: 'published',
        runVersion: this.runs.get(runId)?.version ?? 1,
        payload: { effectId: entry.id, effectType: entry.effectType, effectKey: entry.effectKey },
        createdAt: ts,
      });
      this.events.set(runId, list);
      return { ...entry };
    }
    return undefined;
  }

  async recordConsumerReceipt(consumerName: string, effectKey: string): Promise<boolean> {
    const k = `${consumerName}::${effectKey}`;
    if (this.consumptions.has(k)) return false;
    this.consumptions.add(k);
    return true;
  }
}

/** File-backed adapter for local/test durability only. */
export class FileTopicAutopilotStore implements TopicAutopilotStore {
  constructor(private readonly filePath: string) {}

  private readState(): {
    runs: StoryProductionRun[];
    events: AutopilotAuditEvent[];
    outbox: AutopilotOutboxEntry[];
    consumptions: Array<{ consumerName: string; effectKey: string; runId?: string; consumedAt: string }>;
  } {
    if (!fs.existsSync(this.filePath)) return { runs: [], events: [], outbox: [], consumptions: [] };
    const raw = fs.readFileSync(this.filePath, 'utf8').trim();
    if (!raw) return { runs: [], events: [], outbox: [], consumptions: [] };
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return { runs: parsed as StoryProductionRun[], events: [], outbox: [], consumptions: [] };
    return {
      runs: Array.isArray(parsed.runs) ? (parsed.runs as StoryProductionRun[]) : [],
      events: Array.isArray(parsed.events) ? (parsed.events as AutopilotAuditEvent[]) : [],
      outbox: Array.isArray(parsed.outbox) ? (parsed.outbox as AutopilotOutboxEntry[]) : [],
      consumptions: Array.isArray(parsed.consumptions) ? parsed.consumptions : [],
    };
  }

  private writeState(state: {
    runs: StoryProductionRun[];
    events: AutopilotAuditEvent[];
    outbox: AutopilotOutboxEntry[];
    consumptions: Array<{ consumerName: string; effectKey: string; runId?: string; consumedAt: string }>;
  }): void {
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
    outboxEffects?: AutopilotOutboxEffectInput[],
    transitionOptions?: AutopilotTransitionOptions,
  ): Promise<StoryProductionRun> {
    const state = this.readState();
    const idx = state.runs.findIndex((r) => r.id === runId);
    if (idx < 0) throw new AutopilotPersistenceError(`StoryProductionRun '${runId}' not found.`);
    const current = state.runs[idx];
    if (current.version !== expectedVersion) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    if (
      transitionOptions?.expectedPublishClaimToken !== undefined &&
      current.publishClaimToken !== transitionOptions.expectedPublishClaimToken
    ) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }
    const nextVersion = current.version + 1;
    const clearClaim =
      patch.stage !== undefined && patch.stage !== 'publishing' && !('publishClaimToken' in patch);
    const updated: StoryProductionRun = {
      ...current,
      ...patch,
      ...(clearClaim ? { publishClaimToken: undefined, publishClaimExpiresAt: undefined } : {}),
      id: current.id,
      idempotencyKey: current.idempotencyKey,
      version: nextVersion,
    };
    state.runs[idx] = updated;
    state.events.push({ ...auditEvent, id: crypto.randomUUID(), runId, runVersion: nextVersion });
    if (outboxEffects && outboxEffects.length > 0) {
      for (const eff of outboxEffects) {
        if (!state.outbox.some((e) => e.runId === runId && e.effectType === eff.effectType)) {
          state.outbox.push({
            id: crypto.randomUUID(),
            runId,
            storyId: eff.storyId,
            effectType: eff.effectType,
            effectKey: eff.effectKey,
            payload: eff.payload,
            status: 'pending',
            attempts: 0,
            maxAttempts: 5,
            createdAt: auditEvent.createdAt,
            updatedAt: auditEvent.createdAt,
          });
        }
      }
    }
    this.writeState(state);
    return { ...updated };
  }

  async claimPublishRun(params: ClaimPublishRunParams): Promise<ClaimPublishRunResult> {
    const state = this.readState();
    const nowDate = params.now ?? new Date();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const idx = state.runs.findIndex((r) => r.id === params.runId);
    if (idx < 0) return { claimed: false, reason: 'run_not_found' };
    const current = state.runs[idx];
    if (params.expectedVersion !== undefined && current.version !== params.expectedVersion) {
      return { claimed: false, reason: 'concurrent_run_transition', run: { ...current } };
    }
    if (current.stage === 'published') {
      return { claimed: false, reason: 'already_published', run: { ...current } };
    }
    if (current.stage !== 'awaiting_human_approval' && current.stage !== 'blocked' && current.stage !== 'publishing') {
      return { claimed: false, reason: 'invalid_stage', run: { ...current } };
    }
    if (
      current.stage === 'publishing' &&
      current.publishClaimToken &&
      current.publishClaimExpiresAt &&
      Date.parse(current.publishClaimExpiresAt) > nowMs
    ) {
      return { claimed: false, reason: 'active_publish_claim_held', run: { ...current } };
    }

    const leaseSeconds = Math.max(1, params.leaseSeconds ?? 60);
    const claimToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();
    const nextVersion = current.version + 1;
    const prevStage = current.stage;
    const updated: StoryProductionRun = {
      ...current,
      stage: 'publishing',
      version: nextVersion,
      publishClaimToken: claimToken,
      publishClaimExpiresAt: leaseExpiresAt,
      approvedBy: params.approvedBy,
      approvedDecision: params.approvedDecision,
      approvedAt: params.approvedAt,
      evidenceVersion: params.evidenceVersion,
      lastError: undefined,
      updatedAt: nowIso,
    };
    state.runs[idx] = updated;
    state.events.push({
      id: crypto.randomUUID(),
      runId: current.id,
      eventType: prevStage === 'publishing' ? 'autopilot.publishing_resumed' : 'autopilot.publishing_claimed',
      actorId: params.actorId,
      fromStage: prevStage,
      toStage: 'publishing',
      runVersion: nextVersion,
      payload: { ...(params.payload ?? {}), claimTokenIssued: true, leaseExpiresAt },
      createdAt: nowIso,
    });
    this.writeState(state);
    return { claimed: true, claimToken, leaseExpiresAt, run: { ...updated } };
  }

  async getOutboxEffects(runId: string): Promise<AutopilotOutboxEntry[]> {
    return this.readState().outbox.filter((e) => e.runId === runId);
  }

  async claimOutboxEffects(
    runId: string,
    options?: { leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const state = this.readState();
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + (options?.leaseSeconds ?? 60) * 1000).toISOString();
    const claimed: AutopilotOutboxEntry[] = [];
    for (const entry of state.outbox) {
      if (entry.runId !== runId || entry.attempts >= entry.maxAttempts) continue;
      const expired = entry.status === 'claimed' && (!entry.leaseExpiresAt || Date.parse(entry.leaseExpiresAt) <= nowMs);
      if (entry.status === 'pending' || entry.status === 'failed' || expired) {
        entry.status = 'claimed';
        entry.attempts += 1;
        entry.claimGeneration = (entry.claimGeneration ?? 0) + 1;
        entry.leaseToken = crypto.randomUUID();
        entry.leaseExpiresAt = leaseIso;
        entry.updatedAt = nowIso;
        claimed.push({ ...entry });
      }
    }
    this.writeState(state);
    return claimed;
  }

  async completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const state = this.readState();
    const entry = state.outbox.find((e) => e.id === effectId);
    if (!entry) return undefined;
    const nowDate = completedAt ?? new Date();
    const nowMs = nowDate.getTime();
    if (!canMutateClaimedOutboxEntry(entry, fencing, nowMs)) return undefined;
    const ts = nowDate.toISOString();
    entry.status = 'completed';
    entry.completedAt = ts;
    entry.leaseExpiresAt = undefined;
    entry.leaseToken = undefined;
    entry.lastError = undefined;
    entry.updatedAt = ts;
    const runBox = state.outbox.filter((e) => e.runId === entry.runId);
    if (runBox.every((e) => e.status === 'completed')) {
      const run = state.runs.find((r) => r.id === entry.runId);
      if (run && !run.postEffectsCompletedAt) {
        run.postEffectsCompletedAt = ts;
        run.updatedAt = ts;
      }
    }
    this.writeState(state);
    return { ...entry };
  }

  async failOutboxEffect(
    effectId: string,
    error: string,
    now?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const state = this.readState();
    const entry = state.outbox.find((e) => e.id === effectId);
    if (!entry) return undefined;
    const nowDate = now ?? new Date();
    const nowMs = nowDate.getTime();
    if (!canMutateClaimedOutboxEntry(entry, fencing, nowMs)) return undefined;
    const ts = nowDate.toISOString();
    entry.status = entry.attempts >= entry.maxAttempts ? 'dead_letter' : 'failed';
    entry.lastError = error;
    entry.leaseExpiresAt = undefined;
    entry.leaseToken = undefined;
    entry.updatedAt = ts;
    if (entry.status === 'dead_letter') {
      const run = state.runs.find((r) => r.id === entry.runId);
      state.events.push({
        id: crypto.randomUUID(),
        runId: entry.runId,
        eventType: 'autopilot.outbox_dead_lettered',
        actorId: 'system:outbox-worker',
        fromStage: 'published',
        toStage: 'published',
        runVersion: run?.version ?? 1,
        payload: { effectId: entry.id, effectType: entry.effectType, attempts: entry.attempts, error },
        createdAt: ts,
      });
    }
    this.writeState(state);
    return { ...entry };
  }

  async claimPendingOutboxBatch(
    options?: { limit?: number; leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const state = this.readState();
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + (options?.leaseSeconds ?? 60) * 1000).toISOString();
    const limit = Math.max(1, Math.min(options?.limit ?? 25, 200));
    const claimed: AutopilotOutboxEntry[] = [];
    for (const entry of state.outbox) {
      if (claimed.length >= limit) break;
      if (entry.attempts >= entry.maxAttempts) continue;
      const expired = entry.status === 'claimed' && (!entry.leaseExpiresAt || Date.parse(entry.leaseExpiresAt) <= nowMs);
      if (entry.status === 'pending' || entry.status === 'failed' || expired) {
        entry.status = 'claimed';
        entry.attempts += 1;
        entry.claimGeneration = (entry.claimGeneration ?? 0) + 1;
        entry.leaseToken = crypto.randomUUID();
        entry.leaseExpiresAt = leaseIso;
        entry.updatedAt = nowIso;
        claimed.push({ ...entry });
      }
    }
    this.writeState(state);
    return claimed;
  }

  async listDeadLetterOutboxEffects(limit = 50): Promise<AutopilotOutboxEntry[]> {
    return this.readState().outbox.filter((e) => e.status === 'dead_letter').slice(0, limit);
  }

  async listRuns(limit = 50): Promise<StoryProductionRun[]> {
    return this.readState()
      .runs.slice()
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit);
  }

  async requeueOutboxEffect(effectId: string, actorId: string, now?: Date): Promise<AutopilotOutboxEntry | undefined> {
    const state = this.readState();
    const entry = state.outbox.find((e) => e.id === effectId && (e.status === 'dead_letter' || e.status === 'failed'));
    if (!entry) return undefined;
    const ts = (now ?? new Date()).toISOString();
    entry.status = 'pending';
    entry.attempts = 0;
    entry.lastError = undefined;
    entry.leaseExpiresAt = undefined;
    entry.updatedAt = ts;
    const run = state.runs.find((r) => r.id === entry.runId);
    state.events.push({
      id: crypto.randomUUID(),
      runId: entry.runId,
      eventType: 'autopilot.outbox_requeued',
      actorId,
      fromStage: 'published',
      toStage: 'published',
      runVersion: run?.version ?? 1,
      payload: { effectId: entry.id, effectType: entry.effectType, effectKey: entry.effectKey },
      createdAt: ts,
    });
    this.writeState(state);
    return { ...entry };
  }

  async recordConsumerReceipt(
    consumerName: string,
    effectKey: string,
    runId?: string,
    now?: Date,
  ): Promise<boolean> {
    const state = this.readState();
    if (state.consumptions.some((c) => c.consumerName === consumerName && c.effectKey === effectKey)) {
      return false;
    }
    state.consumptions.push({
      consumerName,
      effectKey,
      runId,
      consumedAt: (now ?? new Date()).toISOString(),
    });
    this.writeState(state);
    return true;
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
  publish_claim_token: string | null;
  publish_claim_expires_at: string | null;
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
    publishClaimToken: row.publish_claim_token ?? undefined,
    publishClaimExpiresAt: row.publish_claim_expires_at ?? undefined,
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
    let resolved: ReturnType<typeof resolveServerSupabaseConfig>;
    try {
      resolved = resolveServerSupabaseConfig();
    } catch (err) {
      throw new AutopilotPersistenceError(
        err instanceof Error ? err.message : 'Supabase autopilot store configuration error.',
      );
    }
    if (resolved.isMockFallback) {
      throw new AutopilotPersistenceError(
        'Supabase autopilot store requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.',
      );
    }
    this.client = createClient(resolved.url, resolved.serviceRoleKey, { auth: { persistSession: false } });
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

  async listRuns(limit = 50): Promise<StoryProductionRun[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('story_production_runs')
      .select('*')
      .order('updated_at', { ascending: false })
      .limit(limit);
    if (error) throw new AutopilotPersistenceError(`listRuns failed: ${error.message}`);
    return (data ?? []).map((r) => rowToRun(r as DbRunRow));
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
    outboxEffects?: AutopilotOutboxEffectInput[],
    transitionOptions?: AutopilotTransitionOptions,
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
    if (patch.publishClaimToken !== undefined) updateRow.publish_claim_token = patch.publishClaimToken;
    if (patch.publishClaimExpiresAt !== undefined) updateRow.publish_claim_expires_at = patch.publishClaimExpiresAt;
    if (patch.publishedAt !== undefined) updateRow.published_at = patch.publishedAt;
    if (patch.postEffectsCompletedAt !== undefined) updateRow.post_effects_completed_at = patch.postEffectsCompletedAt;
    if ('lastError' in patch) updateRow.last_error = patch.lastError ?? null;
    if (transitionOptions?.expectedPublishClaimToken !== undefined) {
      updateRow.expected_publish_claim_token = transitionOptions.expectedPublishClaimToken;
    }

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
        p_outbox_effects: outboxEffects
          ? outboxEffects.map((e) => ({
              story_id: e.storyId,
              effect_type: e.effectType,
              effect_key: e.effectKey,
              payload: e.payload,
            }))
          : null,
      });

    if (error) {
      throw new AutopilotPersistenceError(`transitionRun failed: ${error.message}`);
    }
    if (!data) {
      throw new ConcurrentAutopilotTransitionError(runId, expectedVersion);
    }

    return rowToRun(data as DbRunRow);
  }

  async claimPublishRun(params: ClaimPublishRunParams): Promise<ClaimPublishRunResult> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_publish_run', {
        p_run_id: params.runId,
        p_expected_version: params.expectedVersion ?? null,
        p_claim_token: null,
        p_lease_seconds: params.leaseSeconds ?? 60,
        p_actor_id: params.actorId,
        p_approved_by: params.approvedBy,
        p_approved_decision: params.approvedDecision,
        p_approved_at: params.approvedAt,
        p_evidence_version: params.evidenceVersion,
        p_payload: params.payload ?? {},
        p_now: params.now ? params.now.toISOString() : null,
      });

    if (error || !data) {
      throw new AutopilotPersistenceError(`claimPublishRun failed: ${error?.message ?? 'empty response'}`);
    }

    const res = data as {
      claimed?: boolean;
      reason?: string;
      claim_token?: string;
      lease_expires_at?: string;
      run?: DbRunRow;
    };

    if (!res.claimed || !res.claim_token || !res.run) {
      return {
        claimed: false,
        reason: res.reason ?? 'claim_rejected',
        run: res.run ? rowToRun(res.run) : undefined,
      };
    }

    return {
      claimed: true,
      claimToken: res.claim_token,
      leaseExpiresAt: res.lease_expires_at ?? new Date(Date.now() + 60_000).toISOString(),
      run: rowToRun(res.run),
    };
  }

  async publishFencedStory(params: PublishFencedStoryParams): Promise<PublishFencedStoryResult> {
    // Canonical publication authority: `newsroom.fn_autopilot_publish_story_fenced`
    // is retired. Service-role callers must NEVER mutate public.stories.status directly.
    // Route strictly through `public.fn_execute_publication(uuid)` via a dedicated
    // publisher_worker executor; fail closed when credentials or operationId are absent.
    const { executeCanonicalPublication } = await import('@/lib/editorial/canonical-publication-broker');
    const execResult = await executeCanonicalPublication(
      {
        operationId: params.operationId ?? '',
        storyId: params.storyId,
        claimToken: params.claimToken,
        expectedStoryVersion: params.expectedStoryVersion,
        contentFingerprint: params.contentFingerprint,
      },
      params.publicationExecutor,
    );

    const effectivePublishedAt = execResult.publishedAt ?? params.publishedAt;
    const updatedRun = await this.transitionRun(
      params.runId,
      params.expectedRunVersion,
      {
        stage: 'published',
        publishedAt: effectivePublishedAt,
      },
      {
        runId: params.runId,
        eventType: 'autopilot.published',
        actorId: params.actorId,
        fromStage: 'publishing',
        toStage: 'published',
        payload: {
          ...(params.payload ?? {}),
          operationId: execResult.operationId,
          authorizationId: execResult.authorizationId,
          executorRole: execResult.executorRole,
        },
        createdAt: (params.now ?? new Date(effectivePublishedAt)).toISOString(),
      },
      params.outboxEffects,
    );

    return {
      published: true,
      publishedAt: effectivePublishedAt,
      storyVersion: params.expectedStoryVersion + 1,
      run: updatedRun,
    };
  }

  private mapOutboxRow(r: any): AutopilotOutboxEntry {
    return {
      id: r.id,
      runId: r.run_id,
      storyId: r.story_id,
      effectType: r.effect_type,
      effectKey: r.effect_key,
      payload: r.payload ?? {},
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      leaseExpiresAt: r.lease_expires_at ?? undefined,
      leaseToken: r.lease_token ?? undefined,
      claimGeneration: r.claim_generation !== undefined && r.claim_generation !== null ? Number(r.claim_generation) : undefined,
      lastError: r.last_error ?? undefined,
      completedAt: r.completed_at ?? undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  async getOutboxEffects(runId: string): Promise<AutopilotOutboxEntry[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('story_production_outbox')
      .select('*')
      .eq('run_id', runId)
      .order('created_at', { ascending: true });
    if (error) throw new AutopilotPersistenceError(`getOutboxEffects failed: ${error.message}`);
    return (data ?? []).map((r: any) => this.mapOutboxRow(r));
  }

  async claimOutboxEffects(
    runId: string,
    options?: { leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_outbox_effects', {
        p_run_id: runId,
        p_lease_seconds: options?.leaseSeconds ?? 60,
        p_now: (options?.now ?? new Date()).toISOString(),
      });
    if (error) throw new AutopilotPersistenceError(`claimOutboxEffects failed: ${error.message}`);
    return (Array.isArray(data) ? data : []).map((r: any) => this.mapOutboxRow(r));
  }

  async completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const suppliedToken = fencing?.leaseToken;
    if (typeof suppliedToken !== 'string' || suppliedToken.trim().length === 0) {
      return undefined;
    }
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_complete_outbox_effect', {
        p_effect_id: effectId,
        p_lease_token: suppliedToken,
        p_completed_at: (completedAt ?? new Date()).toISOString(),
        p_expected_attempts: fencing?.expectedAttempts ?? null,
        p_expected_generation: fencing?.expectedGeneration ?? null,
      });
    if (error) throw new AutopilotPersistenceError(`completeOutboxEffect failed: ${error.message}`);
    return data ? this.mapOutboxRow(data) : undefined;
  }

  async failOutboxEffect(
    effectId: string,
    errMsg: string,
    now?: Date,
    fencing?: OutboxFencingOptions,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const suppliedToken = fencing?.leaseToken;
    if (typeof suppliedToken !== 'string' || suppliedToken.trim().length === 0) {
      return undefined;
    }
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_fail_outbox_effect', {
        p_effect_id: effectId,
        p_lease_token: suppliedToken,
        p_error: errMsg,
        p_now: (now ?? new Date()).toISOString(),
        p_expected_attempts: fencing?.expectedAttempts ?? null,
        p_expected_generation: fencing?.expectedGeneration ?? null,
      });
    if (error) throw new AutopilotPersistenceError(`failOutboxEffect failed: ${error.message}`);
    return data ? this.mapOutboxRow(data) : undefined;
  }

  async claimPendingOutboxBatch(
    options?: { limit?: number; leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_pending_outbox_batch', {
        p_limit: options?.limit ?? 25,
        p_lease_seconds: options?.leaseSeconds ?? 60,
        p_now: (options?.now ?? new Date()).toISOString(),
      });
    if (error) throw new AutopilotPersistenceError(`claimPendingOutboxBatch failed: ${error.message}`);
    return (Array.isArray(data) ? data : []).map((r: any) => this.mapOutboxRow(r));
  }

  async listDeadLetterOutboxEffects(limit = 50): Promise<AutopilotOutboxEntry[]> {
    const { data, error } = await this.client
      .schema('newsroom')
      .from('story_production_outbox')
      .select('*')
      .eq('status', 'dead_letter')
      .order('updated_at', { ascending: false })
      .limit(limit);
    if (error) throw new AutopilotPersistenceError(`listDeadLetterOutboxEffects failed: ${error.message}`);
    return (data ?? []).map((r: any) => this.mapOutboxRow(r));
  }

  async requeueOutboxEffect(effectId: string, actorId: string, now?: Date): Promise<AutopilotOutboxEntry | undefined> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_requeue_outbox_effect', {
        p_effect_id: effectId,
        p_actor_id: actorId,
        p_now: (now ?? new Date()).toISOString(),
      });
    if (error) throw new AutopilotPersistenceError(`requeueOutboxEffect failed: ${error.message}`);
    return data ? this.mapOutboxRow(data) : undefined;
  }

  async recordConsumerReceipt(
    consumerName: string,
    effectKey: string,
    runId?: string,
    now?: Date,
  ): Promise<boolean> {
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_record_consumer_receipt', {
        p_consumer_name: consumerName,
        p_effect_key: effectKey,
        p_run_id: runId ?? null,
        p_now: (now ?? new Date()).toISOString(),
      });
    if (error) throw new AutopilotPersistenceError(`recordConsumerReceipt failed: ${error.message}`);
    return Boolean(data);
  }
}

export function createTopicAutopilotStore(options?: {
  provider?: 'supabase' | 'memory' | 'file';
  filePath?: string;
}): TopicAutopilotStore {
  const isProduction = process.env.NODE_ENV === 'production';
  const provider =
    options?.provider ??
    (process.env.AUTOPILOT_STATE_PROVIDER as 'supabase' | 'memory' | 'file' | undefined) ??
    (isProduction ? 'supabase' : 'memory');

  if (isProduction && provider !== 'supabase') {
    throw new AutopilotPersistenceError(
      `Production autopilot requires AUTOPILOT_STATE_PROVIDER='supabase'; '${provider}' backend is prohibited in production.`,
    );
  }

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
  gsrRepo?: GsrLedgerRepository;
  recordPhase6Evidence?: boolean;
  gsrActorUserId?: string;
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
  if (process.env.NODE_ENV === 'production' && !(input.store instanceof SupabaseTopicAutopilotStore)) {
    throw new AutopilotPersistenceError(
      'Production autopilot requires SupabaseTopicAutopilotStore; non-Supabase stores are prohibited in production.',
    );
  }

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

    const storyId =
      run.storyId ??
      (input.store instanceof SupabaseTopicAutopilotStore ? crypto.randomUUID() : `story-${run.id}`);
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

    const savedDraft = await input.storyRepo.saveStory(draftStory);

    run = await input.store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'draft_compiled',
        researchProjectId: projectId,
        researchRunId: researchRun.id,
        storyId,
        storySlug,
        sourcesCount: canonicalSources.length,
        claimsCount: canonicalClaims.length,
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
      savedDraft,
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

    // Execute and bind server-side Phase 6 knowledge-density evidence AFTER transitioning
    // to 'awaiting_human_approval' so `productionRunVersion` matches the stable pre-approval run version.
    const shouldProducePhase6 =
      input.recordPhase6Evidence !== false &&
      (Boolean(input.gsrRepo) ||
        input.store instanceof SupabaseTopicAutopilotStore ||
        process.env.DATA_PROVIDER === 'supabase');
    if (shouldProducePhase6) {
      const gsrRepo = input.gsrRepo ?? new SupabaseGsrLedgerRepository();
      if (gsrRepo instanceof InMemoryGsrLedgerRepository) {
        gsrRepo.upsertProductionRun({
          id: run.id,
          storyId: savedDraft.id,
          version: run.version,
          stage: run.stage,
          sourcesCount: run.sourcesCount,
          claimsCount: run.claimsCount,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        });
        gsrRepo.setStoryVersion(savedDraft.id, savedDraft.version ?? 1);
        gsrRepo.setStoryContentRevision(savedDraft.id, savedDraft.contentRevision ?? 1);
      }
      if (!gsrRepo.recordServerPhase6MachineEvidence) {
        throw new AutopilotPersistenceError(
          'Phase 6 machine evidence repository does not support server-side recording.',
        );
      }
      await gsrRepo.recordServerPhase6MachineEvidence({
        story: savedDraft,
        jobRunId: run.id,
        recordedByUserId: input.gsrActorUserId ?? input.requestedBy,
      });
    }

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
  leaseSeconds?: number;
  dispatchEffect?: (
    effect: AutopilotOutboxEntry,
    story: Story,
    principal: Principal,
    gateResult?: PublicationGateResult,
  ) => void | Promise<void>;
  /** @deprecated Prefer dispatchEffect with durable outbox; retained only for legacy test compatibility. */
  executeEffects?: (
    story: Story,
    principal: Principal,
    gateResult?: PublicationGateResult,
    effectKey?: string,
  ) => void | Promise<void>;
}

export function buildPublicationOutboxEffects(
  runId: string,
  story: Story,
  principal: Principal,
  gateResult?: PublicationGateResult,
): AutopilotOutboxEffectInput[] {
  return [
    {
      storyId: story.id,
      effectType: 'event_bus_story_published',
      effectKey: `autopilot:${runId}:event_bus_story_published:${story.id}`,
      payload: {
        storyId: story.id,
        slug: story.slug,
        title: story.title,
        publishedAt: story.publishedAt,
        author: story.author,
        publisherId: principal.userId,
        gatePassed: gateResult?.passed ?? true,
      },
    },
    {
      storyId: story.id,
      effectType: 'isr_revalidate_paths',
      effectKey: `autopilot:${runId}:isr_revalidate_paths:${story.id}`,
      payload: {
        paths: ['/', '/stories', ...(story.slug ? [`/story/${story.slug}`] : [])],
      },
    },
  ];
}

async function defaultDispatchOutboxEffect(
  effect: AutopilotOutboxEntry,
  story: Story,
  principal: Principal,
  gateResult?: PublicationGateResult,
): Promise<void> {
  if (effect.effectType === 'event_bus_story_published') {
    eventBus.publish({
      type: 'story:published',
      idempotencyKey: effect.effectKey,
      payload: {
        storyId: story.id,
        slug: story.slug,
        title: story.title,
        publishedAt: story.publishedAt,
        author: story.author,
        publisherId: principal.userId,
        gatePassed: gateResult?.passed ?? true,
        effectKey: effect.effectKey,
      },
    });
    return;
  }

  if (effect.effectType === 'isr_revalidate_paths') {
    const { invalidatePublicStoryCaches } = await import('@/lib/cache/revalidation');
    await invalidatePublicStoryCaches({
      slug: story.slug,
      relatedTopicIds: story.relatedTopicIds,
      category: story.category,
    });
  }
}

export async function dispatchDurableOutboxEffects(
  run: StoryProductionRun,
  story: Story,
  principal: Principal,
  store: TopicAutopilotStore,
  gateResult: PublicationGateResult | undefined,
  options: AutopilotApproveOptions = {},
): Promise<StoryProductionRun> {
  const claimed = await store.claimOutboxEffects(run.id, {
    leaseSeconds: options.leaseSeconds ?? 60,
    now: options.now,
  });

  for (const effect of claimed) {
    const fencing: OutboxFencingOptions = {
      leaseToken: effect.leaseToken,
      expectedAttempts: effect.attempts,
      expectedGeneration: effect.claimGeneration,
    };
    try {
      if (options.dispatchEffect) {
        await options.dispatchEffect(effect, story, principal, gateResult);
      } else if (options.executeEffects) {
        await options.executeEffects(story, principal, gateResult, effect.effectKey);
      } else {
        await defaultDispatchOutboxEffect(effect, story, principal, gateResult);
      }
      const completed = await store.completeOutboxEffect(effect.id, options.now, fencing);
      if (!completed) {
        throw new AutopilotPersistenceError(
          `Outbox effect '${effect.effectType}' completion rejected due to stale or expired lease.`,
        );
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await store.failOutboxEffect(effect.id, reason, options.now, fencing);
      throw new AutopilotPersistenceError(`Outbox effect '${effect.effectType}' failed: ${reason}`);
    }
  }

  const refreshed = await store.getById(run.id);
  return refreshed ?? run;
}

export interface OutboxRecoverySummary {
  claimed: number;
  completed: number;
  failed: number;
  deadLettered: number;
  staleRejected: number;
}

/**
 * Recoverable background/cron outbox sweeper.
 * Claims pending, retryable-failed, and lease-expired outbox entries across all runs
 * independently of user approval requests.
 */
export async function recoverPendingAutopilotOutbox(
  storyRepo: StoryService,
  store: TopicAutopilotStore,
  options: {
    limit?: number;
    leaseSeconds?: number;
    now?: Date;
    dispatchEffect?: AutopilotApproveOptions['dispatchEffect'];
  } = {},
): Promise<OutboxRecoverySummary> {
  if (!store.claimPendingOutboxBatch) {
    throw new AutopilotPersistenceError('Store does not implement claimPendingOutboxBatch.');
  }

  const claimed = await store.claimPendingOutboxBatch({
    limit: options.limit ?? 25,
    leaseSeconds: options.leaseSeconds ?? 60,
    now: options.now,
  });

  let completed = 0;
  let failed = 0;
  let deadLettered = 0;
  let staleRejected = 0;

  for (const effect of claimed) {
    const fencing: OutboxFencingOptions = {
      leaseToken: effect.leaseToken,
      expectedAttempts: effect.attempts,
      expectedGeneration: effect.claimGeneration,
    };
    try {
      const story = await storyRepo.getStory(effect.storyId);
      if (!story) {
        const res = await store.failOutboxEffect(
          effect.id,
          `Story '${effect.storyId}' not found for outbox recovery.`,
          options.now,
          fencing,
        );
        if (!res) staleRejected++;
        else if (res.status === 'dead_letter') deadLettered++;
        else failed++;
        continue;
      }

      const systemPrincipal: Principal = {
        userId: String(effect.payload?.publisherId ?? 'system:outbox-worker'),
        email: 'outbox-worker@thebreakdown.in',
        name: 'Autopilot Outbox Worker',
        role: 'editor',
        isSuperAdmin: false,
        status: 'active',
        organizationId: null,
      };

      if (options.dispatchEffect) {
        await options.dispatchEffect(effect, story, systemPrincipal, undefined);
      } else {
        await defaultDispatchOutboxEffect(effect, story, systemPrincipal, undefined);
      }
      const completedRes = await store.completeOutboxEffect(effect.id, options.now, fencing);
      if (completedRes) {
        completed++;
      } else {
        staleRejected++;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const res = await store.failOutboxEffect(effect.id, reason, options.now, fencing);
      if (!res) staleRejected++;
      else if (res.status === 'dead_letter') deadLettered++;
      else failed++;
    }
  }

  return {
    claimed: claimed.length,
    completed,
    failed,
    deadLettered,
    staleRejected,
  };
}

/**
 * Consolidated human editorial approval & canonical publication action.
 * Enforces replay protection, OCC version locking, crash-safe 'publishing' -> 'published'
 * ordering, and durable at-least-once post-publication outbox delivery.
 */
export async function approveAndPublishAutopilotRun(
  runId: string,
  principal: Principal | null | undefined,
  storyRepo: StoryService,
  store: TopicAutopilotStore,
  options: AutopilotApproveOptions = {},
): Promise<{ run: StoryProductionRun; decision: CanonicalPublicationDecision }> {
  if (
    process.env.NODE_ENV === 'production' &&
    (!(store instanceof SupabaseTopicAutopilotStore) || typeof store.publishFencedStory !== 'function')
  ) {
    throw new AutopilotPersistenceError(
      'Production autopilot publication requires SupabaseTopicAutopilotStore with atomic publishFencedStory(); memory/file fallback is prohibited in production.',
    );
  }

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

  // Crash-recovery (Outbox A, B, C, D): run already transitioned to 'published' after saveStory,
  // but outbox effects are still pending/claimed(expired)/failed.
  if (run.stage === 'published' && !run.postEffectsCompletedAt) {
    if (!story) {
      throw new Error(`Story '${run.storyId}' not found in repository.`);
    }
    const completedRun = await dispatchDurableOutboxEffects(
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

  // Crash-recovery (Boundary E): canonical story already saved with status='published'
  // before run transitioned to 'published' & outbox inserted. Reconcile + insert outbox atomically.
  if (story && story.status === 'published') {
    const outboxEffects = buildPublicationOutboxEffects(run.id, story, principal!, undefined);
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
      outboxEffects,
    );
    const completedRun = await dispatchDurableOutboxEffects(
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

  // Reject concurrent workers while an active unexpired 'publishing' lease is held.
  if (
    run.stage === 'publishing' &&
    run.publishClaimToken &&
    run.publishClaimExpiresAt &&
    Date.parse(run.publishClaimExpiresAt) > now.getTime()
  ) {
    throw new ConcurrentAutopilotTransitionError(run.id, run.version);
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

  // Step 1: Acquire database/store-enforced lease claim ('publishing') BEFORE story mutation
  const evidenceVersion = story.version ?? 1;
  const leaseSeconds = Math.max(1, options.leaseSeconds ?? 60);
  let claimedRun: StoryProductionRun;
  let claimToken: string;
  if (store.claimPublishRun) {
    const claimResult = await store.claimPublishRun({
      runId: run.id,
      expectedVersion: run.version,
      leaseSeconds,
      actorId: principal!.userId,
      approvedBy: principal!.userId,
      approvedDecision: 'approved',
      approvedAt: nowIso,
      evidenceVersion,
      payload: {
        approvedBy: principal!.userId,
        evidenceVersion,
      },
      now,
    });
    if (!claimResult.claimed) {
      throw new ConcurrentAutopilotTransitionError(run.id, run.version);
    }
    claimedRun = claimResult.run;
    claimToken = claimResult.claimToken;
  } else {
    claimToken = crypto.randomUUID();
    const leaseExpiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    const claimingEvent = run.stage === 'publishing' ? 'autopilot.publishing_resumed' : 'autopilot.publishing_claimed';
    claimedRun = await store.transitionRun(
      run.id,
      run.version,
      {
        stage: 'publishing',
        publishClaimToken: claimToken,
        publishClaimExpiresAt: leaseExpiresAt,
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
          claimTokenIssued: true,
          leaseExpiresAt,
        },
        createdAt: nowIso,
      },
    );
  }

  const outboxEffects = buildPublicationOutboxEffects(
    claimedRun.id,
    decision.updatedStory,
    principal!,
    decision.gateResult,
  );

  let publishedRun: StoryProductionRun;
  let effectivePublishedStory: Story = decision.updatedStory;

  if (store.publishFencedStory) {
    // Consume ephemeral local token and rely strictly on the single-transaction PostgreSQL
    // claim-token + story-version + content-fingerprint fence.
    consumePublicationToken(decision.publicationToken, decision.updatedStory.id);
    const contentFingerprint =
      decision.updatedStory.contentFingerprint ?? computeStoryContentFingerprint(story);
    const fencedResult = await store.publishFencedStory({
      runId: claimedRun.id,
      expectedRunVersion: claimedRun.version,
      claimToken,
      storyId: decision.updatedStory.id,
      expectedStoryVersion: evidenceVersion,
      contentFingerprint,
      publishedAt: decision.updatedStory.publishedAt || nowIso,
      updatedBy: principal!.userId,
      goldStandardAudit: decision.updatedStory.goldStandardAudit ?? null,
      actorId: principal!.userId,
      payload: {
        approvedBy: principal!.userId,
        evidenceVersion,
        publishedAt: decision.updatedStory.publishedAt || nowIso,
      },
      outboxEffects,
      now,
    });

    if (!fencedResult.published) {
      if (
        fencedResult.reason === 'claim_ownership_lost' ||
        fencedResult.reason === 'claim_expired' ||
        fencedResult.reason === 'run_version_mismatch' ||
        fencedResult.reason === 'story_version_mismatch' ||
        fencedResult.reason === 'content_fingerprint_mismatch' ||
        fencedResult.reason === 'audit_fingerprint_mismatch' ||
        fencedResult.reason === 'audit_story_fingerprint_mismatch'
      ) {
        throw new ConcurrentAutopilotTransitionError(claimedRun.id, claimedRun.version);
      }
      throw new AutopilotPersistenceError(`Atomic autopilot publication rejected (${fencedResult.reason}).`);
    }

    publishedRun = fencedResult.run;
    effectivePublishedStory = {
      ...decision.updatedStory,
      publishedAt: fencedResult.publishedAt,
      version: fencedResult.storyVersion,
    };
  } else {
    if (process.env.NODE_ENV === 'production') {
      throw new AutopilotPersistenceError(
        'Production autopilot publication prohibits non-atomic fallback; SupabaseTopicAutopilotStore.publishFencedStory() is required.',
      );
    }

    // Fail-closed revalidation for non-SQL local/test fallback stores before publishing & finalizing.
    const latestBeforeSave = await store.getById(claimedRun.id);
    if (
      !latestBeforeSave ||
      latestBeforeSave.stage !== 'publishing' ||
      latestBeforeSave.version !== claimedRun.version ||
      latestBeforeSave.publishClaimToken !== claimToken ||
      (latestBeforeSave.publishClaimExpiresAt && Date.parse(latestBeforeSave.publishClaimExpiresAt) <= now.getTime())
    ) {
      throw new ConcurrentAutopilotTransitionError(claimedRun.id, claimedRun.version);
    }

    // Step 2: Durably persist canonical published story with expected story version fence
    let savedPublishedStory: Story;
    try {
      savedPublishedStory = await storyRepo.saveStory(decision.updatedStory, {
        publicationToken: decision.publicationToken,
        expectedVersion: story.version,
        expectedContentFingerprint: decision.updatedStory.contentFingerprint,
      });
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
        undefined,
        { expectedPublishClaimToken: claimToken },
      );
      throw new AutopilotPersistenceError(`Publication save failed: ${reason}`);
    }

    effectivePublishedStory = savedPublishedStory ?? decision.updatedStory;

    // Step 3: Atomically transition run to 'published' (fenced by claim token) AND insert durable outbox entries
    publishedRun = await store.transitionRun(
      claimedRun.id,
      claimedRun.version,
      {
        stage: 'published',
        publishedAt: effectivePublishedStory.publishedAt,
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
          publishedAt: effectivePublishedStory.publishedAt,
        },
        createdAt: new Date().toISOString(),
      },
      outboxEffects,
      { expectedPublishClaimToken: claimToken },
    );
  }

  // Step 4: Dispatch durable outbox effects (at-least-once with lease recovery)
  const completedRun = await dispatchDurableOutboxEffects(
    publishedRun,
    effectivePublishedStory,
    principal!,
    store,
    decision.gateResult,
    options,
  );

  return { run: completedRun, decision };
}

/**
 * Cancels an un-published StoryProductionRun with OCC locking and immutable audit logging.
 * Refuses to cancel runs that are already 'published' or actively mid-save ('publishing').
 */
export async function cancelAutopilotRun(
  runId: string,
  principal: Principal | null | undefined,
  store: TopicAutopilotStore,
  reason = 'Cancelled by editorial operator',
  now: Date = new Date(),
): Promise<{ cancelled: boolean; httpStatus: 200 | 401 | 403 | 404 | 409; run?: StoryProductionRun; error?: string }> {
  if (!principal) {
    return { cancelled: false, httpStatus: 401, error: 'Authentication required.' };
  }
  if (principal.status === 'suspended') {
    return { cancelled: false, httpStatus: 403, error: 'Account suspended.' };
  }

  const run = await store.getById(runId);
  if (!run) {
    return { cancelled: false, httpStatus: 404, error: `Autopilot run '${runId}' not found.` };
  }

  if (run.stage === 'published' || run.stage === 'publishing') {
    return {
      cancelled: false,
      httpStatus: 409,
      run,
      error: `Cannot cancel autopilot run '${runId}' in stage '${run.stage}'.`,
    };
  }

  const updated = await store.transitionRun(
    run.id,
    run.version,
    {
      stage: 'blocked',
      approvedBy: principal.userId,
      approvedDecision: 'rejected',
      approvedAt: now.toISOString(),
      lastError: reason,
    },
    {
      runId: run.id,
      eventType: 'autopilot.cancelled',
      actorId: principal.userId,
      fromStage: run.stage,
      toStage: 'blocked',
      payload: { reason },
      createdAt: now.toISOString(),
    },
  );

  return { cancelled: true, httpStatus: 200, run: updated };
}
