/**
 * Issue #156 — Canonical Draft Recovery Integration Test
 *
 * Exercises the real `CanonicalStoryService` and `SupabaseTopicAutopilotStore`
 * against a disposable local PostgreSQL cluster (`embedded-postgres`) with all
 * repository migrations applied. Proves that a story at `draft_compiled`
 * survives a full service restart without rerunning research, recompiling, or
 * calling `saveStory()` again, while keeping human approval and the canonical
 * publication contract mandatory.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Client } from 'pg';
import type { Story } from '@/types/canonical';
import type { Principal } from '@/features/auth/principal';
import type { ResearchSourceAdapter } from '@/services/intelligence/research/adapters/interface';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { ResearchFileStateRepository } from '@/services/intelligence/research/persistence';
import {
  approveAndPublishAutopilotRun,
  buildTopicIdempotencyKey,
  runTopicAutopilot,
  SupabaseTopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { DirectPublicationForbiddenError } from '@/lib/story/evidence-guard';
import { createValidGoldStandardAudit } from '@/lib/editorial/gold-standard-review';

let activeSupaClient: unknown = null;

vi.mock('@/supabase/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/supabase/client')>();
  return {
    ...actual,
    getServiceClient: () => activeSupaClient as ReturnType<typeof actual.getServiceClient>,
  };
});

vi.mock('@/lib/api-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-v2')>();
  return {
    ...actual,
    db: () => activeSupaClient as ReturnType<typeof actual.db>,
  };
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const BOOTSTRAP_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      CREATE ROLE anon NOLOGIN NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      CREATE ROLE authenticated NOLOGIN NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
      CREATE ROLE authenticator NOLOGIN NOINHERIT;
    END IF;
  END $$;

  CREATE SCHEMA IF NOT EXISTS auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

  CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
  LANGUAGE sql STABLE AS $fn$
    SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb, '{}'::jsonb);
  $fn$;

  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
  LANGUAGE sql STABLE AS $fn$
    SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
  $fn$;

  CREATE TABLE IF NOT EXISTS auth.users (
    id uuid PRIMARY KEY,
    email text,
    raw_app_meta_data jsonb DEFAULT '{}'::jsonb
  );
  GRANT SELECT ON auth.users TO anon, authenticated, service_role;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

  CREATE SCHEMA IF NOT EXISTS storage;
  GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE IF NOT EXISTS storage.buckets (
    id text PRIMARY KEY,
    name text NOT NULL,
    public boolean DEFAULT false,
    file_size_limit bigint,
    allowed_mime_types text[]
  );
  CREATE TABLE IF NOT EXISTS storage.objects (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bucket_id text REFERENCES storage.buckets(id),
    name text,
    owner uuid,
    created_at timestamptz DEFAULT now(),
    updated_at timestamptz DEFAULT now(),
    metadata jsonb
  );
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon, authenticated, service_role;

  CREATE OR REPLACE FUNCTION public.rls_auto_enable()
  RETURNS event_trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $fn$
  BEGIN
    RETURN;
  END;
  $fn$;
`;

const JSONB_COLUMNS = new Set([
  'blocks',
  'sources',
  'claims',
  'timeline',
  'faq',
  'charts',
  'gold_standard_audit',
  'metadata',
  'payload',
]);

function encodeParam(col: string, val: unknown): unknown {
  if (val === undefined) return null;
  if (JSONB_COLUMNS.has(col) && val !== null && typeof val === 'object') {
    return JSON.stringify(val);
  }
  return val;
}

function createPgSupabaseAdapter(client: Client) {
  const fromTable = (schemaName: string, tableName: string) => {
    const filters: Array<[string, unknown]> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitVal: number | null = null;
    let pendingOp: 'select' | 'upsert' | 'update' = 'select';
    let upsertRow: Record<string, unknown> | null = null;
    let updatePatch: Record<string, unknown> | null = null;

    const execSelect = async (single: boolean) => {
      const where = filters.map(([col], i) => `${col} = $${i + 1}`).join(' AND ');
      const vals = filters.map(([, v]) => v);
      const orderSql = orderCol ? ` ORDER BY ${orderCol} ${orderAsc ? 'ASC' : 'DESC'}` : '';
      const limitSql = limitVal !== null ? ` LIMIT ${limitVal}` : '';
      const res = await client.query(
        `SELECT * FROM ${schemaName}.${tableName}${where ? ` WHERE ${where}` : ''}${orderSql}${limitSql}`,
        vals,
      );
      if (single && res.rows.length === 0) {
        return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
      }
      return { data: single ? res.rows[0] : res.rows, error: null };
    };

    const execUpsert = async (single: boolean) => {
      const entries = Object.entries(upsertRow ?? {}).filter(([, v]) => v !== undefined);
      const cols = entries.map(([k]) => k);
      const vals = entries.map(([k, v]) => encodeParam(k, v));
      const placeholders = cols.map((col, i) => (JSONB_COLUMNS.has(col) ? `$${i + 1}::jsonb` : `$${i + 1}`));
      const updates = cols
        .filter((c) => c !== 'id')
        .map((c) => `${c} = EXCLUDED.${c}`)
        .join(', ');
      const sql = `INSERT INTO ${schemaName}.${tableName} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) ON CONFLICT (id) DO UPDATE SET ${updates} RETURNING *`;
      const res = await client.query(sql, vals);
      return { data: single ? (res.rows[0] ?? null) : res.rows, error: null };
    };

    const execUpdate = async (single: boolean) => {
      const entries = Object.entries(updatePatch ?? {}).filter(([, v]) => v !== undefined);
      const setSql = entries
        .map(([col], i) => `${col} = ${JSONB_COLUMNS.has(col) ? `$${i + 1}::jsonb` : `$${i + 1}`}`)
        .join(', ');
      const setVals = entries.map(([k, v]) => encodeParam(k, v));
      const whereOffset = setVals.length;
      const where = filters.map(([col], i) => `${col} = $${whereOffset + i + 1}`).join(' AND ');
      const whereVals = filters.map(([, v]) => v);
      const sql = `UPDATE ${schemaName}.${tableName} SET ${setSql}${where ? ` WHERE ${where}` : ''} RETURNING *`;
      const res = await client.query(sql, [...setVals, ...whereVals]);
      if (single && res.rows.length === 0) {
        return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
      }
      return { data: single ? (res.rows[0] ?? null) : res.rows, error: null };
    };

    const exec = (single: boolean) =>
      pendingOp === 'upsert'
        ? execUpsert(single)
        : pendingOp === 'update'
          ? execUpdate(single)
          : execSelect(single);

    const builder: Record<string, unknown> = {
      select: () => builder,
      upsert: (row: Record<string, unknown>) => {
        pendingOp = 'upsert';
        upsertRow = row;
        return builder;
      },
      update: (patch: Record<string, unknown>) => {
        pendingOp = 'update';
        updatePatch = patch;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending ?? true;
        return builder;
      },
      limit: (n: number) => {
        limitVal = n;
        return exec(false);
      },
      single: () => exec(true),
      maybeSingle: async () => {
        const res = await exec(false);
        const rows = Array.isArray(res.data) ? res.data : [];
        return { data: rows[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => exec(false).then(resolve, reject),
    };
    return builder;
  };

  return {
    from: (tableName: string) => fromTable('public', tableName),
    schema: (schemaName: string) => ({
      from: (tableName: string) => fromTable(schemaName, tableName),
      rpc: async (fnName: string, params: Record<string, unknown>) => {
        try {
          if (fnName === 'fn_autopilot_claim_or_create_run') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_claim_or_create_run($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13::timestamptz,$14,$15,$16::jsonb) AS res`,
              [
                params.p_id,
                params.p_idempotency_key,
                params.p_topic,
                params.p_story_type,
                params.p_category,
                params.p_requested_by,
                params.p_stage,
                params.p_attempts,
                params.p_sources_count,
                params.p_claims_count,
                params.p_contradictions_count,
                params.p_created_at,
                params.p_updated_at,
                params.p_event_type,
                params.p_actor_id,
                JSON.stringify(params.p_payload ?? {}),
              ],
            );
            return { data: res.rows[0]?.res, error: null };
          }
          if (fnName === 'fn_autopilot_transition_run') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_transition_run($1::uuid,$2,$3::jsonb,$4,$5,$6,$7,$8::jsonb,$9::timestamptz,$10::jsonb) AS res`,
              [
                params.p_run_id,
                params.p_expected_version,
                JSON.stringify(params.p_patch ?? {}),
                params.p_event_type,
                params.p_actor_id,
                params.p_from_stage,
                params.p_to_stage,
                JSON.stringify(params.p_payload ?? {}),
                params.p_created_at,
                params.p_outbox_effects ? JSON.stringify(params.p_outbox_effects) : null,
              ],
            );
            return { data: res.rows[0]?.res, error: null };
          }
          if (fnName === 'fn_autopilot_claim_outbox_effects') {
            const res = await client.query(
              `SELECT * FROM ${schemaName}.fn_autopilot_claim_outbox_effects($1::uuid,$2::integer,$3::timestamptz)`,
              [params.p_run_id, params.p_lease_seconds ?? 60, params.p_now],
            );
            return { data: res.rows, error: null };
          }
          if (fnName === 'fn_autopilot_complete_outbox_effect') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_complete_outbox_effect($1::uuid,$2::uuid,$3::timestamptz,$4::integer,$5::integer) AS res`,
              [
                params.p_effect_id,
                params.p_lease_token ?? null,
                params.p_completed_at,
                params.p_expected_attempts ?? null,
                params.p_expected_generation ?? null,
              ],
            );
            return { data: res.rows[0]?.res ?? null, error: null };
          }
          if (fnName === 'fn_autopilot_record_consumer_receipt') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_record_consumer_receipt($1,$2,$3::uuid,$4::timestamptz) AS res`,
              [params.p_consumer_name, params.p_effect_key, params.p_run_id ?? null, params.p_now],
            );
            return { data: res.rows[0]?.res ?? false, error: null };
          }
          return { data: null, error: { message: `Unsupported RPC ${fnName}` } };
        } catch (err) {
          return { data: null, error: { message: err instanceof Error ? err.message : String(err) } };
        }
      },
    }),
  };
}

const REPORTER_PRINCIPAL: Principal = {
  userId: 'reporter-1',
  role: 'writer',
  email: 'reporter@thebreakdown.in',
  status: 'active',
  isAuthenticated: true,
};

const EDITOR_PRINCIPAL: Principal = {
  userId: '00000000-0000-4000-8000-0000000000e1',
  role: 'editor',
  name: 'Senior Editor',
  email: 'editor@thebreakdown.in',
  status: 'active',
  isAuthenticated: true,
};

const SUSPENDED_EDITOR: Principal = {
  ...EDITOR_PRINCIPAL,
  userId: '00000000-0000-4000-8000-0000000000e2',
  status: 'suspended',
};

describe('Canonical Draft Recovery Integration (EmbeddedPostgres + CanonicalStoryService)', () => {
  let pg: EmbeddedPostgres;
  let client: Client;
  let dbDir: string;
  let researchFile: string;

  beforeAll(async () => {
    const port = await freePort();
    dbDir = path.join(os.tmpdir(), `tbos-canonical-draft-pg-${Date.now()}`);
    researchFile = path.join(os.tmpdir(), `tbos-canonical-research-${Date.now()}.json`);
    pg = new EmbeddedPostgres({
      databaseDir: dbDir,
      port,
      user: 'postgres',
      password: 'canonical-test-pw',
      persistent: false,
      initdbFlags: ['--locale=C', '--encoding=UTF8'],
      onLog: () => {},
      onError: () => {},
    });

    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    await client.query(BOOTSTRAP_SQL);

    const migrationsDir = path.join(process.cwd(), 'supabase', 'migrations');
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => /^\d{3}_.*\.sql$/.test(f))
      .sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const parts = sql.split('-- COMMIT_SPLIT').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        await client.query(part);
      }
    }

    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role');
    activeSupaClient = createPgSupabaseAdapter(client);
  }, 120_000);

  afterAll(async () => {
    activeSupaClient = null;
    ResearchIntelligenceCore.resetInstance();
    if (client) await client.end().catch(() => {});
    if (pg) await pg.stop().catch(() => {});
    if (dbDir && fs.existsSync(dbDir)) fs.rmSync(dbDir, { recursive: true, force: true });
    if (researchFile && fs.existsSync(researchFile)) fs.rmSync(researchFile, { force: true });
  });

  it('recovers a draft_compiled story across service restart using CanonicalStoryService and SupabaseTopicAutopilotStore without rerunning research or saveStory()', async () => {
    const { CanonicalStoryService } = await import('@/services/stories/canonical-repository');

    // ── Instance 1: persist story + autopilot run at draft_compiled ──────────
    const storyRepo1 = new CanonicalStoryService();
    const store1 = new SupabaseTopicAutopilotStore(activeSupaClient as never);
    ResearchIntelligenceCore.resetInstance();
    const core1 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));
    await core1.ensureLoaded();

    const storyId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const nowIso = '2026-12-08T10:00:00.000Z';
    const topic = 'Canonical Steel Tariff Draft Recovery';
    const project = core1.createProject({
      id: `rp_ap_${runId}`,
      title: topic,
      description: 'Canonical draft recovery integration test',
      createdBy: 'reporter-1',
    });
    await core1.flush();

    const draftStory: Story = {
      id: storyId,
      version: 1,
      slug: `canonical-steel-tariff-${storyId.slice(0, 8)}`,
      title: topic,
      headline: topic,
      summary: 'Verified summary of bilateral steel tariff quota exemptions.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Port cargo containers representing India-US steel trade.',
      author: 'reporter-1',
      category: 'economy',
      status: 'review',
      publicationStatus: 'review',
      storyType: 'standard',
      evidenceScore: 88,
      readingTime: 3,
      publishedAt: '',
      createdAt: nowIso,
      updatedAt: nowIso,
      tags: ['trade', 'steel'],
      blocks: [
        {
          id: 'blk-1',
          type: 'paragraph',
          content: 'India and the United States agreed to a 15% quota exemption on specialty steel imports.',
        },
      ],
      sources: [
        {
          id: 'src-canon-1',
          title: 'Ministry of Commerce Notification',
          url: 'https://commerce.gov.in/steel-quota-2026',
          accessedAt: nowIso,
          tier: 1,
          publisher: 'Ministry of Commerce',
          sourceType: 'official',
        },
      ],
      claims: [
        {
          id: 'clm-canon-1',
          claim: 'India and the US agreed to a 15% quota exemption on specialty steel.',
          data: '15% quota exemption',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/steel-quota-2026',
          archiveId: 'arch-canon-001',
          isLegacy: false,
          tier: 1,
          confidence: 94,
          status: 'verified',
          sourceId: 'src-canon-1',
        },
      ],
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
    };
    const audit = createValidGoldStandardAudit(draftStory);
    draftStory.goldStandardAudit = audit;
    draftStory.contentFingerprint = audit.contentFingerprint;

    const persistedDraft = await storyRepo1.saveStory(draftStory);
    expect(persistedDraft.id).toBe(storyId);
    expect(persistedDraft.status).toBe('review');

    const { run: claimedRun, created } = await store1.claimOrCreateRun(
      {
        id: runId,
        idempotencyKey: buildTopicIdempotencyKey(topic, 'standard', 'economy', 'reporter-1'),
        topic,
        storyType: 'standard',
        category: 'economy',
        requestedBy: 'reporter-1',
        stage: 'intake',
        version: 1,
        attempts: 1,
        sourcesCount: 0,
        claimsCount: 0,
        contradictionsCount: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        runId,
        eventType: 'autopilot.intake',
        actorId: 'reporter-1',
        fromStage: null,
        toStage: 'intake',
        createdAt: nowIso,
      },
    );
    expect(created).toBe(true);

    const compiledRun = await store1.transitionRun(
      claimedRun.id,
      claimedRun.version,
      {
        stage: 'draft_compiled',
        researchProjectId: project.id,
        researchRunId: 'run_seed_1',
        storyId: persistedDraft.id,
        storySlug: persistedDraft.slug,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
      },
      {
        runId: claimedRun.id,
        eventType: 'autopilot.draft_compiled',
        actorId: 'reporter-1',
        fromStage: 'intake',
        toStage: 'draft_compiled',
        payload: { storyId: persistedDraft.id, storySlug: persistedDraft.slug },
        createdAt: nowIso,
      },
    );
    expect(compiledRun.stage).toBe('draft_compiled');

    // ── Terminate Instance 1 & initialize fresh Instance 2 ───────────────────
    ResearchIntelligenceCore.resetInstance();
    const storyRepo2 = new CanonicalStoryService();
    const store2 = new SupabaseTopicAutopilotStore(activeSupaClient as never);
    const core2 = ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

    let saveStoryCalls = 0;
    const origSave = storyRepo2.saveStory.bind(storyRepo2);
    storyRepo2.saveStory = async (...args) => {
      saveStoryCalls += 1;
      return origSave(...args);
    };

    let researchAdapterCalls = 0;
    const spiedAdapter: ResearchSourceAdapter = {
      id: 'spied-adapter',
      name: 'Spied Adapter',
      capabilities: ['discover', 'fetch'],
      supports: () => true,
      discover: async () => {
        researchAdapterCalls += 1;
        throw new Error('discover must not be called on draft_compiled resume');
      },
      fetch: async () => {
        researchAdapterCalls += 1;
        throw new Error('fetch must not be called on draft_compiled resume');
      },
    };

    const resumed = await runTopicAutopilot({
      topic,
      storyType: 'standard',
      category: 'economy',
      requestedBy: 'reporter-1',
      adapters: [spiedAdapter],
      researchCore: core2,
      storyRepo: storyRepo2,
      store: store2,
      resume: true,
    });

    // Verify recovery invariants
    expect(resumed.id).toBe(runId);
    expect(resumed.stage).toBe('awaiting_human_approval');
    expect(resumed.storyId).toBe(storyId);
    expect(saveStoryCalls).toBe(0);
    expect(researchAdapterCalls).toBe(0);
    expect(core2.getRuns(project.id)).toHaveLength(0);

    const recoveredStory = await storyRepo2.getStory(storyId);
    expect(recoveredStory).toBeDefined();
    expect(recoveredStory!.id).toBe(storyId);
    expect(recoveredStory!.title).toBe(topic);
    expect(recoveredStory!.status).toBe('review');
    expect(recoveredStory!.claims).toHaveLength(1);
    expect(recoveredStory!.sources).toHaveLength(1);

    const persistedRun = await store2.getById(runId);
    expect(persistedRun?.stage).toBe('awaiting_human_approval');
    const events = await store2.getAuditEvents(runId);
    expect(
      events.some(
        (e) =>
          e.eventType === 'autopilot.awaiting_human_approval' &&
          e.fromStage === 'draft_compiled' &&
          e.payload?.resumedFromDraftCompiled === true,
      ),
    ).toBe(true);

    // ── Verify human approval & canonical publication contract remain mandatory
    const unauthorizedApproval = await approveAndPublishAutopilotRun(
      runId,
      REPORTER_PRINCIPAL,
      storyRepo2,
      store2,
    );
    expect(unauthorizedApproval.decision.allowed).toBe(false);
    expect(unauthorizedApproval.decision.httpStatus).toBe(403);
    expect((await store2.getById(runId))?.stage).toBe('awaiting_human_approval');

    const suspendedApproval = await approveAndPublishAutopilotRun(
      runId,
      SUSPENDED_EDITOR,
      storyRepo2,
      store2,
    );
    expect(suspendedApproval.decision.allowed).toBe(false);
    expect(suspendedApproval.decision.httpStatus).toBe(403);
    expect((await store2.getById(runId))?.stage).toBe('awaiting_human_approval');

    await expect(
      origSave({ ...recoveredStory!, status: 'published', publicationStatus: 'published' }),
    ).rejects.toThrow(DirectPublicationForbiddenError);

    const pgRowBeforeApproval = await client.query('SELECT status FROM public.stories WHERE id = $1', [storyId]);
    expect(pgRowBeforeApproval.rows[0]?.status).toBe('review');

    // ── Valid authorized human editor approval publishes via canonical contract
    const mockVaultPass = {
      getArtifactMetadata: async (id: string) => ({
        id,
        byteLength: 2048,
        preservationState: 'preserved' as const,
        retentionState: 'verified' as const,
      }),
      verifyCryptographicIntegrity: async () => true,
    };

    const authorizedApproval = await approveAndPublishAutopilotRun(
      runId,
      EDITOR_PRINCIPAL,
      storyRepo2,
      store2,
      { vault: mockVaultPass as never, revalidatePath: () => {} },
    );
    expect(authorizedApproval.decision.error).toBeUndefined();
    expect(authorizedApproval.decision.allowed).toBe(true);
    expect(authorizedApproval.decision.httpStatus).toBe(200);
    expect(authorizedApproval.run.stage).toBe('published');
    expect(authorizedApproval.run.approvedBy).toBe(EDITOR_PRINCIPAL.userId);

    const pgRowAfterApproval = await client.query('SELECT status FROM public.stories WHERE id = $1', [storyId]);
    expect(pgRowAfterApproval.rows[0]?.status).toBe('published');
  });
});
