/**
 * SEC-003 Adversarial RPC Authorization Verification Suite
 *
 * Uses disposable EmbeddedPostgres across production baseline migrations (001..033)
 * and proposed migrations 034/035 to verify:
 * 1. Pre-remediation exposure on public.increment_rate_limit(text, integer, integer).
 * 2. Exact 57-policy allowlist scoping (0 {public} role-helper policies remain).
 * 3. Post-remediation denial of anon & PUBLIC EXECUTE on all 7 functions.
 * 4. Every distinct public-read and authorization pattern across affected tables.
 * 5. Trigger (trg_stories_archive) and event-trigger (ensure_rls -> rls_auto_enable) behavior.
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

  -- Exact production public.rls_auto_enable() body and ensure_rls event trigger
  CREATE OR REPLACE FUNCTION public.rls_auto_enable()
  RETURNS event_trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $function$
  DECLARE
    cmd record;
  BEGIN
    FOR cmd IN
      SELECT *
      FROM pg_event_trigger_ddl_commands()
      WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
        AND object_type IN ('table','partitioned table')
    LOOP
       IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
        BEGIN
          EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
          RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
        EXCEPTION
          WHEN OTHERS THEN
            RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
        END;
       ELSE
          RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
       END IF;
    END LOOP;
  END;
  $function$;

  CREATE EVENT TRIGGER ensure_rls
    ON ddl_command_end
    WHEN TAG IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
    EXECUTE FUNCTION public.rls_auto_enable();
`;

async function expectError(client: Client, role: string, sql: string, label: string, claims: Record<string, unknown> = {}) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL role ${role}`);
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    await client.query(sql);
    assert(false, `${label} (expected error/denial, succeeded)`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    assert(
      msg.includes('permission denied') || msg.includes('only be called') || msg.includes('row-level security'),
      `${label} (${msg})`
    );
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

    // Grant table/sequence privileges matching Supabase managed defaults
    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT USAGE ON SCHEMA identity TO anon, authenticated, service_role');
    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA identity TO anon, authenticated, service_role');

    // Pre-remediation: confirm anon can mutate rate_limit_buckets via increment_rate_limit
    await client.query('BEGIN');
    await client.query('SET LOCAL role anon');
    const preRl = await client.query(`SELECT * FROM public.increment_rate_limit('victim:ip:1.2.3.4', 60, 1)`);
    assert(preRl.rows[0]?.allowed === true && preRl.rows[0]?.current_count === 1, 'Pre-remediation: anon can execute increment_rate_limit and insert bucket');
    await client.query('COMMIT');

    // Pre-remediation: trigger/event-trigger functions rejected as direct RPCs
    await expectError(client, 'anon', 'SELECT public.archive_story_version()', 'Pre-remediation: archive_story_version rejected as direct RPC');
    await expectError(client, 'anon', 'SELECT public.rls_auto_enable()', 'Pre-remediation: rls_auto_enable rejected as direct RPC');

    // Negative preflight test: migration 034 must abort if any required function is missing
    const mig034 = fs.readFileSync(path.join(migrationsDir, '034_sec003_rpc_authorization_hardening.sql'), 'utf8');
    await client.query('BEGIN');
    await client.query('DROP EVENT TRIGGER ensure_rls');
    await client.query('DROP FUNCTION public.rls_auto_enable()');
    let preflightAborted = false;
    try {
      await client.query(mig034);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      preflightAborted = msg.includes('SEC-003 fail-closed: required functions missing: public.rls_auto_enable()');
    }
    await client.query('ROLLBACK');
    assert(preflightAborted, 'Migration 034 preflight aborts fail-closed when a required function is missing');

    // Negative preflight tests for policy allowlist: missing policy, {anon} drift, {public,authenticated} drift
    const policyPreflightCases: Array<{ label: string; setupSql: string; expectedErr: string }> = [
      {
        label: 'missing allowlisted policy',
        setupSql: 'DROP POLICY staff_read_all_stories ON public.stories',
        expectedErr: 'SEC-003 fail-closed: expected allowlisted policies missing: public.stories.staff_read_all_stories',
      },
      {
        label: 'allowlisted policy drifted to {anon}',
        setupSql: 'ALTER POLICY staff_read_all_stories ON public.stories TO anon',
        expectedErr: 'SEC-003 fail-closed: allowlisted policies drifted from expected {public} role scope: public.stories.staff_read_all_stories (roles={anon})',
      },
      {
        label: 'allowlisted policy drifted to {anon,authenticated}',
        setupSql: 'ALTER POLICY staff_read_all_stories ON public.stories TO anon, authenticated',
        expectedErr: 'SEC-003 fail-closed: allowlisted policies drifted from expected {public} role scope: public.stories.staff_read_all_stories (roles={anon,authenticated})',
      },
    ];

    for (const tc of policyPreflightCases) {
      await client.query('BEGIN');
      await client.query(tc.setupSql);
      let errMsg = '';
      try {
        await client.query(mig034);
      } catch (err: unknown) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      await client.query('ROLLBACK');
      assert(errMsg.includes(tc.expectedErr), `Migration 034 preflight aborts fail-closed on ${tc.label} (${errMsg})`);

      // Verify failed preflight left no partial changes
      const noPartialRes = await client.query(`
        SELECT has_function_privilege('anon', 'public.increment_rate_limit(text,integer,integer)'::regprocedure, 'EXECUTE') AS rl_anon,
               (SELECT prosecdef FROM pg_proc WHERE oid = 'public.is_admin()'::regprocedure) AS admin_secdef,
               (SELECT roles::text FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stories' AND policyname = 'staff_read_all_stories') AS pol_roles;
      `);
      assert(
        noPartialRes.rows[0].rl_anon === true &&
          noPartialRes.rows[0].admin_secdef === true &&
          noPartialRes.rows[0].pol_roles === '{public}',
        `Failed preflight (${tc.label}) left zero partial changes`
      );
    }

    // Apply proposed migration 034 (explicit 57-policy allowlist + fail-closed checks)
    await client.query(mig034);
    assert(true, 'Applied 034_sec003_rpc_authorization_hardening.sql cleanly');

    // Apply 035 on the same production baseline to verify identity self-RLS and search-path hardening.
    const mig035 = fs.readFileSync(path.join(migrationsDir, '035_sec004_sec006_search_path_and_identity_rls.sql'), 'utf8');
    await client.query(mig035);
    assert(true, 'Applied 035_sec004_sec006_search_path_and_identity_rls.sql cleanly');

    const identityPolicyCounts = await client.query(`
      SELECT tablename, count(*)::int AS policy_count
      FROM pg_policies
      WHERE schemaname = 'identity'
        AND tablename IN ('follows', 'reader_profiles', 'reading_history')
        AND policyname LIKE 'self_%'
      GROUP BY tablename
      ORDER BY tablename;
    `);
    assert(
      identityPolicyCounts.rows.length === 3 && identityPolicyCounts.rows.every((r) => r.policy_count === 4),
      'Migration 035 creates four self-owned CRUD policies on each identity table'
    );

    // 1. Verify all 57 allowlisted policies converted to {authenticated}, 0 {public} role-helper policies remain, and 2 pre-existing {authenticated} policies unchanged
    const remPubRes = await client.query(`
      SELECT count(*)::int AS cnt
      FROM pg_policies
      WHERE schemaname IN ('public', 'identity', 'editorial', 'audit', 'newsroom')
        AND roles = ARRAY['public']::name[]
        AND (
          COALESCE(qual, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\\s*\\('
          OR COALESCE(with_check, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\\s*\\('
        );
    `);
    assert(remPubRes.rows[0].cnt === 0, 'Zero {public} role-helper policies remain after migration 034');

    const authPolRes = await client.query(`
      SELECT count(*)::int AS total_auth,
             count(*) FILTER (WHERE tablename IN ('api_keys', 'rate_limit_buckets') AND policyname IN ('api_keys_admin_all', 'rate_limit_admin_all'))::int AS pre_existing_auth
      FROM pg_policies
      WHERE schemaname IN ('public', 'identity', 'editorial', 'audit', 'newsroom')
        AND roles = ARRAY['authenticated']::name[]
        AND (
          COALESCE(qual, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\\s*\\('
          OR COALESCE(with_check, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\\s*\\('
        );
    `);
    assert(
      authPolRes.rows[0].total_auth === 59 && authPolRes.rows[0].pre_existing_auth === 2,
      'All 57 allowlisted policies converted to {authenticated} and 2 pre-existing {authenticated} policies remain unchanged'
    );

    // 2. Verify catalog ACLs: zero PUBLIC or anon EXECUTE on all 7 functions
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
    const expectedFns = [
      'archive_story_version',
      'current_app_role',
      'increment_rate_limit',
      'is_admin',
      'is_editor',
      'is_staff',
      'rls_auto_enable',
    ];
    const aclFns = aclRes.rows.map((r) => r.proname).sort();
    assert(
      aclRes.rows.length === 7 && JSON.stringify(aclFns) === JSON.stringify(expectedFns),
      `aclRes returned all 7 expected functions (${aclFns.join(', ')})`
    );
    for (const row of aclRes.rows) {
      assert(!row.pub_exec && !row.anon_exec, `${row.proname}: PUBLIC and anon EXECUTE are both false`);
      if (['is_admin', 'is_editor', 'is_staff'].includes(row.proname)) {
        assert(row.prosecdef === false, `${row.proname}: converted to SECURITY INVOKER`);
      }
      if (row.proname === 'increment_rate_limit') {
        assert(!row.auth_exec && row.sr_exec, 'increment_rate_limit: denied to authenticated, allowed to service_role');
      }
    }

    // 3. Adversarial anon RPC denial tests
    await expectError(client, 'anon', `SELECT * FROM public.increment_rate_limit('attacker:key', 60, 10)`, 'Post-remediation: anon denied on increment_rate_limit');
    await expectError(client, 'anon', 'SELECT public.current_app_role()', 'Post-remediation: anon denied on current_app_role');
    await expectError(client, 'anon', 'SELECT public.is_admin()', 'Post-remediation: anon denied on is_admin');
    await expectError(client, 'anon', 'SELECT public.is_editor()', 'Post-remediation: anon denied on is_editor');
    await expectError(client, 'anon', 'SELECT public.is_staff()', 'Post-remediation: anon denied on is_staff');

    // 4. Seed representative rows across all distinct table/policy patterns
    const storyPubId = '11111111-1111-4111-8111-111111111111';
    const storyDraftId = '11111111-1111-4111-8111-111111111112';
    const reporterId = '22222222-2222-4222-8222-222222222222';
    const editorId = '33333333-3333-4333-8333-333333333333';
    const ownerId = '44444444-4444-4444-8444-444444444444';

    await client.query(`INSERT INTO public.stories (id, slug, title, status, is_test_artifact, version, published_at) VALUES ($1, 'pub-story', 'Published', 'published', false, 1, now()), ($2, 'draft-story', 'Draft', 'draft', false, 1, null)`, [storyPubId, storyDraftId]);
    await client.query(`INSERT INTO public.entities (id, slug, name, type) VALUES ('55555555-5555-4555-8555-555555555555', 'ent-1', 'Entity 1', 'person')`);
    await client.query(`INSERT INTO public.topics (id, slug, name) VALUES ('66666666-6666-4666-8666-666666666666', 'top-1', 'Topic 1')`);
    await client.query(`INSERT INTO public.timelines (id, slug, title) VALUES ('77777777-7777-4777-8777-777777777777', 'tl-1', 'Timeline 1')`);
    await client.query(`INSERT INTO public.fixes (id, slug, title, status) VALUES ('88888888-8888-4888-8888-888888888888', 'fix-1', 'Fix 1', 'published')`);
    await client.query(`INSERT INTO public.datasets (id, slug, title) VALUES ('99999999-9999-4999-8999-999999999999', 'ds-1', 'Dataset 1')`);
    await client.query(`INSERT INTO public.media_items (id, slug, type, src) VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'media-1', 'image', 'https://example.com/a.jpg')`);
    await client.query(`INSERT INTO public.ai_visibility_observations (id, query, engine, observed_at) VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'test query', 'chatgpt', now())`);

    await client.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'rep@test.local'), ($2, 'ed@test.local'), ($3, 'own@test.local')`, [reporterId, editorId, ownerId]);
    await client.query(`INSERT INTO identity.users (id, email, name) VALUES ($1, 'rep@test.local', 'Rep'), ($2, 'ed@test.local', 'Ed'), ($3, 'own@test.local', 'Own')`, [reporterId, editorId, ownerId]);
    await client.query(`INSERT INTO public.user_roles (user_id, role, status) VALUES ($1, 'reporter', 'active'), ($2, 'editor', 'active'), ($3, 'owner', 'active')`, [reporterId, editorId, ownerId]);

    await client.query(`INSERT INTO identity.follows (user_id, entity_name) VALUES ($1, 'Reporter follow'), ($2, 'Editor follow'), ($3, 'Owner follow')`, [reporterId, editorId, ownerId]);
    await client.query(`INSERT INTO identity.reader_profiles (user_id, bio) VALUES ($1, 'Reporter profile'), ($2, 'Editor profile'), ($3, 'Owner profile')`, [reporterId, editorId, ownerId]);
    await client.query(`INSERT INTO identity.reading_history (user_id, story_slug, story_title, progress) VALUES ($1, 'reporter-story', 'Reporter story', 0.25), ($2, 'editor-story', 'Editor story', 0.5), ($3, 'owner-story', 'Owner story', 0.75)`, [reporterId, editorId, ownerId]);

    // 4a. Pattern A: Anonymous public-read policies continue to work; drafts and internal tables remain hidden; anon writes denied
    await client.query('BEGIN');
    await client.query('SET LOCAL role anon');
    const sRes = await client.query(`SELECT slug FROM public.stories`);
    const eRes = await client.query(`SELECT slug FROM public.entities`);
    const tRes = await client.query(`SELECT slug FROM public.topics`);
    const tlRes = await client.query(`SELECT title FROM public.timelines`);
    const fRes = await client.query(`SELECT slug FROM public.fixes`);
    const dRes = await client.query(`SELECT slug FROM public.datasets`);
    const mRes = await client.query(`SELECT slug FROM public.media_items`);
    const obsRes = await client.query(`SELECT id FROM public.ai_visibility_observations`);
    const urRes = await client.query(`SELECT user_id FROM public.user_roles`);
    const iuRes = await client.query(`SELECT id FROM identity.users`);
    const anonFollows = await client.query(`SELECT user_id FROM identity.follows`);
    const anonProfiles = await client.query(`SELECT user_id FROM identity.reader_profiles`);
    const anonHistory = await client.query(`SELECT user_id FROM identity.reading_history`);
    assert(sRes.rows.length === 1 && sRes.rows[0].slug === 'pub-story', 'Anon reads only published stories (drafts excluded)');
    assert(eRes.rows.length === 1 && tRes.rows.length === 1 && tlRes.rows.length === 1 && fRes.rows.length === 1 && dRes.rows.length === 1 && mRes.rows.length === 1, 'Anon public-read works across entities, topics, timelines, fixes, datasets, media_items');
    assert(obsRes.rows.length === 0 && urRes.rows.length === 0 && iuRes.rows.length === 0, 'Anon sees 0 rows on staff-only/self-only tables (ai_visibility_observations, user_roles, identity.users)');
    assert(anonFollows.rows.length === 0 && anonProfiles.rows.length === 0 && anonHistory.rows.length === 0, 'Anon sees no private follows, reader profiles, or reading history after migration 035');
    await client.query('COMMIT');

    await expectError(client, 'anon', `INSERT INTO public.stories (slug, title, status) VALUES ('x', 'X', 'draft')`, 'Anon INSERT on stories denied');
    await expectError(client, 'anon', `INSERT INTO public.entities (slug, name, type) VALUES ('x', 'X', 'person')`, 'Anon INSERT on entities denied');
    await expectError(client, 'anon', `INSERT INTO public.datasets (slug, title) VALUES ('x', 'X')`, 'Anon INSERT on datasets denied');

    // 4b. Pattern B: Authenticated reporter (staff, not editor/admin)
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId, user_metadata: { role: 'owner' } })]);
    const repStories = await client.query(`SELECT slug FROM public.stories ORDER BY slug`);
    const repObs = await client.query(`SELECT id FROM public.ai_visibility_observations`);
    const repSelf = await client.query(`SELECT id FROM identity.users`);
    const repRoles = await client.query(`SELECT role FROM public.user_roles`);
    const repFollows = await client.query(`SELECT entity_name FROM identity.follows`);
    const repProfiles = await client.query(`SELECT bio FROM identity.reader_profiles`);
    const repHistory = await client.query(`SELECT story_slug FROM identity.reading_history`);
    assert(repStories.rows.length === 2, 'Authenticated reporter reads all stories (including draft) via staff_read_all_stories');
    assert(repObs.rows.length === 1, 'Authenticated reporter reads ai_visibility_observations via staff_read_geo_observations');
    assert(repSelf.rows.length === 1 && repSelf.rows[0].id === reporterId, 'Authenticated reporter reads only own identity.users row');
    assert(repRoles.rows.length === 1 && repRoles.rows[0].role === 'reporter', 'Authenticated reporter reads only own user_roles row');
    assert(repFollows.rows.length === 1 && repFollows.rows[0].entity_name === 'Reporter follow', 'Authenticated reporter reads only own follows row');
    assert(repProfiles.rows.length === 1 && repProfiles.rows[0].bio === 'Reporter profile', 'Authenticated reporter reads only own reader profile');
    assert(repHistory.rows.length === 1 && repHistory.rows[0].story_slug === 'reporter-story', 'Authenticated reporter reads only own reading history');
    await client.query('COMMIT');

    await expectError(client, 'authenticated', `INSERT INTO public.entities (slug, name, type) VALUES ('e2', 'E2', 'person')`, 'Authenticated reporter denied editor_insert_entities', { sub: reporterId });
    await expectError(client, 'authenticated', `INSERT INTO identity.follows (user_id, entity_name) VALUES ('33333333-3333-4333-8333-333333333333', 'spoofed editor follow')`, "Authenticated reporter cannot create another user's follow row", { sub: reporterId });
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId })]);
    const crossUserUpdate = await client.query(`UPDATE identity.reader_profiles SET bio = 'spoofed' WHERE user_id = $1`, [editorId]);
    assert(crossUserUpdate.rowCount === 0, "Authenticated reporter cannot update another user's reader profile");
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId })]);
    const repDel = await client.query(`DELETE FROM public.stories WHERE id = '${storyDraftId}'`);
    assert(repDel.rowCount === 0, 'Authenticated reporter denied admin_delete_stories (0 rows affected)');
    await client.query('ROLLBACK');

    // 4c. Pattern C: Authenticated editor (editor, not admin)
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: editorId })]);
    await client.query(`INSERT INTO public.entities (slug, name, type) VALUES ('e2', 'E2', 'person')`);
    await client.query(`UPDATE public.ai_visibility_observations SET engine = 'perplexity' WHERE id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'`);
    await client.query('COMMIT');
    assert(true, 'Authenticated editor can insert entities and update ai_visibility_observations');
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: editorId })]);
    const edDel = await client.query(`DELETE FROM public.entities WHERE slug = 'e2'`);
    assert(edDel.rowCount === 0, 'Authenticated editor denied admin_delete_entities (0 rows affected)');
    await client.query('ROLLBACK');

    // 4d. Pattern D: Authenticated owner (admin)
    await client.query('BEGIN');
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: ownerId })]);
    const ownUsers = await client.query(`SELECT id FROM identity.users`);
    await client.query(`DELETE FROM public.entities WHERE slug = 'e2'`);
    await client.query('COMMIT');
    assert(ownUsers.rows.length === 3, 'Authenticated owner reads all identity.users and deletes entities');

    // 5. Trigger & Event-Trigger verification after revoking direct EXECUTE
    await client.query('BEGIN');
    await client.query('SET LOCAL role service_role');
    const srRl = await client.query(`SELECT * FROM public.increment_rate_limit('svc:key', 60, 5)`);
    assert(srRl.rows[0]?.allowed === true && srRl.rows[0]?.current_count === 1, 'service_role can execute increment_rate_limit');
    await client.query(`UPDATE public.stories SET title = 'Published v2', version = 2 WHERE id = $1`, [storyPubId]);
    await client.query('COMMIT');

    const archRes = await client.query(`SELECT count(*)::int AS cnt FROM audit.story_versions WHERE story_id = $1`, [storyPubId]);
    assert(archRes.rows[0].cnt === 1, 'Trigger trg_stories_archive -> archive_story_version() archives on update after EXECUTE revoke');

    // Event-trigger DDL test: CREATE TABLE in public must have RLS enabled automatically by ensure_rls -> rls_auto_enable()
    await client.query(`CREATE TABLE public.sec003_ddl_rls_test (id int PRIMARY KEY)`);
    const ddlRls = await client.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.sec003_ddl_rls_test'::regclass`);
    assert(ddlRls.rows[0]?.relrowsecurity === true, 'Event trigger ensure_rls -> rls_auto_enable() auto-enables RLS on CREATE TABLE after EXECUTE revoke');

    // 5b. Publisher-worker compatibility (migrations 030 & 031)
    const schedStoryId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const schedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await client.query(`INSERT INTO public.stories (id, slug, title, status, is_test_artifact, version) VALUES ($1, 'sched-story', 'Scheduled Story', 'draft', false, 1)`, [schedStoryId]);
    await client.query(`INSERT INTO public.editorial_schedule (id, story_id, slot_date, slot_position, priority, category, status, validated_at) VALUES ($1, $2, CURRENT_DATE, 1, 1, 'news', 'validated', now())`, [schedId, schedStoryId]);

    await expectError(client, 'anon', 'SELECT * FROM public.fn_claim_due_schedule_entry()', 'Anon denied on fn_claim_due_schedule_entry');
    await expectError(client, 'authenticated', `SELECT public.fn_publish_story_with_audit('${schedStoryId}')`, 'Authenticated denied on fn_publish_story_with_audit', { sub: ownerId });

    await client.query('BEGIN');
    await client.query('SET LOCAL role publisher_worker');
    const claimed = await client.query('SELECT * FROM public.fn_claim_due_schedule_entry()');
    assert(claimed.rows[0]?.claimed_story_id === schedStoryId, 'publisher_worker can call fn_claim_due_schedule_entry() after migration 034');
    await client.query(`SELECT public.fn_publish_story_with_audit($1)`, [schedStoryId]);
    await client.query('COMMIT');

    const pubCheck = await client.query(`SELECT status FROM public.stories WHERE id = $1`, [schedStoryId]);
    const gateCheck = await client.query(`SELECT count(*)::int AS cnt FROM public.publication_gate_log WHERE story_id = $1`, [schedStoryId]);
    const pwArchCheck = await client.query(`SELECT count(*)::int AS cnt FROM audit.story_versions WHERE story_id = $1`, [schedStoryId]);
    assert(pubCheck.rows[0]?.status === 'published' && gateCheck.rows[0]?.cnt === 1 && pwArchCheck.rows[0]?.cnt === 1, 'publisher_worker fn_publish_story_with_audit() publishes story, logs gate, and triggers archive_story_version()');

    // 6. Search-path hardening: demonstrate pg_temp omission vulnerability vs pg_temp-last protection
    await client.query(`
      CREATE TABLE public.sec003_sp_probe (val text);
      INSERT INTO public.sec003_sp_probe VALUES ('REAL');
      CREATE FUNCTION public.sec003_probe_omit() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public' AS $$
      DECLARE v text; BEGIN SELECT val INTO v FROM sec003_sp_probe LIMIT 1; RETURN v; END; $$;
      CREATE FUNCTION public.sec003_probe_last() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog', 'public', 'pg_temp' AS $$
      DECLARE v text; BEGIN SELECT val INTO v FROM sec003_sp_probe LIMIT 1; RETURN v; END; $$;
    `);
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE sec003_sp_probe (val text)');
    await client.query(`INSERT INTO pg_temp.sec003_sp_probe VALUES ('SHADOWED')`);
    const omitRes = await client.query('SELECT public.sec003_probe_omit() AS r');
    const lastRes = await client.query('SELECT public.sec003_probe_last() AS r');
    assert(omitRes.rows[0].r === 'SHADOWED', 'Omitting pg_temp from search_path allows pg_temp to shadow unqualified relation');
    assert(lastRes.rows[0].r === 'REAL', 'Placing pg_temp explicitly last prevents pg_temp shadowing on unqualified relation');

    await client.query('CREATE TEMP TABLE user_roles (user_id uuid, role text, status text)');
    await client.query(`INSERT INTO pg_temp.user_roles VALUES ($1, 'owner', 'active')`, [reporterId]);
    await client.query('SET LOCAL role authenticated');
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: reporterId })]);
    const shadowCheck = await client.query('SELECT public.current_app_role() AS r');
    assert(shadowCheck.rows[0].r === 'reporter', 'Search-path hardening prevents pg_temp.user_roles shadowing');
    await client.query('COMMIT');

    // Verify exact proconfig search_path on all 7 functions (pg_temp explicitly last)
    const spRes = await client.query(`
      SELECT p.proname, p.proconfig::text AS cfg
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('archive_story_version','current_app_role','increment_rate_limit','is_admin','is_editor','is_staff','rls_auto_enable')
      ORDER BY p.proname;
    `);
    const expectedSp: Record<string, string> = {
      archive_story_version: 'search_path=pg_catalog, pg_temp',
      rls_auto_enable: 'search_path=pg_catalog, pg_temp',
      increment_rate_limit: 'search_path=pg_catalog, public, pg_temp',
      current_app_role: 'search_path=pg_catalog, public, auth, pg_temp',
      is_admin: 'search_path=pg_catalog, public, auth, pg_temp',
      is_editor: 'search_path=pg_catalog, public, auth, pg_temp',
      is_staff: 'search_path=pg_catalog, public, auth, pg_temp',
    };
    const spFns = spRes.rows.map((r) => r.proname).sort();
    assert(
      spRes.rows.length === 7 && JSON.stringify(spFns) === JSON.stringify(expectedFns),
      `spRes returned all 7 expected functions (${spFns.join(', ')})`
    );
    for (const row of spRes.rows) {
      assert(row.cfg.includes(expectedSp[row.proname]), `${row.proname}: proconfig matches (${expectedSp[row.proname]})`);
    }


    // 6. SEC-004/SEC-006 regression: migration 035 must pin all mutable search paths.
    const sec004Paths = await client.query(`
      SELECT p.proname, p.proconfig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'public' AND p.proname IN ('set_updated_at','bump_story_version','enforce_completed_protocol_for_not_found','enforce_story_publication_invariants'))
         OR (n.nspname = 'newsroom' AND p.proname = 'prevent_archived_artifact_mutation')
      ORDER BY n.nspname, p.proname;
    `);
    const expectedSec004 = new Map<string, string>([
      ['set_updated_at', 'search_path=pg_catalog, public, pg_temp'],
      ['bump_story_version', 'search_path=pg_catalog, public, pg_temp'],
      ['enforce_completed_protocol_for_not_found', 'search_path=pg_catalog, public, pg_temp'],
      ['enforce_story_publication_invariants', 'search_path=pg_catalog, public, pg_temp'],
      ['prevent_archived_artifact_mutation', 'search_path=pg_catalog, newsroom, pg_temp'],
    ]);
    assert(sec004Paths.rows.length === expectedSec004.size, 'Migration 035 hardens all five mutable search_path functions');
    for (const row of sec004Paths.rows) {
      assert(row.proconfig?.[0] === expectedSec004.get(row.proname), `${row.proname}: exact SEC-004 search_path`);
    }

    console.log(`\nSummary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
