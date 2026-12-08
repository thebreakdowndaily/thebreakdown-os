/**
 * Issue #156 (Wave 4: F-06) — Outbox Lease Fencing, Consumer Receipts, EventBus & ISR Error Propagation
 *
 * Exercises real EmbeddedPostgres (migrations 001..038), SupabaseTopicAutopilotStore,
 * EventBus.publishAsync, dispatchDurableOutboxEffects, and recoverPendingAutopilotOutbox
 * across all 12 mandatory concurrency, lease-fencing, crash, and delivery scenarios.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import EmbeddedPostgres from 'embedded-postgres';
import crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Client } from 'pg';
import type { Principal } from '@/features/auth/principal';
import type { Story } from '@/types/canonical';
import { MemoryStoryService } from '@/services/repositories/memory/story';
import {
  AutopilotPersistenceError,
  buildPublicationOutboxEffects,
  dispatchDurableOutboxEffects,
  recoverPendingAutopilotOutbox,
  SupabaseTopicAutopilotStore,
} from '@/services/editorial/topic-autopilot';
import { eventBus } from '@/lib/events/event-bus';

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
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOLOGIN NOINHERIT; END IF;
  END $$;
  CREATE SCHEMA IF NOT EXISTS auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $fn$ SELECT '{}'::jsonb; $fn$;
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $fn$ SELECT NULL::uuid; $fn$;
  CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY, email text, raw_app_meta_data jsonb DEFAULT '{}'::jsonb);
  GRANT SELECT ON auth.users TO anon, authenticated, service_role;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE SCHEMA IF NOT EXISTS storage;
  GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
  CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);
  CREATE TABLE IF NOT EXISTS storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets(id), name text, owner uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), metadata jsonb);
  ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon, authenticated, service_role;
  CREATE OR REPLACE FUNCTION public.rls_auto_enable() RETURNS event_trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog' AS $fn$ BEGIN RETURN; END; $fn$;
`;

function createPgStoreClient(client: Client) {
  const fromTable = (schemaName: string, tableName: string) => {
    const filters: Array<[string, unknown]> = [];
    let orderCol: string | null = null;
    let orderAsc = true;
    let limitVal: number | null = null;
    const execSelect = async (single: boolean) => {
      const where = filters.map(([col], i) => `${col} = $${i + 1}`).join(' AND ');
      const vals = filters.map(([, v]) => v);
      const orderSql = orderCol ? ` ORDER BY ${orderCol} ${orderAsc ? 'ASC' : 'DESC'}` : '';
      const limitSql = limitVal !== null ? ` LIMIT ${limitVal}` : '';
      const res = await client.query(
        `SELECT * FROM ${schemaName}.${tableName}${where ? ` WHERE ${where}` : ''}${orderSql}${limitSql}`,
        vals,
      );
      if (single && res.rows.length === 0) return { data: null, error: { code: 'PGRST116', message: 'Not found' } };
      return { data: single ? res.rows[0] : res.rows, error: null };
    };
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => { filters.push([col, val]); return builder; },
      order: (col: string, opts?: { ascending?: boolean }) => { orderCol = col; orderAsc = opts?.ascending ?? true; return builder; },
      limit: (n: number) => { limitVal = n; return execSelect(false); },
      single: () => execSelect(true),
      maybeSingle: async () => {
        const res = await execSelect(false);
        const rows = Array.isArray(res.data) ? res.data : [];
        return { data: rows[0] ?? null, error: null };
      },
      then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) => execSelect(false).then(resolve, reject),
    };
    return builder;
  };

  return {
    schema: (schemaName: string) => ({
      from: (tableName: string) => fromTable(schemaName, tableName),
      rpc: async (fnName: string, params: Record<string, unknown>) => {
        try {
          if (fnName === 'fn_autopilot_claim_or_create_run') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_claim_or_create_run($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::timestamptz,$13::timestamptz,$14,$15,$16::jsonb) AS res`,
              [
                params.p_id, params.p_idempotency_key, params.p_topic, params.p_story_type,
                params.p_category, params.p_requested_by, params.p_stage, params.p_attempts,
                params.p_sources_count, params.p_claims_count, params.p_contradictions_count,
                params.p_created_at, params.p_updated_at, params.p_event_type, params.p_actor_id,
                JSON.stringify(params.p_payload ?? {}),
              ],
            );
            return { data: res.rows[0]?.res, error: null };
          }
          if (fnName === 'fn_autopilot_transition_run') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_transition_run($1::uuid,$2,$3::jsonb,$4,$5,$6,$7,$8::jsonb,$9::timestamptz,$10::jsonb) AS res`,
              [
                params.p_run_id, params.p_expected_version, JSON.stringify(params.p_patch ?? {}),
                params.p_event_type, params.p_actor_id, params.p_from_stage, params.p_to_stage,
                JSON.stringify(params.p_payload ?? {}), params.p_created_at,
                params.p_outbox_effects ? JSON.stringify(params.p_outbox_effects) : null,
              ],
            );
            return { data: res.rows[0]?.res, error: null };
          }
          if (fnName === 'fn_autopilot_claim_outbox_effects') {
            const res = await client.query(
              `SELECT * FROM ${schemaName}.fn_autopilot_claim_outbox_effects($1::uuid,$2::integer,$3::timestamptz)`,
              [params.p_run_id, params.p_lease_seconds, params.p_now],
            );
            return { data: res.rows, error: null };
          }
          if (fnName === 'fn_autopilot_claim_pending_outbox_batch') {
            const res = await client.query(
              `SELECT * FROM ${schemaName}.fn_autopilot_claim_pending_outbox_batch($1::integer,$2::integer,$3::timestamptz)`,
              [params.p_limit, params.p_lease_seconds, params.p_now],
            );
            return { data: res.rows, error: null };
          }
          if (fnName === 'fn_autopilot_complete_outbox_effect') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_complete_outbox_effect($1::uuid,$2::uuid,$3::timestamptz,$4::integer,$5::integer) AS res`,
              [
                params.p_effect_id, params.p_lease_token, params.p_completed_at,
                params.p_expected_attempts, params.p_expected_generation,
              ],
            );
            return { data: res.rows[0]?.res ?? null, error: null };
          }
          if (fnName === 'fn_autopilot_fail_outbox_effect') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_fail_outbox_effect($1::uuid,$2::uuid,$3,$4::timestamptz,$5::integer,$6::integer) AS res`,
              [
                params.p_effect_id, params.p_lease_token, params.p_error, params.p_now,
                params.p_expected_attempts, params.p_expected_generation,
              ],
            );
            return { data: res.rows[0]?.res ?? null, error: null };
          }
          if (fnName === 'fn_autopilot_requeue_outbox_effect') {
            const res = await client.query(
              `SELECT ${schemaName}.fn_autopilot_requeue_outbox_effect($1::uuid,$2,$3::timestamptz) AS res`,
              [params.p_effect_id, params.p_actor_id, params.p_now],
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

const EDITOR: Principal = {
  userId: '00000000-0000-4000-8000-0000000000e1',
  role: 'editor',
  name: 'Editor',
  email: 'editor@thebreakdown.in',
  status: 'active',
  isAuthenticated: true,
};

function makeStory(id: string): Story {
  const now = '2026-12-08T12:00:00.000Z';
  return {
    id,
    version: 1,
    slug: `story-${id.slice(0, 8)}`,
    title: 'Outbox Fencing Test Story',
    headline: 'Outbox Fencing Test Story',
    summary: 'Summary',
    heroImage: '/images/stories/india-us-steel.webp',
    author: EDITOR.userId,
    category: 'economy',
    status: 'published',
    publicationStatus: 'published',
    storyType: 'standard',
    evidenceScore: 90,
    readingTime: 2,
    publishedAt: now,
    createdAt: now,
    updatedAt: now,
    tags: [],
    blocks: [],
    sources: [],
    claims: [],
    timeline: [],
    faq: [],
    charts: [],
    relatedStoryIds: [],
    relatedEntityIds: [],
    relatedTopicIds: [],
  };
}

async function seedPublishedRunWithOutbox(store: SupabaseTopicAutopilotStore, storyRepo: MemoryStoryService, suffix: string) {
  const runId = crypto.randomUUID();
  const storyId = crypto.randomUUID();
  const story = makeStory(storyId);
  const { issuePublicationToken } = await import('@/lib/editorial/publication-token');
  await storyRepo.saveStory(story, { publicationToken: issuePublicationToken(storyId) });
  const t0 = '2026-12-08T12:00:00.000Z';
  const { run } = await store.claimOrCreateRun(
    {
      id: runId,
      idempotencyKey: `idem-${suffix}-${runId}`,
      topic: `Topic ${suffix}`,
      storyType: 'standard',
      category: 'economy',
      requestedBy: EDITOR.userId,
      stage: 'publishing',
      version: 1,
      attempts: 1,
      sourcesCount: 1,
      claimsCount: 1,
      contradictionsCount: 0,
      storyId,
      storySlug: story.slug,
      createdAt: t0,
      updatedAt: t0,
    },
    { runId, eventType: 'autopilot.intake', actorId: EDITOR.userId, fromStage: null, toStage: 'intake', createdAt: t0 },
  );
  const published = await store.transitionRun(
    run.id,
    run.version,
    { stage: 'published', publishedAt: t0 },
    { runId: run.id, eventType: 'autopilot.published', actorId: EDITOR.userId, fromStage: 'publishing', toStage: 'published', createdAt: t0 },
    buildPublicationOutboxEffects(run.id, story, EDITOR),
  );
  return { run: published, story };
}

describe('Issue #156 Wave 4 (F-06): Outbox Lease Fencing, Receipts, EventBus & ISR', () => {
  let pg: EmbeddedPostgres;
  let client: Client;
  let dbDir: string;

  beforeAll(async () => {
    const port = await freePort();
    dbDir = path.join(os.tmpdir(), `tbos-wave4-outbox-pg-${Date.now()}`);
    pg = new EmbeddedPostgres({
      databaseDir: dbDir,
      port,
      user: 'postgres',
      password: 'wave4-test-pw',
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
    const files = fs.readdirSync(migrationsDir).filter((f) => /^\d{3}_.*\.sql$/.test(f)).sort();
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const parts = sql.split('-- COMMIT_SPLIT').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) await client.query(part);
    }
  }, 120_000);

  afterAll(async () => {
    eventBus.clear();
    if (client) await client.end().catch(() => {});
    if (pg) await pg.stop().catch(() => {});
    if (dbDir && fs.existsSync(dbDir)) fs.rmSync(dbDir, { recursive: true, force: true });
  });

  it('enforces concurrent claim exclusion, lease expiry reclaim, stale-worker complete/fail rejection, and SQL/TS lease bounds', async () => {
    const workerA = new SupabaseTopicAutopilotStore(createPgStoreClient(client) as never);
    const workerB = new SupabaseTopicAutopilotStore(createPgStoreClient(client) as never);
    const storyRepo = new MemoryStoryService();
    const { run } = await seedPublishedRunWithOutbox(workerA, storyRepo, 'fencing');

    // 5. Lease duration validation: null -> 60s bounded default; 0, negative, >3600 rejected in SQL & TS
    await expect(workerA.claimOutboxEffects(run.id, { leaseSeconds: 0 })).rejects.toThrow(AutopilotPersistenceError);
    await expect(workerA.claimOutboxEffects(run.id, { leaseSeconds: -10 })).rejects.toThrow(AutopilotPersistenceError);
    await expect(workerA.claimOutboxEffects(run.id, { leaseSeconds: 7200 })).rejects.toThrow(AutopilotPersistenceError);

    // SQL-level NULL p_lease_seconds defaults to bounded 60s (never NULL lease_expires_at), and <=0 / >3600 raise
    await expect(
      client.query('SELECT * FROM newsroom.fn_autopilot_claim_outbox_effects($1::uuid, 0, now())', [run.id]),
    ).rejects.toThrow(/Invalid outbox lease duration/);
    await expect(
      client.query('SELECT * FROM newsroom.fn_autopilot_claim_outbox_effects($1::uuid, 3601, now())', [run.id]),
    ).rejects.toThrow(/Invalid outbox lease duration/);

    const t0 = new Date('2026-12-08T12:00:00.000Z');
    // 1. Two workers concurrently claiming the same run -> only one claims both effects
    const [claimA, claimB] = await Promise.all([
      workerA.claimOutboxEffects(run.id, { leaseSeconds: 5, now: t0 }),
      workerB.claimOutboxEffects(run.id, { leaseSeconds: 5, now: t0 }),
    ]);
    expect(claimA.length + claimB.length).toBe(2);
    const firstOwner = claimA.length === 2 ? workerA : workerB;
    const claimedA = claimA.length === 2 ? claimA : claimB;
    expect(claimedA[0].leaseToken).toBeDefined();
    expect(claimedA[0].claimGeneration).toBe(1);

    // Explicit NULL p_lease_seconds in SQL produces finite 60s lease (verified via claimPendingOutboxBatch on fresh row)
    const { run: nullLeaseRun } = await seedPublishedRunWithOutbox(workerA, storyRepo, 'null-lease');
    const nullSqlRes = await client.query(
      'SELECT * FROM newsroom.fn_autopilot_claim_outbox_effects($1::uuid, NULL, $2::timestamptz)',
      [nullLeaseRun.id, t0.toISOString()],
    );
    expect(nullSqlRes.rows).toHaveLength(2);
    expect(nullSqlRes.rows[0].lease_expires_at).not.toBeNull();
    await client.query('DELETE FROM newsroom.story_production_outbox WHERE run_id = $1', [nullLeaseRun.id]);

    // 2. Worker A lease expires (t0 + 6s); Worker B reclaims with new leaseToken & claimGeneration = 2
    const tExpired = new Date('2026-12-08T12:00:06.000Z');
    const reclaimedB = await workerB.claimOutboxEffects(run.id, { leaseSeconds: 30, now: tExpired });
    expect(reclaimedB).toHaveLength(2);
    expect(reclaimedB[0].claimGeneration).toBe(2);
    expect(reclaimedB[0].attempts).toBe(2);
    expect(reclaimedB[0].leaseToken).not.toBe(claimedA[0].leaseToken);

    // 3. Stale Worker A attempts completion with old leaseToken/attempts/generation -> rejected (returns undefined)
    const staleComplete = await firstOwner.completeOutboxEffect(claimedA[0].id, tExpired, {
      leaseToken: claimedA[0].leaseToken,
      expectedAttempts: claimedA[0].attempts,
      expectedGeneration: claimedA[0].claimGeneration,
    });
    expect(staleComplete).toBeUndefined();

    // 4. Stale Worker A attempts failure with old leaseToken/attempts/generation -> rejected (returns undefined)
    const staleFail = await firstOwner.failOutboxEffect(claimedA[1].id, 'stale failure', tExpired, {
      leaseToken: claimedA[1].leaseToken,
      expectedAttempts: claimedA[1].attempts,
      expectedGeneration: claimedA[1].claimGeneration,
    });
    expect(staleFail).toBeUndefined();

    // Current owner Worker B completes both effects cleanly
    for (const eff of reclaimedB) {
      const completed = await workerB.completeOutboxEffect(eff.id, new Date('2026-12-08T12:00:07.000Z'), {
        leaseToken: eff.leaseToken,
        expectedAttempts: eff.attempts,
        expectedGeneration: eff.claimGeneration,
      });
      expect(completed?.status).toBe('completed');
    }
    expect((await workerB.getById(run.id))?.postEffectsCompletedAt).toBeDefined();
  });

  it('propagates partial EventBus subscriber failures without duplicating completed subscribers, and propagates/retries ISR failures', async () => {
    eventBus.clear();
    const store = new SupabaseTopicAutopilotStore(createPgStoreClient(client) as never);
    const storyRepo = new MemoryStoryService();
    const { run, story } = await seedPublishedRunWithOutbox(store, storyRepo, 'bus-isr');

    let sub1Calls = 0;
    let sub2Calls = 0;
    let failSub2 = true;
    const unsub1 = eventBus.subscribe('story:published', async () => {
      await Promise.resolve();
      sub1Calls++;
    });
    const unsub2 = eventBus.subscribe('story:published', async () => {
      await Promise.resolve();
      sub2Calls++;
      if (failSub2) throw new Error('Webhook subscriber timeout');
    });

    let isrFail = true;
    let isrCalls = 0;
    const revalidatePath = async (p: string) => {
      isrCalls++;
      if (isrFail && p === '/stories') throw new Error('Edge cache purge 503');
    };

    try {
      // 9 & 10. Both EventBus (partial subscriber failure) and ISR failure propagate; neither is swallowed
      await expect(
        dispatchDurableOutboxEffects(run, story, EDITOR, store, undefined, { revalidatePath }),
      ).rejects.toThrow(/Webhook subscriber timeout.*Edge cache purge 503/);

      expect(sub1Calls).toBe(1);
      expect(sub2Calls).toBe(1);
      expect(isrCalls).toBe(2); // '/' succeeded, '/stories' threw

      // 8 & 9 & 10. Retry: sub1 is NOT duplicated; sub2 succeeds; ISR retries and succeeds; receipts recorded
      failSub2 = false;
      isrFail = false;
      const recovered = await dispatchDurableOutboxEffects(run, story, EDITOR, store, undefined, { revalidatePath });
      expect(sub1Calls).toBe(1);
      expect(sub2Calls).toBe(2);
      expect(recovered.postEffectsCompletedAt).toBeDefined();

      const receipts = await client.query(
        'SELECT consumer_name FROM newsroom.story_production_outbox_consumptions WHERE run_id = $1 ORDER BY consumer_name',
        [run.id],
      );
      expect(receipts.rows.map((r) => r.consumer_name)).toEqual([
        'autopilot:event_bus_story_published',
        'autopilot:isr_revalidate_paths',
      ]);

      // Duplicate receipt recording returns false
      const dupReceipt = await store.recordConsumerReceipt(
        'autopilot:event_bus_story_published',
        `autopilot:${run.id}:event_bus_story_published:${story.id}`,
        run.id,
      );
      expect(dupReceipt).toBe(false);
    } finally {
      unsub1();
      unsub2();
      eventBus.clear();
    }
  });

  it('handles crash after claim, crash after side effect before complete, max-attempt DLQ, and requeue invalidating prior workers', async () => {
    const store = new SupabaseTopicAutopilotStore(createPgStoreClient(client) as never);
    const storyRepo = new MemoryStoryService();
    const { run, story } = await seedPublishedRunWithOutbox(store, storyRepo, 'dlq-requeue');

    // 6. Worker crash immediately after claiming -> lease expires -> recovered
    const t0 = new Date('2026-12-08T13:00:00.000Z');
    const crashedClaim = await store.claimOutboxEffects(run.id, { leaseSeconds: 5, now: t0 });
    expect(crashedClaim).toHaveLength(2);

    // 7. Worker crash after side effect (receipt recorded) before complete -> retry deduplicates via receipt
    const firstEff = crashedClaim[0];
    expect(await store.recordConsumerReceipt('test-consumer', firstEff.effectKey, run.id, t0)).toBe(true);

    // 11. Exhaust remaining 4 attempts (attempts 2..5) -> transitions to dead_letter
    let tStep = new Date('2026-12-08T13:00:10.000Z');
    for (let i = 2; i <= 5; i++) {
      const summary = await recoverPendingAutopilotOutbox(storyRepo, store, {
        now: tStep,
        dispatchEffect: async () => {
          throw new Error(`boom-${i}`);
        },
      });
      if (i === 5) expect(summary.deadLettered).toBe(2);
      tStep = new Date(tStep.getTime() + 10_000);
    }

    const dlq = await store.listDeadLetterOutboxEffects();
    const dlqForRun = dlq.filter((e) => e.runId === run.id);
    expect(dlqForRun).toHaveLength(2);
    expect(dlqForRun[0].attempts).toBe(5);
    const oldGeneration = dlqForRun[0].claimGeneration!;

    // 12. Manual requeue resets attempts=0, status='pending', increments claim_generation on next claim; old worker cannot ack
    for (const eff of dlqForRun) {
      const requeued = await store.requeueOutboxEffect(eff.id, EDITOR.userId, tStep);
      expect(requeued?.status).toBe('pending');
      expect(requeued?.attempts).toBe(0);
    }

    // Old worker attempting complete/fail with pre-requeue token/generation is rejected
    expect(
      await store.completeOutboxEffect(firstEff.id, tStep, {
        leaseToken: firstEff.leaseToken,
        expectedAttempts: firstEff.attempts,
        expectedGeneration: firstEff.claimGeneration,
      }),
    ).toBeUndefined();

    // New recovery claim gets claimGeneration > oldGeneration and completes cleanly
    const tRecover = new Date(tStep.getTime() + 1000);
    const newClaim = await store.claimOutboxEffects(run.id, { leaseSeconds: 30, now: tRecover });
    expect(newClaim).toHaveLength(2);
    expect(newClaim[0].claimGeneration).toBe(oldGeneration + 1);
    for (const eff of newClaim) {
      // Consumer receipt check prevents duplicate side effect
      const firstDelivery = await store.recordConsumerReceipt('test-consumer', eff.effectKey, run.id, tRecover);
      if (eff.id === firstEff.id) expect(firstDelivery).toBe(false);
      await store.completeOutboxEffect(eff.id, new Date(tRecover.getTime() + 500), {
        leaseToken: eff.leaseToken,
        expectedAttempts: eff.attempts,
        expectedGeneration: eff.claimGeneration,
      });
    }
    expect((await store.getById(run.id))?.postEffectsCompletedAt).toBeDefined();
  });
});
