/**
 * THE BREAKDOWN — Migrations 038 & 039 Regression Test
 *
 * Verifies:
 * 1. Migration 038 moves SECURITY DEFINER role lookup into non-exposed `private`
 *    schema while keeping public helpers as SECURITY INVOKER with immutable
 *    search_path = pg_catalog, public, auth, pg_temp and anon/PUBLIC revoked.
 * 2. Migration 039 closes overly-broad authenticated USING (true) / WITH CHECK (true)
 *    policies on public.geo_evidence_assessments and public.radar_* tables so
 *    signed-in `guest` users are denied, while staff/editors retain access.
 */

import * as crypto from 'crypto';
import EmbeddedPostgres from 'embedded-postgres';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'pg';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string, detail?: string) {
  if (condition) {
    console.log(`  ✓ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}${detail ? ` (${detail})` : ''}`);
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

const PRE_038_STUB_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN CREATE ROLE publication_broker NOLOGIN NOINHERIT; END IF;
  END $$;

  CREATE SCHEMA IF NOT EXISTS auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, publication_broker;
  CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $fn$
    SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb, '{}'::jsonb);
  $fn$;
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $fn$
    SELECT NULLIF(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid;
  $fn$;

  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, publication_broker;

  CREATE TABLE public.user_roles (
    user_id uuid PRIMARY KEY,
    role text NOT NULL,
    status text NOT NULL DEFAULT 'active'
  );
  ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

  CREATE TABLE public.stories (
    id uuid PRIMARY KEY,
    slug text NOT NULL,
    status text NOT NULL DEFAULT 'draft'
  );
  ALTER TABLE public.stories ENABLE ROW LEVEL SECURITY;

  CREATE TABLE public.geo_evidence_assessments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    query_id text NOT NULL
  );
  ALTER TABLE public.geo_evidence_assessments ENABLE ROW LEVEL SECURITY;

  CREATE TABLE public.radar_pipeline_runs (
    id text PRIMARY KEY,
    status text NOT NULL DEFAULT 'completed'
  );
  ALTER TABLE public.radar_pipeline_runs ENABLE ROW LEVEL SECURITY;

  GRANT SELECT ON public.stories TO anon, authenticated;
  GRANT SELECT ON public.user_roles TO authenticated;
  GRANT SELECT, INSERT, UPDATE ON public.geo_evidence_assessments TO authenticated, service_role;
  GRANT ALL ON public.radar_pipeline_runs TO authenticated, service_role;

  CREATE OR REPLACE FUNCTION public.current_app_role()
  RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, auth, pg_temp
  AS $fn$
  DECLARE v_role TEXT; v_status TEXT;
  BEGIN
    IF auth.uid() IS NULL THEN RETURN 'guest'; END IF;
    SELECT role, status INTO v_role, v_status FROM public.user_roles WHERE user_id = auth.uid() LIMIT 1;
    IF v_status IS NOT NULL AND v_status <> 'active' THEN RETURN 'guest'; END IF;
    IF v_role IS NOT NULL THEN RETURN v_role; END IF;
    RETURN COALESCE(auth.jwt() -> 'app_metadata' ->> 'role', 'guest');
  END;
  $fn$;

  CREATE OR REPLACE FUNCTION public.is_staff()
  RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path = pg_catalog, public, auth, pg_temp
  AS $fn$ SELECT public.current_app_role() IN ('owner', 'managing_editor', 'editor', 'reporter'); $fn$;

  CREATE OR REPLACE FUNCTION public.is_editor()
  RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path = pg_catalog, public, auth, pg_temp
  AS $fn$ SELECT public.current_app_role() IN ('owner', 'managing_editor', 'editor'); $fn$;

  CREATE OR REPLACE FUNCTION public.is_admin()
  RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path = pg_catalog, public, auth, pg_temp
  AS $fn$ SELECT public.current_app_role() IN ('owner', 'managing_editor'); $fn$;

  GRANT EXECUTE ON FUNCTION public.current_app_role(), public.is_staff(), public.is_editor(), public.is_admin()
    TO PUBLIC, anon, authenticated;

  CREATE POLICY self_select_user_roles ON public.user_roles FOR SELECT TO authenticated
    USING (auth.uid() IS NOT NULL AND (auth.uid() = user_id OR public.is_admin()));
  CREATE POLICY public_read_published_stories ON public.stories FOR SELECT TO anon, authenticated USING (status = 'published');
  CREATE POLICY staff_read_all_stories ON public.stories FOR SELECT USING (public.is_staff());

  CREATE POLICY staff_read_geo_evidence_assessments ON public.geo_evidence_assessments FOR SELECT TO authenticated, service_role USING (true);
  CREATE POLICY staff_insert_geo_evidence_assessments ON public.geo_evidence_assessments FOR INSERT TO authenticated, service_role WITH CHECK (true);
  CREATE POLICY editor_update_geo_evidence_assessments ON public.geo_evidence_assessments FOR UPDATE TO authenticated, service_role USING (true);

  CREATE POLICY "Allow authenticated read radar_pipeline_runs" ON public.radar_pipeline_runs FOR SELECT TO authenticated USING (true);
  CREATE POLICY "Allow authenticated all radar_pipeline_runs" ON public.radar_pipeline_runs FOR ALL TO authenticated USING (true);

  -- Pre-040 newsroom and research tables using stale JWT app_metadata.research_role
  CREATE SCHEMA IF NOT EXISTS newsroom;
  GRANT USAGE ON SCHEMA newsroom TO authenticated, service_role;

  CREATE TABLE newsroom.signals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title text NOT NULL
  );
  ALTER TABLE newsroom.signals ENABLE ROW LEVEL SECURITY;
  GRANT SELECT, INSERT, UPDATE ON newsroom.signals TO authenticated, service_role;

  CREATE POLICY internal_read_signals ON newsroom.signals FOR SELECT
    USING ((SELECT (auth.jwt() -> 'app_metadata' ->> 'research_role')) = ANY (ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']));
  CREATE POLICY internal_insert_signals ON newsroom.signals FOR INSERT
    WITH CHECK ((SELECT (auth.jwt() -> 'app_metadata' ->> 'research_role')) = ANY (ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']));
  CREATE POLICY internal_update_signals ON newsroom.signals FOR UPDATE
    USING ((SELECT (auth.jwt() -> 'app_metadata' ->> 'research_role')) = ANY (ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']));

  CREATE TABLE newsroom.archived_artifacts (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    label text NOT NULL
  );
  ALTER TABLE newsroom.archived_artifacts ENABLE ROW LEVEL SECURITY;
  GRANT ALL ON newsroom.archived_artifacts TO authenticated, service_role;
  CREATE POLICY deny_public_archived_artifacts ON newsroom.archived_artifacts FOR ALL TO anon, authenticated
    USING (COALESCE((auth.jwt() -> 'app_metadata' ->> 'research_role') = ANY (ARRAY['researcher', 'editor', 'admin']), false));

  CREATE TABLE public.reader_corrections (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    note text NOT NULL
  );
  ALTER TABLE public.reader_corrections ENABLE ROW LEVEL SECURITY;
  GRANT SELECT, UPDATE ON public.reader_corrections TO authenticated, service_role;
  CREATE POLICY internal_read_reader_corrections ON public.reader_corrections FOR SELECT
    USING ((SELECT (auth.jwt() -> 'app_metadata' ->> 'research_role')) = ANY (ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']));
  CREATE POLICY internal_update_reader_corrections ON public.reader_corrections FOR UPDATE
    USING ((SELECT (auth.jwt() -> 'app_metadata' ->> 'research_role')) = ANY (ARRAY['researcher', 'reviewer', 'editor', 'administrator', 'automated_ingestion_agent']));
`;

async function withRole<T>(
  client: Client,
  role: 'anon' | 'authenticated' | 'service_role',
  claims: Record<string, unknown>,
  fn: () => Promise<T>
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL role ${role}`);
    await client.query("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    const out = await fn();
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

async function run() {
  const port = await freePort();
  const dbDir = path.join(os.tmpdir(), 'breakdown-mig038-039-' + Date.now());
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir,
    port,
    user: 'postgres',
    password: crypto.randomBytes(16).toString('hex'),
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
    await client.query(PRE_038_STUB_SQL);

    const mig038 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/038_private_role_lookup_security_definer_closure.sql'),
      'utf8'
    );
    const mig039 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/039_rls_geo_and_radar_hardening.sql'),
      'utf8'
    );
    const mig040 = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase/migrations/040_newsroom_rls_live_role_status_closure.sql'),
      'utf8'
    );

    await client.query(mig038);
    await client.query(mig038);
    await client.query(mig039);
    await client.query(mig039);
    await client.query(mig040);
    await client.query(mig040);
    assert(true, 'Migrations 038, 039, and 040 applied idempotently');

    const schemaRes = await client.query(`
      SELECT pg_get_userbyid(nspowner) AS owner,
             has_schema_privilege('public', 'private', 'USAGE') AS pub_u,
             has_schema_privilege('anon', 'private', 'USAGE') AS anon_u,
             has_schema_privilege('authenticated', 'private', 'USAGE') AS auth_u
        FROM pg_namespace WHERE nspname = 'private'
    `);
    assert(
      schemaRes.rows[0].owner === 'postgres' &&
        !schemaRes.rows[0].pub_u &&
        !schemaRes.rows[0].anon_u &&
        schemaRes.rows[0].auth_u,
      'private schema permissions and ownership enforced'
    );

    const fnRes = await client.query(`
      SELECT n.nspname AS schema, p.proname AS name, p.prosecdef AS secdef, p.proconfig AS cfg,
             has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
             has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname = 'private' AND p.proname IN ('current_app_role', 'has_active_research_role'))
          OR (n.nspname = 'public' AND p.proname IN ('current_app_role', 'has_active_research_role', 'is_staff', 'is_editor', 'is_admin'))
    `);
    const privFns = fnRes.rows.filter((r) => r.schema === 'private');
    assert(
      privFns.length === 2 &&
        privFns.every(
          (priv) =>
            Boolean(priv.secdef) &&
            !priv.anon_exec &&
            priv.auth_exec &&
            (priv.cfg || []).join(',').includes('search_path=pg_catalog, public, auth, pg_temp')
        ),
      'private.current_app_role() and private.has_active_research_role() are SECURITY DEFINER with hardened search_path and anon revoked'
    );
    const pubs = fnRes.rows.filter((r) => r.schema === 'public');
    assert(
      pubs.length === 5 && pubs.every((r) => !r.secdef && !r.anon_exec && r.auth_exec),
      'All 5 public role helpers are SECURITY INVOKER with anon revoked'
    );

    const guestId = '11111111-1111-4111-8111-111111111111';
    const reporterId = '22222222-2222-4222-8222-222222222222';
    const editorId = '33333333-3333-4333-8333-333333333333';
    const suspendedId = '44444444-4444-4444-8444-444444444444';

    await client.query(`
      INSERT INTO public.user_roles (user_id, role, status) VALUES
        ('${guestId}', 'guest', 'active'),
        ('${reporterId}', 'reporter', 'active'),
        ('${editorId}', 'editor', 'active'),
        ('${suspendedId}', 'owner', 'suspended');
      INSERT INTO public.stories (id, slug, status) VALUES
        ('aaaaaaaa-0000-0000-0000-000000000001', 'pub-1', 'published'),
        ('aaaaaaaa-0000-0000-0000-000000000002', 'draft-1', 'draft');
      INSERT INTO public.geo_evidence_assessments (id, query_id) VALUES
        ('bbbbbbbb-0000-0000-0000-000000000001', 'q1');
      INSERT INTO public.radar_pipeline_runs (id, status) VALUES ('run-1', 'completed');
      INSERT INTO newsroom.signals (id, title) VALUES ('cccccccc-0000-0000-0000-000000000001', 'Signal 1');
      INSERT INTO newsroom.archived_artifacts (id, label) VALUES ('dddddddd-0000-0000-0000-000000000001', 'Artifact 1');
      INSERT INTO public.reader_corrections (id, note) VALUES ('eeeeeeee-0000-0000-0000-000000000001', 'Correction 1');
    `);

    const guestGeo = await withRole(client, 'authenticated', { sub: guestId, user_metadata: { role: 'owner' } }, () =>
      client!.query('SELECT id FROM public.geo_evidence_assessments')
    );
    assert(guestGeo.rowCount === 0, 'guest cannot read public.geo_evidence_assessments');

    const guestRadar = await withRole(client, 'authenticated', { sub: guestId }, () =>
      client!.query('SELECT id FROM public.radar_pipeline_runs')
    );
    assert(guestRadar.rowCount === 0, 'guest cannot read public.radar_pipeline_runs');

    let guestInsertBlocked = false;
    try {
      await withRole(client, 'authenticated', { sub: guestId }, () =>
        client!.query(`INSERT INTO public.radar_pipeline_runs (id) VALUES ('bad-run')`)
      );
    } catch {
      guestInsertBlocked = true;
    }
    assert(guestInsertBlocked, 'guest cannot insert into public.radar_pipeline_runs');

    const suspRes = await withRole(client, 'authenticated', { sub: suspendedId }, () =>
      client!.query('SELECT public.current_app_role() AS role, public.is_admin() AS adm')
    );
    assert(suspRes.rows[0].role === 'guest' && suspRes.rows[0].adm === false, 'suspended owner fails closed');

    const repGeo = await withRole(client, 'authenticated', { sub: reporterId }, () =>
      client!.query('SELECT id FROM public.geo_evidence_assessments')
    );
    assert(repGeo.rowCount === 1, 'reporter (staff) reads geo_evidence_assessments');

    let repUpdateBlocked = false;
    try {
      await withRole(client, 'authenticated', { sub: reporterId }, () =>
        client!.query(`UPDATE public.geo_evidence_assessments SET query_id = 'q2' WHERE query_id = 'q1'`)
      );
    } catch {
      // UPDATE with 0 visible rows under USING(is_editor()) affects 0 rows
    }
    const updRes = await withRole(client, 'authenticated', { sub: reporterId }, () =>
      client!.query(`UPDATE public.geo_evidence_assessments SET query_id = 'q2' WHERE query_id = 'q1'`)
    );
    if (updRes.rowCount === 0) repUpdateBlocked = true;
    assert(repUpdateBlocked, 'reporter cannot update geo_evidence_assessments (editor required)');

    const edUpd = await withRole(client, 'authenticated', { sub: editorId }, () =>
      client!.query(`UPDATE public.geo_evidence_assessments SET query_id = 'q2' WHERE query_id = 'q1'`)
    );
    assert(edUpd.rowCount === 1, 'editor can update geo_evidence_assessments');

    // Migration 040: stale JWT app_metadata.research_role MUST NOT bypass revoked or demoted user_roles
    const staleRevokedSignal = await withRole(
      client,
      'authenticated',
      { sub: suspendedId, app_metadata: { research_role: 'administrator' } },
      () => client!.query('SELECT id FROM newsroom.signals')
    );
    assert(staleRevokedSignal.rowCount === 0, 'revoked/suspended owner with stale research_role JWT cannot read newsroom.signals');

    const staleDemotedGuestCorrection = await withRole(
      client,
      'authenticated',
      { sub: guestId, app_metadata: { research_role: 'editor' } },
      () => client!.query('SELECT id FROM public.reader_corrections')
    );
    assert(staleDemotedGuestCorrection.rowCount === 0, 'guest with stale research_role JWT cannot read public.reader_corrections');

    let staleRevokedInsertBlocked = false;
    try {
      await withRole(
        client,
        'authenticated',
        { sub: suspendedId, app_metadata: { research_role: 'editor' } },
        () => client!.query(`INSERT INTO newsroom.signals (title) VALUES ('Forged Signal')`)
      );
    } catch {
      staleRevokedInsertBlocked = true;
    }
    assert(staleRevokedInsertBlocked, 'revoked user with stale research_role JWT cannot insert newsroom.signals');

    const staffSignal = await withRole(client, 'authenticated', { sub: editorId }, () =>
      client!.query('SELECT id FROM newsroom.signals')
    );
    assert(staffSignal.rowCount === 1, 'active editor reads newsroom.signals without needing legacy research_role JWT claim');

    const agentSignal = await withRole(
      client,
      'authenticated',
      { sub: '99999999-9999-4999-8999-999999999999', app_metadata: { research_role: 'automated_ingestion_agent', status: 'active' } },
      () => client!.query('SELECT id FROM newsroom.signals')
    );
    assert(agentSignal.rowCount === 1, 'active automated_ingestion_agent without user_roles row retains newsroom.signals read access');

    const suspendedAgentSignal = await withRole(
      client,
      'authenticated',
      { sub: '99999999-9999-4999-8999-999999999999', app_metadata: { research_role: 'automated_ingestion_agent', status: 'suspended' } },
      () => client!.query('SELECT id FROM newsroom.signals')
    );
    assert(suspendedAgentSignal.rowCount === 0, 'suspended agent token denied newsroom.signals');

    console.log(`\nMigrations 038, 039 & 040 Tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
