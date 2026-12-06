/**
 * SEC-003 Adversarial RPC Authorization Verification Suite
 *
 * Uses disposable EmbeddedPostgres across production baseline migrations (001..033)
 * and proposed migration 034_sec003_rpc_authorization_hardening.sql to verify:
 * 1. Pre-remediation exposure on public.increment_rate_limit(text, integer, integer).
 * 2. Post-remediation denial of anon & PUBLIC EXECUTE on all 7 functions.
 * 3. Non-breakage of anonymous public story reads after {public} -> authenticated policy scoping.
 * 4. Authenticated role boundaries (reporter vs owner/admin) and service_role access.
 * 5. Trigger execution (trg_stories_archive -> archive_story_version) continues to work.
 * 6. Search-path hardening resists pg_temp shadowing.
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

  -- Supabase-managed rls_auto_enable() stub matching production DDL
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

async function expectDenied(client: Client, role: string, sql: string, label: string, claims: Record<string, unknown> = {}) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL role ${role}`);
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await client.query(sql);
    assert(false, `${label} (expected denial, succeeded)`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    assert(msg.includes('permission denied') || msg.includes('only be called'), `${label} (${msg})`);
  } finally {
    await client.query('ROLLBACK');
  }
}

async function main() {
  const port = await freePort();
  const dbDir = path.join(os.tmpdir(), 'tbos-sec003-' + Date.now());
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir,
    port,
    user: 'postgres',
    password: 'sec003-test-pw',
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
    const baselineFiles = fs.readdirSync(migrationsDir)
      .filter((f) => /^\d{3}_.*\.sql$/.test(f) && f < '034_')
      .sort();

    for (const file of baselineFiles) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      await client.query(sql);
    }
    assert(baselineFiles.length === 33, `Applied production baseline 001..033 (${baselineFiles.length} files)`);

    // Grant table/sequence privileges to Supabase API roles (matching Supabase managed defaults)
    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role');

    // Pre-remediation: confirm anon can mutate rate_limit_buckets via increment_rate_limit
    await client.query('BEGIN');
    await client.query('SET LOCAL role anon');
    const preRl = await client.query(`SELECT * FROM public.increment_rate_limit('victim:ip:1.2.3.4', 60, 1)`);
    assert(preRl.rows[0]?.allowed === true && preRl.rows[0]?.current_count === 1, 'Pre-remediation: anon can execute increment_rate_limit and insert bucket');
    await client.query('COMMIT');

    // Pre-remediation: confirm trigger function cannot be called directly as RPC
    await expectDenied(client, 'anon', 'SELECT public.archive_story_version()', 'Pre-remediation: archive_story_version rejected as direct RPC');

    // Apply proposed migration 034
    const mig034 = fs.readFileSync(path.join(migrationsDir, '034_sec003_rpc_authorization_hardening.sql'), 'utf8');
    await client.query(mig034);
    assert(true, 'Applied 034_sec003_rpc_authorization_hardening.sql cleanly');

    // 1. Verify catalog ACLs: zero PUBLIC or anon EXECUTE on all 7 functions
    const aclRes = await client.query(`
      SELECT p.proname, p.prosecdef,
        has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS sr_exec
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('archive_story_version','current_app_role','increment_rate_limit','is_admin','is_editor','is_staff','rls_auto_enable')
      ORDER BY p.proname;
    `);
    for (const row of aclRes.rows) {
      assert(!row.pub_exec && !row.anon_exec, `${row.proname}: PUBLIC and anon EXECUTE are both false`);
      if (['is_admin', 'is_editor', 'is_staff'].includes(row.proname)) {
        assert(row.prosecdef === false, `${row.proname}: converted to SECURITY INVOKER`);
      }
      if (row.proname === 'increment_rate_limit') {
        assert(!row.auth_exec && row.sr_exec, 'increment_rate_limit: denied to authenticated, allowed to service_role');
      }
    }

    // 2. Adversarial anon RPC denial tests
    await expectDenied(client, 'anon', `SELECT * FROM public.increment_rate_limit('attacker:key', 60, 10)`, 'Post-remediation: anon denied on increment_rate_limit');
    await expectDenied(client, 'anon', 'SELECT public.current_app_role()', 'Post-remediation: anon denied on current_app_role');
    await expectDenied(client, 'anon', 'SELECT public.is_admin()', 'Post-remediation: anon denied on is_admin');
    await expectDenied(client, 'anon', 'SELECT public.is_editor()', 'Post-remediation: anon denied on is_editor');
    await expectDenied(client, 'anon', 'SELECT public.is_staff()', 'Post-remediation: anon denied on is_staff');

    // 3. Seed published + draft stories and verify anon can still read published stories
    const storyId = '11111111-1111-4111-8111-111111111111';
    const reporterId = '22222222-2222-4222-8222-222222222222';
    const ownerId = '33333333-3333-4333-8333-333333333333';

    await client.query(`INSERT INTO public.stories (id, slug, title, status, is_test_artifact, version, published_at) VALUES ($1, 'pub-story', 'Published', 'published', false, 1, now())`, [storyId]);
    await client.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'rep@test.local'), ($2, 'own@test.local')`, [reporterId, ownerId]);
    await client.query(`INSERT INTO public.user_roles (user_id, role, status) VALUES ($1, 'reporter', 'active'), ($2, 'owner', 'active')`, [reporterId, ownerId]);

    await client.query('BEGIN');
    await client.query('SET LOCAL role anon');
    const anonStories = await client.query(`SELECT slug FROM public.stories`);
    assert(anonStories.rows.length === 1 && anonStories.rows[0].slug === 'pub-story', 'Anon can still read published stories after policy scoping');
    await client.query('COMMIT');

    // 4. Authenticated reporter cannot escalate or call increment_rate_limit
    await expectDenied(client, 'authenticated', `SELECT * FROM public.increment_rate_limit('rep:key', 60, 10)`, 'Authenticated reporter denied on increment_rate_limit', { sub: reporterId });
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId, user_metadata: { role: 'owner' } })]);
    const repCheck = await client.query('SELECT public.current_app_role() AS r, public.is_staff() AS s, public.is_editor() AS e, public.is_admin() AS a');
    assert(repCheck.rows[0].r === 'reporter' && repCheck.rows[0].s === true && repCheck.rows[0].e === false && repCheck.rows[0].a === false, 'Authenticated reporter role boundaries preserved (cannot spoof owner)');
    await client.query('COMMIT');

    // 5. Authenticated owner retains admin/editor/staff capabilities
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: ownerId })]);
    const ownCheck = await client.query('SELECT public.is_admin() AS a, public.is_editor() AS e, public.is_staff() AS s');
    assert(ownCheck.rows[0].a === true && ownCheck.rows[0].e === true && ownCheck.rows[0].s === true, 'Authenticated owner retains admin/editor/staff access');
    await client.query('COMMIT');

    // 6. service_role can call increment_rate_limit and story update triggers archive_story_version
    await client.query('BEGIN');
    await client.query('SET LOCAL role service_role');
    const srRl = await client.query(`SELECT * FROM public.increment_rate_limit('svc:key', 60, 5)`);
    assert(srRl.rows[0]?.allowed === true && srRl.rows[0]?.current_count === 1, 'service_role can execute increment_rate_limit');
    await client.query(`UPDATE public.stories SET title = 'Published v2', version = 2 WHERE id = $1`, [storyId]);
    await client.query('COMMIT');

    const archRes = await client.query(`SELECT count(*)::int AS cnt FROM audit.story_versions WHERE story_id = $1`, [storyId]);
    assert(archRes.rows[0].cnt === 1, 'Trigger trg_stories_archive -> archive_story_version() still archives on update');

    // 7. Search-path hardening: pg_temp.user_roles shadowing cannot hijack current_app_role()
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE user_roles (user_id uuid, role text, status text)');
    await client.query(`INSERT INTO pg_temp.user_roles VALUES ($1, 'owner', 'active')`, [reporterId]);
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId })]);
    const shadowCheck = await client.query('SELECT public.current_app_role() AS r');
    assert(shadowCheck.rows[0].r === 'reporter', 'Search-path hardening prevents pg_temp.user_roles shadowing');
    await client.query('COMMIT');

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
