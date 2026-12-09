/**
 * Issue #156 (Wave 2: F-01 & F-02) — End-to-End Production Composition Integration Test
 *
 * Exercises the real production wiring:
 *   handleAutopilotPost() -> ResearchSourceRegistry.toRssAdapter() -> RssAdapter ->
 *   runTopicAutopilot() -> RepositoryFactory.getStoryRepository() (SupabaseStoryRepository) ->
 *   EmbeddedPostgres (migrations 001..037) -> handleAutopilotPost({ resume: true }) ->
 *   handleAutopilotApprovePost() -> evaluatePublicationContractAsync() -> Canonical Publication.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Client } from 'pg';
import { NextRequest } from 'next/server';
import type { Principal } from '@/features/auth/principal';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { ResearchFileStateRepository } from '@/services/intelligence/research/persistence';
import { ResearchSourceRegistry } from '@/services/intelligence/research/source-registry';
import {
  deriveDeterministicStoryUuid,
  SupabaseTopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { handleAutopilotPost, SubmitTopicSchema } from '@/app/api/v2/newsroom/autopilot/handlers';
import { handleAutopilotApprovePost } from '@/app/api/v2/newsroom/autopilot/[id]/approve/handlers';
import { RepositoryFactory } from '@/services/factory/repository';
import { createValidGoldStandardAudit } from '@/lib/editorial/gold-standard-review';

let activeServiceClient: unknown = null;
let activeAnonClient: unknown = null;

vi.mock('@/supabase/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/supabase/client')>();
  return {
    ...actual,
    getServiceClient: () => activeServiceClient as ReturnType<typeof actual.getServiceClient>,
    getAnonClient: () => activeAnonClient as ReturnType<typeof actual.getAnonClient>,
  };
});

vi.mock('@/lib/api-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-v2')>();
  return {
    ...actual,
    db: () => activeAnonClient as ReturnType<typeof actual.db>,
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

function createPgSupabaseAdapter(client: Client, pgRole?: 'anon' | 'service_role') {
  const runAsRole = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (!pgRole) return fn();
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE ${pgRole}`);
      const res = await fn();
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  };

  const fromTable = (schemaName: string, tableName: string) => {
    const filters: Array<{ op: 'eq' | 'lte'; col: string; val: unknown }> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitVal: number | null = null;
    let rangeStart: number | null = null;
    let rangeEnd: number | null = null;
    let pendingOp: 'select' | 'upsert' | 'update' = 'select';
    let upsertRow: Record<string, unknown> | null = null;
    let updateRow: Record<string, unknown> | null = null;

    const execSelect = async (single: boolean) =>
      runAsRole(async () => {
        const whereParts = filters.map((f, i) =>
          f.op === 'lte' ? `${f.col} <= $${i + 1}` : `${f.col} = $${i + 1}`,
        );
        const where = whereParts.join(' AND ');
        const vals = filters.map((f) => f.val);
        const orderSql = orderCol ? ` ORDER BY ${orderCol} ${orderAsc ? 'ASC' : 'DESC'}` : '';
        let limitSql = limitVal !== null ? ` LIMIT ${limitVal}` : '';
        if (rangeStart !== null && rangeEnd !== null) {
          limitSql = ` LIMIT ${rangeEnd - rangeStart + 1} OFFSET ${rangeStart}`;
        }
        const res = await client.query(
          `SELECT * FROM ${schemaName}.${tableName}${where ? ` WHERE ${where}` : ''}${orderSql}${limitSql}`,
          vals,
        );
        if (single && res.rows.length === 0) {
          return { data: null, count: 0, error: { code: 'PGRST116', message: 'Row not found' } };
        }
        return { data: single ? res.rows[0] : res.rows, count: res.rows.length, error: null };
      });

    const execUpsert = async (single: boolean) =>
      runAsRole(async () => {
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
      });

    const execUpdate = async (single: boolean) =>
      runAsRole(async () => {
        const entries = Object.entries(updateRow ?? {}).filter(([, v]) => v !== undefined);
        const setClauses = entries.map(([col], i) =>
          JSONB_COLUMNS.has(col) ? `${col} = $${i + 1}::jsonb` : `${col} = $${i + 1}`,
        );
        const vals = entries.map(([k, v]) => encodeParam(k, v));
        const whereParts = filters.map((f, i) => `${f.col} = $${entries.length + i + 1}`);
        const whereVals = filters.map((f) => f.val);
        const sql = `UPDATE ${schemaName}.${tableName} SET ${setClauses.join(', ')} WHERE ${whereParts.join(' AND ')} RETURNING *`;
        const res = await client.query(sql, [...vals, ...whereVals]);
        if (single && res.rows.length === 0) {
          return { data: null, error: { code: 'PGRST116', message: 'Row not found' } };
        }
        return { data: single ? res.rows[0] : res.rows, error: null };
      });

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
      update: (row: Record<string, unknown>) => {
        pendingOp = 'update';
        updateRow = row;
        return builder;
      },
      eq: (col: string, val: unknown) => {
        filters.push({ op: 'eq', col, val });
        return builder;
      },
      lte: (col: string, val: unknown) => {
        filters.push({ op: 'lte', col, val });
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderCol = col;
        orderAsc = opts?.ascending ?? true;
        return builder;
      },
      range: (start: number, end: number) => {
        rangeStart = start;
        rangeEnd = end;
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

const EDITOR_PRINCIPAL: Principal = {
  userId: '00000000-0000-4000-8000-0000000000e1',
  role: 'editor',
  name: 'Senior Editor',
  email: 'editor@thebreakdown.in',
  status: 'active',
  isAuthenticated: true,
};

const WRITER_PRINCIPAL: Principal = {
  userId: '00000000-0000-4000-8000-0000000000w1',
  role: 'writer',
  name: 'Staff Writer',
  email: 'writer@thebreakdown.in',
  status: 'active',
  isAuthenticated: true,
};

describe('Issue #156 Wave 2 (F-01 & F-02): End-to-End Production Composition Integration', () => {
  let pg: EmbeddedPostgres;
  let client: Client;
  let dbDir: string;
  let researchFile: string;
  let prevDataProvider: string | undefined;

  beforeAll(async () => {
    prevDataProvider = process.env.DATA_PROVIDER;
    process.env.DATA_PROVIDER = 'supabase';

    const port = await freePort();
    dbDir = path.join(os.tmpdir(), `tbos-wave2-e2e-pg-${Date.now()}`);
    researchFile = path.join(os.tmpdir(), `tbos-wave2-e2e-research-${Date.now()}.json`);
    pg = new EmbeddedPostgres({
      databaseDir: dbDir,
      port,
      user: 'postgres',
      password: 'wave2-test-pw',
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

    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role');
    await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role');
    await client.query('GRANT SELECT ON public.stories TO anon');
    activeServiceClient = createPgSupabaseAdapter(client, 'service_role');
    activeAnonClient = createPgSupabaseAdapter(client, 'anon');
  }, 120_000);

  afterAll(async () => {
    if (prevDataProvider === undefined) delete process.env.DATA_PROVIDER;
    else process.env.DATA_PROVIDER = prevDataProvider;
    vi.unstubAllGlobals();
    activeServiceClient = null;
    activeAnonClient = null;
    ResearchIntelligenceCore.resetInstance();
    if (client) await client.end().catch(() => {});
    if (pg) await pg.stop().catch(() => {});
    if (dbDir && fs.existsSync(dbDir)) fs.rmSync(dbDir, { recursive: true, force: true });
    if (researchFile && fs.existsSync(researchFile)) fs.rmSync(researchFile, { force: true });
  });

  it('validates SubmitTopicSchema resume contract and executes full API -> RssAdapter -> SupabaseStoryRepository -> Restart Resume -> Canonical Publication flow', async () => {
    // Validate SubmitTopicSchema accepts boolean resume and rejects invalid types
    expect(SubmitTopicSchema.safeParse({ topic: 'India Semiconductor Policy', resume: true }).success).toBe(true);
    expect(SubmitTopicSchema.safeParse({ topic: 'India Semiconductor Policy', resume: 'yes' }).success).toBe(false);

    const feedUrl = 'https://pib.gov.in/rss/semiconductor-policy.xml';
    const articleUrl = 'https://pib.gov.in/PressReleasePage.aspx?PRID=20261208';
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>PIB Official Releases</title>
          <item>
            <title>India Semiconductor Mission approves Rs 76000 crore fabrication incentive</title>
            <link>${articleUrl}</link>
            <description>Cabinet approves Rs 76000 crore outlay for semiconductor fabrication units in India.</description>
            <pubDate>Tue, 08 Dec 2026 08:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>`;
    const articleHtml = `<html><head><title>India Semiconductor Mission approves Rs 76000 crore fabrication incentive</title></head>
      <body><article><p>The Union Cabinet approved Rs 76000 crore for the India Semiconductor Mission fabrication incentive programme.</p>
      <p>The Ministry of Electronics and Information Technology confirmed 50 percent fiscal support for eligible silicon fabs.</p></article></body></html>`;

    let feedFetchCount = 0;
    let articleFetchCount = 0;
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === feedUrl) {
        feedFetchCount++;
        return new Response(rssXml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      if (url === articleUrl) {
        articleFetchCount++;
        return new Response(articleHtml, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      throw new Error(`Unexpected fetch URL in test: ${url}`);
    });

    const testRegistry = new ResearchSourceRegistry([
      {
        id: 'test-pib-rss',
        name: 'PIB Semiconductor Feed',
        publisher: 'Press Information Bureau',
        sourceType: 'GOVERNMENT',
        adapter: 'rss',
        url: feedUrl,
        canonicalDomain: 'pib.gov.in',
        jurisdiction: 'IN',
        language: 'en',
        authorityClass: 'OFFICIAL',
        primarySource: true,
        enabled: true,
        topics: [],
        geographies: ['INDIA'],
        priority: 'P1',
        refreshPolicy: 'DAILY',
        approvalStatus: 'ACTIVE',
        approvedBy: EDITOR_PRINCIPAL.userId,
        approvedAt: '2026-12-08T00:00:00.000Z',
        rationale: 'Official PIB feed for integration test.',
      },
    ]);

    const topic = 'India Semiconductor Mission Fabrication Incentive';
    const store1 = new SupabaseTopicAutopilotStore(activeServiceClient as never);
    const storyRepo1 = RepositoryFactory.getStoryRepository();
    ResearchIntelligenceCore.resetInstance();
    ResearchIntelligenceCore.getInstance(new ResearchFileStateRepository(researchFile));

    // 1–4. Authorized editor submits topic; API resolves registry feeds, discovers/fetches, creates UUID story
    const postRes = await handleAutopilotPost(
      new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify({
          topic,
          storyType: 'standard',
          category: 'technology',
        }),
      }),
      {
        getPrincipal: async () => EDITOR_PRINCIPAL,
        getStore: () => store1,
        getStoryRepo: async () => storyRepo1,
        getSourceRegistry: () => testRegistry,
      },
    );

    expect(postRes.status).toBe(201);
    const postJson = await postRes.json();
    const run = postJson.run;
    expect(run.stage).toBe('awaiting_human_approval');
    expect(run.sourcesCount).toBeGreaterThan(0);
    expect(feedFetchCount).toBeGreaterThan(0);
    expect(articleFetchCount).toBeGreaterThan(0);
    expect(run.storyId).toBe(deriveDeterministicStoryUuid(run.id));
    expect(run.storyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // 5. Draft is retrievable via privileged editorial repository, while anon RLS hides 'review' draft
    expect(await storyRepo1.getStory(run.storyId)).toBeUndefined();
    const persistedDraft = await storyRepo1.getStoryPrivileged!(run.storyId);
    expect(persistedDraft).toBeDefined();
    expect(persistedDraft!.id).toBe(run.storyId);
    expect(persistedDraft!.status).toBe('review');
    expect(persistedDraft!.publishedAt).toBe('');

    const anonPublicList = await storyRepo1.getPublicStories();
    expect(anonPublicList.data.some((s) => s.id === run.storyId)).toBe(false);
    const anonBySlug = await storyRepo1.getPublicStoryBySlug(persistedDraft!.slug);
    expect(anonBySlug).toBeUndefined();
    const anonAllList = await storyRepo1.getStories();
    expect(anonAllList.data.some((s) => s.id === run.storyId)).toBe(false);
    const anonDirectSlug = await storyRepo1.getStoryBySlug(persistedDraft!.slug);
    expect(anonDirectSlug).toBeUndefined();

    // 6–7. Simulate restart & resume through public API contract (no duplicate story or extra fetch)
    const countBeforeResume = await client.query('SELECT COUNT(*)::int AS cnt FROM public.stories WHERE id = $1', [run.storyId]);
    expect(countBeforeResume.rows[0].cnt).toBe(1);

    // Move run back to draft_compiled to exercise API resume=true after restart
    await store1.transitionRun(
      run.id,
      run.version,
      { stage: 'draft_compiled' },
      {
        runId: run.id,
        eventType: 'test.rewind_to_draft_compiled',
        actorId: EDITOR_PRINCIPAL.userId,
        fromStage: 'awaiting_human_approval',
        toStage: 'draft_compiled',
        createdAt: new Date().toISOString(),
      },
    );

    ResearchIntelligenceCore.resetInstance();
    const store2 = new SupabaseTopicAutopilotStore(activeServiceClient as never);
    const storyRepo2 = RepositoryFactory.getStoryRepository();
    const feedsBeforeResume = feedFetchCount;

    // Unauthorized resume request does not alter run state
    const unauthResumeRes = await handleAutopilotPost(
      new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify({ topic, storyType: 'standard', category: 'technology', resume: true }),
      }),
      {
        getPrincipal: async () => null,
        getStore: () => store2,
        getStoryRepo: async () => storyRepo2,
        getSourceRegistry: () => testRegistry,
      },
    );
    expect(unauthResumeRes.status).toBe(401);
    expect((await store2.getById(run.id))?.stage).toBe('draft_compiled');

    // Authorized API resume=true restores draft_compiled -> awaiting_human_approval without rerunning discovery
    const resumeRes = await handleAutopilotPost(
      new NextRequest('https://thebreakdown.in/api/v2/newsroom/autopilot', {
        method: 'POST',
        body: JSON.stringify({ topic, storyType: 'standard', category: 'technology', resume: true }),
      }),
      {
        getPrincipal: async () => EDITOR_PRINCIPAL,
        getStore: () => store2,
        getStoryRepo: async () => storyRepo2,
        getSourceRegistry: () => testRegistry,
      },
    );
    expect(resumeRes.status).toBe(200);
    const resumeJson = await resumeRes.json();
    expect(resumeJson.run.id).toBe(run.id);
    expect(resumeJson.run.stage).toBe('awaiting_human_approval');
    expect(feedFetchCount).toBe(feedsBeforeResume);

    const countAfterResume = await client.query('SELECT COUNT(*)::int AS cnt FROM public.stories');
    expect(countAfterResume.rows[0].cnt).toBe(1);

    // 8. Human approval remains mandatory: writer is rejected 403 and story stays 'review'
    const writerApproveRes = await handleAutopilotApprovePost(
      new NextRequest(`https://thebreakdown.in/api/v2/newsroom/autopilot/${run.id}/approve`, { method: 'POST' }),
      run.id,
      {
        getPrincipal: async () => WRITER_PRINCIPAL,
        getStore: () => store2,
        getStoryRepo: async () => storyRepo2,
      },
    );
    expect(writerApproveRes.status).toBe(403);
    expect((await storyRepo2.getStoryPrivileged!(run.storyId))?.status).toBe('review');

    // 9. Enrich draft with Gold Standard review + Evidence Vault and publish via authorized editor
    const recoveredDraft = (await storyRepo2.getStoryPrivileged!(run.storyId))!;
    const readyDraft = {
      ...recoveredDraft,
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Semiconductor fabrication cleanroom in India.',
      summary: 'Union Cabinet approved Rs 76000 crore under the India Semiconductor Mission.',
      readingTime: 2,
      claims: recoveredDraft.claims.map((c, idx) => ({
        ...c,
        archiveId: `arch-pib-${idx + 1}`,
        status: 'verified' as const,
      })),
    };
    const audit = createValidGoldStandardAudit(readyDraft);
    await storyRepo2.saveStory({
      ...readyDraft,
      goldStandardAudit: audit,
      contentFingerprint: audit.contentFingerprint,
    });

    const mockVaultPass = {
      getArtifactMetadata: async (id: string) => ({
        id,
        byteLength: 2048,
        preservationState: 'preserved' as const,
        retentionState: 'verified' as const,
      }),
      verifyCryptographicIntegrity: async () => true,
    };
    RepositoryFactory.setEvidenceVault(mockVaultPass as never);
    const storyRepoWithVault = RepositoryFactory.getStoryRepository();

    const { approveAndPublishAutopilotRun } = await import('@/services/editorial/topic-autopilot');
    const pubRes = await approveAndPublishAutopilotRun(
      run.id,
      EDITOR_PRINCIPAL,
      storyRepoWithVault,
      store2,
      { vault: mockVaultPass as never, revalidatePath: () => {} },
    );
    expect(pubRes.decision.error).toBeUndefined();
    expect(pubRes.decision.allowed).toBe(true);
    expect(pubRes.run.stage).toBe('published');

    const pgStory = await client.query('SELECT status FROM public.stories WHERE id = $1', [run.storyId]);
    expect(pgStory.rows[0]?.status).toBe('published');
  });
});
