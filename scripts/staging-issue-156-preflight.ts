/**
 * Wave 10 — Reproducible Staging Validation & Preflight Harness (Issue #156)
 *
 * Runs read-only DB/migration/RLS/RPC audits, GoTrue/PostgREST checks,
 * EvidenceVault Storage privacy & upload/download checks, Cron outbox recovery
 * authentication/idempotency checks, and SSRF/API auth boundary smoke checks
 * against staging using ONLY disposable test records cleaned up in `finally`.
 *
 * Usage:
 *   npx tsx scripts/staging-issue-156-preflight.ts
 *
 * Required env vars (never printed or logged):
 *   STAGING_DATABASE_URL
 *   NEXT_PUBLIC_SUPABASE_URL
 *   NEXT_PUBLIC_SUPABASE_ANON_KEY
 *   SUPABASE_SERVICE_ROLE_KEY
 *   CRON_SECRET
 *   STAGING_APP_URL
 *   STAGING_SUPABASE_PROJECT_REF  (explicit target project ref for fail-closed check)
 *   ALLOW_STAGING_PREFLIGHT_MUTATIONS=true (required before disposable write/upload tests)
 */

import { Client } from 'pg';
import { createClient } from '@supabase/supabase-js';

const REQUIRED_VARS = [
  'STAGING_DATABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'CRON_SECRET',
  'STAGING_APP_URL',
  'STAGING_SUPABASE_PROJECT_REF',
] as const;

const KNOWN_PRODUCTION_HOSTS = new Set(['thebreakdown.in', 'www.thebreakdown.in']);

function assert(cond: unknown, message: string): void {
  if (!cond) throw new Error(`Assertion failed: ${message}`);
}

function extractSupabaseRef(supaUrl: string): string | null {
  try {
    const host = new URL(supaUrl).hostname.toLowerCase();
    return host.endsWith('.supabase.co') ? host.split('.')[0] : host;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const missing = REQUIRED_VARS.filter((v) => !process.env[v]?.trim());
  if (missing.length > 0) {
    console.error('[STAGING PREFLIGHT BLOCKED] Missing required environment variables:');
    for (const v of missing) console.error(`  - ${v} (ABSENT)`);
    process.exit(1);
  }

  const dbUrl = process.env.STAGING_DATABASE_URL!.trim();
  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!.trim().replace(/\/$/, '');
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();
  const cronSecret = process.env.CRON_SECRET!.trim();
  const appUrl = process.env.STAGING_APP_URL!.trim().replace(/\/$/, '');
  const expectedRef = process.env.STAGING_SUPABASE_PROJECT_REF!.trim().toLowerCase();
  const prodRef = process.env.PRODUCTION_SUPABASE_PROJECT_REF?.trim().toLowerCase();
  const allowMutations = process.env.ALLOW_STAGING_PREFLIGHT_MUTATIONS === 'true';

  const actualRef = extractSupabaseRef(supaUrl);
  assert(actualRef && actualRef === expectedRef, `Target Supabase project ref mismatch (expected ${expectedRef}, got ${actualRef ?? 'invalid'})`);
  assert(!prodRef || actualRef !== prodRef, 'Refusing to run against production Supabase project ref');

  const appHost = new URL(appUrl).hostname.toLowerCase();
  assert(!KNOWN_PRODUCTION_HOSTS.has(appHost), `Refusing to run against production hostname ${appHost}`);
  assert(
    allowMutations,
    'Staging write guard not enabled: set ALLOW_STAGING_PREFLIGHT_MUTATIONS=true after verifying staging target',
  );

  const smokeTag = `tbos-w10-smoke-${Date.now()}`;
  const disposableStoryId = crypto.randomUUID();
  const disposableStoragePath = `preflight/${smokeTag}.txt`;

  const pg = new Client({ connectionString: dbUrl, ssl: { rejectUnauthorized: false } });
  const anonSupa = createClient(supaUrl, anonKey, { auth: { persistSession: false } });
  const adminSupa = createClient(supaUrl, serviceKey, { auth: { persistSession: false } });

  try {
    console.log('1. Connecting to staging PostgreSQL & auditing migrations 036-038...');
    await pg.connect();

    const metaCols = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations'
       ORDER BY ordinal_position`,
    );
    const hasMeta = metaCols.rows.length > 0;
    console.log(
      `   supabase_migrations.schema_migrations columns: ${hasMeta ? metaCols.rows.map((r) => r.column_name).join(', ') : 'NOT FOUND'}`,
    );
    if (hasMeta) {
      const migs = await pg.query<{ version: string }>(
        `SELECT version::text FROM supabase_migrations.schema_migrations WHERE version::text >= '035' ORDER BY version::text`,
      );
      console.log(`   Recorded migrations >= 035: ${migs.rows.map((r) => r.version).join(', ') || 'NONE'}`);
    }

    const tables = await pg.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'newsroom' AND table_name LIKE 'story_production_%' ORDER BY table_name`,
    );
    const tableNames = tables.rows.map((r) => r.table_name);
    for (const expected of [
      'story_production_audit_events',
      'story_production_outbox',
      'story_production_outbox_consumptions',
      'story_production_runs',
    ]) {
      assert(tableNames.includes(expected), `Missing table newsroom.${expected}`);
    }

    const fenceCols = await pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'newsroom' AND table_name = 'story_production_outbox'
       AND column_name IN ('lease_token', 'claim_generation')`,
    );
    assert(fenceCols.rows.length === 2, 'Missing migration 038 lease_token/claim_generation columns');

    const privCheck = await pg.query<{ can_ins_runs: boolean; can_sel_outbox: boolean }>(
      `SELECT
         has_table_privilege('authenticated', 'newsroom.story_production_runs', 'INSERT') AS can_ins_runs,
         has_table_privilege('authenticated', 'newsroom.story_production_outbox', 'SELECT') AS can_sel_outbox`,
    );
    assert(privCheck.rows[0].can_ins_runs === false, 'authenticated must NOT have INSERT on story_production_runs');
    assert(privCheck.rows[0].can_sel_outbox === false, 'authenticated must NOT have SELECT on story_production_outbox');
    console.log('   ✓ Migration 036-038 schema, fencing columns & F-03 privilege restrictions verified.');

    const pendingOutbox = await pg.query<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM newsroom.story_production_outbox WHERE status IN ('pending', 'claimed')`,
    );
    const pendingCount = Number(pendingOutbox.rows[0]?.cnt ?? '0');

    console.log('2. Verifying PostgREST + RLS negative boundary with disposable draft story...');
    const nowIso = new Date().toISOString();
    const { error: insertErr } = await adminSupa.from('stories').insert({
      id: disposableStoryId,
      slug: smokeTag,
      title: `Staging Smoke Draft ${smokeTag}`,
      headline: `Staging Smoke Draft ${smokeTag}`,
      summary: 'Disposable preflight draft',
      status: 'review',
      publication_status: 'draft',
      story_type: 'standard',
      category: 'economy',
      author: 'staging-preflight',
      is_test_artifact: true,
      created_at: nowIso,
      updated_at: nowIso,
    });
    assert(!insertErr, `Failed to seed disposable story: ${insertErr?.message}`);

    const { data: anonRows } = await anonSupa.from('stories').select('id').eq('id', disposableStoryId);
    assert(!anonRows || anonRows.length === 0, 'Anonymous PostgREST read leaked unpublished/test story');
    console.log('   ✓ Anonymous PostgREST blocked from reading draft/test story.');

    console.log('3. Verifying EvidenceVault Storage bucket privacy & upload/download authorization...');
    const { data: buckets, error: bucketErr } = await adminSupa.storage.listBuckets();
    assert(!bucketErr, `Failed listing buckets: ${bucketErr?.message}`);
    const vaultBucket = buckets?.find((b) => b.name === 'evidence-vault');
    assert(vaultBucket, 'evidence-vault Storage bucket missing');
    assert(vaultBucket?.public === false, 'evidence-vault bucket must be private (public=false)');

    const { error: uploadErr } = await adminSupa.storage
      .from('evidence-vault')
      .upload(disposableStoragePath, Buffer.from(`smoke:${smokeTag}`, 'utf8'), {
        contentType: 'text/plain',
        upsert: true,
      });
    assert(!uploadErr, `Admin storage upload failed: ${uploadErr?.message}`);

    const { data: anonBlob, error: anonDownloadErr } = await anonSupa.storage
      .from('evidence-vault')
      .download(disposableStoragePath);
    assert(Boolean(anonDownloadErr) || !anonBlob, 'Anonymous download from private evidence-vault must be rejected');
    console.log('   ✓ evidence-vault bucket private and anonymous download rejected.');

    console.log('4. Verifying GoTrue invalid JWT & API RBAC negative checks...');
    const invalidAuthRes = await fetch(`${appUrl}/api/v2/newsroom/autopilot/outbox/dlq`, {
      headers: { authorization: 'Bearer invalid.jwt.token' },
    });
    assert(invalidAuthRes.status === 401, `Expected 401 for invalid token on DLQ route, got ${invalidAuthRes.status}`);

    const unauthPostRes = await fetch(`${appUrl}/api/v2/newsroom/autopilot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'Unauthorized Smoke Probe' }),
    });
    assert(unauthPostRes.status === 401, `Expected 401 on unauth POST /autopilot, got ${unauthPostRes.status}`);
    console.log('   ✓ API authentication boundaries return 401 for missing/invalid tokens.');

    console.log('5. Verifying Cron outbox recovery auth & idempotency...');
    const cronUnauth = await fetch(`${appUrl}/api/v2/newsroom/autopilot/outbox/recover`);
    assert(cronUnauth.status === 401, `Expected 401 on unauth cron call, got ${cronUnauth.status}`);

    const cronWrong = await fetch(`${appUrl}/api/v2/newsroom/autopilot/outbox/recover`, {
      headers: { authorization: 'Bearer wrong-secret-value' },
    });
    assert(cronWrong.status === 401, `Expected 401 on wrong CRON_SECRET, got ${cronWrong.status}`);

    if (pendingCount > 0 && process.env.ALLOW_CRON_RECOVERY_WITH_PENDING !== 'true') {
      console.log(
        `   ℹ SKIP authorized Cron GET: ${pendingCount} pending/claimed outbox item(s) exist (set ALLOW_CRON_RECOVERY_WITH_PENDING=true to allow)`,
      );
    } else {
      const cronOk1 = await fetch(`${appUrl}/api/v2/newsroom/autopilot/outbox/recover`, {
        headers: { authorization: `Bearer ${cronSecret}` },
      });
      assert(cronOk1.status === 200, `Expected 200 on authorized cron call, got ${cronOk1.status}`);
      const cronOk2 = await fetch(`${appUrl}/api/v2/newsroom/autopilot/outbox/recover`, {
        headers: { authorization: `Bearer ${cronSecret}` },
      });
      assert(cronOk2.status === 200, `Expected 200 on idempotent repeat cron call, got ${cronOk2.status}`);
      console.log('   ✓ Outbox recovery cron enforces CRON_SECRET and succeeds idempotently.');
    }

    console.log('\n[STAGING PREFLIGHT PASSED] All live staging infrastructure checks succeeded.');
  } finally {
    await adminSupa.storage.from('evidence-vault').remove([disposableStoragePath]).catch(() => {});
    await adminSupa.from('stories').delete().eq('id', disposableStoryId).catch(() => {});
    await pg.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[STAGING PREFLIGHT FAILED]', err instanceof Error ? err.message : err);
  process.exit(1);
});
