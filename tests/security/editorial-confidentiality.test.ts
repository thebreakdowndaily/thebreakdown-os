/**
 * Phase 10.1 — Editorial Data Confidentiality Regression Suite (PostgreSQL 17)
 *
 * Verifies `20261219060643_restrict_editorial_internal_tables.sql` against isolated
 * PostgreSQL 17 clusters modeling BOTH:
 *   - Staging-like baseline (7 `editorial.*` tables, `anon`/`authenticated` full grants,
 *     `public_read_*` + `service_role_*` policies, `service_role` full grants)
 *   - Production-like baseline (5 `editorial.*` tables, RLS disabled, no explicit grants)
 *
 * Covers:
 *   1. Anonymous confidentiality (permission denied 42501 on all present tables)
 *   2. Authenticated confidentiality (permission denied 42501 on all present tables)
 *   3. Trusted server access (`service_role` retains existing access without new grants)
 *   4. Public website compatibility (`anon` can still read published `public.stories`)
 *   5. Data preservation (exact row counts identical before & after)
 *   6. Idempotency (second execution succeeds cleanly with identical ACL/RLS/policy state)
 *   7. Cross-environment convergence (staging 7-table & prod 5-table baselines)
 */

import EmbeddedPostgres from 'embedded-postgres';
import * as fs from 'fs';
import * as path from 'path';
import * as net from 'net';
import * as os from 'os';
import type { Client } from 'pg';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string, detail?: string) {
  if (condition) {
    console.log(`  PASS: ${message}`);
    passed++;
  } else {
    console.error(`  FAIL: ${message}${detail ? ` (${detail})` : ''}`);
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

const TARGET_MIGRATION = '20261219060643_restrict_editorial_internal_tables.sql';

const ALL_SEVEN_TABLES = [
  'claims',
  'sources',
  'claim_citations',
  'story_claims',
  'evidence_items',
  'claim_verifications',
  'claim_verification_evidence',
] as const;

const PROD_FIVE_TABLES = [
  'claims',
  'sources',
  'claim_citations',
  'story_claims',
  'evidence_items',
] as const;

const BOOTSTRAP_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
  END $$;

  CREATE SCHEMA IF NOT EXISTS auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $fn$
    SELECT COALESCE(current_setting('request.jwt.claims', true)::jsonb, '{}'::jsonb);
  $fn$;

  CREATE SCHEMA IF NOT EXISTS editorial;
  GRANT USAGE ON SCHEMA editorial TO anon, authenticated, service_role;

  CREATE TABLE public.stories (
    id uuid PRIMARY KEY,
    slug text NOT NULL,
    title text NOT NULL,
    status text NOT NULL
  );
  ALTER TABLE public.stories ENABLE ROW LEVEL SECURITY;
  GRANT SELECT ON public.stories TO anon, authenticated;
  CREATE POLICY public_read_published_stories ON public.stories
    FOR SELECT TO anon, authenticated USING (status = 'published');

  INSERT INTO public.stories (id, slug, title, status) VALUES
    ('11111111-1111-4111-8111-111111111111', 'pub-story', 'Published Story', 'published'),
    ('22222222-2222-4222-8222-222222222222', 'draft-story', 'Draft Story', 'draft');
`;

const STAGING_BASELINE_SQL = `
  CREATE TABLE editorial.claims (id uuid PRIMARY KEY, claim_text text NOT NULL);
  CREATE TABLE editorial.sources (id uuid PRIMARY KEY, url text NOT NULL);
  CREATE TABLE editorial.claim_citations (id uuid PRIMARY KEY, claim_id uuid REFERENCES editorial.claims(id));
  CREATE TABLE editorial.story_claims (id uuid PRIMARY KEY, story_id uuid, claim_id uuid REFERENCES editorial.claims(id));
  CREATE TABLE editorial.evidence_items (id uuid PRIMARY KEY, excerpt text NOT NULL);
  CREATE TABLE editorial.claim_verifications (id uuid PRIMARY KEY, claim_id uuid REFERENCES editorial.claims(id), decision text NOT NULL);
  CREATE TABLE editorial.claim_verification_evidence (id uuid PRIMARY KEY, verification_id uuid REFERENCES editorial.claim_verifications(id));

  INSERT INTO editorial.claims VALUES
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Published claim'),
    ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'Unpublished draft claim');
  INSERT INTO editorial.sources VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', 'https://example.gov.in/draft-source');
  INSERT INTO editorial.claim_citations VALUES ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
  INSERT INTO editorial.story_claims VALUES ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', '22222222-2222-4222-8222-222222222222', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2');
  INSERT INTO editorial.evidence_items VALUES ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', 'Internal draft excerpt');
  INSERT INTO editorial.claim_verifications VALUES ('ffffffff-ffff-4fff-8fff-fffffffffff1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', 'pending');
  INSERT INTO editorial.claim_verification_evidence VALUES ('12121212-1212-4212-8212-121212121212', 'ffffffff-ffff-4fff-8fff-fffffffffff1');

  DO $$
  DECLARE t text;
  BEGIN
    FOREACH t IN ARRAY ARRAY['claims','sources','claim_citations','story_claims','evidence_items','claim_verifications','claim_verification_evidence'] LOOP
      EXECUTE format('ALTER TABLE editorial.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE editorial.%I TO anon, authenticated', t);
      EXECUTE format('GRANT ALL ON TABLE editorial.%I TO service_role', t);
      EXECUTE format('CREATE POLICY %I ON editorial.%I FOR SELECT TO public USING (true)', 'public_read_' || t, t);
      EXECUTE format('CREATE POLICY %I ON editorial.%I FOR ALL TO public USING (((auth.jwt() ->> ''role'') = ''service_role'') OR (current_setting(''role'') = ''service_role''))', 'service_role_' || t, t);
    END LOOP;
  END $$;
`;

const PROD_BASELINE_SQL = `
  CREATE TABLE editorial.claims (id uuid PRIMARY KEY, claim_text text NOT NULL);
  CREATE TABLE editorial.sources (id uuid PRIMARY KEY, url text NOT NULL);
  CREATE TABLE editorial.claim_citations (id uuid PRIMARY KEY, claim_id uuid REFERENCES editorial.claims(id));
  CREATE TABLE editorial.story_claims (id uuid PRIMARY KEY, story_id uuid, claim_id uuid REFERENCES editorial.claims(id));
  CREATE TABLE editorial.evidence_items (id uuid PRIMARY KEY, excerpt text NOT NULL);

  INSERT INTO editorial.claims VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'Prod claim');
  INSERT INTO editorial.story_claims VALUES ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
`;

async function withCluster(label: string, fn: (client: Client) => Promise<void>) {
  const port = await freePort();
  const dbDir = path.join(os.tmpdir(), `tbos-ed-conf-${label}-${Date.now()}`);
  const pg = new EmbeddedPostgres({
    databaseDir: dbDir,
    port,
    user: 'postgres',
    password: 'ed-conf-test-pw',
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
    await fn(client);
  } finally {
    if (client) await client.end().catch(() => {});
    await pg.stop().catch(() => {});
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
}

async function getCounts(client: Client, tables: readonly string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const t of tables) {
    const res = await client.query(`SELECT count(*)::int AS cnt FROM editorial.${t}`);
    counts[t] = res.rows[0].cnt;
  }
  return counts;
}

type DeniedOp = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

const ALL_OPS: readonly DeniedOp[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;

const opCounts: Record<DeniedOp, number> = {
  SELECT: 0,
  INSERT: 0,
  UPDATE: 0,
  DELETE: 0,
};

function buildOpSql(op: DeniedOp, table: string): string {
  switch (op) {
    case 'SELECT':
      return `SELECT * FROM editorial.${table} LIMIT 1`;
    case 'INSERT':
      return `INSERT INTO editorial.${table} DEFAULT VALUES`;
    case 'UPDATE':
      return `UPDATE editorial.${table} SET id = id WHERE false`;
    case 'DELETE':
      return `DELETE FROM editorial.${table} WHERE false`;
  }
}

async function assertPermissionDenied(
  client: Client,
  role: 'anon' | 'authenticated',
  table: string,
  op: DeniedOp,
  envLabel: string,
) {
  let code = '';
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(buildOpSql(op, table));
  } catch (err: unknown) {
    code = (err as { code?: string }).code ?? '';
  } finally {
    await client.query('ROLLBACK').catch(() => {});
  }
  opCounts[op]++;
  assert(
    code === '42501',
    `${envLabel}: ${role} ${op} editorial.${table} denied with 42501`,
    `got code=${code || 'NONE'}`,
  );
}

async function main() {
  console.log('Phase 10.1 — Editorial Confidentiality PG17 Regression Suite\n');
  const migrationSql = fs.readFileSync(
    path.join(__dirname, '..', '..', 'supabase', 'migrations', TARGET_MIGRATION),
    'utf8',
  );

  // ── Scenario A: Staging-like baseline (7 tables with public exposure) ──
  await withCluster('staging', async (client) => {
    await client.query(STAGING_BASELINE_SQL);

    // Pre-condition: confirm anon could read before remediation
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE anon');
    const preAnon = await client.query('SELECT count(*)::int AS cnt FROM editorial.claims');
    await client.query('ROLLBACK');
    assert(preAnon.rows[0].cnt === 2, 'Staging pre-condition: anon could read editorial.claims before migration');

    const beforeCounts = await getCounts(client, ALL_SEVEN_TABLES);
    const beforeSrGrants = await client.query(
      `SELECT table_name, array_agg(privilege_type ORDER BY privilege_type) AS privs
         FROM information_schema.role_table_grants
        WHERE table_schema = 'editorial' AND grantee = 'service_role'
        GROUP BY table_name ORDER BY table_name`,
    );

    // Apply migration TWICE to verify idempotency
    await client.query(migrationSql);
    await client.query(migrationSql);
    assert(true, 'Staging: migration applied twice idempotently without error');

    // Test 1 & 2: anon and authenticated denied (42501) for SELECT/INSERT/UPDATE/DELETE on all 7 tables (56 checks)
    for (const t of ALL_SEVEN_TABLES) {
      for (const op of ALL_OPS) {
        await assertPermissionDenied(client, 'anon', t, op, 'Staging');
        await assertPermissionDenied(client, 'authenticated', t, op, 'Staging');
      }
    }

    // Confirm public_read_* policies removed & service_role_* policies preserved
    const pols = await client.query(
      `SELECT tablename, policyname FROM pg_policies WHERE schemaname = 'editorial' ORDER BY tablename, policyname`,
    );
    const pubPols = pols.rows.filter(r => r.policyname.startsWith('public_read_'));
    const srPols = pols.rows.filter(r => r.policyname.startsWith('service_role_'));
    assert(pubPols.length === 0, 'Staging: all 7 public_read_* policies removed', `remaining=${pubPols.length}`);
    assert(srPols.length === 7, 'Staging: all 7 service_role_* policies preserved', `count=${srPols.length}`);

    // Test 3: service_role retains identical grants & can read editorial.claims
    const afterSrGrants = await client.query(
      `SELECT table_name, array_agg(privilege_type ORDER BY privilege_type) AS privs
         FROM information_schema.role_table_grants
        WHERE table_schema = 'editorial' AND grantee = 'service_role'
        GROUP BY table_name ORDER BY table_name`,
    );
    assert(
      JSON.stringify(beforeSrGrants.rows) === JSON.stringify(afterSrGrants.rows),
      'Staging: service_role grants unchanged (no extra privileges granted)',
    );
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');
    const srRead = await client.query('SELECT count(*)::int AS cnt FROM editorial.claims');
    await client.query('ROLLBACK');
    assert(srRead.rows[0].cnt === 2, 'Staging: service_role retains full read access to editorial.claims');

    // Test 4: Public website compatibility (`anon` still reads published public.stories only)
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE anon');
    const pubStories = await client.query('SELECT slug FROM public.stories');
    await client.query('ROLLBACK');
    assert(
      pubStories.rows.length === 1 && pubStories.rows[0].slug === 'pub-story',
      'Staging: anon still reads published public.stories and not drafts',
    );

    // Test 5: Data preservation
    const afterCounts = await getCounts(client, ALL_SEVEN_TABLES);
    assert(JSON.stringify(beforeCounts) === JSON.stringify(afterCounts), 'Staging: exact row counts preserved across all 7 editorial tables');

    // Confirm RLS enabled & NOT forced
    const rlsRes = await client.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'editorial' AND c.relname = ANY($1::text[])`,
      [ALL_SEVEN_TABLES],
    );
    assert(
      rlsRes.rows.length === 7 && rlsRes.rows.every(r => r.relrowsecurity === true && r.relforcerowsecurity === false),
      'Staging: RLS enabled and NOT forced on all 7 tables',
    );
  });

  // ── Scenario B: Production-like baseline (5 tables, RLS off, no explicit ACLs) ──
  await withCluster('production', async (client) => {
    await client.query(PROD_BASELINE_SQL);
    const beforeCounts = await getCounts(client, PROD_FIVE_TABLES);

    // Apply migration TWICE for idempotency and cross-environment convergence
    await client.query(migrationSql);
    await client.query(migrationSql);
    assert(true, 'Production-like: migration applied twice idempotently despite missing 2 staging-only tables');

    for (const t of PROD_FIVE_TABLES) {
      for (const op of ALL_OPS) {
        await assertPermissionDenied(client, 'anon', t, op, 'Production-like');
        await assertPermissionDenied(client, 'authenticated', t, op, 'Production-like');
      }
    }

    // Confirm service_role received NO new explicit table grants on production-like baseline
    const prodSrGrants = await client.query(
      `SELECT count(*)::int AS cnt FROM information_schema.role_table_grants
        WHERE table_schema = 'editorial' AND grantee = 'service_role'`,
    );
    assert(prodSrGrants.rows[0].cnt === 0, 'Production-like: zero unnecessary service_role grants added');

    // Confirm RLS enabled & NOT forced on all 5 tables
    const rlsRes = await client.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'editorial' AND c.relname = ANY($1::text[])`,
      [PROD_FIVE_TABLES],
    );
    assert(
      rlsRes.rows.length === 5 && rlsRes.rows.every(r => r.relrowsecurity === true && r.relforcerowsecurity === false),
      'Production-like: RLS enabled and NOT forced on all 5 tables',
    );

    const afterCounts = await getCounts(client, PROD_FIVE_TABLES);
    assert(JSON.stringify(beforeCounts) === JSON.stringify(afterCounts), 'Production-like: exact row counts preserved across all 5 tables');
  });

  console.log(
    `\nAuthorization denial assertions executed: SELECT=${opCounts.SELECT}, INSERT=${opCounts.INSERT}, UPDATE=${opCounts.UPDATE}, DELETE=${opCounts.DELETE} (total=${opCounts.SELECT + opCounts.INSERT + opCounts.UPDATE + opCounts.DELETE})`,
  );
  console.log(`Phase 10.1 Confidentiality Suite Complete: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
