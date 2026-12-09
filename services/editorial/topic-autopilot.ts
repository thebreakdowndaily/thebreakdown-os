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
import { can } from '@/features/auth/policy';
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

export const MIN_OUTBOX_LEASE_SECONDS = 1;
export const DEFAULT_OUTBOX_LEASE_SECONDS = 60;
export const MAX_OUTBOX_LEASE_SECONDS = 3600;

export function normalizeOutboxLeaseSeconds(leaseSeconds?: number | null): number {
  if (leaseSeconds === undefined || leaseSeconds === null) {
    return DEFAULT_OUTBOX_LEASE_SECONDS;
  }
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < MIN_OUTBOX_LEASE_SECONDS || leaseSeconds > MAX_OUTBOX_LEASE_SECONDS) {
    throw new AutopilotPersistenceError(
      `Invalid outbox lease duration: ${leaseSeconds} (must be an integer between ${MIN_OUTBOX_LEASE_SECONDS} and ${MAX_OUTBOX_LEASE_SECONDS} seconds).`,
    );
  }
  return leaseSeconds;
}

export interface OutboxLeaseFencing {
  leaseToken?: string;
  expectedAttempts?: number;
  expectedGeneration?: number;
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
    outboxEffects?: AutopilotOutboxEffectInput[],
  ): Promise<StoryProductionRun>;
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
    fencing?: OutboxLeaseFencing,
  ): Promise<AutopilotOutboxEntry | undefined>;
  failOutboxEffect(
    effectId: string,
    error: string,
    now?: Date,
    fencing?: OutboxLeaseFencing,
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

  async getOutboxEffects(runId: string): Promise<AutopilotOutboxEntry[]> {
    return (this.outbox.get(runId) ?? []).map((e) => ({ ...e }));
  }

  async claimOutboxEffects(
    runId: string,
    options?: { leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const leaseSec = normalizeOutboxLeaseSeconds(options?.leaseSeconds);
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + leaseSec * 1000).toISOString();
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

  private matchesFencing(entry: AutopilotOutboxEntry, nowMs: number, fencing?: OutboxLeaseFencing): boolean {
    if (entry.status !== 'claimed') return false;
    if (!entry.leaseExpiresAt || Date.parse(entry.leaseExpiresAt) <= nowMs) return false;
    if (entry.leaseToken && fencing?.leaseToken !== entry.leaseToken) return false;
    if (fencing?.expectedAttempts !== undefined && entry.attempts !== fencing.expectedAttempts) return false;
    if (fencing?.expectedGeneration !== undefined && entry.claimGeneration !== fencing.expectedGeneration) return false;
    return true;
  }

  async completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxLeaseFencing,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const now = completedAt ?? new Date();
    const ts = now.toISOString();
    for (const [runId, box] of this.outbox.entries()) {
      const entry = box.find((e) => e.id === effectId);
      if (!entry) continue;
      if (!this.matchesFencing(entry, now.getTime(), fencing)) return undefined;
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
    fencing?: OutboxLeaseFencing,
  ): Promise<AutopilotOutboxEntry | undefined> {
    const nowDate = now ?? new Date();
    const ts = nowDate.toISOString();
    for (const [runId, box] of this.outbox.entries()) {
      const entry = box.find((e) => e.id === effectId);
      if (!entry) continue;
      if (!this.matchesFencing(entry, nowDate.getTime(), fencing)) return undefined;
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
    const leaseSec = normalizeOutboxLeaseSeconds(options?.leaseSeconds);
    const now = options?.now ?? new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const leaseIso = new Date(nowMs + leaseSec * 1000).toISOString();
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
        entry.leaseExpiresAt = leaseIso;
        entry.updatedAt = nowIso;
        claimed.push({ ...entry });
      }
    }
    this.writeState(state);
    return claimed;
  }

  async completeOutboxEffect(effectId: string, completedAt?: Date): Promise<AutopilotOutboxEntry | undefined> {
    const state = this.readState();
    const entry = state.outbox.find((e) => e.id === effectId);
    if (!entry) return undefined;
    const ts = (completedAt ?? new Date()).toISOString();
    entry.status = 'completed';
    entry.completedAt = ts;
    entry.leaseExpiresAt = undefined;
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

  async failOutboxEffect(effectId: string, error: string, now?: Date): Promise<AutopilotOutboxEntry | undefined> {
    const state = this.readState();
    const entry = state.outbox.find((e) => e.id === effectId);
    if (!entry) return undefined;
    const ts = (now ?? new Date()).toISOString();
    entry.status = entry.attempts >= entry.maxAttempts ? 'dead_letter' : 'failed';
    entry.lastError = error;
    entry.leaseExpiresAt = undefined;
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
    outboxEffects?: AutopilotOutboxEffectInput[],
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
      claimGeneration: r.claim_generation ?? 0,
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
    const leaseSec = normalizeOutboxLeaseSeconds(options?.leaseSeconds);
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_outbox_effects', {
        p_run_id: runId,
        p_lease_seconds: leaseSec,
        p_now: (options?.now ?? new Date()).toISOString(),
      });
    if (error) throw new AutopilotPersistenceError(`claimOutboxEffects failed: ${error.message}`);
    return (Array.isArray(data) ? data : []).map((r: any) => this.mapOutboxRow(r));
  }

  async completeOutboxEffect(
    effectId: string,
    completedAt?: Date,
    fencing?: OutboxLeaseFencing,
  ): Promise<AutopilotOutboxEntry | undefined> {
    if (!fencing?.leaseToken) {
      throw new AutopilotPersistenceError('completeOutboxEffect requires a valid leaseToken.');
    }
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_complete_outbox_effect', {
        p_effect_id: effectId,
        p_lease_token: fencing.leaseToken,
        p_completed_at: (completedAt ?? new Date()).toISOString(),
        p_expected_attempts: fencing.expectedAttempts ?? null,
        p_expected_generation: fencing.expectedGeneration ?? null,
      });
    if (error) throw new AutopilotPersistenceError(`completeOutboxEffect failed: ${error.message}`);
    return data ? this.mapOutboxRow(data) : undefined;
  }

  async failOutboxEffect(
    effectId: string,
    errMsg: string,
    now?: Date,
    fencing?: OutboxLeaseFencing,
  ): Promise<AutopilotOutboxEntry | undefined> {
    if (!fencing?.leaseToken) {
      throw new AutopilotPersistenceError('failOutboxEffect requires a valid leaseToken.');
    }
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_fail_outbox_effect', {
        p_effect_id: effectId,
        p_lease_token: fencing.leaseToken,
        p_error: errMsg,
        p_now: (now ?? new Date()).toISOString(),
        p_expected_attempts: fencing.expectedAttempts ?? null,
        p_expected_generation: fencing.expectedGeneration ?? null,
      });
    if (error) throw new AutopilotPersistenceError(`failOutboxEffect failed: ${error.message}`);
    return data ? this.mapOutboxRow(data) : undefined;
  }

  async claimPendingOutboxBatch(
    options?: { limit?: number; leaseSeconds?: number; now?: Date },
  ): Promise<AutopilotOutboxEntry[]> {
    const leaseSec = normalizeOutboxLeaseSeconds(options?.leaseSeconds);
    const { data, error } = await this.client
      .schema('newsroom')
      .rpc('fn_autopilot_claim_pending_outbox_batch', {
        p_limit: options?.limit ?? 25,
        p_lease_seconds: leaseSec,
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
  const isProdRuntime =
    process.env.NODE_ENV === 'production' &&
    process.env.NEXT_PHASE !== 'phase-production-build';

  const provider = (
    options?.provider ??
    process.env.AUTOPILOT_STATE_PROVIDER ??
    (process.env.NODE_ENV === 'production' ? 'supabase' : 'memory')
  )
    .trim()
    .toLowerCase();

  if (isProdRuntime && provider !== 'supabase') {
    throw new Error(
      `[FATAL_CONFIG] AUTOPILOT_STATE_PROVIDER='${provider}' is forbidden in production runtime. Configure AUTOPILOT_STATE_PROVIDER=supabase.`,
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

/**
 * Derives a deterministic, RFC 4122 v4-formatted UUID from an autopilot run ID
 * so story IDs satisfy `public.stories.id` (`uuid`) and remain stable across
 * crashes/retries between `saveStory()` and `draft_compiled` persistence.
 */
export function deriveDeterministicStoryUuid(runId: string): string {
  const bytes = crypto.createHash('sha256').update(`tbos-autopilot-story:${runId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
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

  // Stage-aware resume for draft_compiled: do not rerun research or recompile/resave the draft.
  if (!claimed.created && run.stage === 'draft_compiled') {
    try {
      if (!run.storyId) {
        throw new Error(`Cannot resume draft_compiled run ${run.id} without a persisted storyId.`);
      }
      const existingDraft =
        typeof input.storyRepo.getStoryPrivileged === 'function'
          ? await input.storyRepo.getStoryPrivileged(run.storyId)
          : await input.storyRepo.getStory(run.storyId);
      if (!existingDraft) {
        throw new Error(`Persisted draft story ${run.storyId} not found for draft_compiled resume.`);
      }
      const gateResult: PublicationGateResult = validateStoryForPublication(
        { storyId: run.storyId, triggeredBy: 'manual' },
        existingDraft,
        now,
      );
      return await input.store.transitionRun(
        run.id,
        run.version,
        {
          stage: 'awaiting_human_approval',
          attempts: run.attempts + 1,
          lastError: undefined,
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
          payload: { gatePreviewPassed: gateResult.passed, resumedFromDraftCompiled: true },
          createdAt: new Date().toISOString(),
        },
      );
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

  const core = input.researchCore ?? ResearchIntelligenceCore.getInstance();
  try {
    await core.ensureLoaded({ refresh: true });

    let projectId = run.researchProjectId;
    if (projectId) {
      if (!core.getProject(projectId)) {
        throw new Error(
          `Referenced research project ${projectId} not found after loading research state.`,
        );
      }
    } else {
      const deterministicProjectId = `rp_ap_${run.id}`;
      const existingOrphaned = core.getProject(deterministicProjectId);
      if (existingOrphaned) {
        projectId = existingOrphaned.id;
      } else {
        const project = core.createProject({
          id: deterministicProjectId,
          title: topic,
          description: `Autopilot research dossier for topic: ${topic}`,
          createdBy: input.requestedBy,
        });
        projectId = project.id;
        await core.flush();
      }
    }

    // Persist researchProjectId on the run before starting the research pipeline.
    if (!claimed.created) {
      run = await input.store.transitionRun(
        run.id,
        run.version,
        { stage: 'research', attempts: run.attempts + 1, lastError: undefined, researchProjectId: projectId },
        {
          runId: run.id,
          eventType: 'autopilot.resume',
          actorId: input.requestedBy,
          fromStage: run.stage,
          toStage: 'research',
          payload: { attempt: run.attempts + 1, researchProjectId: projectId },
          createdAt: new Date().toISOString(),
        },
      );
    } else {
      run = await input.store.transitionRun(
        run.id,
        run.version,
        { stage: 'research', researchProjectId: projectId },
        {
          runId: run.id,
          eventType: 'autopilot.research_started',
          actorId: input.requestedBy,
          fromStage: 'intake',
          toStage: 'research',
          payload: { researchProjectId: projectId },
          createdAt: new Date().toISOString(),
        },
      );
    }

    const existingRuns = core.getRuns(projectId);
    const existingSources = core.getSources(projectId);
    const existingClaims = core.getClaims(projectId);
    const completedPriorRun =
      existingSources.length > 0 && existingClaims.length > 0
        ? existingRuns.find((r) => r.status === 'COMPLETED')
        : undefined;

    const researchRun =
      completedPriorRun ??
      (await runResearchPipeline(core, projectId, {
        triggeredBy: input.requestedBy,
        trigger: 'MANUAL',
        adapters: input.adapters,
        maxQueries: 6,
        maxSources: 12,
        maxDocuments: 12,
      }));

    const sources = core.getSources(projectId);
    const claims = core.getClaims(projectId);
    const contradictions = core.getContradictions(projectId);
    const gaps = core.getGaps(projectId);
    const brief = core.generateStoryBrief(projectId, input.requestedBy);
    await core.flush();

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
    const rankedClaims = [...claims]
      .sort((a, b) => {
        const rankDiff =
          (CLAIM_VERIFICATION_RANK[b.verificationState] ?? 1) - (CLAIM_VERIFICATION_RANK[a.verificationState] ?? 1);
        if (rankDiff !== 0) return rankDiff;
        return (b.extractionConfidence ?? 0) - (a.extractionConfidence ?? 0);
      })
      .slice(0, 12);

    const referencedSourceIds = new Set(rankedClaims.map((c) => c.sourceId));
    const orderedSources = [
      ...sources.filter((s) => referencedSourceIds.has(s.id)),
      ...sources
        .filter((s) => !referencedSourceIds.has(s.id))
        .sort((a, b) => (b.authorityScore ?? 0) - (a.authorityScore ?? 0)),
    ];
    const selectedSources = orderedSources.slice(0, Math.max(12, referencedSourceIds.size));

    const canonicalSources: Source[] = selectedSources.map((s) => ({
      id: s.id,
      title: s.title,
      url: s.url,
      accessedAt: s.discoveredAt || nowIso,
      tier: s.authorityScore >= 0.8 ? 1 : s.authorityScore >= 0.6 ? 2 : 3,
      publisher: s.publisher || s.adapter,
      sourceType: mapResearchSourceType(s),
      publishedAt: s.publishedAt,
    }));

    const canonicalClaims: Claim[] = rankedClaims.map((c) => {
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
        type: 'key-numbers',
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

    const storyId = run.storyId ?? deriveDeterministicStoryUuid(run.id);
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

    if (typeof input.storyRepo.saveStoryPrivileged === 'function') {
      await input.storyRepo.saveStoryPrivileged(draftStory);
    } else {
      await input.storyRepo.saveStory(draftStory);
    }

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

function mapResearchSourceType(s: { sourceType?: string; sourceClass?: string }): Source['sourceType'] {
  const st = (s.sourceType || '').toUpperCase();
  const sc = (s.sourceClass || '').toUpperCase();
  if (['GOVERNMENT', 'REGULATORS', 'COURTS'].includes(st) || ['OFFICIAL', 'REGULATORY', 'LEGAL'].includes(sc)) {
    return 'official';
  }
  if (st === 'ACADEMIC' || sc === 'ACADEMIC') return 'academic';
  if (st === 'ARCHIVE' || sc === 'ARCHIVE') return 'document';
  if (st === 'NEWS' || ['HIGH_QUALITY_SECONDARY', 'GENERAL_MEDIA', 'SOCIAL'].includes(sc)) {
    return 'news';
  }
  return 'other';
}

const CLAIM_VERIFICATION_RANK: Record<string, number> = {
  PRIMARY_SOURCE_CONFIRMED: 4,
  CORROBORATED: 3,
  PARTIALLY_CORROBORATED: 2,
};

export interface AutopilotApproveOptions extends PublicationOptions {
  leaseSeconds?: number;
  revalidatePath?: (path: string) => void | Promise<void>;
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
  options?: {
    store?: TopicAutopilotStore;
    now?: Date;
    revalidatePath?: (path: string) => void | Promise<void>;
  },
): Promise<void> {
  if (effect.effectType === 'event_bus_story_published') {
    await eventBus.publishAsync({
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
    await options?.store?.recordConsumerReceipt?.(
      'autopilot:event_bus_story_published',
      effect.effectKey,
      effect.runId,
      options?.now,
    );
    return;
  }

  if (effect.effectType === 'isr_revalidate_paths') {
    const revalidate = options?.revalidatePath ?? (await import('next/cache')).revalidatePath;
    const paths = Array.isArray(effect.payload?.paths)
      ? (effect.payload.paths as string[])
      : ['/', '/stories', ...(story.slug ? [`/story/${story.slug}`] : [])];
    for (const p of paths) {
      try {
        await revalidate(p);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`ISR revalidation failed for path '${p}': ${msg}`);
      }
    }
    await options?.store?.recordConsumerReceipt?.(
      'autopilot:isr_revalidate_paths',
      effect.effectKey,
      effect.runId,
      options?.now,
    );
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
    leaseSeconds: normalizeOutboxLeaseSeconds(options.leaseSeconds),
    now: options.now,
  });

  const failures: string[] = [];
  for (const effect of claimed) {
    const fencing: OutboxLeaseFencing = {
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
        await defaultDispatchOutboxEffect(effect, story, principal, gateResult, {
          store,
          now: options.now,
          revalidatePath: options.revalidatePath,
        });
      }
      await store.completeOutboxEffect(effect.id, options.now, fencing);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await store.failOutboxEffect(effect.id, reason, options.now, fencing);
      failures.push(`Outbox effect '${effect.effectType}' failed: ${reason}`);
    }
  }

  if (failures.length > 0) {
    throw new AutopilotPersistenceError(failures.join('; '));
  }

  const refreshed = await store.getById(run.id);
  return refreshed ?? run;
}

export interface OutboxRecoverySummary {
  claimed: number;
  completed: number;
  failed: number;
  deadLettered: number;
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
    revalidatePath?: (path: string) => void | Promise<void>;
    dispatchEffect?: AutopilotApproveOptions['dispatchEffect'];
  } = {},
): Promise<OutboxRecoverySummary> {
  if (!store.claimPendingOutboxBatch) {
    throw new AutopilotPersistenceError('Store does not implement claimPendingOutboxBatch.');
  }

  const claimed = await store.claimPendingOutboxBatch({
    limit: options.limit ?? 25,
    leaseSeconds: normalizeOutboxLeaseSeconds(options.leaseSeconds),
    now: options.now,
  });

  let completed = 0;
  let failed = 0;
  let deadLettered = 0;

  for (const effect of claimed) {
    const fencing: OutboxLeaseFencing = {
      leaseToken: effect.leaseToken,
      expectedAttempts: effect.attempts,
      expectedGeneration: effect.claimGeneration,
    };
    try {
      const story =
        typeof storyRepo.getStoryPrivileged === 'function'
          ? await storyRepo.getStoryPrivileged(effect.storyId)
          : await storyRepo.getStory(effect.storyId);
      if (!story) {
        const res = await store.failOutboxEffect(
          effect.id,
          `Story '${effect.storyId}' not found for outbox recovery.`,
          options.now,
          fencing,
        );
        if (res?.status === 'dead_letter') deadLettered++;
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
        await defaultDispatchOutboxEffect(effect, story, systemPrincipal, undefined, {
          store,
          now: options.now,
          revalidatePath: options.revalidatePath,
        });
      }
      await store.completeOutboxEffect(effect.id, options.now, fencing);
      completed++;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const res = await store.failOutboxEffect(effect.id, reason, options.now, fencing);
      if (res?.status === 'dead_letter') deadLettered++;
      else failed++;
    }
  }

  return {
    claimed: claimed.length,
    completed,
    failed,
    deadLettered,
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
): Promise<{ run?: StoryProductionRun; decision: CanonicalPublicationDecision }> {
  // L-01 / F-05: Enforce authentication, suspension check, and 'story.publish' RBAC
  // BEFORE run lookup so unauthorized callers cannot probe run existence.
  if (!principal) {
    return {
      run: undefined,
      decision: {
        allowed: false,
        httpStatus: 401,
        error: 'Authentication required to publish stories.',
      },
    };
  }
  if (principal.status === 'suspended' || !can(principal, 'story.publish')) {
    return {
      run: undefined,
      decision: {
        allowed: false,
        httpStatus: 403,
        error:
          principal.status === 'suspended'
            ? 'Forbidden: Suspended principals cannot approve or publish stories.'
            : `Forbidden: Principal with role '${principal.role}' cannot publish stories. Editor role or higher required.`,
      },
    };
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
  const story = run.storyId
    ? typeof storyRepo.getStoryPrivileged === 'function'
      ? await storyRepo.getStoryPrivileged(run.storyId)
      : await storyRepo.getStory(run.storyId)
    : undefined;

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
  if (story && story.status === 'published' && (run.stage === 'publishing' || run.stage === 'awaiting_human_approval')) {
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

  // F-09: Prevent concurrent 'publishing' re-entry while another worker holds an active publishing lease
  const PUBLISHING_LEASE_MS = 60_000;
  if (run.stage === 'publishing') {
    const updatedMs = Date.parse(run.updatedAt);
    if (Number.isFinite(updatedMs) && now.getTime() - updatedMs < PUBLISHING_LEASE_MS) {
      return {
        run,
        decision: {
          allowed: false,
          httpStatus: 409,
          error: `Conflict: Autopilot run '${runId}' is currently publishing.`,
        },
      };
    }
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
    if (decision.httpStatus === 401 || decision.httpStatus === 403 || decision.httpStatus === 409) {
      return { run, decision };
    }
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

  // Step 2: Durably persist canonical published story with OCC when supported
  try {
    if (typeof storyRepo.saveStoryOCCPrivileged === 'function') {
      await storyRepo.saveStoryOCCPrivileged(decision.updatedStory, evidenceVersion, {
        publicationToken: decision.publicationToken,
      });
    } else if (typeof storyRepo.saveStoryOCC === 'function') {
      await storyRepo.saveStoryOCC(decision.updatedStory, evidenceVersion, {
        publicationToken: decision.publicationToken,
      });
    } else if (typeof storyRepo.saveStoryPrivileged === 'function') {
      await storyRepo.saveStoryPrivileged(decision.updatedStory, {
        publicationToken: decision.publicationToken,
      });
    } else {
      await storyRepo.saveStory(decision.updatedStory, { publicationToken: decision.publicationToken });
    }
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

  // Step 3: Atomically transition run to 'published' AND insert durable outbox entries
  const outboxEffects = buildPublicationOutboxEffects(
    claimedRun.id,
    decision.updatedStory,
    principal!,
    decision.gateResult,
  );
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
    outboxEffects,
  );

  // Step 4: Dispatch durable outbox effects (at-least-once with lease recovery)
  const completedRun = await dispatchDurableOutboxEffects(
    publishedRun,
    decision.updatedStory,
    principal!,
    store,
    decision.gateResult,
    options,
  );

  return { run: completedRun, decision };
}
