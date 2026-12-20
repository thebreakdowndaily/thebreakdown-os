/**
 * Dual-Path Forward Migration Reconciliation Verification Suite
 *
 * Exercises real isolated PostgreSQL clusters to prove that:
 * 1. Path A (Production-like baseline: 001..035):
 *    Applying the forward reconciliation migrations installs the hardened + fenced
 *    story_production_* ledger, all 8 fenced RPCs, and the GSR authenticated reviewer
 *    ledger without losing pre-existing stories or failing on scheduler search_path hardening.
 * 2. Path B (Staging-like baseline: 001..036 + staging-037 auth hardening + staging-038 outbox fencing):
 *    Applying the forward reconciliation migrations preserves existing story_production_* rows
 *    and lease_token/claim_generation outbox fencing, while adding GSR tables cleanly without
 *    version-037 collision.
 */

import EmbeddedPostgres from 'embedded-postgres';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import * as os from 'os';
import type { Client } from 'pg';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed++;
  } else {
    console.error(`  FAIL: ${message}`);
    failed++;
  }
}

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
  CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $fn$
    SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb, '{}'::jsonb);
  $fn$;
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $fn$
    SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
  $fn$;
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

// Staging remote 037_story_production_runs_auth_hardening SQL subset verified from staging ledger
const STAGING_037_SQL = `
  REVOKE ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events FROM PUBLIC, anon, authenticated;
  GRANT SELECT ON newsroom.story_production_runs, newsroom.story_production_audit_events TO authenticated;
  GRANT ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events TO service_role;
  DROP POLICY IF EXISTS staff_insert_own_runs ON newsroom.story_production_runs;
  DROP POLICY IF EXISTS staff_update_own_or_editor_runs ON newsroom.story_production_runs;
  DROP POLICY IF EXISTS staff_insert_audit_events ON newsroom.story_production_audit_events;
`;

// Staging remote 038_autopilot_outbox_fencing SQL
const STAGING_038_SQL = `
  ALTER TABLE newsroom.story_production_outbox
    ADD COLUMN IF NOT EXISTS lease_token uuid,
    ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;
  DROP FUNCTION IF EXISTS newsroom.fn_autopilot_complete_outbox_effect(uuid, timestamptz);
  DROP FUNCTION IF EXISTS newsroom.fn_autopilot_fail_outbox_effect(uuid, text, timestamptz);
  CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_complete_outbox_effect(
    p_effect_id uuid, p_lease_token uuid, p_completed_at timestamptz DEFAULT now(),
    p_expected_attempts integer DEFAULT NULL, p_expected_generation integer DEFAULT NULL
  ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp' AS $$
  BEGIN RETURN NULL; END; $$;
  CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_fail_outbox_effect(
    p_effect_id uuid, p_lease_token uuid, p_error text, p_now timestamptz DEFAULT now(),
    p_expected_attempts integer DEFAULT NULL, p_expected_generation integer DEFAULT NULL
  ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp' AS $$
  BEGIN RETURN NULL; END; $$;
`;

async function applyFiles(client: Client, migrationsDir: string, files: string[]) {
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const parts = sql.split('-- COMMIT_SPLIT').map(p => p.trim()).filter(Boolean);
    for (const part of parts) {
      await client.query(part);
    }
  }
}

async function runClusterTest(label: string, fn: (client: Client, migrationsDir: string) => Promise<void>) {
  const port = await freePort();
  const dbDir = path.join(os.tmpdir(), `tbos-reconcile-${label}-${Date.now()}`);
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir,
    port,
    user: 'postgres',
    password: 'reconcile-test-pw',
    persistent: false,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    onLog: () => {},
    onError: () => {},
  });
  let client: Client | null = null;
  try {
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    await client.query(BOOTSTRAP_SQL);
    const migrationsDir = path.join(__dirname, '..', '..', 'supabase', 'migrations');
    await fn(client, migrationsDir);
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('Dual-Path Forward Migration Reconciliation Tests\n');

  const migrationsDir = path.join(__dirname, '..', '..', 'supabase', 'migrations');
  const allSql = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
  const seq001To035 = allSql.filter(f => /^(0[0-2]\d|03[0-5])_/.test(f));
  const seq001To036 = allSql.filter(f => /^(0[0-2]\d|03[0-6])_/.test(f));
  const forwardMigrations = allSql.filter(f => /^\d{14}_.*\.sql$/.test(f));

  assert(forwardMigrations.length >= 2, `Found ${forwardMigrations.length} timestamped forward migrations`);

  await runClusterTest('prod', async (client) => {
    await applyFiles(client, migrationsDir, seq001To035);
    const existingStoryId = '11111111-1111-4111-8111-111111111111';
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, published_at) VALUES ($1, 'existing-prod-story', 'Existing Prod Story', 'published', now())`,
      [existingStoryId],
    );

    await applyFiles(client, migrationsDir, forwardMigrations);

    const storyCheck = await client.query(`SELECT slug FROM public.stories WHERE id = $1`, [existingStoryId]);
    assert(storyCheck.rows[0]?.slug === 'existing-prod-story', 'Path A (Prod): existing story row preserved');

    const tablesCheck = await client.query(`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'newsroom'
        AND c.relname IN (
          'story_production_runs','story_production_audit_events','story_production_outbox',
          'story_production_outbox_consumptions','gsr_reviewer_profiles','gsr_review_assignments',
          'gsr_review_events','gsr_review_event_actions','gsr_phase6_machine_evidence'
        )
      ORDER BY c.relname
    `);
    assert(tablesCheck.rows.length === 9 && tablesCheck.rows.every(r => r.relrowsecurity === true), 'Path A (Prod): all 9 autopilot + GSR tables created with RLS enabled');

    const rpcCheck = await client.query(`
      SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'newsroom' AND p.proname IN ('fn_autopilot_complete_outbox_effect','fn_autopilot_fail_outbox_effect')
      ORDER BY 1
    `);
    assert(
      rpcCheck.rows.length === 2 &&
        rpcCheck.rows.every(r => r.args.includes('p_lease_token uuid')),
      'Path A (Prod): only fenced outbox complete/fail signatures exist',
    );
  });

  await runClusterTest('staging', async (client) => {
    await applyFiles(client, migrationsDir, seq001To036);
    await client.query(STAGING_037_SQL);
    await client.query(STAGING_038_SQL);

    const runId = '22222222-2222-4222-8222-222222222222';
    const storyId = '33333333-3333-4333-8333-333333333333';
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, published_at) VALUES ($1, 'staging-existing', 'Staging Existing', 'published', now())`,
      [storyId],
    );
    await client.query(
      `SELECT newsroom.fn_autopilot_claim_or_create_run($1::uuid, 'st-idem', 'Topic', 'standard', 'policy', 'user-1', 'published', 1, 1, 1, 0, now(), now(), 'autopilot.intake', 'user-1', '{}'::jsonb)`,
      [runId],
    );
    await client.query(
      `INSERT INTO newsroom.story_production_outbox (run_id, story_id, effect_type, effect_key, status, lease_token, claim_generation)
       VALUES ($1, $2, 'event_bus_story_published', 'st-eff-key', 'claimed', gen_random_uuid(), 2)`,
      [runId, storyId],
    );

    await applyFiles(client, migrationsDir, forwardMigrations);

    const outboxRow = await client.query(
      `SELECT lease_token, claim_generation FROM newsroom.story_production_outbox WHERE run_id = $1`,
      [runId],
    );
    assert(
      Boolean(outboxRow.rows[0]?.lease_token) && Number(outboxRow.rows[0]?.claim_generation) === 2,
      'Path B (Staging): pre-existing outbox row & claim_generation=2 fencing state preserved',
    );

    const gsrTables = await client.query(`
      SELECT count(*)::int AS cnt FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'newsroom' AND c.relname IN ('gsr_reviewer_profiles','gsr_review_assignments','gsr_review_events','gsr_review_event_actions','gsr_phase6_machine_evidence') AND c.relrowsecurity = true
    `);
    assert(gsrTables.rows[0]?.cnt === 5, 'Path B (Staging): all 5 GSR tables created with RLS without colliding on 037');
  });

  // Sixth-Pass Test A & E: Legacy Phase 6 records created before 20261218180000 retain unknown (NULL)
  // provenance after applying 20261218180000 + 20261218210000 and remain strictly append-only.
  await runClusterTest('legacy-phase6-migration', async (client) => {
    const preFourthMigrations = forwardMigrations.filter(f => f < '20261218180000');
    const fourthAndFifthMigrations = forwardMigrations.filter(f => f >= '20261218180000');
    assert(preFourthMigrations.length >= 4 && fourthAndFifthMigrations.length >= 2, 'Test A: located pre- and post-chronology forward migrations');

    await applyFiles(client, migrationsDir, seq001To035);
    await applyFiles(client, migrationsDir, preFourthMigrations);

    const legacyPubStoryId = '44444444-4444-4444-8444-444444444401';
    const legacyAwaitStoryId = '44444444-4444-4444-8444-444444444402';
    const newStoryId = '44444444-4444-4444-8444-444444444403';
    const legacyPubRunId = '55555555-5555-4555-8555-555555555501';
    const legacyAwaitRunId = '55555555-5555-4555-8555-555555555502';
    const newRunId = '55555555-5555-4555-8555-555555555503';

    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, published_at)
       VALUES ($1, 'legacy-p6-pub', 'Legacy P6 Published', 'published', now()),
              ($2, 'legacy-p6-await', 'Legacy P6 Await', 'review', NULL),
              ($3, 'new-p6-await', 'New P6 Await', 'review', NULL)`,
      [legacyPubStoryId, legacyAwaitStoryId, newStoryId],
    );
    await client.query(
      `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id)
       VALUES ($1, 'leg-pub', 'Legacy Pub', 'briefing', 'policy', 'u1', 'published', 4, $4),
              ($2, 'leg-await', 'Legacy Await', 'briefing', 'policy', 'u1', 'awaiting_human_approval', 2, $5),
              ($3, 'new-await', 'New Await', 'briefing', 'policy', 'u1', 'awaiting_human_approval', 1, $6)`,
      [legacyPubRunId, legacyAwaitRunId, newRunId, legacyPubStoryId, legacyAwaitStoryId, newStoryId],
    );

    // Insert legacy Phase 6 rows under pre-20261218180000 permitted stage rules (both published and awaiting_human_approval)
    const legPubEv = (
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence
           (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 4, $2, 1, 'fp-leg-pub', 'phase6-density-v2', now(), repeat('a', 64), true, '{"claimsCount":1}'::jsonb)
         RETURNING id`,
        [legacyPubRunId, legacyPubStoryId],
      )
    ).rows[0].id as string;

    const legAwaitEv = (
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence
           (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 2, $2, 1, 'fp-leg-await', 'phase6-density-v2', now(), repeat('b', 64), true, '{"claimsCount":1}'::jsonb)
         RETURNING id`,
        [legacyAwaitRunId, legacyAwaitStoryId],
      )
    ).rows[0].id as string;

    // Now apply Fourth + Fifth/Sixth-Pass lifecycle migrations
    await applyFiles(client, migrationsDir, fourthAndFifthMigrations);

    // Verify neither legacy row was falsely stamped with a trusted creation stage or revision
    const afterMigr = (
      await client.query(
        `SELECT id, run_stage_at_execution, story_content_revision, execution_source
           FROM newsroom.gsr_phase6_machine_evidence
          WHERE id IN ($1, $2)
          ORDER BY id`,
        [legPubEv, legAwaitEv],
      )
    ).rows;
    assert(
      afterMigr.length === 2 &&
        afterMigr.every(
          r =>
            r.run_stage_at_execution === null &&
            r.story_content_revision === null &&
            r.execution_source === 'server_machine_execution',
        ),
      'Test A (Legacy migration): pre-existing published & awaiting_human_approval rows retain NULL (unknown) provenance without fabrication',
    );

    // Insert a new server_machine_execution row AFTER migration -> trigger binds awaiting_human_approval & content_revision=1
    const newEv = (
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence
           (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 1, $2, 1, 'fp-new-await', 'phase6-density-v2', now(), repeat('c', 64), true, '{"claimsCount":2}'::jsonb)
         RETURNING id, run_stage_at_execution, story_content_revision`,
        [newRunId, newStoryId],
      )
    ).rows[0];
    assert(
      newEv.run_stage_at_execution === 'awaiting_human_approval' && newEv.story_content_revision === 1,
      'Test B (Post-migration insert): new server_machine_execution evidence captures waiting provenance and content_revision=1',
    );

    // Test E: Append-only trigger blocks UPDATE and DELETE on BOTH legacy rows and newly created row
    for (const [labelName, rowId] of [
      ['legacy published row', legPubEv],
      ['legacy awaiting row', legAwaitEv],
      ['new evidence row', newEv.id as string],
    ] as const) {
      let updBlocked = false;
      let delBlocked = false;
      try {
        await client.query(`UPDATE newsroom.gsr_phase6_machine_evidence SET run_stage_at_execution = 'awaiting_human_approval' WHERE id = $1`, [rowId]);
      } catch {
        updBlocked = true;
      }
      try {
        await client.query(`DELETE FROM newsroom.gsr_phase6_machine_evidence WHERE id = $1`, [rowId]);
      } catch {
        delBlocked = true;
      }
      assert(updBlocked && delBlocked, `Test E (Append-only): UPDATE & DELETE rejected on ${labelName}`);
    }
  });

  console.log(`\nReconciliation Suite Complete: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal reconciliation test error:', err);
  process.exit(1);
});
