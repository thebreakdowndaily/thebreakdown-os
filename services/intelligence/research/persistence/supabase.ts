/**
 * ─── Research Intelligence — Supabase Repository ─────────────────────────────
 * Governing document: docs/research/RESEARCH_INTELLIGENCE_OPERATING_STANDARD.md
 *
 * Durable provider for production. Reuses the existing `newsroom.pipeline_metrics`
 * snapshot row convention with a DISTINCT fixed row id — no schema migration
 * required (Level A additive change to the frozen baseline). Merge-by-id keeps
 * multiple workers/instances from clobbering each other's writes, matching the
 * newsroom supabase provider's optimistic concurrency control.
 */

import { createClient } from '@supabase/supabase-js';
import type {
  CorroborationCluster,
  ResearchClaim,
  ResearchClaimVerificationState,
  ResearchProject,
  ResearchQuery,
  ResearchSource,
  ResearchSourceStatus,
} from '@/types/research-intelligence';
import type {
  ResearchPersistedState,
  ResearchStateRepository,
} from './state';

/** Distinct snapshot row for the Research Intelligence Engine. */
export const RESEARCH_SNAPSHOT_ROW_ID = '1f0a7b3e-c5d8-4a2e-9b6f-3d2c7e8a9b01';

const SOURCE_STATUS_RANK: Record<ResearchSourceStatus, number> = {
  VERIFIED: 6,
  FETCHED: 5,
  DISCOVERED: 4,
  CHANGED: 3,
  UNVERIFIED: 2,
  ACCESS_UNAVAILABLE: 1,
  FAILED: 1,
  DELETED: 0,
};

const CLAIM_VERIFICATION_RANK: Record<ResearchClaimVerificationState, number> = {
  PRIMARY_SOURCE_CONFIRMED: 6,
  CORROBORATED: 5,
  PARTIALLY_CORROBORATED: 4,
  DISPUTED: 3,
  FALSE_OR_MISLEADING: 2,
  UNVERIFIED: 1,
  SIGNAL_ONLY: 0,
};

function mergeUniqueStrings(remote: string[] = [], local: string[] = []): string[] {
  return Array.from(new Set([...(remote ?? []), ...(local ?? [])]));
}

function preferNewerIso(local?: string, remote?: string): string | undefined {
  if (local && remote) return local >= remote ? local : remote;
  return local ?? remote;
}

function preferEarlierIso(local: string, remote: string): string {
  return local <= remote ? local : remote;
}

function mergeById<T>(
  localArr: T[],
  remoteArr: T[],
  keyFn: (item: T) => string,
  mergeCollision?: (localItem: T, remoteItem: T) => T,
): T[] {
  const map = new Map<string, T>();
  for (const item of remoteArr) map.set(keyFn(item), item);
  for (const item of localArr) {
    const key = keyFn(item);
    const existing = map.get(key);
    map.set(key, existing && mergeCollision ? mergeCollision(item, existing) : item);
  }
  return Array.from(map.values());
}

function mergeQuery(local: ResearchQuery, remote: ResearchQuery): ResearchQuery {
  return {
    ...remote,
    ...local,
    usedInRuns: mergeUniqueStrings(remote.usedInRuns, local.usedInRuns),
    reason: local.reason ?? remote.reason,
  };
}

function mergeProject(local: ResearchProject, remote: ResearchProject): ResearchProject {
  const localIsNewer = local.updatedAt >= remote.updatedAt;
  const primary = localIsNewer ? local : remote;
  return {
    ...primary,
    topics: primary.topics ?? local.topics ?? remote.topics,
    queries: mergeById(local.queries, remote.queries, (q) => q.id, mergeQuery),
    sourceIds: mergeUniqueStrings(remote.sourceIds, local.sourceIds),
    documentIds: mergeUniqueStrings(remote.documentIds, local.documentIds),
    claimIds: mergeUniqueStrings(remote.claimIds, local.claimIds),
    evidenceIds: mergeUniqueStrings(remote.evidenceIds, local.evidenceIds),
    entityIds: mergeUniqueStrings(remote.entityIds, local.entityIds),
    contradictionIds: mergeUniqueStrings(remote.contradictionIds, local.contradictionIds),
    gapIds: mergeUniqueStrings(remote.gapIds, local.gapIds),
    timelineEventIds: mergeUniqueStrings(remote.timelineEventIds, local.timelineEventIds),
    questionIds: mergeUniqueStrings(remote.questionIds, local.questionIds),
    socialSignalIds: mergeUniqueStrings(remote.socialSignalIds, local.socialSignalIds),
    clusterIds: mergeUniqueStrings(remote.clusterIds, local.clusterIds),
    runIds: mergeUniqueStrings(remote.runIds, local.runIds),
    startedAt:
      local.startedAt && remote.startedAt
        ? preferEarlierIso(local.startedAt, remote.startedAt)
        : (local.startedAt ?? remote.startedAt),
    completedAt: preferNewerIso(local.completedAt, remote.completedAt),
    lastDiscoveryAt: preferNewerIso(local.lastDiscoveryAt, remote.lastDiscoveryAt),
    lastMeaningfulChangeAt: preferNewerIso(local.lastMeaningfulChangeAt, remote.lastMeaningfulChangeAt),
    updatedAt: preferNewerIso(local.updatedAt, remote.updatedAt) ?? primary.updatedAt,
    version: Math.max(local.version, remote.version),
  };
}

function mergeSource(local: ResearchSource, remote: ResearchSource): ResearchSource {
  const localRank = SOURCE_STATUS_RANK[local.status] ?? 0;
  const remoteRank = SOURCE_STATUS_RANK[remote.status] ?? 0;
  const preferLocalStatus =
    local.verifiedAt && remote.verifiedAt
      ? local.verifiedAt >= remote.verifiedAt
      : localRank >= remoteRank;
  const status = preferLocalStatus ? local.status : remote.status;
  const primary = preferLocalStatus ? local : remote;

  return {
    ...remote,
    ...local,
    ...primary,
    status,
    publisher: local.publisher ?? remote.publisher,
    author: local.author ?? remote.author,
    publishedAt: local.publishedAt ?? remote.publishedAt,
    language: local.language ?? remote.language,
    snippet: local.snippet ?? remote.snippet,
    etag: local.etag ?? remote.etag,
    lastModified: local.lastModified ?? remote.lastModified,
    contentHash: local.contentHash ?? remote.contentHash,
    syndicatedFrom: local.syndicatedFrom ?? remote.syndicatedFrom,
    syndicatedCopies: mergeUniqueStrings(remote.syndicatedCopies, local.syndicatedCopies),
    relevanceScore: Math.max(local.relevanceScore, remote.relevanceScore),
    authorityScore: Math.max(local.authorityScore, remote.authorityScore),
    freshnessScore: Math.max(local.freshnessScore, remote.freshnessScore),
    verifiedAt: preferNewerIso(local.verifiedAt, remote.verifiedAt),
    verifiedBy: primary.verifiedBy ?? local.verifiedBy ?? remote.verifiedBy,
    failureReason:
      status === 'VERIFIED' || status === 'FETCHED'
        ? undefined
        : (primary.failureReason ?? local.failureReason ?? remote.failureReason),
  };
}

function mergeClaim(local: ResearchClaim, remote: ResearchClaim): ResearchClaim {
  let verificationState: ResearchClaimVerificationState;
  if (local.lastVerifiedAt && remote.lastVerifiedAt && local.lastVerifiedAt !== remote.lastVerifiedAt) {
    verificationState =
      local.lastVerifiedAt > remote.lastVerifiedAt
        ? local.verificationState
        : remote.verificationState;
  } else {
    verificationState =
      (CLAIM_VERIFICATION_RANK[local.verificationState] ?? 0) >=
      (CLAIM_VERIFICATION_RANK[remote.verificationState] ?? 0)
        ? local.verificationState
        : remote.verificationState;
  }

  const translated =
    local.translationStatus === 'TRANSLATED'
      ? local
      : remote.translationStatus === 'TRANSLATED'
        ? remote
        : local;

  return {
    ...remote,
    ...local,
    claimText: translated.claimText,
    originalClaimText: translated.originalClaimText ?? local.originalClaimText ?? remote.originalClaimText,
    originalLanguage: translated.originalLanguage ?? local.originalLanguage ?? remote.originalLanguage,
    translatedClaimText: translated.translatedClaimText ?? local.translatedClaimText ?? remote.translatedClaimText,
    translationMethod: translated.translationMethod ?? local.translationMethod ?? remote.translationMethod,
    translationStatus: translated.translationStatus ?? local.translationStatus ?? remote.translationStatus,
    documentId: local.documentId || remote.documentId,
    sourceId: local.sourceId || remote.sourceId,
    evidenceSpan: local.evidenceSpan || remote.evidenceSpan,
    verificationState,
    clusterId: local.clusterId ?? remote.clusterId,
    contradictionIds: mergeUniqueStrings(remote.contradictionIds, local.contradictionIds),
    entityMentions: mergeUniqueStrings(remote.entityMentions, local.entityMentions),
    extractionConfidence: Math.max(local.extractionConfidence, remote.extractionConfidence),
    firstSeenAt: preferEarlierIso(local.firstSeenAt, remote.firstSeenAt),
    lastVerifiedAt: preferNewerIso(local.lastVerifiedAt, remote.lastVerifiedAt),
  };
}

function mergeCluster(local: CorroborationCluster, remote: CorroborationCluster): CorroborationCluster {
  const claimIds = mergeUniqueStrings(remote.claimIds, local.claimIds);
  const primarySourceCount = Math.max(local.primarySourceCount, remote.primarySourceCount);
  const status =
    (CLAIM_VERIFICATION_RANK[local.status] ?? 0) >= (CLAIM_VERIFICATION_RANK[remote.status] ?? 0)
      ? local.status
      : remote.status;

  return {
    ...remote,
    ...local,
    claimIds,
    status,
    sourceCount: Math.max(local.sourceCount, remote.sourceCount, claimIds.length),
    independentSourceCount: Math.max(local.independentSourceCount, remote.independentSourceCount),
    primarySourceCount,
    hasPrimarySource: local.hasPrimarySource || remote.hasPrimarySource || primarySourceCount >= 1,
    firstSeenAt: preferEarlierIso(local.firstSeenAt, remote.firstSeenAt),
  };
}

export function mergeStates(
  local: ResearchPersistedState,
  remote: ResearchPersistedState
): ResearchPersistedState {
  return {
    version: local.version,
    savedAt: new Date().toISOString(),
    projects: mergeById(local.projects, remote.projects, (i) => i.id, mergeProject),
    queries: mergeById(local.queries, remote.queries, (i) => i.id, mergeQuery),
    sources: mergeById(local.sources, remote.sources, (i) => i.id, mergeSource),
    documents: mergeById(local.documents, remote.documents, (i) => i.id),
    claims: mergeById(local.claims, remote.claims, (i) => i.id, mergeClaim),
    evidence: mergeById(local.evidence, remote.evidence, (i) => i.id),
    events: mergeById(local.events, remote.events, (i) => i.id),
    questions: mergeById(local.questions, remote.questions, (i) => i.id),
    contradictions: mergeById(local.contradictions, remote.contradictions, (i) => i.id),
    gaps: mergeById(local.gaps, remote.gaps, (i) => i.id),
    socialSignals: mergeById(local.socialSignals, remote.socialSignals, (i) => i.id),
    clusters: mergeById(local.clusters, remote.clusters, (i) => i.id, mergeCluster),
    runs: mergeById(local.runs, remote.runs, (i) => i.id),
    changeEvents: mergeById(local.changeEvents, remote.changeEvents, (i) => i.id),
    storyBriefs: mergeById(local.storyBriefs, remote.storyBriefs, (i) => i.id),
  };
}

export class ResearchSupabaseStateRepository implements ResearchStateRepository {
  readonly kind = 'supabase' as const;

  private client: any = null;
  private cachedState: ResearchPersistedState | null = null;
  private lastLoadedVersion = 0;

  constructor() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

    if (url && key && url !== 'https://dummy.supabase.co') {
      this.client = createClient(url, key, {
        auth: { persistSession: false },
        db: { schema: 'newsroom' },
      });
    }
  }

  async load(): Promise<ResearchPersistedState | null> {
    if (!this.client) {
      throw new Error('ResearchSupabaseStateRepository requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }

    try {
      const { data, error } = await this.client
        .from('pipeline_metrics')
        .select('metric_value, metadata')
        .eq('id', RESEARCH_SNAPSHOT_ROW_ID)
        .maybeSingle();

      if (error) {
        console.error('[ResearchSupabaseStateRepository] Load error:', error);
        throw new Error(`Research state load failed: ${error.message}`);
      }

      if (data && data.metadata) {
        const remoteVersion = Number(data.metric_value) || 0;
        if (this.cachedState && remoteVersion === this.lastLoadedVersion) {
          return this.cachedState;
        }
        this.lastLoadedVersion = remoteVersion;
        this.cachedState = data.metadata as ResearchPersistedState;
        return this.cachedState;
      }
    } catch (err) {
      console.error('[ResearchSupabaseStateRepository] Load exception:', err);
      throw err;
    }

    return null;
  }

  getLastSavedState(): ResearchPersistedState | null {
    return this.cachedState;
  }

  async save(state: ResearchPersistedState): Promise<void> {
    if (!this.client) {
      throw new Error('ResearchSupabaseStateRepository requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
    }

    let retries = 3;
    while (retries > 0) {
      try {
        const { data: remoteRow, error: fetchErr } = await this.client
          .from('pipeline_metrics')
          .select('metric_value, metadata')
          .eq('id', RESEARCH_SNAPSHOT_ROW_ID)
          .maybeSingle();

        if (fetchErr) {
          console.error('[ResearchSupabaseStateRepository] Fetch remote version error:', fetchErr);
          throw new Error(`Research state write failed: ${fetchErr.message}`);
        }

        const remoteVersion = remoteRow ? Number(remoteRow.metric_value) || 0 : 0;
        const remoteState = remoteRow?.metadata as ResearchPersistedState | null;

        let stateToSave = state;
        if (remoteState) {
          stateToSave = mergeStates(state, remoteState);
        }

        const nextVersion = remoteVersion + 1;

        let resError: unknown;
        let resData: unknown;

        if (!remoteRow) {
          const { data, error } = await this.client
            .from('pipeline_metrics')
            .insert({
              id: RESEARCH_SNAPSHOT_ROW_ID,
              metric_name: 'state_snapshot',
              metric_value: nextVersion,
              metadata: stateToSave,
              recorded_at: new Date().toISOString(),
            })
            .select();
          resError = error;
          resData = data;
        } else {
          const { data, error } = await this.client
            .from('pipeline_metrics')
            .update({
              metric_value: nextVersion,
              metadata: stateToSave,
              recorded_at: new Date().toISOString(),
            })
            .eq('id', RESEARCH_SNAPSHOT_ROW_ID)
            .eq('metric_value', remoteVersion)
            .select();
          resError = error;
          resData = data;
        }

        if (resError) {
          const msg = (resError as { message?: string }).message ?? String(resError);
          throw new Error(`Research state write failed: ${msg}`);
        }

        if (resData && (resData as unknown[]).length > 0) {
          this.cachedState = stateToSave;
          this.lastLoadedVersion = nextVersion;
          return;
        }

        retries -= 1;
        if (retries === 0) {
          throw new Error('Database write concurrency limit exceeded');
        }
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 150));
      } catch (err) {
        console.error('[ResearchSupabaseStateRepository] Save exception:', err);
        throw err;
      }
    }
    throw new Error('Database write concurrency limit exceeded');
  }
}
