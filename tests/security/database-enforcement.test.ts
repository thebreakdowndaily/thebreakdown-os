/**
 * THE BREAKDOWN — Direct PostgreSQL Database Enforcement Test Suite
 *
 * Exercises real PostgreSQL (via embedded-postgres) to prove:
 * 1. Migration 014 and 015 apply cleanly with zero errors.
 * 2. PostgreSQL RLS policies enforce security boundaries directly at the storage engine level.
 * 3. Strict User A vs User B bookmark isolation (User A cannot be accessed by User B).
 * 4. Anonymous visitors can read published content, but cannot read drafts or write.
 * 5. Editorial privilege hierarchy: reporter cannot delete stories; admin can.
 * 6. SECURITY DEFINER helper functions fail closed, resist JWT user_metadata spoofing, and block suspended accounts.
 */

import EmbeddedPostgres from 'embedded-postgres';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import * as os from 'os';
import type { Client } from 'pg';
import { computePhase6MachineOutputDigest } from '../../lib/editorial/gsr-governance';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✓ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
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

  -- Supabase-managed rls_auto_enable() platform stub matching production DDL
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

async function actAs(client: Client, role: 'anon' | 'authenticated' | 'service_role', claims: Record<string, unknown> = {}) {
  await client.query(`SET LOCAL role ${role}`);
  await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
}

async function runDirectDatabaseTests() {
  console.log('───────────────────────────────────────────────────────');
  console.log('Direct PostgreSQL Security & RLS Enforcement Test');
  console.log('───────────────────────────────────────────────────────\n');

  const port = await freePort();
  const dbDir = path.join(os.tmpdir(), 'breakdown-db-direct-sec-' + Date.now());
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir,
    port,
    user: 'postgres',
    password: 'sec-test-pw',
    persistent: false,
    initdbFlags: ['--locale=C', '--encoding=UTF8'],
    onLog: () => {},
    onError: () => {},
  });

  let client: Client | null = null;

  try {
    console.log(`Starting isolated PostgreSQL cluster on port ${port}...`);
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();

    console.log('Bootstrapping Supabase-compatible roles & auth stubs...');
    await client.query(BOOTSTRAP_SQL);

    // Apply sequential legacy (001..037) + timestamped forward migrations in order
    const migrationsDir = path.join(__dirname, '..', '..', 'supabase', 'migrations');
    const files = fs.readdirSync(migrationsDir)
      .filter(f => /^\d{3}_.*\.sql$/.test(f) || /^\d{14}_.*\.sql$/.test(f))
      .sort();

    console.log(`Applying ${files.length} migrations in sequence...`);
    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      const parts = sql.split('-- COMMIT_SPLIT').map(p => p.trim()).filter(Boolean);
      for (const part of parts) {
        await client.query(part);
      }
    }
    console.log('All migrations applied successfully!\n');

    // Grant default privileges on all created tables to test roles
    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role');
    await client.query('GRANT USAGE ON SCHEMA identity TO anon, authenticated, service_role').catch(() => {});
    await client.query('GRANT ALL ON ALL TABLES IN SCHEMA identity TO anon, authenticated, service_role').catch(() => {});

    // ─────────────────────────────────────────────────────────────────
    // 1. Verify RLS is Enabled on Core Base Tables
    // ─────────────────────────────────────────────────────────────────
    console.log('1. RLS Table Configuration');
    const rlsQuery = await client.query(`
      SELECT n.nspname as schemaname, c.relname, c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname = 'public' AND c.relname IN ('stories', 'topics', 'entities', 'timelines', 'fixes', 'media_items', 'datasets', 'user_roles'))
         OR (n.nspname IN ('public', 'identity') AND c.relname IN ('bookmarks', 'users'))
      ORDER BY n.nspname, c.relname;
    `);
    for (const row of rlsQuery.rows) {
      assert(row.relrowsecurity === true, `RLS enabled on ${row.schemaname}.${row.relname}`);
    }

    // ─────────────────────────────────────────────────────────────────
    // 2. Direct RLS: Public vs Draft Story Access
    // ─────────────────────────────────────────────────────────────────
    console.log('\n2. Direct RLS: Public vs Draft Stories');
    const publishedStoryId = '11111111-0000-0000-0000-000000000001';
    const draftStoryId = '11111111-0000-0000-0000-000000000002';

    // Assert unauthorized direct INSERT as 'published' is blocked by trg_stories_b_publication_fence
    let directPublishBlocked = false;
    try {
      await client.query(`
        INSERT INTO public.stories (id, slug, title, status, published_at)
        VALUES ('${publishedStoryId}', 'published-test-story', 'Published Story', 'published', NOW())
      `);
    } catch (e: unknown) {
      directPublishBlocked = (e as { code?: string }).code === '28000';
    }
    assert(directPublishBlocked, 'Direct INSERT with status=published blocked by canonical publication fence (28000)');

    // Seed draft story normally, then publish the RLS test fixture through the canonical security-owner contract
    // (never disabling publication triggers).
    await client.query(`
      INSERT INTO public.stories (id, slug, title, status, published_at)
      VALUES ('${draftStoryId}', 'draft-test-story', 'Draft Story', 'draft', NULL)
      ON CONFLICT (id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO public.stories (id, slug, title, status, content_fingerprint)
      VALUES ('${publishedStoryId}', 'published-test-story', 'Published Story', 'scheduled', 'sha256:0000000000000000000000000000000000000000000000000000000000000001')
      ON CONFLICT (id) DO NOTHING;
    `);
    await client.query(`
      INSERT INTO public.consumed_release_authorizations (authorization_id, story_id, nonce, candidate_sha256, package_sha256, consumed_by)
      VALUES ('fixture-auth-rls', '${publishedStoryId}', 'fixture-nonce-rls', '0000000000000000000000000000000000000000000000000000000000000001', '0000000000000000000000000000000000000000000000000000000000000002', 'rls-fixture')
      ON CONFLICT (authorization_id) DO NOTHING;
    `);
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE publication_security_owner');
    await client.query(`
      UPDATE public.stories
         SET status = 'published',
             published_at = NOW(),
             publication_authorization_id = 'fixture-auth-rls',
             authorized_candidate_sha256 = '0000000000000000000000000000000000000000000000000000000000000001',
             content_fingerprint = 'sha256:0000000000000000000000000000000000000000000000000000000000000001'
       WHERE id = '${publishedStoryId}'
    `);
    await client.query('COMMIT');

    // Anonymous visitor
    await client.query('BEGIN');
    await actAs(client, 'anon', {});
    const anonPublished = await client.query(`SELECT id FROM public.stories WHERE id = '${publishedStoryId}'`);
    assert(anonPublished.rowCount === 1, 'Anonymous caller can read published story');

    const anonDraft = await client.query(`SELECT id FROM public.stories WHERE id = '${draftStoryId}'`);
    assert(anonDraft.rowCount === 0, 'Anonymous caller CANNOT read draft story (0 rows returned)');

    // Attempt insert by anonymous
    let anonInsertFailed = false;
    try {
      await client.query(`
        INSERT INTO public.stories (id, slug, title, status)
        VALUES (gen_random_uuid(), 'anon-exploit', 'Anon Story', 'draft')
      `);
    } catch {
      anonInsertFailed = true;
    }
    assert(anonInsertFailed, 'Anonymous caller cannot insert stories into public.stories');
    await client.query('ROLLBACK');

    // ─────────────────────────────────────────────────────────────────
    // 3. Strict User A vs User B Isolation (Bookmarks)
    // ─────────────────────────────────────────────────────────────────
    console.log('\n3. Strict User A vs User B Isolation');
    const bookmarksTableRes = await client.query(`
      SELECT table_schema, table_name 
      FROM information_schema.tables 
      WHERE table_name = 'bookmarks' AND table_schema IN ('identity', 'public')
      LIMIT 1;
    `);
    const bmTable = bookmarksTableRes.rows.length > 0 
      ? `${bookmarksTableRes.rows[0].table_schema}.${bookmarksTableRes.rows[0].table_name}`
      : 'public.bookmarks';

    const userA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    const userB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
    const bookmarkA = 'aaaa0000-0000-0000-0000-000000000001';

    // Seed users in auth.users and identity.users if present
    await client.query(`
      INSERT INTO auth.users (id, email)
      VALUES 
        ('${userA}', 'user-a@example.com'),
        ('${userB}', 'user-b@example.com')
      ON CONFLICT (id) DO NOTHING;
    `);

    const hasIdentityUsers = (await client.query(`
      SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'identity' AND table_name = 'users') as ok
    `)).rows[0].ok;

    if (hasIdentityUsers) {
      await client.query(`
        INSERT INTO identity.users (id, email, name)
        VALUES 
          ('${userA}', 'user-a@example.com', 'User A'),
          ('${userB}', 'user-b@example.com', 'User B')
        ON CONFLICT (id) DO NOTHING;
      `);
    }

    // Insert as User A and commit
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: userA });
    await client.query(`
      INSERT INTO ${bmTable} (id, user_id, story_id, story_slug, story_title)
      VALUES ('${bookmarkA}', '${userA}', '${publishedStoryId}', 'published-test-story', 'Published Story')
    `);
    const userASelect = await client.query(`SELECT id FROM ${bmTable} WHERE id = '${bookmarkA}'`);
    assert(userASelect.rowCount === 1, 'User A can insert and read their own bookmark');
    await client.query('COMMIT');

    // User A attempts to insert on behalf of User B
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: userA });
    let userASpoofFailed = false;
    try {
      await client.query(`
        INSERT INTO ${bmTable} (id, user_id, story_id, story_slug, story_title)
        VALUES (gen_random_uuid(), '${userB}', '${publishedStoryId}', 'published-test-story', 'Published Story')
      `);
    } catch {
      userASpoofFailed = true;
    }
    assert(userASpoofFailed, 'User A cannot insert bookmark on behalf of User B (rejected by RLS WITH CHECK)');
    await client.query('ROLLBACK');

    // Switch to User B
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: userB });

    // User B tries to read User A's bookmark
    const userBSelect = await client.query(`SELECT id FROM ${bmTable} WHERE id = '${bookmarkA}'`);
    assert(userBSelect.rowCount === 0, 'User B CANNOT read User A bookmark (RLS returns 0 rows)');

    // User B tries to update User A's bookmark
    const userBUpdate = await client.query(`
      UPDATE ${bmTable} SET story_title = 'Tampered' WHERE id = '${bookmarkA}'
    `);
    assert(userBUpdate.rowCount === 0, 'User B CANNOT update User A bookmark (0 rows affected)');

    // User B tries to delete User A's bookmark
    const userBDelete = await client.query(`
      DELETE FROM ${bmTable} WHERE id = '${bookmarkA}'
    `);
    assert(userBDelete.rowCount === 0, 'User B CANNOT delete User A bookmark (0 rows affected)');

    await client.query('ROLLBACK');

    // ─────────────────────────────────────────────────────────────────
    // 4. Role Hierarchy: Reporter vs Admin (Story Deletion)
    // ─────────────────────────────────────────────────────────────────
    console.log('\n4. Role Hierarchy & Editorial Deletion Boundaries');
    const reporterId = '33333333-3333-3333-3333-333333333333';
    const adminId = '44444444-4444-4444-4444-444444444444';
    const deleteTestStoryId = '11111111-0000-0000-0000-000000000099';

    // Seed roles in public.user_roles
    await client.query(`
      INSERT INTO public.user_roles (user_id, role, status)
      VALUES 
        ('${reporterId}', 'reporter', 'active'),
        ('${adminId}', 'owner', 'active')
      ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, status = EXCLUDED.status;
    `);

    await client.query(`
      INSERT INTO public.stories (id, slug, title, status)
      VALUES ('${deleteTestStoryId}', 'delete-candidate', 'Delete Candidate', 'draft')
      ON CONFLICT (id) DO NOTHING;
    `);

    // Reporter attempts DELETE
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: reporterId });
    const reporterDel = await client.query(`DELETE FROM public.stories WHERE id = '${deleteTestStoryId}'`);
    assert(reporterDel.rowCount === 0, 'Reporter role CANNOT delete stories (0 rows affected)');
    await client.query('ROLLBACK');

    // Admin executes DELETE
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: adminId });
    const adminDel = await client.query(`DELETE FROM public.stories WHERE id = '${deleteTestStoryId}'`);
    assert(adminDel.rowCount === 1, 'Owner/Admin role CAN delete stories (1 row deleted)');
    await client.query('ROLLBACK');

    // ─────────────────────────────────────────────────────────────────
    // 5. SECURITY DEFINER Functions & Privilege Escalation Resistance
    // ─────────────────────────────────────────────────────────────────
    console.log('\n5. SECURITY DEFINER Functions & Privilege Escalation Resistance');

    // Test A: Anonymous caller is denied direct execution of role-helper RPCs (SEC-003)
    for (const fn of ['current_app_role()', 'is_staff()', 'is_editor()', 'is_admin()']) {
      await client.query('BEGIN');
      await actAs(client, 'anon', {});
      let denied = false;
      try {
        await client.query(`SELECT public.${fn}`);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        denied = msg.includes('permission denied');
      }
      await client.query('ROLLBACK');
      assert(denied, `Anonymous caller is denied direct EXECUTE on ${fn}`);
    }

    // Test B: Malicious client attempts user_metadata spoofing
    const attackerId = '55555555-5555-5555-5555-555555555555';
    await client.query(`
      INSERT INTO public.user_roles (user_id, role, status)
      VALUES ('${attackerId}', 'guest', 'active')
      ON CONFLICT (user_id) DO UPDATE SET role = 'guest', status = 'active';
    `);

    await client.query('BEGIN');
    // Attacker passes user_metadata in JWT attempting role escalation
    await actAs(client, 'authenticated', {
      sub: attackerId,
      user_metadata: { role: 'owner', is_super_admin: true },
    });
    const attackerRoleRes = await client.query('SELECT public.current_app_role() as role');
    assert(attackerRoleRes.rows[0].role === 'guest', 'current_app_role() ignores client user_metadata spoofing');

    const attackerStaffRes = await client.query('SELECT public.is_staff() as is_staff');
    assert(attackerStaffRes.rows[0].is_staff === false, 'Attacker cannot escalate to is_staff via user_metadata');

    const attackerAdminRes = await client.query('SELECT public.is_admin() as is_admin');
    assert(attackerAdminRes.rows[0].is_admin === false, 'Attacker cannot escalate to is_admin via user_metadata');
    await client.query('ROLLBACK');

    // Test C: Suspended user fails closed
    const suspendedId = '66666666-6666-6666-6666-666666666666';
    await client.query(`
      INSERT INTO public.user_roles (user_id, role, status)
      VALUES ('${suspendedId}', 'owner', 'suspended')
      ON CONFLICT (user_id) DO UPDATE SET role = 'owner', status = 'suspended';
    `);

    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: suspendedId });
    const suspendedRoleRes = await client.query('SELECT public.current_app_role() as role');
    assert(suspendedRoleRes.rows[0].role === 'guest', 'Suspended owner fails closed to "guest" in current_app_role()');

    const suspendedStaffRes = await client.query('SELECT public.is_staff() as is_staff');
    assert(suspendedStaffRes.rows[0].is_staff === false, 'Suspended user is NOT staff');

    const suspendedAdminRes = await client.query('SELECT public.is_admin() as is_admin');
    assert(suspendedAdminRes.rows[0].is_admin === false, 'Suspended user is NOT admin');
    await client.query('ROLLBACK');

    // Test D: Search path immutability (trusted schemas first, pg_temp explicitly last)
    const searchPathRes = await client.query(`
      SELECT proname, proconfig 
      FROM pg_proc 
      WHERE proname IN ('current_app_role', 'is_staff', 'is_editor', 'is_admin');
    `);
    for (const r of searchPathRes.rows) {
      const configStr = (r.proconfig || []).join(', ');
      assert(configStr.includes('search_path=pg_catalog, public, auth, pg_temp'), `${r.proname}() has hardened search_path with pg_temp last`);
    }

    // Test E: SEC-004 mutable search_path closure on trigger/guard functions
    const sec004Res = await client.query(`
      SELECT n.nspname, p.proname, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'public' AND p.proname IN (
        'set_updated_at',
        'bump_story_version',
        'enforce_completed_protocol_for_not_found',
        'enforce_story_publication_invariants'
      ))
         OR (n.nspname = 'newsroom' AND p.proname = 'prevent_archived_artifact_mutation')
      ORDER BY 1, 2;
    `);
    assert(sec004Res.rows.length === 5, 'All 5 SEC-004 functions exist');
    for (const r of sec004Res.rows) {
      const configStr = (r.proconfig || []).join(', ');
      assert(
        configStr.includes('search_path=pg_catalog,') && configStr.endsWith('pg_temp'),
        `SEC-004: ${r.nspname}.${r.proname}() has immutable search_path with pg_temp last`
      );
    }

    // Test F: SEC-006 identity.follows, identity.reader_profiles, identity.reading_history User A vs User B isolation
    for (const tbl of ['follows', 'reader_profiles', 'reading_history']) {
      const polRes = await client.query(`
        SELECT count(*)::int AS cnt FROM pg_policies WHERE schemaname = 'identity' AND tablename = $1
      `, [tbl]);
      assert(polRes.rows[0].cnt === 4, `SEC-006: identity.${tbl} has 4 self-owned RLS policies`);
    }

    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: userA });
    await client.query(`
      INSERT INTO identity.follows (user_id, entity_id, entity_type, entity_slug, entity_name)
      VALUES ('${userA}', 'ent-1', 'organization', 'rbi', 'RBI')
    `);
    await client.query(`
      INSERT INTO identity.reader_profiles (user_id, bio)
      VALUES ('${userA}', 'Reader A bio')
    `);
    await client.query(`
      INSERT INTO identity.reading_history (user_id, story_id, story_slug, story_title, progress)
      VALUES ('${userA}', '${publishedStoryId}', 'published-test-story', 'Published Story', 0.5)
    `);
    await client.query('COMMIT');

    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: userB });
    const bFollows = await client.query(`SELECT id FROM identity.follows WHERE user_id = '${userA}'`);
    const bProfiles = await client.query(`SELECT id FROM identity.reader_profiles WHERE user_id = '${userA}'`);
    const bHistory = await client.query(`SELECT id FROM identity.reading_history WHERE user_id = '${userA}'`);
    assert(bFollows.rowCount === 0, 'SEC-006: User B cannot read User A identity.follows');
    assert(bProfiles.rowCount === 0, 'SEC-006: User B cannot read User A identity.reader_profiles');
    assert(bHistory.rowCount === 0, 'SEC-006: User B cannot read User A identity.reading_history');
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await actAs(client, 'anon');
    const anonFollows = await client.query(`SELECT id FROM identity.follows`);
    const anonProfiles = await client.query(`SELECT id FROM identity.reader_profiles`);
    const anonHistory = await client.query(`SELECT id FROM identity.reading_history`);
    assert(anonFollows.rowCount === 0, 'SEC-006: anon cannot read identity.follows');
    assert(anonProfiles.rowCount === 0, 'SEC-006: anon cannot read identity.reader_profiles');
    assert(anonHistory.rowCount === 0, 'SEC-006: anon cannot read identity.reading_history');
    await client.query('ROLLBACK');

    // Test G: Issue #156 newsroom.story_production_runs & audit_events RLS & cross-user isolation
    const writerA = '77777777-7777-7777-7777-777777777777';
    const writerB = '88888888-8888-8888-8888-888888888888';
    const editorU = '99999999-9999-9999-9999-999999999999';
    await client.query(`
      INSERT INTO public.user_roles (user_id, role, status)
      VALUES
        ('${writerA}', 'reporter', 'active'),
        ('${writerB}', 'reporter', 'active'),
        ('${editorU}', 'editor', 'active')
      ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, status = 'active';
    `);

    const runIdA = 'aaaa1111-1111-4111-8111-111111111111';
    // Direct authenticated INSERT on story_production_runs is denied; mutations must flow through service_role RPCs
    let directAuthInsertDenied = false;
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: writerA });
    try {
      await client.query(`
        INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage)
        VALUES ('${runIdA}', 'idem-key-a-direct', 'Direct Denied', 'analysis', 'economy', '${writerA}', 'intake')
      `);
    } catch {
      directAuthInsertDenied = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(directAuthInsertDenied, 'Issue #156 F-03: authenticated caller denied direct INSERT on story_production_runs');

    await client.query(`
      SELECT newsroom.fn_autopilot_claim_or_create_run(
        '${runIdA}'::uuid, 'idem-key-a', 'Writer A Topic', 'analysis', 'economy', '${writerA}',
        'awaiting_human_approval', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerA}', '{}'::jsonb
      )
    `);

    // Writer B cannot read Writer A's run or audit events
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: writerB });
    const bRuns = await client.query(`SELECT id FROM newsroom.story_production_runs WHERE id = '${runIdA}'`);
    const bAudit = await client.query(`SELECT id FROM newsroom.story_production_audit_events WHERE run_id = '${runIdA}'`);
    assert(bRuns.rowCount === 0, 'Issue #156: Writer B cannot read Writer A story_production_runs');
    assert(bAudit.rowCount === 0, 'Issue #156: Writer B cannot read Writer A story_production_audit_events');
    await client.query('ROLLBACK');

    // Editor CAN read Writer A's run for editorial review
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: editorU });
    const edRuns = await client.query(`SELECT id FROM newsroom.story_production_runs WHERE id = '${runIdA}'`);
    assert(edRuns.rowCount === 1, 'Issue #156: Editor can read staff story_production_runs');
    await client.query('ROLLBACK');

    // Anonymous caller has 0 access (blocked at schema/RLS level)
    await client.query('BEGIN');
    await actAs(client, 'anon');
    let anonDenied = false;
    try {
      const anonRuns = await client.query(`SELECT id FROM newsroom.story_production_runs`);
      anonDenied = anonRuns.rowCount === 0;
    } catch {
      anonDenied = true;
    }
    assert(anonDenied, 'Issue #156: anon cannot read story_production_runs');
    await client.query('ROLLBACK');

    // Atomic RPCs: claim_or_create_run + transition_run (run + audit event in single tx)
    const rpcRunId = 'bbbb2222-2222-4222-8222-222222222222';
    const claim1 = await client.query(`
      SELECT newsroom.fn_autopilot_claim_or_create_run(
        '${rpcRunId}'::uuid, 'rpc-idem-1', 'RPC Topic', 'analysis', 'economy', '${writerA}',
        'intake', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerA}', '{"source":"rpc"}'::jsonb
      ) AS res
    `);
    assert(claim1.rows[0].res.created === true, 'Issue #156: fn_autopilot_claim_or_create_run creates run');

    const claimDupSameUser = await client.query(`
      SELECT newsroom.fn_autopilot_claim_or_create_run(
        'cccc3333-3333-4333-8333-333333333333'::uuid, 'rpc-idem-1', 'RPC Topic', 'analysis', 'economy', '${writerA}',
        'intake', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerA}', '{}'::jsonb
      ) AS res
    `);
    assert(
      claimDupSameUser.rows[0].res.created === false && claimDupSameUser.rows[0].res.run.id === rpcRunId,
      'Issue #156: fn_autopilot_claim_or_create_run deduplicates same user + same idempotency_key',
    );

    const writerBRunId = 'dddd4444-4444-4444-8444-444444444444';
    const claimOtherUser = await client.query(`
      SELECT newsroom.fn_autopilot_claim_or_create_run(
        '${writerBRunId}'::uuid, 'rpc-idem-1', 'RPC Topic', 'analysis', 'economy', '${writerB}',
        'intake', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerB}', '{}'::jsonb
      ) AS res
    `);
    assert(
      claimOtherUser.rows[0].res.created === true && claimOtherUser.rows[0].res.run.id === writerBRunId,
      'Issue #156: fn_autopilot_claim_or_create_run isolates different users with same idempotency_key into separate runs',
    );

    const txOk = await client.query(`
      SELECT newsroom.fn_autopilot_transition_run(
        '${rpcRunId}'::uuid, 1, '{"stage":"research"}'::jsonb,
        'autopilot.research_started', '${writerA}', 'intake', 'research', '{}'::jsonb, now()
      ) AS res
    `);
    assert(txOk.rows[0].res?.version === 2 && txOk.rows[0].res?.stage === 'research', 'Issue #156: fn_autopilot_transition_run increments OCC version atomically');

    const txStale = await client.query(`
      SELECT newsroom.fn_autopilot_transition_run(
        '${rpcRunId}'::uuid, 1, '{"stage":"published"}'::jsonb,
        'autopilot.stale', '${writerA}', 'research', 'published', '{}'::jsonb, now()
      ) AS res
    `);
    assert(txStale.rows[0].res === null, 'Issue #156: fn_autopilot_transition_run returns NULL on stale OCC version');

    const rpcAuditCount = await client.query(`SELECT COUNT(*)::int AS cnt FROM newsroom.story_production_audit_events WHERE run_id = '${rpcRunId}'`);
    assert(rpcAuditCount.rows[0].cnt === 2, 'Issue #156: atomic RPCs recorded exact 2 audit events (no duplicate or stale event)');

    // Authenticated and anon callers cannot invoke service_role-only autopilot RPCs
    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: writerA });
    let authTransitionDenied = false;
    try {
      await client.query(`
        SELECT newsroom.fn_autopilot_transition_run(
          '${rpcRunId}'::uuid, 2, '{"stage":"published"}'::jsonb,
          'autopilot.bypass', '${writerA}', 'research', 'published', '{}'::jsonb, now()
        )
      `);
    } catch {
      authTransitionDenied = true;
    }
    assert(authTransitionDenied, 'Issue #156: authenticated caller denied EXECUTE on fn_autopilot_transition_run');

    let authClaimDenied = false;
    try {
      await client.query(`
        SELECT newsroom.fn_autopilot_claim_or_create_run(
          'eeee5555-5555-4555-8555-555555555555'::uuid, 'rpc-idem-auth', 'RPC Topic', 'analysis', 'economy', '${writerA}',
          'intake', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerA}', '{}'::jsonb
        )
      `);
    } catch {
      authClaimDenied = true;
    }
    assert(authClaimDenied, 'Issue #156: authenticated caller denied EXECUTE on fn_autopilot_claim_or_create_run');
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await actAs(client, 'anon');
    let anonClaimDenied = false;
    try {
      await client.query(`
        SELECT newsroom.fn_autopilot_claim_or_create_run(
          'ffff6666-6666-4666-8666-666666666666'::uuid, 'rpc-idem-anon', 'RPC Topic', 'analysis', 'economy', '${writerA}',
          'intake', 1, 0, 0, 0, now(), now(), 'autopilot.intake', '${writerA}', '{}'::jsonb
        )
      `);
    } catch {
      anonClaimDenied = true;
    }
    assert(anonClaimDenied, 'Issue #156: anon caller denied EXECUTE on fn_autopilot_claim_or_create_run');
    await client.query('ROLLBACK');

    // Verify SECURITY DEFINER + pinned search_path (pg_temp last) on both autopilot RPCs
    const rpcMetaRes = await client.query(`
      SELECT p.proname, p.prosecdef, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'newsroom'
        AND p.proname IN ('fn_autopilot_claim_or_create_run', 'fn_autopilot_transition_run')
      ORDER BY p.proname
    `);
    assert(rpcMetaRes.rows.length === 2, 'Issue #156: both autopilot RPCs exist in newsroom schema');
    for (const row of rpcMetaRes.rows) {
      const cfg: string[] = row.proconfig ?? [];
      const sp = cfg.find((c) => c.startsWith('search_path=')) ?? '';
      assert(row.prosecdef === true, `Issue #156: ${row.proname} is SECURITY DEFINER`);
      assert(
        sp.includes('pg_catalog') && sp.endsWith('pg_temp'),
        `Issue #156: ${row.proname} pins search_path with pg_catalog first and pg_temp last (${sp})`,
      );
    }

    // Exercise SupabaseTopicAutopilotStore against real EmbeddedPostgres (publishing -> published -> post_effects_completed_at)
    const { SupabaseTopicAutopilotStore, ConcurrentAutopilotTransitionError } = await import(
      '../../services/editorial/topic-autopilot'
    );
    const pgSupaClient = {
      schema: (schemaName: string) => ({
        from: (tableName: string) => {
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
            return { data: single ? (res.rows[0] ?? null) : res.rows, error: null };
          };
          const builder: any = {
            select: () => builder,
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
              return execSelect(false);
            },
            maybeSingle: () => execSelect(true),
            then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
              execSelect(false).then(resolve, reject),
          };
          return builder;
        },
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
              return { data: res.rows[0]?.res ?? null, error: null };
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
              return { data: res.rows[0]?.res ?? null, error: null };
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
            if (fnName === 'fn_autopilot_fail_outbox_effect') {
              const res = await client.query(
                `SELECT ${schemaName}.fn_autopilot_fail_outbox_effect($1::uuid,$2::uuid,$3,$4::timestamptz,$5::integer,$6::integer) AS res`,
                [
                  params.p_effect_id,
                  params.p_lease_token ?? null,
                  params.p_error,
                  params.p_now,
                  params.p_expected_attempts ?? null,
                  params.p_expected_generation ?? null,
                ],
              );
              return { data: res.rows[0]?.res ?? null, error: null };
            }
            if (fnName === 'fn_autopilot_claim_pending_outbox_batch') {
              const res = await client.query(
                `SELECT * FROM ${schemaName}.fn_autopilot_claim_pending_outbox_batch($1::integer,$2::integer,$3::timestamptz)`,
                [params.p_limit ?? 25, params.p_lease_seconds ?? 60, params.p_now],
              );
              return { data: res.rows, error: null };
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
            return { data: null, error: { message: `Unknown RPC: ${fnName}` } };
          } catch (err: any) {
            return { data: null, error: { message: err?.message ?? String(err) } };
          }
        },
      }),
    };
    const pgAutopilotStore = new SupabaseTopicAutopilotStore(pgSupaClient as never);
    const pgRunId = 'eeee1111-1111-4111-8111-111111111111';
    const pgNow = new Date().toISOString();
    const pgClaimed = await pgAutopilotStore.claimOrCreateRun(
      {
        id: pgRunId,
        idempotencyKey: 'pg-store-idem-1',
        topic: 'PG Store Transaction Order',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: writerA,
        stage: 'awaiting_human_approval',
        version: 1,
        attempts: 1,
        storyId: 'story-pg-1',
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: pgRunId,
        eventType: 'autopilot.awaiting_human_approval',
        actorId: writerA,
        fromStage: null,
        toStage: 'awaiting_human_approval',
        createdAt: pgNow,
      },
    );
    assert(pgClaimed.created === true, 'Issue #156 PG Store: claimOrCreateRun persisted run');

    const pgPublishing = await pgAutopilotStore.transitionRun(
      pgRunId,
      1,
      { stage: 'publishing', approvedBy: writerA, approvedDecision: 'approved', approvedAt: pgNow },
      {
        runId: pgRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'awaiting_human_approval',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );
    assert(pgPublishing.stage === 'publishing' && pgPublishing.version === 2, 'Issue #156 PG Store: publishing claim persisted at v2');

    let pgOccRejected = false;
    try {
      await pgAutopilotStore.transitionRun(
        pgRunId,
        1,
        { stage: 'published' },
        {
          runId: pgRunId,
          eventType: 'autopilot.stale',
          actorId: writerA,
          fromStage: 'publishing',
          toStage: 'published',
          createdAt: pgNow,
        },
      );
    } catch (err) {
      pgOccRejected = err instanceof ConcurrentAutopilotTransitionError;
    }
    assert(pgOccRejected, 'Issue #156 PG Store: stale OCC throws ConcurrentAutopilotTransitionError');

    const pgPublished = await pgAutopilotStore.transitionRun(
      pgRunId,
      2,
      { stage: 'published', publishedAt: pgNow },
      {
        runId: pgRunId,
        eventType: 'autopilot.published',
        actorId: writerA,
        fromStage: 'publishing',
        toStage: 'published',
        createdAt: pgNow,
      },
    );
    const pgCompleted = await pgAutopilotStore.transitionRun(
      pgRunId,
      3,
      { postEffectsCompletedAt: pgNow },
      {
        runId: pgRunId,
        eventType: 'autopilot.post_effects_completed',
        actorId: writerA,
        fromStage: 'published',
        toStage: 'published',
        createdAt: pgNow,
      },
    );
    const pgFetched = await pgAutopilotStore.getById(pgRunId);
    const pgEvents = await pgAutopilotStore.getAuditEvents(pgRunId);
    assert(
      pgPublished.stage === 'published' &&
        pgCompleted.postEffectsCompletedAt !== undefined &&
        pgFetched?.stage === 'published' &&
        pgEvents.length === 4,
      'Issue #156 PG Store: publishing -> published -> postEffectsCompletedAt persisted atomically with 4 audit events',
    );

    // Outbox security: service_role-only table + 3 outbox RPCs SECURITY DEFINER & pinned search_path
    const outboxRpcMeta = await client.query(`
      SELECT p.proname, p.prosecdef, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'newsroom'
        AND p.proname IN (
          'fn_autopilot_claim_outbox_effects',
          'fn_autopilot_complete_outbox_effect',
          'fn_autopilot_fail_outbox_effect'
        )
      ORDER BY p.proname
    `);
    assert(outboxRpcMeta.rows.length === 3, 'Issue #156 Outbox: all 3 outbox RPCs exist in newsroom schema');
    for (const row of outboxRpcMeta.rows) {
      const cfg: string[] = row.proconfig ?? [];
      const sp = cfg.find((c) => c.startsWith('search_path=')) ?? '';
      assert(row.prosecdef === true, `Issue #156 Outbox: ${row.proname} is SECURITY DEFINER`);
      assert(
        sp.includes('pg_catalog') && sp.endsWith('pg_temp'),
        `Issue #156 Outbox: ${row.proname} pins search_path with pg_catalog first and pg_temp last (${sp})`,
      );
    }

    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: writerA });
    let authOutboxDenied = false;
    try {
      await client.query(`SELECT * FROM newsroom.story_production_outbox`);
    } catch {
      authOutboxDenied = true;
    }
    assert(authOutboxDenied, 'Issue #156 Outbox: authenticated caller denied SELECT on story_production_outbox');

    let authClaimOutboxDenied = false;
    try {
      await client.query(`SELECT * FROM newsroom.fn_autopilot_claim_outbox_effects('${pgRunId}'::uuid, 60, now())`);
    } catch {
      authClaimOutboxDenied = true;
    }
    assert(authClaimOutboxDenied, 'Issue #156 Outbox: authenticated caller denied EXECUTE on fn_autopilot_claim_outbox_effects');
    await client.query('ROLLBACK');

    // PostgreSQL Outbox Crash-Recovery Boundaries A, B, C, D, E
    const {
      approveAndPublishAutopilotRun,
      buildPublicationOutboxEffects,
      dispatchDurableOutboxEffects,
    } = await import('../../services/editorial/topic-autopilot');
    const { MemoryStoryService } = await import('../../services/repositories/memory/story');
    const { createValidGoldStandardAudit } = await import('../../lib/editorial/gold-standard-review');
    const { evaluatePublicationContractAsync } = await import('../../lib/editorial/canonical-publication');
    const { eventBus } = await import('../../lib/events/event-bus');
    const editorPrincipal = {
      userId: writerA,
      email: 'editor@thebreakdown.in',
      name: 'PG Editor',
      role: 'editor' as const,
      isSuperAdmin: false,
      status: 'active' as const,
      organizationId: null,
    };

    // Boundary A & C & D: Outbox entries created atomically with 'published'; partial completion & retryable failure
    const pgOutboxRunId = 'ffff1111-1111-4111-8111-111111111111';
    const storyRepoPg = new MemoryStoryService();
    const pgStoryId = `story-${pgOutboxRunId}`;
    const pgBaseStory = {
      id: pgStoryId,
      title: 'PG Outbox Recovery Story',
      slug: 'pg-outbox-recovery-story',
      headline: 'PG Outbox Recovery Story',
      summary: 'Comprehensive editorial summary for PG outbox crash-recovery testing.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Port cargo containers.',
      author: writerA,
      category: 'economy',
      status: 'review' as const,
      publicationStatus: 'draft' as const,
      storyType: 'standard' as const,
      evidenceScore: 85,
      readingTime: 2,
      publishedAt: '',
      createdAt: pgNow,
      updatedAt: pgNow,
      tags: ['economy'],
      blocks: [{ id: 'b1', type: 'paragraph' as const, data: { text: 'Body' } }],
      sources: [
        {
          id: 'src-pg-1',
          title: 'Ministry Release',
          url: 'https://commerce.gov.in/pg-outbox',
          accessedAt: pgNow,
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: 'clm-pg-1',
          claim: 'Verified claim.',
          data: 'Verified data.',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/pg-outbox',
          archiveId: 'arch-pg-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: 'src-pg-1',
        },
      ],
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
    };
    const pgAudit = createValidGoldStandardAudit(pgBaseStory);
    const pgReadyStory = { ...pgBaseStory, goldStandardAudit: pgAudit, contentFingerprint: pgAudit.contentFingerprint };
    await storyRepoPg.saveStory(pgReadyStory);
    const pgDec = await evaluatePublicationContractAsync(
      pgReadyStory,
      { ...pgReadyStory, status: 'published', publishedAt: pgNow },
      editorPrincipal,
      {
        now: new Date(pgNow),
        vault: {
          getArtifactMetadata: async (id: string) => ({
            id,
            byteLength: 2048,
            preservationState: 'preserved' as const,
            retentionState: 'verified' as const,
          }),
          verifyCryptographicIntegrity: async () => true,
        } as never,
      },
    );
    assert(pgDec.allowed === true && Boolean(pgDec.updatedStory), `Issue #156 Outbox: pgDec allowed (${pgDec.error ?? 'ok'})`);
    await storyRepoPg.saveStory(pgDec.updatedStory!, { publicationToken: pgDec.publicationToken! });
    const pgStory = (await storyRepoPg.getStory(pgStoryId))!;

    await pgAutopilotStore.claimOrCreateRun(
      {
        id: pgOutboxRunId,
        idempotencyKey: 'pg-outbox-idem-1',
        topic: 'PG Outbox Recovery Story',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: writerA,
        stage: 'publishing',
        version: 1,
        attempts: 1,
        storyId: pgStoryId,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: pgOutboxRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'awaiting_human_approval',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );

    // Boundary A: Transition to 'published' with atomic outbox insertion (both pending, none dispatched yet)
    const outboxInputs = buildPublicationOutboxEffects(pgOutboxRunId, pgStory, editorPrincipal);
    const pgOutboxPublished = await pgAutopilotStore.transitionRun(
      pgOutboxRunId,
      1,
      { stage: 'published', publishedAt: pgNow },
      {
        runId: pgOutboxRunId,
        eventType: 'autopilot.published',
        actorId: writerA,
        fromStage: 'publishing',
        toStage: 'published',
        createdAt: pgNow,
      },
      outboxInputs,
    );
    const initialOutbox = await pgAutopilotStore.getOutboxEffects(pgOutboxRunId);
    assert(
      initialOutbox.length === 2 && initialOutbox.every((e) => e.status === 'pending'),
      'Issue #156 Outbox Boundary A: 2 pending outbox entries created atomically with published transition',
    );

    // Boundary C & D: Restarted dispatcher completes 1st effect, fails on 2nd effect, then retries ONLY 2nd effect
    const restartedPgStore1 = new SupabaseTopicAutopilotStore(pgSupaClient as never);
    const dispatchedPgEffects: string[] = [];
    let failedOnce = false;
    let threwOnSecond = false;
    try {
      await dispatchDurableOutboxEffects(pgOutboxPublished, pgStory, editorPrincipal, restartedPgStore1, undefined, {
        dispatchEffect: (eff) => {
          if (eff.effectType === 'isr_revalidate_paths' && !failedOnce) {
            failedOnce = true;
            throw new Error('TRANSIENT_ISR_FAILURE');
          }
          dispatchedPgEffects.push(eff.effectType);
        },
      });
    } catch {
      threwOnSecond = true;
    }
    const midOutboxPg = await restartedPgStore1.getOutboxEffects(pgOutboxRunId);
    assert(
      threwOnSecond &&
        midOutboxPg.find((e) => e.effectType === 'event_bus_story_published')?.status === 'completed' &&
        midOutboxPg.find((e) => e.effectType === 'isr_revalidate_paths')?.status === 'failed',
      'Issue #156 Outbox Boundary C/D: partial completion preserved and failed effect remains retryable',
    );

    // Restarted dispatcher retries ONLY the failed effect and stamps run.postEffectsCompletedAt
    const restartedPgStore2 = new SupabaseTopicAutopilotStore(pgSupaClient as never);
    const recoveredOutboxRun = await dispatchDurableOutboxEffects(
      pgOutboxPublished,
      pgStory,
      editorPrincipal,
      restartedPgStore2,
      undefined,
      {
        dispatchEffect: (eff) => {
          dispatchedPgEffects.push(eff.effectType);
        },
      },
    );
    assert(
      dispatchedPgEffects.join(',') === 'event_bus_story_published,isr_revalidate_paths' &&
        recoveredOutboxRun.postEffectsCompletedAt !== undefined,
      'Issue #156 Outbox Boundary C/D: retry completes remaining effect without duplicating completed effect',
    );

    // Boundary B: Lease expiry recovery when effect was claimed/dispatched before completion recorded + EventBus dedup
    const pgLeaseRunId = 'ffff2222-2222-4222-8222-222222222222';
    await pgAutopilotStore.claimOrCreateRun(
      {
        id: pgLeaseRunId,
        idempotencyKey: 'pg-outbox-lease-1',
        topic: 'PG Lease Recovery',
        storyType: 'analysis',
        category: 'economy',
        requestedBy: writerA,
        stage: 'publishing',
        version: 1,
        attempts: 1,
        storyId: pgStoryId,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: pgLeaseRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'awaiting_human_approval',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );
    await pgAutopilotStore.transitionRun(
      pgLeaseRunId,
      1,
      { stage: 'published', publishedAt: pgNow },
      {
        runId: pgLeaseRunId,
        eventType: 'autopilot.published',
        actorId: writerA,
        fromStage: 'publishing',
        toStage: 'published',
        createdAt: pgNow,
      },
      buildPublicationOutboxEffects(pgLeaseRunId, pgStory, editorPrincipal),
    );
    // Claim with minimum valid 1-second lease anchored 5s in the past (already expired) & simulate crash
    const expiredClaim = await pgAutopilotStore.claimOutboxEffects(pgLeaseRunId, {
      leaseSeconds: 1,
      now: new Date(Date.now() - 5000),
    });
    assert(expiredClaim.length === 2, 'Issue #156 Outbox Boundary B: claimed both outbox entries before simulated crash');
    assert(Boolean(expiredClaim[0].leaseToken) && (expiredClaim[0].claimGeneration ?? 0) >= 1, 'Issue #156 F-06: claimed outbox entries carry leaseToken and claimGeneration');
    // Stale/wrong/missing/expired leaseToken cannot complete a claimed outbox row
    const staleComplete = await pgAutopilotStore.completeOutboxEffect(
      expiredClaim[0].id,
      new Date(),
      { leaseToken: '00000000-0000-4000-8000-000000000000' },
    );
    assert(staleComplete === undefined, 'Issue #156 F-06: mismatched leaseToken rejected by fn_autopilot_complete_outbox_effect');
    const missingTokenComplete = await pgAutopilotStore.completeOutboxEffect(expiredClaim[0].id, new Date());
    assert(missingTokenComplete === undefined, 'Issue #156 F-06: missing leaseToken rejected by completeOutboxEffect');
    const expiredLeaseComplete = await pgAutopilotStore.completeOutboxEffect(
      expiredClaim[0].id,
      new Date(),
      {
        leaseToken: expiredClaim[0].leaseToken,
        expectedAttempts: expiredClaim[0].attempts,
        expectedGeneration: expiredClaim[0].claimGeneration,
      },
    );
    assert(expiredLeaseComplete === undefined, 'Issue #156 F-06: expired lease rejected even with matching leaseToken');
    eventBus.clear();
    let busDeliveries = 0;
    const unsubBus = eventBus.subscribe('story:published', () => { busDeliveries++; });
    eventBus.publish({
      type: 'story:published',
      idempotencyKey: expiredClaim.find((e) => e.effectType === 'event_bus_story_published')!.effectKey,
      payload: { storyId: pgStory.id },
    });
    // Restarted dispatcher re-claims expired lease & EventBus deduplicates same idempotencyKey
    const leaseRunObj = (await restartedPgStore2.getById(pgLeaseRunId))!;
    const leaseRecovered = await dispatchDurableOutboxEffects(leaseRunObj, pgStory, editorPrincipal, restartedPgStore2, undefined);
    unsubBus();
    assert(
      busDeliveries === 1 && leaseRecovered.postEffectsCompletedAt !== undefined,
      'Issue #156 Outbox Boundary B: expired lease recovered and EventBus deduplicated by effect_key',
    );

    // Boundary E: Canonical story already saved ('published') via evaluatePublicationContractAsync, run still 'publishing' with 0 outbox rows
    const pgReconRunId = 'ffff3333-3333-4333-8333-333333333333';
    const pgReconStoryId = `story-${pgReconRunId}`;
    const baseReconStory = {
      id: pgReconStoryId,
      title: 'PG Boundary E Recovery',
      slug: 'pg-boundary-e-recovery',
      headline: 'PG Boundary E Recovery',
      summary: 'Comprehensive editorial summary for Boundary E PostgreSQL recovery.',
      heroImage: '/images/stories/india-us-steel.webp',
      heroImageAlt: 'Port cargo containers.',
      author: writerA,
      category: 'economy',
      status: 'review' as const,
      publicationStatus: 'draft' as const,
      storyType: 'standard' as const,
      evidenceScore: 85,
      readingTime: 2,
      publishedAt: '',
      createdAt: pgNow,
      updatedAt: pgNow,
      tags: ['economy'],
      blocks: [{ id: 'b-e', type: 'paragraph' as const, data: { text: 'Body' } }],
      sources: [
        {
          id: 'src-e-1',
          title: 'Ministry Release',
          url: 'https://commerce.gov.in/e-recovery',
          accessedAt: pgNow,
          tier: 1 as const,
          publisher: 'Ministry of Commerce',
          sourceType: 'official' as const,
        },
      ],
      claims: [
        {
          id: 'clm-e-1',
          claim: 'Verified claim.',
          data: 'Verified data.',
          source: 'Ministry of Commerce',
          sourceUrl: 'https://commerce.gov.in/e-recovery',
          archiveId: 'arch-e-001',
          isLegacy: false,
          tier: 1 as const,
          confidence: 95,
          status: 'verified' as const,
          sourceId: 'src-e-1',
        },
      ],
      timeline: [],
      faq: [],
      charts: [],
      relatedStoryIds: [],
      relatedEntityIds: [],
      relatedTopicIds: [],
    };
    const auditE = createValidGoldStandardAudit(baseReconStory);
    const readyE = { ...baseReconStory, goldStandardAudit: auditE, contentFingerprint: auditE.contentFingerprint };
    await storyRepoPg.saveStory(readyE);
    const decE = await evaluatePublicationContractAsync(
      readyE,
      { ...readyE, status: 'published', publishedAt: pgNow },
      editorPrincipal,
      {
        now: new Date(pgNow),
        vault: {
          getArtifactMetadata: async (id: string) => ({
            id,
            byteLength: 2048,
            preservationState: 'preserved' as const,
            retentionState: 'verified' as const,
          }),
          verifyCryptographicIntegrity: async () => true,
        } as never,
      },
    );
    await storyRepoPg.saveStory(decE.updatedStory!, { publicationToken: decE.publicationToken! });

    await pgAutopilotStore.claimOrCreateRun(
      {
        id: pgReconRunId,
        idempotencyKey: 'pg-outbox-recon-e',
        topic: 'PG Boundary E Recovery',
        storyType: 'standard',
        category: 'economy',
        requestedBy: writerA,
        stage: 'intake',
        version: 1,
        attempts: 1,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: pgReconRunId,
        eventType: 'autopilot.intake',
        actorId: writerA,
        fromStage: null,
        toStage: 'intake',
        createdAt: pgNow,
      },
    );
    await pgAutopilotStore.transitionRun(
      pgReconRunId,
      1,
      { stage: 'publishing', storyId: pgReconStoryId },
      {
        runId: pgReconRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'intake',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );
    let reconSaveCalls = 0;
    const spiedReconRepo = {
      ...storyRepoPg,
      getStory: storyRepoPg.getStory.bind(storyRepoPg),
      saveStory: async () => { reconSaveCalls++; },
    } as unknown as InstanceType<typeof MemoryStoryService>;
    const reconRes = await approveAndPublishAutopilotRun(pgReconRunId, editorPrincipal, spiedReconRepo, restartedPgStore2);
    const reconOutbox = await restartedPgStore2.getOutboxEffects(pgReconRunId);
    assert(
      reconSaveCalls === 0 &&
        reconRes.run.stage === 'published' &&
        reconRes.run.postEffectsCompletedAt !== undefined &&
        reconOutbox.length === 2 &&
        reconOutbox.every((e) => e.status === 'completed'),
      'Issue #156 Outbox Boundary E: reconciled published run and reconstructed + completed 2 outbox entries without republishing story',
    );

    // Operational Readiness: Separate EventBus + Restarted Dispatcher + Durable Consumer Deduplication
    const { recoverPendingAutopilotOutbox } = await import('../../services/editorial/topic-autopilot');
    const { EventBus } = await import('../../lib/events/event-bus');

    // Verify new RPC security (batch claim, requeue, consumer receipt, consumptions table)
    const opsRpcMeta = await client.query(`
      SELECT p.proname, p.prosecdef, p.proconfig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'newsroom'
        AND p.proname IN (
          'fn_autopilot_claim_pending_outbox_batch',
          'fn_autopilot_requeue_outbox_effect',
          'fn_autopilot_record_consumer_receipt'
        )
      ORDER BY p.proname
    `);
    assert(opsRpcMeta.rows.length === 3, 'Issue #156 Ops: all 3 operational outbox/consumer RPCs exist');
    for (const row of opsRpcMeta.rows) {
      const cfg: string[] = row.proconfig ?? [];
      const sp = cfg.find((c) => c.startsWith('search_path=')) ?? '';
      assert(
        row.prosecdef === true && sp.includes('pg_catalog') && sp.endsWith('pg_temp'),
        `Issue #156 Ops: ${row.proname} is SECURITY DEFINER with pinned search_path (${sp})`,
      );
    }

    await client.query('BEGIN');
    await actAs(client, 'authenticated', { sub: writerA });
    let authConsumptionsDenied = false;
    try {
      await client.query(`SELECT * FROM newsroom.story_production_outbox_consumptions`);
    } catch {
      authConsumptionsDenied = true;
    }
    assert(authConsumptionsDenied, 'Issue #156 Ops: authenticated denied SELECT on story_production_outbox_consumptions');
    let authBatchDenied = false;
    try {
      await client.query(`SELECT * FROM newsroom.fn_autopilot_claim_pending_outbox_batch(10, 60, now())`);
    } catch {
      authBatchDenied = true;
    }
    assert(authBatchDenied, 'Issue #156 Ops: authenticated denied EXECUTE on fn_autopilot_claim_pending_outbox_batch');
    await client.query('ROLLBACK');

    // Process-Restart Test with Separate EventBus & Restarted Dispatcher:
    // Distinguish duplicate transport delivery (2) vs duplicate business-side effect (1)
    const restartRunId = 'ffff4444-4444-4444-8444-444444444444';
    await pgAutopilotStore.claimOrCreateRun(
      {
        id: restartRunId,
        idempotencyKey: 'pg-ops-restart-1',
        topic: 'PG Ops Restart Test',
        storyType: 'standard',
        category: 'economy',
        requestedBy: writerA,
        stage: 'publishing',
        version: 1,
        attempts: 1,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: restartRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'intake',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );
    await pgAutopilotStore.transitionRun(
      restartRunId,
      1,
      { stage: 'published', storyId: pgStoryId, publishedAt: pgNow },
      {
        runId: restartRunId,
        eventType: 'autopilot.published',
        actorId: writerA,
        fromStage: 'publishing',
        toStage: 'published',
        createdAt: pgNow,
      },
      buildPublicationOutboxEffects(restartRunId, pgStory, editorPrincipal),
    );

    let transportDeliveries = 0;
    let businessEffects = 0;

    // Process 1: Dispatcher 1 + EventBus 1
    const bus1 = EventBus.createIsolated();
    bus1.subscribe('story:published', async (evt) => {
      transportDeliveries++;
      const firstTime = await pgAutopilotStore.recordConsumerReceipt(
        'webhook-notifier',
        evt.idempotencyKey ?? String(evt.payload.effectKey),
        restartRunId,
      );
      if (firstTime) businessEffects++;
    });
    const claimed1 = await pgAutopilotStore.claimOutboxEffects(restartRunId, {
      leaseSeconds: 1,
      now: new Date(Date.now() - 5000),
    });
    const ev1 = claimed1.find((e) => e.effectType === 'event_bus_story_published')!;
    bus1.publish({
      type: 'story:published',
      idempotencyKey: ev1.effectKey,
      payload: { storyId: pgStory.id, effectKey: ev1.effectKey },
    });
    await new Promise((r) => setTimeout(r, 20));
    // Process 1 terminates BEFORE completeOutboxEffect is committed!

    // Process 2: Fresh Dispatcher (restartedPgStore3) + Fresh EventBus (bus2)
    const restartedPgStore3 = new SupabaseTopicAutopilotStore(pgSupaClient as never);
    const bus2 = EventBus.createIsolated();
    bus2.subscribe('story:published', async (evt) => {
      transportDeliveries++;
      const firstTime = await restartedPgStore3.recordConsumerReceipt(
        'webhook-notifier',
        evt.idempotencyKey ?? String(evt.payload.effectKey),
        restartRunId,
      );
      if (firstTime) businessEffects++;
    });

    // Recover via background sweeper WITHOUT any new approval request
    const sweepRes = await recoverPendingAutopilotOutbox(storyRepoPg, restartedPgStore3, {
      now: new Date(Date.now() + 5000),
      dispatchEffect: async (eff) => {
        if (eff.effectType === 'event_bus_story_published') {
          bus2.publish({
            type: 'story:published',
            idempotencyKey: eff.effectKey,
            payload: { storyId: pgStory.id, effectKey: eff.effectKey },
          });
          await new Promise((r) => setTimeout(r, 20));
        }
      },
    });
    assert(
      sweepRes.completed === 2 && transportDeliveries === 2 && businessEffects === 1,
      `Issue #156 Ops Restart: at-least-once transport (${transportDeliveries}) deduplicated to 1 business effect (${businessEffects}) across fresh EventBus & restarted dispatcher`,
    );

    // Concurrent claims & Max-attempts Dead-Letter + Manual Requeue
    const dlqRunId = 'ffff5555-5555-4555-8555-555555555555';
    await pgAutopilotStore.claimOrCreateRun(
      {
        id: dlqRunId,
        idempotencyKey: 'pg-ops-dlq-1',
        topic: 'PG Ops DLQ Test',
        storyType: 'standard',
        category: 'economy',
        requestedBy: writerA,
        stage: 'publishing',
        version: 1,
        attempts: 1,
        sourcesCount: 1,
        claimsCount: 1,
        contradictionsCount: 0,
        createdAt: pgNow,
        updatedAt: pgNow,
      },
      {
        runId: dlqRunId,
        eventType: 'autopilot.publishing_claimed',
        actorId: writerA,
        fromStage: 'intake',
        toStage: 'publishing',
        createdAt: pgNow,
      },
    );
    await pgAutopilotStore.transitionRun(
      dlqRunId,
      1,
      { stage: 'published', storyId: pgStoryId, publishedAt: pgNow },
      {
        runId: dlqRunId,
        eventType: 'autopilot.published',
        actorId: writerA,
        fromStage: 'publishing',
        toStage: 'published',
        createdAt: pgNow,
      },
      [
        {
          storyId: pgStoryId,
          effectType: 'isr_revalidate_paths',
          effectKey: `autopilot:${dlqRunId}:isr_revalidate_paths:${pgStoryId}`,
          payload: { paths: ['/'] },
        },
      ],
    );

    // Concurrent claims: only one worker claims the pending row
    const [cA, cB] = await Promise.all([
      restartedPgStore3.claimPendingOutboxBatch({ limit: 10 }),
      pgAutopilotStore.claimPendingOutboxBatch({ limit: 10 }),
    ]);
    assert(
      cA.length + cB.length === 1,
      `Issue #156 Ops Concurrency: concurrent batch claims yielded exactly 1 owner (${cA.length} + ${cB.length})`,
    );
    const dlqEntry = cA[0] ?? cB[0];
    await restartedPgStore3.failOutboxEffect(dlqEntry.id, 'err-1', undefined, {
      leaseToken: dlqEntry.leaseToken,
      expectedAttempts: dlqEntry.attempts,
      expectedGeneration: dlqEntry.claimGeneration,
    });

    // Exhaust remaining 4 attempts (total 5) -> transitions to dead_letter + audit event
    for (let attempt = 2; attempt <= 5; attempt++) {
      const s = await recoverPendingAutopilotOutbox(storyRepoPg, restartedPgStore3, {
        dispatchEffect: () => { throw new Error(`err-${attempt}`); },
      });
      if (attempt === 5) {
        assert(s.deadLettered === 1, 'Issue #156 Ops DLQ: 5th failed attempt moves entry to dead_letter');
      }
    }
    const dlqList = await restartedPgStore3.listDeadLetterOutboxEffects();
    assert(
      dlqList.some((e) => e.id === dlqEntry.id && e.status === 'dead_letter' && e.attempts === 5),
      'Issue #156 Ops DLQ: dead-lettered entry observable via listDeadLetterOutboxEffects',
    );
    const dlqEvents = await restartedPgStore3.getAuditEvents(dlqRunId);
    assert(
      dlqEvents.some((e) => e.eventType === 'autopilot.outbox_dead_lettered'),
      'Issue #156 Ops DLQ: autopilot.outbox_dead_lettered audit event recorded',
    );

    // Manual requeue -> recovered by worker
    const requeued = await restartedPgStore3.requeueOutboxEffect(dlqEntry.id, writerA);
    assert(requeued?.status === 'pending' && requeued.attempts === 0, 'Issue #156 Ops DLQ: requeueOutboxEffect resets status & attempts');
    const afterRequeue = await recoverPendingAutopilotOutbox(storyRepoPg, restartedPgStore3, {
      dispatchEffect: () => {},
    });
    assert(
      afterRequeue.completed === 1 && (await restartedPgStore3.getById(dlqRunId))?.postEffectsCompletedAt !== undefined,
      'Issue #156 Ops DLQ: requeued entry recovered and run stamped postEffectsCompletedAt',
    );

    // Consumer Receipt Atomicity Failure Windows (A, B, C, D) in Real PostgreSQL
    await client.query(`
      CREATE TEMP TABLE tmp_business_mutations (
        id serial PRIMARY KEY,
        effect_key text NOT NULL,
        worker_id text NOT NULL
      )
    `);

    const atomicEffectKey = `autopilot:${restartRunId}:atomic-db-consumer`;
    const runAtomicDbConsumer = async (
      conn: InstanceType<typeof Client>,
      consumerName: string,
      effectKey: string,
      workerId: string,
      opts?: { crashBeforeMutation?: boolean; crashBeforeCommit?: boolean },
    ): Promise<boolean> => {
      await conn.query('BEGIN');
      try {
        const recRes = await conn.query(
          `SELECT newsroom.fn_autopilot_record_consumer_receipt($1, $2, $3::uuid, now()) AS inserted`,
          [consumerName, effectKey, restartRunId],
        );
        const inserted = Boolean(recRes.rows[0]?.inserted);
        if (!inserted) {
          await conn.query('COMMIT');
          return false;
        }
        if (opts?.crashBeforeMutation) {
          throw new Error('CRASH_WINDOW_A_BEFORE_MUTATION');
        }
        await conn.query(
          `INSERT INTO tmp_business_mutations (effect_key, worker_id) VALUES ($1, $2)`,
          [effectKey, workerId],
        );
        if (opts?.crashBeforeCommit) {
          throw new Error('CRASH_WINDOW_B_BEFORE_COMMIT');
        }
        await conn.query('COMMIT');
        return true;
      } catch (err) {
        await conn.query('ROLLBACK');
        throw err;
      }
    };

    // Window A: Crash after receipt insert, before business mutation -> both roll back -> retry succeeds once
    let winAThrew = false;
    try {
      await runAtomicDbConsumer(client, 'db-projection', atomicEffectKey, 'w1', { crashBeforeMutation: true });
    } catch {
      winAThrew = true;
    }
    const winACountAfterCrash = (
      await client.query(`SELECT COUNT(*)::int AS cnt FROM tmp_business_mutations WHERE effect_key = $1`, [atomicEffectKey])
    ).rows[0].cnt;
    assert(winAThrew && winACountAfterCrash === 0, 'Issue #156 Receipt Window A: crash before mutation rolled back receipt and mutation');

    // Window B: Business mutation runs, crash before commit -> both roll back
    let winBThrew = false;
    try {
      await runAtomicDbConsumer(client, 'db-projection', atomicEffectKey, 'w1', { crashBeforeCommit: true });
    } catch {
      winBThrew = true;
    }
    const winBCountAfterCrash = (
      await client.query(`SELECT COUNT(*)::int AS cnt FROM tmp_business_mutations WHERE effect_key = $1`, [atomicEffectKey])
    ).rows[0].cnt;
    assert(winBThrew && winBCountAfterCrash === 0, 'Issue #156 Receipt Window B: crash before commit rolled back mutation and receipt');

    // Window C: Two concurrent workers receive the same effect concurrently (2 separate PG connections)
    const workerConn2 = pg.getPgClient();
    await workerConn2.connect();
    try {
      // Note: tmp_business_mutations is session-local, so use newsroom.story_production_audit_events or a real table?
      // Use a real table in public schema for cross-connection concurrency verification!
      await client.query(`
        CREATE TABLE IF NOT EXISTS public.test_consumer_business_log (
          id serial PRIMARY KEY,
          effect_key text NOT NULL,
          worker_id text NOT NULL
        )
      `);
      const runConcurrentDbConsumer = async (conn: InstanceType<typeof Client>, workerId: string): Promise<boolean> => {
        await conn.query('BEGIN');
        try {
          const recRes = await conn.query(
            `SELECT newsroom.fn_autopilot_record_consumer_receipt($1, $2, $3::uuid, now()) AS inserted`,
            ['db-projection', atomicEffectKey, restartRunId],
          );
          if (!recRes.rows[0]?.inserted) {
            await conn.query('COMMIT');
            return false;
          }
          await conn.query(
            `INSERT INTO public.test_consumer_business_log (effect_key, worker_id) VALUES ($1, $2)`,
            [atomicEffectKey, workerId],
          );
          await conn.query('COMMIT');
          return true;
        } catch (err) {
          await conn.query('ROLLBACK');
          throw err;
        }
      };

      const [resW1, resW2] = await Promise.all([
        runConcurrentDbConsumer(client, 'worker-1'),
        runConcurrentDbConsumer(workerConn2, 'worker-2'),
      ]);
      const concCount = (
        await client.query(`SELECT COUNT(*)::int AS cnt FROM public.test_consumer_business_log WHERE effect_key = $1`, [atomicEffectKey])
      ).rows[0].cnt;
      assert(
        ((resW1 && !resW2) || (!resW1 && resW2)) && concCount === 1,
        `Issue #156 Receipt Window C: concurrent workers serialized to exactly 1 business mutation (w1=${resW1}, w2=${resW2}, count=${concCount})`,
      );

      // Window D: Process restarts with fresh EventBus and receives the same effect
      const freshBus = EventBus.createIsolated();
      let busDeliveriesD = 0;
      let dbAppliedD = false;
      freshBus.subscribe('story:published', async (evt) => {
        busDeliveriesD++;
        dbAppliedD = await runConcurrentDbConsumer(workerConn2, 'worker-restart');
      });
      freshBus.publish({
        type: 'story:published',
        idempotencyKey: atomicEffectKey,
        payload: { effectKey: atomicEffectKey },
      });
      await new Promise((r) => setTimeout(r, 30));
      const countAfterRestart = (
        await client.query(`SELECT COUNT(*)::int AS cnt FROM public.test_consumer_business_log WHERE effect_key = $1`, [atomicEffectKey])
      ).rows[0].cnt;
      assert(
        busDeliveriesD === 1 && dbAppliedD === false && countAfterRestart === 1,
        `Issue #156 Receipt Window D: fresh EventBus transport delivered (${busDeliveriesD}), DB receipt blocked duplicate (${countAfterRestart})`,
      );
      await client.query(`DROP TABLE IF EXISTS public.test_consumer_business_log`);
    } finally {
      await workerConn2.end().catch(() => {});
    }

    // ─────────────────────────────────────────────────────────────────
    // Issue #181: Migration 037 GSR Ledger Triggers, FKs & RLS
    // ─────────────────────────────────────────────────────────────────
    const gsrEditorId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const gsrReviewerId = 'bbbbbbbb-2222-4222-8222-222222222222';
    const gsrImposterId = 'cccccccc-3333-4333-8333-333333333333';
    const gsrStoryId = 'dddddddd-4444-4444-8444-444444444444';

    await client.query(
      `INSERT INTO auth.users (id, email) VALUES ($1, 'me-gsr@thebreakdown.in'), ($2, 'rev-gsr@thebreakdown.in'), ($3, 'imp-gsr@thebreakdown.in') ON CONFLICT (id) DO NOTHING`,
      [gsrEditorId, gsrReviewerId, gsrImposterId]
    );
    await client.query(
      `INSERT INTO public.user_roles (user_id, role, status) VALUES ($1, 'managing_editor', 'active'), ($2, 'researcher', 'active'), ($3, 'researcher', 'active') ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, status = EXCLUDED.status`,
      [gsrEditorId, gsrReviewerId, gsrImposterId]
    );
    await client.query(
      `INSERT INTO public.stories (id, title, slug, summary, status) VALUES ($1, 'GSR DB Test Story', 'gsr-db-test-story', 'Summary', 'review') ON CONFLICT (id) DO NOTHING`,
      [gsrStoryId]
    );

    // Non-managing-editor cannot insert a reviewer profile via RLS
    let rlsBlockedNonEditorProfile = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_reviewer_profiles (user_id, display_name, profile_type, verification_state) VALUES ($1, 'Self Approved', 'external_expert', 'active')`,
        [gsrReviewerId]
      );
    } catch {
      rlsBlockedNonEditorProfile = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(rlsBlockedNonEditorProfile, 'Issue #181 DB RLS: non-editor cannot self-create active reviewer profile');

    // Managing editor may create a reviewer profile under authenticated RLS.
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
    ]);
    const managerProfileInsert = await client.query(
      `INSERT INTO newsroom.gsr_reviewer_profiles
         (user_id, display_name, profile_type, verification_state, approved_by_user_id, approved_at)
       VALUES ($1, 'Manager-approved expert', 'external_expert', 'active', $2, now())
       RETURNING id`,
      [gsrImposterId, gsrEditorId]
    );
    assert(
      Boolean(managerProfileInsert.rows[0]?.id),
      'Issue #181 DB RLS: managing editor can insert reviewer profile',
    );
    await client.query('ROLLBACK');

    // Managing editor cannot self-approve their own active reviewer profile at the DB level
    let rlsBlockedSelfActiveProfile = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_reviewer_profiles
           (user_id, display_name, profile_type, verification_state, approved_by_user_id, approved_at)
         VALUES ($1, 'Self-Approved Managing Editor', 'editor', 'active', $1, now())`,
        [gsrEditorId]
      );
    } catch {
      rlsBlockedSelfActiveProfile = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(
      rlsBlockedSelfActiveProfile,
      'Issue #181 DB Constraint/RLS: managing editor cannot self-approve active reviewer profile',
    );

    // Managing editor creates active profile & assignment
    const profInsert = await client.query(
      `INSERT INTO newsroom.gsr_reviewer_profiles (user_id, display_name, profile_type, verification_state, approved_by_user_id, approved_at)
       VALUES ($1, 'Dr. DB Expert', 'external_expert', 'active', $2, now())
       ON CONFLICT (user_id, profile_type) DO UPDATE SET verification_state = 'active'
       RETURNING id`,
      [gsrReviewerId, gsrEditorId]
    );
    const gsrProfileId = profInsert.rows[0].id;
    const assignInsert = await client.query(
      `INSERT INTO newsroom.gsr_review_assignments (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
       VALUES ($1, 1, $2, $3, $4, 'fp-v1-sha256', 1, 'assigned')
       RETURNING id`,
      [gsrStoryId, gsrProfileId, gsrReviewerId, gsrEditorId]
    );
    const gsrAssignId = assignInsert.rows[0].id;

    // Assignment INSERT RLS: managing editors can assign; ordinary reviewers cannot.
    let editorAssignmentId = '';
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
    ]);
    const editorAssignment = await client.query(
      `INSERT INTO newsroom.gsr_review_assignments
         (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
       VALUES ($1, 1, $2, $3, $4, 'fp-rls-test', 1, 'assigned')
       RETURNING id`,
      [gsrStoryId, gsrProfileId, gsrReviewerId, gsrEditorId]
    );
    editorAssignmentId = editorAssignment.rows[0].id;
    assert(Boolean(editorAssignmentId), 'Issue #181 DB RLS: managing editor can insert reviewer assignment');
    await client.query('ROLLBACK');

    let rlsBlockedReviewerAssignment = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments
           (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, 1, $2, $3, $4, 'fp-rls-test-denied', 1, 'assigned')`,
        [gsrStoryId, gsrProfileId, gsrReviewerId, gsrReviewerId]
      );
    } catch {
      rlsBlockedReviewerAssignment = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(
      rlsBlockedReviewerAssignment,
      'Issue #181 DB RLS: ordinary reviewer cannot create reviewer assignments',
    );

    // Imposter cannot insert an event for another reviewer's assignment
    let imposterBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrImposterId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, conflict_of_interest_declared)
         VALUES ($1, $2, 1, $3, $4, 'external_expert', 'fp-v1-sha256', 1, 'pass', false)`,
        [gsrAssignId, gsrStoryId, gsrReviewerId, gsrProfileId]
      );
    } catch {
      imposterBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(imposterBlocked, 'Issue #181 DB RLS: imposter cannot insert event for another reviewer assignment');

    const phase1PassCriteria = JSON.stringify([
      { id: '1.1', passed: true },
      { id: '1.2', passed: true },
      { id: '1.3', passed: true },
      { id: '1.4', passed: true },
      { id: '1.5', passed: true },
      { id: '1.6', passed: true },
      { id: '1.7', passed: true },
      { id: '1.8', passed: true },
    ]);

    // Assigned reviewer submits event; trigger overrides any spoofed fingerprint/user
    let reviewerEventId = '';
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
    ]);
    const evRes = await client.query(
      `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, criteria_responses, conflict_of_interest_declared)
       VALUES ($1, $2, 1, $3, $4, 'external_expert', 'spoofed-fp', 99, 'pass', $5::jsonb, false)
       RETURNING id, content_fingerprint, reviewed_version, reviewer_user_id`,
      [gsrAssignId, gsrStoryId, gsrImposterId, gsrProfileId, phase1PassCriteria]
    );
    await client.query('COMMIT');
    reviewerEventId = evRes.rows[0].id;
    assert(
      evRes.rows[0].content_fingerprint === 'fp-v1-sha256' &&
      Number(evRes.rows[0].reviewed_version) === 1 &&
      evRes.rows[0].reviewer_user_id === gsrReviewerId,
      'Issue #181 DB Trigger: fn_gsr_bind_review_event binds identity, fingerprint, and version from trusted assignment'
    );

    // Append-only trigger blocks UPDATE and DELETE even as superuser/service_role
    let updateBlocked = false;
    let deleteBlocked = false;
    try {
      await client.query(`UPDATE newsroom.gsr_review_events SET decision = 'fail' WHERE id = $1`, [reviewerEventId]);
    } catch {
      updateBlocked = true;
    }
    try {
      await client.query(`DELETE FROM newsroom.gsr_review_events WHERE id = $1`, [reviewerEventId]);
    } catch {
      deleteBlocked = true;
    }
    assert(updateBlocked && deleteBlocked, 'Issue #181 DB Trigger: gsr_review_events is strictly append-only (UPDATE & DELETE blocked)');

    // ─────────────────────────────────────────────────────────────────
    // Second Pass GSR & Scheduler DB Tests (COI, Concurrency, Phase 6, Atomic Publish)
    // ─────────────────────────────────────────────────────────────────
    const directAssignCheck = await client.query(
      `SELECT status FROM newsroom.gsr_review_assignments WHERE id = $1`,
      [gsrAssignId],
    );
    assert(
      directAssignCheck.rows[0]?.status === 'completed',
      'Issue #181 DB Trigger: direct PostgREST event INSERT atomically transitions assignment to completed',
    );

    // Second terminal direct PostgREST INSERT on completed assignment is blocked
    let secondDirectInsertBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, criteria_responses, conflict_of_interest_declared)
         VALUES ($1, $2, 1, $3, $4, 'external_expert', 'fp-v1-sha256', 1, 'pass', $5::jsonb, false)`,
        [gsrAssignId, gsrStoryId, gsrReviewerId, gsrProfileId, phase1PassCriteria],
      );
    } catch {
      secondDirectInsertBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(
      secondDirectInsertBlocked,
      'Issue #181 DB Trigger/Index: second terminal direct INSERT on same assignment is rejected',
    );

    // Real two-connection concurrency test on newsroom.fn_gsr_submit_review_decision + idempotent retry
    const concAssign = (
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, 1, $2, $3, $4, 'fp-conc-sha256', 1, 'assigned')
         RETURNING id`,
        [gsrStoryId, gsrProfileId, gsrReviewerId, gsrEditorId],
      )
    ).rows[0].id as string;

    const c1 = pg.getPgClient();
    const c2 = pg.getPgClient();
    await c1.connect();
    await c2.connect();
    try {
      const submitAtomic = async (conn: InstanceType<typeof Client>, idemKey: string) => {
        await conn.query('BEGIN');
        try {
          await conn.query(`SET LOCAL ROLE authenticated`);
          await conn.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
            JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
          ]);
          const res = await conn.query(
            `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'pass', $4::jsonb, 'Concurrent check', false, $2, $3::uuid, 'fp-conc-sha256') AS result`,
            [concAssign, idemKey, gsrStoryId, phase1PassCriteria],
          );
          await conn.query('COMMIT');
          return res.rows[0].result;
        } catch (err) {
          await conn.query('ROLLBACK');
          throw err;
        }
      };

      const [r1, r2] = await Promise.allSettled([
        submitAtomic(c1, 'idem-pg-race-1'),
        submitAtomic(c2, 'idem-pg-race-2'),
      ]);
      const won = r1.status === 'fulfilled' ? r1.value : (r2.status === 'fulfilled' ? r2.value : null);
      const lost = r1.status === 'rejected' ? r1.reason : (r2.status === 'rejected' ? r2.reason : null);
      const concEventCnt = (
        await client.query(`SELECT count(*)::int AS cnt FROM newsroom.gsr_review_events WHERE assignment_id = $1`, [concAssign])
      ).rows[0].cnt;
      assert(
        Boolean(won) && Boolean(lost) && concEventCnt === 1 && won.assignment_status === 'completed',
        `Issue #181 DB Concurrency: 2 parallel fn_gsr_submit_review_decision calls yielded 1 winner + 1 rejection (events=${concEventCnt})`,
      );

      // Idempotent retry AFTER assignment transitioned to 'completed' returns original event cleanly
      const winnerKey = r1.status === 'fulfilled' ? 'idem-pg-race-1' : 'idem-pg-race-2';
      const retryRes = await submitAtomic(c1, winnerKey);
      assert(
        retryRes.idempotent === true && retryRes.event?.id === won.event?.id,
        'Issue #181 DB RPC: idempotent retry after assignment completion returns existing event',
      );

      // Mismatched payload with same idempotency_key fails closed
      let mismatchRejected = false;
      await c1.query('BEGIN');
      try {
        await c1.query(`SET LOCAL ROLE authenticated`);
        await c1.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
        ]);
        await c1.query(
          `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'fail', '[{"id":"1.1","passed":false,"notes":"flip"}]'::jsonb, 'Flip', false, $2, $3::uuid, 'fp-conc-sha256')`,
          [concAssign, winnerKey, gsrStoryId],
        );
      } catch {
        mismatchRejected = true;
      } finally {
        await c1.query('ROLLBACK');
      }
      assert(mismatchRejected, 'Issue #181 DB RPC: idempotency key reuse with mismatched payload fails closed');
    } finally {
      await c1.end().catch(() => {});
      await c2.end().catch(() => {});
    }

    // COI Event Lifecycle in real PostgreSQL (triggers, constraints, RLS, append-only actions, replacement)
    const repReviewerId = 'eeeeeeee-5555-4555-8555-555555555555';
    await client.query(
      `INSERT INTO auth.users (id, email) VALUES ($1, 'rep-gsr@thebreakdown.in') ON CONFLICT (id) DO NOTHING`,
      [repReviewerId],
    );
    await client.query(
      `INSERT INTO public.user_roles (user_id, role, status) VALUES ($1, 'researcher', 'active') ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, status = EXCLUDED.status`,
      [repReviewerId],
    );
    const repProfId = (
      await client.query(
        `INSERT INTO newsroom.gsr_reviewer_profiles (user_id, display_name, profile_type, discipline_or_perspective, verification_state, approved_by_user_id, approved_at)
         VALUES ($1, 'Dr. DB Replacement', 'external_expert', 'Public Law', 'active', $2, now())
         RETURNING id`,
        [repReviewerId, gsrEditorId],
      )
    ).rows[0].id as string;

    const coiAssignId = (
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, 1, $2, $3, $4, 'fp-coi-sha256', 1, 'assigned')
         RETURNING id`,
        [gsrStoryId, gsrProfileId, gsrReviewerId, gsrEditorId],
      )
    ).rows[0].id as string;

    // COI + 'pass' is blocked by DB constraint/trigger
    let coiPassBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
      ]);
      await client.query(
        `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'pass', '[]'::jsonb, 'COI note', true, 'idem-coi-bad-pass', $2::uuid, 'fp-coi-sha256')`,
        [coiAssignId, gsrStoryId],
      );
    } catch {
      coiPassBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(coiPassBlocked, 'Issue #181 DB COI: conflicted reviewer cannot submit approving pass');

    // Reviewer discloses COI -> assignment atomically becomes 'revoked'
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
    ]);
    const coiEventOut = (
      await client.query(
        `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'revision_required', '[{"id":"1.1","passed":false,"notes":"Recused for advisory role"}]'::jsonb, 'Previously consulted for subject agency', true, 'idem-coi-ok', $2::uuid, 'fp-coi-sha256') AS res`,
        [coiAssignId, gsrStoryId],
      )
    ).rows[0].res;
    await client.query('COMMIT');
    const coiEventId = coiEventOut.event.id as string;
    assert(
      coiEventOut.assignment_status === 'revoked' && coiEventOut.event.conflict_of_interest_declared === true,
      'Issue #181 DB COI: COI disclosure recorded atomically and assignment revoked',
    );

    // Ordinary reviewer cannot supersede/revoke COI event via RPC or direct table INSERT
    let ordinaryAdjBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrImposterId, role: 'authenticated' }),
      ]);
      await client.query(
        `SELECT newsroom.fn_gsr_adjudicate_review_event($1::uuid, 'superseded', 'Unauthorized attempt', NULL, NULL)`,
        [coiEventId],
      );
    } catch {
      ordinaryAdjBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(ordinaryAdjBlocked, 'Issue #181 DB COI: ordinary reviewer denied fn_gsr_adjudicate_review_event');

    let ordinaryActionInsertBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_review_event_actions (target_event_id, story_id, phase_id, assignment_id, action_kind, actor_user_id, actor_role, reason)
         VALUES ($1, $2, 1, $3, 'superseded', $4, 'managing_editor', 'Attempt direct insert')`,
        [coiEventId, gsrStoryId, coiAssignId, gsrReviewerId],
      );
    } catch {
      ordinaryActionInsertBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(ordinaryActionInsertBlocked, 'Issue #181 DB COI RLS: ordinary/self reviewer cannot insert into gsr_review_event_actions');

    // Replacement independent reviewer completes Phase 1 assignment, then independent managing editor adjudicates COI
    const repAssignId = (
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, 1, $2, $3, $4, 'fp-coi-sha256', 1, 'assigned')
         RETURNING id`,
        [gsrStoryId, repProfId, repReviewerId, gsrEditorId],
      )
    ).rows[0].id as string;

    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: repReviewerId, role: 'authenticated' }),
    ]);
    const repEventOut = (
      await client.query(
        `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'pass', $3::jsonb, 'Independent review complete', false, 'idem-rep-coi-ok', $2::uuid, 'fp-coi-sha256') AS res`,
        [repAssignId, gsrStoryId, phase1PassCriteria],
      )
    ).rows[0].res;
    await client.query('COMMIT');
    const repEventId = repEventOut.event.id as string;

    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
    ]);
    const adjOut = (
      await client.query(
        `SELECT newsroom.fn_gsr_adjudicate_review_event($1::uuid, 'superseded', 'Independent external expert replacement recorded', $2::uuid, 'idem-adj-coi-1') AS res`,
        [coiEventId, repEventId],
      )
    ).rows[0].res;
    await client.query('COMMIT');
    assert(
      adjOut.action?.target_event_id === coiEventId &&
        adjOut.action?.replacement_event_id === repEventId &&
        adjOut.action?.actor_user_id === gsrEditorId,
      'Issue #181 DB COI: authorized managing_editor recorded append-only COI adjudication linking independent replacement',
    );

    let actionImmutable = false;
    try {
      await client.query(`UPDATE newsroom.gsr_review_event_actions SET reason = 'mutated' WHERE id = $1`, [adjOut.action.id]);
    } catch {
      actionImmutable = true;
    }
    assert(actionImmutable, 'Issue #181 DB COI: gsr_review_event_actions is strictly append-only (UPDATE blocked)');

    // Phase 6 DB triggers & RLS checks
    const phase6RunId = 'ffffffff-6666-4666-8666-666666666666';
    await client.query(
      `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, sources_count, claims_count, created_at, updated_at)
       VALUES ($1, 'p6-db-test', 'P6 Topic', 'briefing', 'economy', 'user-1', 'awaiting_human_approval', 2, $2, 1, 1, now() - interval '10 minutes', now())`,
      [phase6RunId, gsrStoryId],
    );

    let authPhase6Denied = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
      ]);
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 2, $2, 1, 'fp-p6', 'phase6-density-v2', now(), repeat('a', 64), true, '{}'::jsonb)`,
        [phase6RunId, gsrStoryId],
      );
    } catch {
      authPhase6Denied = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(authPhase6Denied, 'Issue #181 DB Phase 6: authenticated caller denied direct INSERT into gsr_phase6_machine_evidence');

    let badVersionPhase6Blocked = false;
    try {
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 99, $2, 1, 'fp-p6', 'phase6-density-v2', now(), repeat('a', 64), true, '{}'::jsonb)`,
        [phase6RunId, gsrStoryId],
      );
    } catch {
      badVersionPhase6Blocked = true;
    }
    assert(badVersionPhase6Blocked, 'Issue #181 DB Phase 6 Trigger: production_run_version mismatch rejected');

    let badStoryVersionPhase6Blocked = false;
    try {
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
         VALUES ($1, 2, $2, 99, 'fp-p6', 'phase6-density-v2', now(), repeat('a', 64), true, '{}'::jsonb)`,
        [phase6RunId, gsrStoryId],
      );
    } catch {
      badStoryVersionPhase6Blocked = true;
    }
    assert(badStoryVersionPhase6Blocked, 'Issue #181 DB Phase 6 Trigger: public.stories.version mismatch rejected');

    const srPhase6Denied = await (async () => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE service_role`);
        await client.query(
          `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
           VALUES ($1, 2, $2, 1, 'fp-p6-sr', 'phase6-density-v2', now(), repeat('a', 64), true, '{"claimsCount":1}'::jsonb)`,
          [phase6RunId, gsrStoryId],
        );
        return false;
      } catch (e: unknown) {
        return (e as { code?: string }).code === '42501';
      } finally {
        await client.query('ROLLBACK');
      }
    })();
    assert(srPhase6Denied, 'P0.3 DB Phase 6: service_role denied direct INSERT into gsr_phase6_machine_evidence (42501)');

    const validPhase6Row = await client.query(
      `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
       VALUES ($1, 2, $2, 1, 'fp-p6', 'phase6-density-v2', now(), repeat('a', 64), true, '{"claimsCount":1}'::jsonb)
       RETURNING id, execution_source`,
      [phase6RunId, gsrStoryId],
    );
    assert(validPhase6Row.rows[0]?.execution_source === 'server_machine_execution', 'Issue #181 DB Phase 6: privileged evidence insert bound to real run & story versions succeeds');

    // Atomic Scheduler Publication RPC fencing in real PostgreSQL
    const schedAuthDenied = await (async () => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE authenticated`);
        await client.query(
          `SELECT public.fn_publish_scheduled_story_fenced('00000000-0000-4000-8000-000000000001'::uuid, $1::uuid, '__claim:none', 1)`,
          [gsrStoryId],
        );
        return false;
      } catch {
        return true;
      } finally {
        await client.query('ROLLBACK');
      }
    })();
    assert(schedAuthDenied, 'Scheduler RPC: authenticated caller denied EXECUTE on fn_publish_scheduled_story_fenced');

    const fenceStoryId = '77777777-7777-4777-8777-777777777777';
    const fenceSchedId = '88888888-8888-4888-8888-888888888888';
    await client.query(
      `INSERT INTO public.stories (id, title, slug, summary, status, claims)
       VALUES ($1, 'Atomic Scheduler DB Story', 'atomic-sched-db-story', 'Summary', 'scheduled', '[{"id":"c1","claim":"Verified","archiveId":"arch-pg-1"}]'::jsonb)`,
      [fenceStoryId],
    );
    // Worker A holds active claim __claim:pg-a; Worker B reclaims __claim:pg-b
    await client.query(
      `INSERT INTO public.editorial_schedule (id, story_id, slot_date, slot_position, status, block_reason)
       VALUES ($1, $2, '2026-12-18', 1, 'in_progress', '__claim:pg-b')`,
      [fenceSchedId, fenceStoryId],
    );

    let retiredSchedBlocked = false;
    try {
      await client.query(
        `SELECT public.fn_publish_scheduled_story_fenced($1::uuid, $2::uuid, '__claim:pg-a', 1, now()) AS res`,
        [fenceSchedId, fenceStoryId],
      );
    } catch (e: unknown) {
      retiredSchedBlocked = (e as { code?: string }).code === '28000';
    }
    const afterStaleStory = await client.query(`SELECT status FROM public.stories WHERE id = $1`, [fenceStoryId]);
    assert(
      retiredSchedBlocked && afterStaleStory.rows[0]?.status === 'scheduled',
      'Scheduler RPC: retired fn_publish_scheduled_story_fenced fails closed (28000) without publishing story',
    );

    // ─────────────────────────────────────────────────────────────────
    // Third-Pass Hardening PostgreSQL Concurrency & History Tests
    // ─────────────────────────────────────────────────────────────────

    // 1. Scheduler story-version concurrency race across two real PG connections:
    // Worker A evaluates story at version 1 and pauses -> Transaction B edits story (version bumps to 2) -> Worker A resumes & MUST be rejected
    const verStoryId = '77777777-7777-4777-8777-777777777778';
    const verSchedId = '88888888-8888-4888-8888-888888888889';
    await client.query(
      `INSERT INTO public.stories (id, title, slug, summary, status, claims, content_fingerprint)
       VALUES ($1, 'Original Evaluated Title', 'sched-ver-race-story', 'Original summary', 'scheduled', '[{"id":"c1","claim":"Verified","archiveId":"arch-ver-1"}]'::jsonb, 'fp-v1-original')`,
      [verStoryId],
    );
    await client.query(
      `INSERT INTO public.editorial_schedule (id, story_id, slot_date, slot_position, status, block_reason)
       VALUES ($1, $2, '2026-12-18', 2, 'in_progress', '__claim:worker-a-ver')`,
      [verSchedId, verStoryId],
    );

    const conn2 = pg.getPgClient();
    await conn2.connect();
    try {
      await conn2.query(
        `UPDATE public.stories SET title = 'Edited Mid-Flight Title', content_fingerprint = 'fp-v2-edited' WHERE id = $1`,
        [verStoryId],
      );
    } finally {
      await conn2.end().catch(() => {});
    }
    const postEditRow = (
      await client.query(`SELECT version, status, gold_standard_audit, content_fingerprint FROM public.stories WHERE id = $1`, [verStoryId])
    ).rows[0];
    assert(postEditRow.version === 2, 'Scheduler Version Race: bump_story_version incremented stories.version to 2');

    let retiredSchedVerBlocked = false;
    try {
      await client.query(
        `SELECT public.fn_publish_scheduled_story_fenced($1::uuid, $2::uuid, '__claim:worker-a-ver', 1, now(), NULL, '{"contentFingerprint":"fp-v1-original"}'::jsonb, 'fp-v1-original') AS res`,
        [verSchedId, verStoryId],
      );
    } catch (e: unknown) {
      retiredSchedVerBlocked = (e as { code?: string }).code === '28000';
    }
    assert(retiredSchedVerBlocked, 'Scheduler Version Race: retired RPC fails closed (28000) without publishing edited story');

    // 2. Autopilot SQL publication fencing (fn_autopilot_claim_publish_run & fn_autopilot_publish_story_fenced)
    const apFenceStoryId = '77777777-7777-4777-8777-777777777779';
    const apFenceRunId = '99999999-9999-4999-8999-999999999991';
    const apAuthDenied = await (async () => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE authenticated`);
        await client.query(
          `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid)`,
          [apFenceRunId],
        );
        return false;
      } catch {
        return true;
      } finally {
        await client.query('ROLLBACK');
      }
    })();
    assert(apAuthDenied, 'Autopilot Publish RPC: authenticated caller denied EXECUTE on fn_autopilot_claim_publish_run');

    await client.query(
      `INSERT INTO public.stories (id, title, slug, summary, status, claims, content_fingerprint)
       VALUES ($1, 'Autopilot Fenced PG Story', 'autopilot-fenced-pg-story', 'Summary', 'review', '[{"id":"c1","claim":"Verified","archiveId":"arch-ap-1"}]'::jsonb, 'fp-ap-v1')`,
      [apFenceStoryId],
    );
    await client.query(
      `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, sources_count, claims_count)
       VALUES ($1, 'ap-fence-pg-key', 'Autopilot PG Topic', 'briefing', 'economy', $2, 'awaiting_human_approval', 4, $3, 1, 1)`,
      [apFenceRunId, gsrEditorId, apFenceStoryId],
    );

    const claimT0 = '2026-12-18T10:00:00.000Z';
    const apClaimA = (
      await client.query(
        `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, 4, NULL, 30, $2, $2, 'approved', $3::timestamptz, 1, '{}'::jsonb, $3::timestamptz) AS res`,
        [apFenceRunId, gsrEditorId, claimT0],
      )
    ).rows[0].res;
    assert(apClaimA.claimed === true && Boolean(apClaimA.claim_token), 'Autopilot Publish RPC: Worker A claimed publish lease');

    // Concurrent Worker B before lease expiry is blocked
    const apClaimBActive = (
      await client.query(
        `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, NULL, NULL, 60, $2, $2, 'approved', $3::timestamptz, 1, '{}'::jsonb, $3::timestamptz) AS res`,
        [apFenceRunId, gsrEditorId, '2026-12-18T10:00:10.000Z'],
      )
    ).rows[0].res;
    assert(apClaimBActive.claimed === false && apClaimBActive.reason === 'active_publish_claim_held', 'Autopilot Publish RPC: active unexpired lease blocks concurrent Worker B');

    // After lease expiry (+45s), Worker B acquires a fresh lease token
    const claimT1 = '2026-12-18T10:00:45.000Z';
    const apClaimBExpired = (
      await client.query(
        `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, NULL, NULL, 60, $2, $2, 'approved', $3::timestamptz, 1, '{}'::jsonb, $3::timestamptz) AS res`,
        [apFenceRunId, gsrEditorId, claimT1],
      )
    ).rows[0].res;
    assert(
      apClaimBExpired.claimed === true && apClaimBExpired.claim_token !== apClaimA.claim_token,
      'Autopilot Publish RPC: Worker B reclaims expired lease with new unique claim_token',
    );

    // Retired newsroom.fn_autopilot_publish_story_fenced must fail closed (28000) for all callers
    let retiredApBlocked = false;
    try {
      await client.query(
        `SELECT newsroom.fn_autopilot_publish_story_fenced($1::uuid, $2::integer, $3::uuid, $4::uuid, 1, 'fp-ap-v1', $5::timestamptz, NULL, '{"contentFingerprint":"fp-ap-v1"}'::jsonb, $6, '{}'::jsonb, NULL, $5::timestamptz) AS res`,
        [apFenceRunId, apClaimA.run.version, apClaimA.claim_token, apFenceStoryId, claimT1, gsrEditorId],
      );
    } catch (e: unknown) {
      retiredApBlocked = (e as { code?: string }).code === '28000';
    }
    const apFinalStory = (await client.query(`SELECT status FROM public.stories WHERE id = $1`, [apFenceStoryId])).rows[0];
    assert(
      retiredApBlocked && apFinalStory.status !== 'published',
      'Autopilot Publish RPC: retired fn_autopilot_publish_story_fenced fails closed (28000) without publishing story',
    );

    // 3. Adjudication 5-field idempotency conflict in real PostgreSQL
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
    ]);
    const adjRetryOk = (
      await client.query(
        `SELECT newsroom.fn_gsr_adjudicate_review_event($1::uuid, 'superseded', 'Independent external expert replacement recorded', $2::uuid, 'idem-adj-coi-1') AS res`,
        [coiEventId, repEventId],
      )
    ).rows[0].res;
    await client.query('COMMIT');
    assert(adjRetryOk.idempotent === true, 'Issue #181 DB Adjudication: exact 5-field retry returns idempotent=true');

    let adjMismatchBlocked = false;
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL ROLE authenticated`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify({ sub: gsrEditorId, role: 'authenticated' }),
      ]);
      await client.query(
        `SELECT newsroom.fn_gsr_adjudicate_review_event($1::uuid, 'revoked', 'Independent external expert replacement recorded', $2::uuid, 'idem-adj-coi-1') AS res`,
        [coiEventId, repEventId],
      );
    } catch {
      adjMismatchBlocked = true;
    } finally {
      await client.query('ROLLBACK');
    }
    assert(adjMismatchBlocked, 'Issue #181 DB Adjudication: mismatched action_kind with same idempotency_key rejected (23505)');

    // 4. Reviewer discipline_or_perspective snapshot immutability in PostgreSQL
    const snappedPerspRow = (
      await client.query(`SELECT discipline_or_perspective FROM newsroom.gsr_review_events WHERE id = $1`, [repEventId])
    ).rows[0];
    await client.query(
      `UPDATE newsroom.gsr_reviewer_profiles SET discipline_or_perspective = 'Mutated Future Discipline' WHERE id = $1`,
      [repProfId],
    );
    const afterProfileEditRow = (
      await client.query(`SELECT discipline_or_perspective FROM newsroom.gsr_review_events WHERE id = $1`, [repEventId])
    ).rows[0];
    assert(
      snappedPerspRow.discipline_or_perspective === 'Public Law' &&
        afterProfileEditRow.discipline_or_perspective === 'Public Law',
      'Issue #181 DB Perspective History: gsr_review_events.discipline_or_perspective stays immutable after profile edit',
    );

    // ─────────────────────────────────────────────────────────────────
    // Fourth-Pass PostgreSQL Enforcement Tests (Checklist & Phase 6 Chronology)
    // ─────────────────────────────────────────────────────────────────

    // 1. DB-enforced canonical checklist validation on BOTH RPC and Direct PostgREST INSERTs
    const chkAssignId = (
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments (story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, 1, $2, $3, $4, 'fp-chk-sha256', 1, 'assigned')
         RETURNING id`,
        [gsrStoryId, gsrProfileId, gsrReviewerId, gsrEditorId],
      )
    ).rows[0].id as string;

    const assertRpcChecklistRejected = async (
      label: string,
      decision: string,
      criteriaJson: string,
      coi = false,
      notes: string | null = 'Notes',
    ) => {
      let rejected = false;
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE authenticated`);
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
        ]);
        await client.query(
          `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, $2, $3::jsonb, $4, $5, NULL, $6::uuid, 'fp-chk-sha256')`,
          [chkAssignId, decision, criteriaJson, notes, coi, gsrStoryId],
        );
      } catch {
        rejected = true;
      } finally {
        await client.query('ROLLBACK');
      }
      const st = (await client.query(`SELECT status FROM newsroom.gsr_review_assignments WHERE id = $1`, [chkAssignId])).rows[0].status;
      assert(rejected && st === 'assigned', `Fourth Pass DB RPC Checklist: ${label} rejected & assignment remains assigned`);
    };

    const assertDirectChecklistRejected = async (
      label: string,
      decision: string,
      criteriaJson: string,
      coi = false,
      notes: string | null = 'Notes',
    ) => {
      let rejected = false;
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE authenticated`);
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
          JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
        ]);
        await client.query(
          `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, criteria_responses, notes, conflict_of_interest_declared)
           VALUES ($1, $2, 1, $3, $4, 'external_expert', 'fp-chk-sha256', 1, $5, $6::jsonb, $7, $8)`,
          [chkAssignId, gsrStoryId, gsrReviewerId, gsrProfileId, decision, criteriaJson, notes, coi],
        );
      } catch {
        rejected = true;
      } finally {
        await client.query('ROLLBACK');
      }
      const st = (await client.query(`SELECT status FROM newsroom.gsr_review_assignments WHERE id = $1`, [chkAssignId])).rows[0].status;
      assert(rejected && st === 'assigned', `Fourth Pass DB Direct INSERT Checklist: ${label} rejected & assignment remains assigned`);
    };

    const incompleteCriteria = JSON.stringify([{ id: '1.1', passed: true }]);
    const unknownCriteria = JSON.stringify([
      ...JSON.parse(phase1PassCriteria).slice(0, 7),
      { id: '1.99', passed: true },
    ]);
    const duplicateCriteria = JSON.stringify([
      ...JSON.parse(phase1PassCriteria).slice(0, 7),
      { id: '1.1', passed: true },
    ]);
    const negativeWithoutNote = JSON.stringify([{ id: '1.1', passed: false }]);
    const passWithFailed = JSON.stringify([
      { id: '1.1', passed: false, notes: 'Failed check' },
      ...JSON.parse(phase1PassCriteria).slice(1),
    ]);

    await assertRpcChecklistRejected('missing mandatory criteria on pass', 'pass', incompleteCriteria);
    await assertRpcChecklistRejected('unknown criterion ID', 'pass', unknownCriteria);
    await assertRpcChecklistRejected('duplicate criterion ID', 'pass', duplicateCriteria);
    await assertRpcChecklistRejected('negative response without notes', 'fail', negativeWithoutNote);
    await assertRpcChecklistRejected('pass containing failed criterion', 'pass', passWithFailed);
    await assertRpcChecklistRejected('COI with pass decision', 'pass', phase1PassCriteria, true, 'COI');

    await assertDirectChecklistRejected('missing mandatory criteria on pass', 'pass', incompleteCriteria);
    await assertDirectChecklistRejected('unknown criterion ID', 'pass', unknownCriteria);
    await assertDirectChecklistRejected('duplicate criterion ID', 'pass', duplicateCriteria);
    await assertDirectChecklistRejected('negative response without notes', 'fail', negativeWithoutNote);
    await assertDirectChecklistRejected('pass containing failed criterion', 'pass', passWithFailed);
    await assertDirectChecklistRejected('COI with pass decision', 'pass', phase1PassCriteria, true, 'COI');

    // Valid complete submission on the unconsumed assignment succeeds
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE authenticated`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
      JSON.stringify({ sub: gsrReviewerId, role: 'authenticated' }),
    ]);
    const chkValidRes = (
      await client.query(
        `SELECT newsroom.fn_gsr_submit_review_decision($1::uuid, 'pass', $3::jsonb, 'All 8 criteria checked', false, 'idem-chk-valid-ok', $2::uuid, 'fp-chk-sha256') AS res`,
        [chkAssignId, gsrStoryId, phase1PassCriteria],
      )
    ).rows[0].res;
    await client.query('COMMIT');
    assert(chkValidRes.assignment_status === 'completed', 'Fourth Pass DB Checklist: valid complete submission completes assignment');

    // 2. Phase 6 evidence chronology & separate audited backfill in PostgreSQL
    for (const badStage of ['published', 'publishing', 'blocked', 'failed', 'gate_evaluated', 'draft_compiled']) {
      const badRunId = (
        await client.query(
          `INSERT INTO newsroom.story_production_runs (idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, sources_count, claims_count, created_at, updated_at)
           VALUES ($1, 'Chronology Test', 'briefing', 'economy', 'user-1', $2, 4, $3, 1, 1, now() - interval '5 minutes', now())
           RETURNING id`,
          [`p6-chron-${badStage}`, badStage, gsrStoryId],
        )
      ).rows[0].id as string;

      let stageBlocked = false;
      try {
        await client.query(
          `INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics)
           VALUES ($1, 4, $2, 1, 'fp-p6', 'phase6-density-v2', now(), repeat('b', 64), true, '{"claimsCount":1}'::jsonb)`,
          [badRunId, gsrStoryId],
        );
      } catch {
        stageBlocked = true;
      }
      assert(stageBlocked, `Fourth Pass DB Phase 6 Chronology: normal evidence blocked for stage="${badStage}"`);

      if (badStage === 'published') {
        // Authenticated caller denied backfill RPC
        let authBackfillDenied = false;
        await client.query('BEGIN');
        try {
          await client.query(`SET LOCAL ROLE authenticated`);
          await client.query(
            `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-p6', 'phase6-density-v2', now(), repeat('c', 64), true, '{"claimsCount":1}'::jsonb, '{}'::jsonb, $3::uuid, 'Legacy backfill reason', 4, 'published', 1, 1)`,
            [badRunId, gsrStoryId, gsrEditorId],
          );
        } catch {
          authBackfillDenied = true;
        } finally {
          await client.query('ROLLBACK');
        }
        assert(authBackfillDenied, 'Fourth Pass DB Phase 6 Backfill: authenticated caller denied EXECUTE on fn_gsr_backfill_phase6_machine_evidence');

        // Mismatched digest metadata rejected by SQL RPC against locked DB rows
        let mismatchBackfillBlocked = false;
        try {
          await client.query(
            `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-p6', 'phase6-density-v2', now(), repeat('c', 64), true, '{"claimsCount":1}'::jsonb, '{}'::jsonb, $3::uuid, 'Mismatched metadata attempt', 99, 'published', 1, 1)`,
            [badRunId, gsrStoryId, gsrEditorId],
          );
        } catch {
          mismatchBackfillBlocked = true;
        }
        assert(mismatchBackfillBlocked, 'Sixth Pass DB Phase 6 Backfill: mismatched p_expected_run_version rejected (23514)');

        // Audited backfill via service_role succeeds and records explicit historical_backfill classification
        const backfillRow = (
          await client.query(
            `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-p6', 'phase6-density-v2', now(), repeat('c', 64), true, '{"claimsCount":1}'::jsonb, '{}'::jsonb, $3::uuid, 'Legacy pre-migration run backfill', 4, 'published', 1, 1) AS res`,
            [badRunId, gsrStoryId, gsrEditorId],
          )
        ).rows[0].res;
        assert(
          backfillRow.execution_source === 'historical_backfill' &&
            backfillRow.backfill_reason === 'Legacy pre-migration run backfill' &&
            backfillRow.run_stage_at_execution === 'published',
          'Fourth Pass DB Phase 6 Backfill: audited backfill records explicit historical_backfill classification and stage',
        );

        // Duplicate backfill on same run + story_version cannot rewrite or duplicate existing evidence
        let dupBackfillBlocked = false;
        try {
          await client.query(
            `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-p6', 'phase6-density-v2', now(), repeat('d', 64), true, '{"claimsCount":1}'::jsonb, '{}'::jsonb, $3::uuid, 'Duplicate attempt', 4, 'published', 1, 1)`,
            [badRunId, gsrStoryId, gsrEditorId],
          );
        } catch {
          dupBackfillBlocked = true;
        }
        assert(dupBackfillBlocked, 'Fourth Pass DB Phase 6 Backfill: duplicate/overwrite backfill rejected (23505)');
      }
    }

    // ─────────────────────────────────────────────────────────────────
    // Fifth-Pass PostgreSQL Tests: Phase 6 Evidence Lifecycle & Concurrency
    // ─────────────────────────────────────────────────────────────────
    {
      const lifeStoryId = 'f5555555-5555-4555-8555-555555555501';
      const lifeRunId = 'f5555555-5555-4555-8555-555555555502';
      const lifeFp = 'fp-fifth-pass-rev1-sha256';
      const lifeDigest = 'e'.repeat(64);

      await client.query(
        `INSERT INTO public.stories (id, title, slug, summary, status, content_fingerprint)
         VALUES ($1, 'Fifth Pass Lifecycle Story', 'fifth-pass-lifecycle-story', 'Original editorial summary', 'review', $2)
         ON CONFLICT (id) DO NOTHING`,
        [lifeStoryId, lifeFp],
      );

      await client.query(
        `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, story_slug)
         VALUES ($1, 'fifth-pass-topic-a', 'Fifth Pass Lifecycle Topic', 'investigation', 'Policy', 'fifth-pass-tester', 'awaiting_human_approval', 1, $2, 'fifth-pass-lifecycle-story')
         ON CONFLICT (id) DO NOTHING`,
        [lifeRunId, lifeStoryId],
      );

      // Test A (DB): Valid normal creation in awaiting_human_approval stamps immutable provenance
      const lifeEvRow = (
        await client.query(
          `INSERT INTO newsroom.gsr_phase6_machine_evidence (
             job_run_id, production_run_version, run_stage_at_execution,
             story_id, story_version, story_content_revision,
             content_fingerprint, ruleset_version, executed_at, output_digest,
             passed, metrics, thresholds, execution_source, recorded_by_user_id
           ) VALUES (
             $1, 1, 'awaiting_human_approval',
             $2, 1, 1,
             $3, 'phase6-density-v2', now(), $4,
             true, '{"claimsCount":4}'::jsonb, '{"minClaimsCount":1}'::jsonb, 'server_machine_execution', $5
           )
           RETURNING run_stage_at_execution, production_run_version, story_version, story_content_revision, execution_source`,
          [lifeRunId, lifeStoryId, lifeFp, lifeDigest, gsrEditorId],
        )
      ).rows[0];
      assert(
        lifeEvRow.run_stage_at_execution === 'awaiting_human_approval' &&
          lifeEvRow.production_run_version === 1 &&
          lifeEvRow.story_version === 1 &&
          lifeEvRow.story_content_revision === 1 &&
          lifeEvRow.execution_source === 'server_machine_execution',
        'Fifth Pass Test A (DB): normal Phase 6 evidence records awaiting_human_approval provenance and content_revision=1',
      );

      // Prohibited normal creation claiming published provenance fails CHECK / trigger
      let fakePublishedStageBlocked = false;
      try {
        await client.query(
          `INSERT INTO newsroom.gsr_phase6_machine_evidence (
             job_run_id, production_run_version, run_stage_at_execution,
             story_id, story_version, story_content_revision,
             content_fingerprint, ruleset_version, executed_at, output_digest,
             passed, metrics, thresholds, execution_source, recorded_by_user_id
           ) VALUES (
             $1, 1, 'published',
             $2, 1, 1,
             $3, 'phase6-density-v2', now(), $4,
             true, '{"claimsCount":4}'::jsonb, '{"minClaimsCount":1}'::jsonb, 'server_machine_execution', $5
           )`,
          [lifeRunId, lifeStoryId, lifeFp, 'f'.repeat(64), gsrEditorId],
        );
      } catch {
        fakePublishedStageBlocked = true;
      }
      assert(
        fakePublishedStageBlocked,
        'Fifth Pass Test D (DB): server_machine_execution with run_stage_at_execution=published rejected by DB constraint',
      );

      // Test B (DB): Publish run & story (run version 1->2->3, story version 1->2) while content_revision stays 1
      const claimTokenLife = 'f5555555-5555-4555-8555-555555555503';
      const claimRes = (
        await client.query(
          `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, 1, $2::uuid, 60, 'system:autopilot', $3, 'approved', now(), 1) AS res`,
          [lifeRunId, claimTokenLife, gsrEditorId],
        )
      ).rows[0].res;
      assert(claimRes?.claimed === true && claimRes?.run?.version === 2, 'Fifth Pass Test B (DB): claim transitions run to publishing v2');

      let fifthPassRetiredBlocked = false;
      try {
        await client.query(
          `SELECT newsroom.fn_autopilot_publish_story_fenced($1::uuid, 2, $2::uuid, $3::uuid, 1, $4, now(), $5::uuid, '{"passed":true}'::jsonb) AS res`,
          [lifeRunId, claimTokenLife, lifeStoryId, lifeFp, gsrEditorId],
        );
      } catch (e: unknown) {
        fifthPassRetiredBlocked = (e as { code?: string }).code === '28000';
      }
      assert(fifthPassRetiredBlocked, 'Fifth Pass Test B (DB): retired fn_autopilot_publish_story_fenced fails closed (28000)');

      const evAfterPub = (
        await client.query(
          `SELECT run_stage_at_execution, production_run_version, story_version, story_content_revision
             FROM newsroom.gsr_phase6_machine_evidence
            WHERE job_run_id = $1 AND execution_source = 'server_machine_execution'`,
          [lifeRunId],
        )
      ).rows[0];
      assert(
        evAfterPub.run_stage_at_execution === 'awaiting_human_approval' &&
          evAfterPub.story_content_revision === 1,
        'Fifth Pass Test B (DB): evidence provenance remains intact at awaiting_human_approval / content_revision=1',
      );

      // Test C (DB): Material editorial edit increments content_revision (1 -> 2), invalidating rev-1 evidence match
      await client.query(
        `UPDATE public.stories SET title = 'Fifth Pass Materially Edited Title' WHERE id = $1`,
        [lifeStoryId],
      );
      const storyAfterEdit = (
        await client.query(`SELECT version, content_revision FROM public.stories WHERE id = $1`, [lifeStoryId])
      ).rows[0];
      assert(
        storyAfterEdit.version === 2 &&
          storyAfterEdit.content_revision === 2 &&
          evAfterPub.story_content_revision !== storyAfterEdit.content_revision,
        'Fifth Pass Test C (DB): material editorial edit increments content_revision (1 -> 2), breaking rev-1 binding',
      );

      // Test F (DB Concurrency): Real two-connection serialization between Phase 6 insert (FOR SHARE) and publish claim (FOR UPDATE)
      const f1StoryId = 'f5555555-5555-4555-8555-555555555511';
      const f1RunId = 'f5555555-5555-4555-8555-555555555512';
      const f2StoryId = 'f5555555-5555-4555-8555-555555555521';
      const f2RunId = 'f5555555-5555-4555-8555-555555555522';

      await client.query(
        `INSERT INTO public.stories (id, title, slug, summary, status, content_fingerprint)
         VALUES ($1, 'Concurrency F1 Story', 'concurrency-f1-story', 'Summary', 'review', 'fp-f1'),
                ($2, 'Concurrency F2 Story', 'concurrency-f2-story', 'Summary', 'review', 'fp-f2')
         ON CONFLICT (id) DO NOTHING`,
        [f1StoryId, f2StoryId],
      );
      await client.query(
        `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, story_slug)
         VALUES ($1, 'fifth-pass-topic-f1', 'Concurrency F1 Topic', 'investigation', 'Policy', 'fifth-pass-tester', 'awaiting_human_approval', 1, $3, 'concurrency-f1-story'),
                ($2, 'fifth-pass-topic-f2', 'Concurrency F2 Topic', 'investigation', 'Policy', 'fifth-pass-tester', 'awaiting_human_approval', 1, $4, 'concurrency-f2-story')
         ON CONFLICT (id) DO NOTHING`,
        [f1RunId, f2RunId, f1StoryId, f2StoryId],
      );

      const concConn1 = pg.getPgClient();
      const concConn2 = pg.getPgClient();
      await concConn1.connect();
      await concConn2.connect();
      try {
        // F1: Conn1 claims awaiting_human_approval -> publishing (FOR UPDATE lock held),
        // Conn2 tries Phase 6 insert concurrently; Conn2 blocks on FOR SHARE, then fails 23514 after Conn1 commits.
        await concConn1.query('BEGIN');
        await concConn1.query(
          `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, 1, 'f5555555-5555-4555-8555-555555555513'::uuid, 60, 'system:autopilot', $2, 'approved', now(), 1)`,
          [f1RunId, gsrEditorId],
        );

        let f1InsertSettledEarly = false;
        let f1InsertRejectedAfterCommit = false;
        const f1Conn2Promise = concConn2
          .query(
            `INSERT INTO newsroom.gsr_phase6_machine_evidence (
               job_run_id, production_run_version, run_stage_at_execution,
               story_id, story_version, story_content_revision,
               content_fingerprint, ruleset_version, executed_at, output_digest,
               passed, metrics, thresholds, execution_source, recorded_by_user_id
             ) VALUES (
               $1, 1, 'awaiting_human_approval',
               $2, 1, 1,
               'fp-f1', 'phase6-density-v2', now(), $3,
               true, '{"claimsCount":1}'::jsonb, '{"minClaimsCount":1}'::jsonb, 'server_machine_execution', $4
             )`,
            [f1RunId, f1StoryId, 'a'.repeat(64), gsrEditorId],
          )
          .catch(() => {
            f1InsertRejectedAfterCommit = true;
          })
          .finally(() => {
            f1InsertSettledEarly = true;
          });

        await new Promise((r) => setTimeout(r, 150));
        const wasBlockedBeforeCommit = !f1InsertSettledEarly;
        await concConn1.query('COMMIT');
        await f1Conn2Promise;

        assert(
          wasBlockedBeforeCommit && f1InsertRejectedAfterCommit,
          'Fifth Pass Test F1 (DB Concurrency): Phase 6 insert blocks on FOR SHARE while publish claim commits, then rejects with 23514 on stage=publishing',
        );

        // F2: Conn1 starts Phase 6 insert (FOR SHARE lock held on awaiting_human_approval),
        // Conn2 tries claim (FOR UPDATE); Conn2 blocks until Conn1 commits committed evidence, then succeeds cleanly.
        await concConn1.query('BEGIN');
        await concConn1.query(
          `INSERT INTO newsroom.gsr_phase6_machine_evidence (
             job_run_id, production_run_version, run_stage_at_execution,
             story_id, story_version, story_content_revision,
             content_fingerprint, ruleset_version, executed_at, output_digest,
             passed, metrics, thresholds, execution_source, recorded_by_user_id
           ) VALUES (
             $1, 1, 'awaiting_human_approval',
             $2, 1, 1,
             'fp-f2', 'phase6-density-v2', now(), $3,
             true, '{"claimsCount":2}'::jsonb, '{"minClaimsCount":1}'::jsonb, 'server_machine_execution', $4
           )`,
          [f2RunId, f2StoryId, 'b'.repeat(64), gsrEditorId],
        );

        let f2ClaimSettledEarly = false;
        const f2ClaimPromise = concConn2
          .query(
            `SELECT newsroom.fn_autopilot_claim_publish_run($1::uuid, 1, 'f5555555-5555-4555-8555-555555555523'::uuid, 60, 'system:autopilot', $2, 'approved', now(), 1) AS res`,
            [f2RunId, gsrEditorId],
          )
          .finally(() => {
            f2ClaimSettledEarly = true;
          });

        await new Promise((r) => setTimeout(r, 150));
        const claimBlockedBeforeEvidenceCommit = !f2ClaimSettledEarly;
        await concConn1.query('COMMIT');
        const f2ClaimOut = (await f2ClaimPromise).rows[0].res;
        const f2PersistedEvCount = (
          await client.query(
            `SELECT COUNT(*)::int AS cnt FROM newsroom.gsr_phase6_machine_evidence WHERE job_run_id = $1 AND execution_source = 'server_machine_execution'`,
            [f2RunId],
          )
        ).rows[0].cnt;

        assert(
          claimBlockedBeforeEvidenceCommit && f2ClaimOut?.claimed === true && f2PersistedEvCount === 1,
          'Fifth Pass Test F2 (DB Concurrency): publish claim waits for in-flight Phase 6 evidence commit, leaving evidence intact alongside claimed publishing run',
        );
      } finally {
        await concConn1.query('ROLLBACK').catch(() => {});
        await concConn1.end().catch(() => {});
        await concConn2.end().catch(() => {});
      }
    }

    // ─────────────────────────────────────────────────────────────────
    // Sixth-Pass PostgreSQL Tests: Backfill Digest Binding, Legacy Null Constraint & Append-Only
    // ─────────────────────────────────────────────────────────────────
    {
      // Confirm only the single hardened 15-argument backfill RPC signature exists
      const bfProcs = (
        await client.query(
          `SELECT pg_get_function_identity_arguments(p.oid) AS args
             FROM pg_proc p
             JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'newsroom' AND p.proname = 'fn_gsr_backfill_phase6_machine_evidence'`,
        )
      ).rows;
      assert(
        bfProcs.length === 1 && bfProcs[0].args.includes('p_expected_story_content_revision integer'),
        'Sixth Pass DB RPC Signature: only hardened 15-arg fn_gsr_backfill_phase6_machine_evidence exists',
      );

      // Test D (DB Backfill Digest): Run with version=3 & stage='published', story version=2 & content_revision=2
      const dStoryId = 'f6666666-6666-4666-8666-666666666601';
      const dRunId = 'f6666666-6666-4666-8666-666666666602';
      const dExecutedAt = '2026-12-18T10:00:00.123Z';
      const dMetrics = {
        blocksCount: 4,
        claimsCount: 3,
        verifiedClaimsCount: 3,
        sourcedClaimsCount: 3,
        sourcesCount: 2,
        primarySourcesCount: 1,
        retractedSourcesCount: 0,
        narrativeWordCount: 650,
      };
      const dThresholds = {
        minBlocks: 1,
        minSources: 1,
        minClaims: 1,
        requireAllClaimsVerified: true,
        maxRetractedSources: 0,
        minNarrativeWords: null,
        requireClaimSourceLinks: false,
        sourceDocumentBasis: 'docs/editorial/editorial-constitution.md',
      };
      const dReason = 'Reconciling historical published story with DB-bound digest';
      const dExpectedDigest = computePhase6MachineOutputDigest({
        executionSource: 'historical_backfill',
        jobRunId: dRunId,
        productionRunVersion: 3,
        runStageAtExecution: 'published',
        storyId: dStoryId,
        storyVersion: 3,
        storyContentRevision: 2,
        contentFingerprint: 'fp-sixth-backfill-rev2',
        rulesetVersion: 'phase6-density-v2',
        executedAt: dExecutedAt,
        passed: true,
        metrics: dMetrics,
        thresholds: dThresholds,
        recordedByUserId: gsrEditorId,
        backfillActorUserId: gsrEditorId,
        backfillReason: dReason,
      });

      await client.query(
        `INSERT INTO public.stories (id, title, slug, summary, status, content_fingerprint)
         VALUES ($1, 'Sixth Pass Backfill Story', 'sixth-pass-backfill-story', 'Summary', 'scheduled', 'fp-sixth-backfill-rev2')`,
        [dStoryId],
      );
      await client.query(
        `INSERT INTO public.consumed_release_authorizations (authorization_id, story_id, nonce, candidate_sha256, package_sha256, consumed_by)
         VALUES ('fixture-auth-sixth-bf', $1, 'fixture-nonce-sixth-bf', 'fp-sixth-backfill-rev2', 'pkg-sixth-bf', 'sixth-pass-fixture')`,
        [dStoryId],
      );
      // Material edit bumps both story version (1 -> 2) and content_revision (1 -> 2) before publishing
      await client.query(
        `UPDATE public.stories SET title = 'Sixth Pass Backfill Story Edited', content_fingerprint = 'fp-sixth-backfill-rev2' WHERE id = $1`,
        [dStoryId],
      );
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE publication_security_owner');
      await client.query(
        `UPDATE public.stories
            SET status = 'published',
                published_at = now(),
                publication_authorization_id = 'fixture-auth-sixth-bf',
                authorized_candidate_sha256 = 'fp-sixth-backfill-rev2',
                content_fingerprint = 'fp-sixth-backfill-rev2'
          WHERE id = $1`,
        [dStoryId],
      );
      await client.query('COMMIT');
      await client.query(
        `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, story_slug, created_at)
         VALUES ($1, 'sixth-pass-bf-topic', 'Sixth Pass Backfill Topic', 'briefing', 'Policy', 'sixth-pass-tester', 'published', 3, $2, 'sixth-pass-backfill-story', '2026-12-17T00:00:00.000Z')`,
        [dRunId, dStoryId],
      );

      // Tampered expected stage fails closed against locked DB row
      let wrongStageBackfillBlocked = false;
      try {
        await client.query(
          `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-sixth-backfill-rev2', 'phase6-density-v2', $3::timestamptz, $4, true, $5::jsonb, $6::jsonb, $7::uuid, $8, 3, 'awaiting_human_approval', 3, 2)`,
          [dRunId, dStoryId, dExecutedAt, dExpectedDigest, JSON.stringify(dMetrics), JSON.stringify(dThresholds), gsrEditorId, dReason],
        );
      } catch {
        wrongStageBackfillBlocked = true;
      }
      assert(wrongStageBackfillBlocked, 'Sixth Pass Test D (DB): mismatched p_expected_run_stage rejected against locked run row');

      await client.query(
        `SELECT newsroom.fn_gsr_backfill_phase6_machine_evidence($1::uuid, $2::uuid, 'fp-sixth-backfill-rev2', 'phase6-density-v2', $3::timestamptz, $4, true, $5::jsonb, $6::jsonb, $7::uuid, $8, 3, 'published', 3, 2)`,
        [dRunId, dStoryId, dExecutedAt, dExpectedDigest, JSON.stringify(dMetrics), JSON.stringify(dThresholds), gsrEditorId, dReason],
      );

      const persistedBf = (
        await client.query(
          `SELECT id, execution_source, job_run_id, production_run_version, run_stage_at_execution,
                  story_id, story_version, story_content_revision, content_fingerprint, ruleset_version,
                  executed_at::text AS pg_raw_executed_at,
                  to_char(executed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"+00:00"') AS pg_utc_offset_text,
                  to_char(executed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS.MS"+05:30"') AS pg_ist_offset_text,
                  to_char((executed_at + interval '1 millisecond') AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24:MI:SS.MS"+05:30"') AS pg_tampered_ist_text,
                  output_digest, passed, metrics, thresholds, recorded_by_user_id,
                  backfill_actor_user_id, backfill_reason
             FROM newsroom.gsr_phase6_machine_evidence
            WHERE job_run_id = $1`,
          [dRunId],
        )
      ).rows[0];

      const makeDigestFromRawTs = (rawExecutedAt: string) =>
        computePhase6MachineOutputDigest({
          executionSource: persistedBf.execution_source,
          jobRunId: persistedBf.job_run_id,
          productionRunVersion: Number(persistedBf.production_run_version),
          runStageAtExecution: persistedBf.run_stage_at_execution,
          storyId: persistedBf.story_id,
          storyVersion: Number(persistedBf.story_version),
          storyContentRevision: Number(persistedBf.story_content_revision),
          contentFingerprint: persistedBf.content_fingerprint,
          rulesetVersion: persistedBf.ruleset_version,
          executedAt: rawExecutedAt,
          passed: Boolean(persistedBf.passed),
          metrics: persistedBf.metrics,
          thresholds: persistedBf.thresholds,
          recordedByUserId: persistedBf.recorded_by_user_id,
          backfillActorUserId: persistedBf.backfill_actor_user_id,
          backfillReason: persistedBf.backfill_reason,
        });

      const recomputedFromUtcPlus00 = makeDigestFromRawTs(persistedBf.pg_utc_offset_text);
      const recomputedFromIstPlus0530 = makeDigestFromRawTs(persistedBf.pg_ist_offset_text);
      const recomputedFromPgText = makeDigestFromRawTs(persistedBf.pg_raw_executed_at);
      const recomputedFromTampered1Ms = makeDigestFromRawTs(persistedBf.pg_tampered_ist_text);

      assert(
        persistedBf.execution_source === 'historical_backfill' &&
          persistedBf.production_run_version === 3 &&
          persistedBf.run_stage_at_execution === 'published' &&
          persistedBf.story_version === 3 &&
          persistedBf.story_content_revision === 2 &&
          persistedBf.output_digest === recomputedFromUtcPlus00 &&
          persistedBf.output_digest === recomputedFromIstPlus0530 &&
          persistedBf.output_digest === recomputedFromPgText &&
          persistedBf.output_digest !== recomputedFromTampered1Ms,
        'Sixth & Seventh Pass Test D/G (DB): persisted digest matches unmodified Postgres +00:00, +05:30, and ::text formats while rejecting +1ms shift',
      );

      // Test E (DB): Append-only UPDATE & DELETE blocked on backfill row
      let bfUpdBlocked = false;
      let bfDelBlocked = false;
      try {
        await client.query(`UPDATE newsroom.gsr_phase6_machine_evidence SET passed = false WHERE id = $1`, [persistedBf.id]);
      } catch {
        bfUpdBlocked = true;
      }
      try {
        await client.query(`DELETE FROM newsroom.gsr_phase6_machine_evidence WHERE id = $1`, [persistedBf.id]);
      } catch {
        bfDelBlocked = true;
      }
      assert(bfUpdBlocked && bfDelBlocked, 'Sixth Pass Test E (DB): UPDATE & DELETE rejected on persisted Phase 6 backfill row');
    }

    // ─────────────────────────────────────────────────────────────────
    // Summary
    // ─────────────────────────────────────────────────────────────────
    console.log('\n───────────────────────────────────────────────────────');
    console.log(`Direct Database Tests Completed: ${passed} passed, ${failed} failed`);
    console.log('───────────────────────────────────────────────────────');

    if (failed > 0) {
      process.exit(1);
    }
  } finally {
    if (client) {
      await client.end().catch(() => {});
    }
    await pg.stop().catch(() => {});
    console.log('Cleaned up isolated PostgreSQL cluster.\n');
  }
}

runDirectDatabaseTests().catch((err) => {
  console.error('Fatal error during database tests:', err);
  process.exit(1);
});
