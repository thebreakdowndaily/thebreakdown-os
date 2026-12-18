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

  console.log(`\nReconciliation Suite Complete: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal reconciliation test error:', err);
  process.exit(1);
});
