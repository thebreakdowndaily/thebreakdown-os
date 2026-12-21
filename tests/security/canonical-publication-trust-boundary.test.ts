/**
 * Canonical Publication Trust-Boundary Three-Path Reconciliation Suite
 *
 * Spins up real isolated PostgreSQL 17 clusters to verify:
 *  - Path A: Production baseline (001..035) -> PR #194 forward -> 20261220160000
 *  - Path B: Staging baseline (001..036 + 037/038 + 039 trust boundary) -> PR #194 forward -> 20261220160000
 *  - Path C: Forward reconciliation idempotency + real Ed25519 E2E execution & all 10+ adversarial tests
 */

import EmbeddedPostgres from 'embedded-postgres';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { Client } from 'pg';
import {
  CANONICAL_CANDIDATE_KEYS,
  buildPhase6AttestationPayload,
  canonicalizePublicationCandidatePayload,
  computeCanonicalCandidateSha256,
  type CanonicalPublicationCandidatePayload,
} from '../../lib/editorial/canonical-publication-broker';

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string) {
  if (cond) {
    console.log(`  PASS: ${msg}`);
    passed++;
  } else {
    console.error(`  FAIL: ${msg}`);
    failed++;
  }
}

async function assertRejects(fn: () => Promise<unknown>, expectedMsgOrCode: RegExp, label: string) {
  try {
    await fn();
    console.error(`  FAIL: ${label} (expected rejection, but succeeded)`);
    failed++;
  } catch (err: unknown) {
    const e = err as { code?: string; message?: string };
    const text = `${e.code ?? ''} ${e.message ?? ''}`;
    if (expectedMsgOrCode.test(text)) {
      console.log(`  PASS: ${label} [${e.code ?? 'err'}]`);
      passed++;
    } else {
      console.error(`  FAIL: ${label} (unexpected error: ${text})`);
      failed++;
    }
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

function makeCanonicalPayload(
  storyId: string,
  slug: string,
  title: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: storyId,
    slug,
    title,
    headline: '',
    summary: '',
    heroImage: '',
    heroImageAlt: null,
    heroImageIsDecorative: false,
    author: '',
    category: '',
    tags: [],
    blocks: [],
    sources: [],
    claims: [],
    timeline: [],
    faq: [],
    charts: [],
    ...overrides,
  };
}

function makePassingGsrAudit(storyId: string, fingerprint: string) {
  const phaseOk = { passed: true, blockingIssuesCount: 0 };
  return {
    storyId,
    contentFingerprint: `sha256:${fingerprint}`,
    overallPassed: true,
    completedPhasesCount: 7,
    phases: {
      phase1ExpertReview: phaseOk,
      phase2ReaderReview: phaseOk,
      phase3EvidenceAudit: phaseOk,
      phase4BiasAudit: phaseOk,
      phase5VisualAudit: phaseOk,
      phase6KnowledgeDensityAudit: phaseOk,
      phase7DefensibilityAudit: phaseOk,
    },
  };
}

function buildV2Payload(opts: {
  authorizationId: string;
  storyId: string;
  signerIdentity: string;
  signerRole: string;
  expiresAtIso: string;
  nonce: string;
  packageSha256: string;
  candidateSha256: string;
  registryVersion: string;
  keyId: string;
}) {
  const lines = [
    'TB_AUTH_ED25519_V2',
    opts.authorizationId,
    opts.storyId,
    'authorize_release',
    opts.signerIdentity,
    '',
    opts.signerRole,
    '',
    opts.expiresAtIso,
    opts.nonce,
    '',
    '',
    '',
    opts.packageSha256,
    `sha256:${opts.candidateSha256}`,
    opts.registryVersion,
    '',
    opts.keyId,
  ];
  return lines.join('\n');
}

const BOOTSTRAP_SQL = `
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOLOGIN NOINHERIT; END IF;
  END $$;
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE SCHEMA IF NOT EXISTS extensions;
  GRANT USAGE ON SCHEMA auth, extensions TO anon, authenticated, service_role;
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

async function createCluster(label: string) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `tbos-trust-${label}-`));
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'password',
    port,
    persistent: false,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
  });
  await pg.initialise();
  await pg.start();
  return { pg, port, dataDir };
}

async function applySqlFile(client: Client, filePath: string) {
  const sql = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  await client.query(sql);
}

function makeFullPhaseCriteria(phaseId: number) {
  const counts: Record<number, number> = { 1: 8, 2: 6, 3: 10, 4: 12, 5: 12, 6: 12, 7: 10 };
  const n = counts[phaseId] ?? 6;
  return Array.from({ length: n }, (_, i) => ({ id: `${phaseId}.${i + 1}`, passed: true }));
}

interface Phase6SignerContext {
  runnerClient: Client;
  keyId: string;
  privateKey: crypto.KeyObject;
}

async function insertVerifiedReleaseAuth(
  client: Client,
  p: {
    authorizationId: string;
    storyId: string;
    nonce: string;
    candidateSha256: string;
    packageSha256: string;
    keyId: string;
    expiresAt: string;
    candidateId: string;
    registryVersion: string;
    authorizationPayload: string;
    signature: string;
  },
) {
  const recordJson = JSON.stringify({
    authorizationId: p.authorizationId,
    storyId: p.storyId,
    keyId: p.keyId,
    nonce: p.nonce,
    decision: 'authorize_release',
    signature: p.signature,
    candidateSha256: p.candidateSha256,
    registryVersion: p.registryVersion,
    authorizedBy: 'eic@example.test',
    role: 'Editor-in-Chief',
    expiresAt: p.expiresAt,
  });
  await client.query(
    `INSERT INTO public.verified_release_authorizations (authorization_id, story_id, nonce, candidate_sha256, package_sha256, key_id, signer_identity, decision, expires_at, candidate_id, signer_role, registry_version, authorization_payload, signature, authorization_record)
     VALUES ($1, $2, $3, $4, $5, $6, 'eic@example.test', 'authorize_release', $7, $8, 'Editor-in-Chief', $9, $10, $11, $12::jsonb)`,
    [p.authorizationId, p.storyId, p.nonce, p.candidateSha256, p.packageSha256, p.keyId, p.expiresAt, p.candidateId, p.registryVersion, p.authorizationPayload, p.signature, recordJson],
  );
}

async function seedAuthenticatedGsrQuorum(
  client: Client,
  storyId: string,
  candSha: string,
  opts: {
    includeSecondExpert?: boolean;
    includePhase6Evidence?: boolean;
    phaseCount?: number;
    p6Signer?: Phase6SignerContext;
  } = {},
) {
  const includeSecond = opts.includeSecondExpert ?? true;
  const includeP6 = opts.includePhase6Evidence ?? true;
  const phaseCount = opts.phaseCount ?? 7;
  const fp = `sha256:${candSha}`;
  const { rows: [curStory] } = await client.query(`SELECT COALESCE(content_revision, 1) AS rev FROM public.stories WHERE id = $1`, [storyId]);
  const rev = Number(curStory.rev);

  const adminId = crypto.randomUUID();
  const exp1Id = crypto.randomUUID();
  const exp2Id = crypto.randomUUID();
  await client.query(
    `INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4), ($5, $6) ON CONFLICT DO NOTHING`,
    [adminId, `admin-${adminId.slice(0, 8)}@test`, exp1Id, `exp1-${exp1Id.slice(0, 8)}@test`, exp2Id, `exp2-${exp2Id.slice(0, 8)}@test`],
  );

  const prof1 = crypto.randomUUID();
  const prof2 = crypto.randomUUID();
  await client.query(
    `INSERT INTO newsroom.gsr_reviewer_profiles (id, user_id, display_name, profile_type, discipline_or_perspective, verification_state, approved_by_user_id, approved_at)
     VALUES ($1, $2, 'Expert One', 'external_expert', 'economics', 'active', $5, now()),
            ($3, $4, 'Expert Two', 'external_expert', 'law', 'active', $5, now())`,
    [prof1, exp1Id, prof2, exp2Id, adminId],
  );

  for (let p = 1; p <= phaseCount; p++) {
    const a1 = crypto.randomUUID();
    await client.query(
      `INSERT INTO newsroom.gsr_review_assignments (id, story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'assigned')`,
      [a1, storyId, p, prof1, exp1Id, adminId, fp, rev],
    );
    // Authenticate as exp1Id via JWT claims so fn_gsr_bind_review_event enforces real reviewer identity
    await client.query('BEGIN');
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: exp1Id, role: 'authenticated' })]);
    await client.query('SET LOCAL ROLE authenticated');
    await client.query(
      `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, event_kind, criteria_responses, conflict_of_interest_declared)
       VALUES ($1, $2, $3, $4, $5, 'external_expert', $6, $7, 'pass', 'submitted', $8::jsonb, false)`,
      [a1, storyId, p, exp1Id, prof1, fp, rev, JSON.stringify(makeFullPhaseCriteria(p))],
    );
    await client.query('COMMIT');
    if (p === 1 && includeSecond) {
      const a2 = crypto.randomUUID();
      await client.query(
        `INSERT INTO newsroom.gsr_review_assignments (id, story_id, phase_id, reviewer_profile_id, reviewer_user_id, assigned_by_user_id, content_fingerprint, reviewed_version, status)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7, 'assigned')`,
        [a2, storyId, prof2, exp2Id, adminId, fp, rev],
      );
      await client.query('BEGIN');
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: exp2Id, role: 'authenticated' })]);
      await client.query('SET LOCAL ROLE authenticated');
      await client.query(
        `INSERT INTO newsroom.gsr_review_events (assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id, profile_type, content_fingerprint, reviewed_version, decision, event_kind, criteria_responses, conflict_of_interest_declared)
         VALUES ($1, $2, 1, $3, $4, 'external_expert', $5, $6, 'pass', 'submitted', $7::jsonb, false)`,
        [a2, storyId, exp2Id, prof2, fp, rev, JSON.stringify(makeFullPhaseCriteria(1))],
      );
      await client.query('COMMIT');
    }
  }

  if (includeP6 && opts.p6Signer) {
    const runId = crypto.randomUUID();
    const { rows: [st] } = await client.query(`SELECT version, COALESCE(content_revision, 1) AS content_revision FROM public.stories WHERE id = $1`, [storyId]);
    const digest = crypto.createHash('sha256').update(`p6-${storyId}`).digest('hex');
    const revNum = Number(st.content_revision ?? 1);
    const executedAtIso = new Date().toISOString();
    const attExpIso = new Date(Date.now() + 3600_000).toISOString();
    const attNonce = `p6-nonce-${crypto.randomUUID()}`;
    const metrics = { blocksCount: 1, claimsCount: 1, narrativeWordCount: 1850 };
    const thresholds = { minClaims: 1, minNarrativeWords: 1200 };
    const attPayload = buildPhase6AttestationPayload({
      storyId,
      jobRunId: runId,
      storyContentRevision: revNum,
      contentFingerprint: fp,
      rulesetVersion: 'v1',
      executedAtIso,
      metrics,
      thresholds,
      passed: true,
      outputDigest: digest,
      keyId: opts.p6Signer.keyId,
      nonce: attNonce,
      expiresAtIso: attExpIso,
    });
    const attSig = crypto.sign(null, Buffer.from(attPayload, 'utf8'), opts.p6Signer.privateKey).toString('base64');

    await client.query(
      `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, created_at)
       VALUES ($1, $2, 'canonical-p6', 'explainer', 'policy', 'test-editor', 'awaiting_human_approval', 1, $3, now() - interval '5 minutes')`,
      [runId, `idem-${runId}`, storyId],
    );
    await opts.p6Signer.runnerClient.query(
      `INSERT INTO newsroom.gsr_phase6_machine_evidence (
         job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version,
         executed_at, output_digest, passed, metrics, thresholds, execution_source, run_stage_at_execution,
         story_content_revision, attestation_key_id, attestation_nonce, attestation_expires_at, attestation_payload, attestation_signature
       ) VALUES ($1, 1, $2, $3, $4, 'v1', $5, $6, true, $7::jsonb, $8::jsonb, 'server_machine_execution', 'awaiting_human_approval', $9, $10, $11, $12, $13, $14)`,
      [runId, storyId, st.version, fp, executedAtIso, digest, JSON.stringify(metrics), JSON.stringify(thresholds), revNum, opts.p6Signer.keyId, attNonce, attExpIso, attPayload, attSig],
    );
  }
}

async function runTestsForPath(pathLabel: 'PathA-Prod' | 'PathB-Staging', forwardFiles: string[], migDir: string, canonFile: string) {
  console.log(`\n=== ${pathLabel} ===`);
  const { pg, port, dataDir } = await createCluster(pathLabel.toLowerCase());
  const client = pg.getPgClient('postgres', '127.0.0.1');
  const workerPass = 'test_worker_pw_local_only';
  const runnerPass = 'test_p6_runner_pw_local_only';
  let workerClient: Client | null = null;
  let runnerClient: Client | null = null;

  try {
    await client.connect();
    await client.query(BOOTSTRAP_SQL);

    const allFiles = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
    const numericLimit = pathLabel === 'PathA-Prod' ? 35 : 36;
    const baseFiles = allFiles.filter((f) => {
      const m = f.match(/^(\d{3})_/);
      return m && Number(m[1]) <= numericLimit;
    });

    for (const f of baseFiles) {
      await applySqlFile(client, path.join(migDir, f));
    }

    // Seed adversarial intermediate-role graph + all 4 explicitly allowed execution logins BEFORE canonical migration
    await client.query(`
      DO $$
      DECLARE v_r TEXT;
      BEGIN
        FOREACH v_r IN ARRAY ARRAY[
          'publisher_worker',
          'phase6_evidence_writer',
          'publication_security_owner',
          'eic_key_registry_admin',
          'phase6_key_registry_admin',
          'publication_broker',
          'p6_intermediate_role',
          'p6_intermediate_role_2',
          'p6_intermediate_role_3'
        ] LOOP
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_r) THEN
            EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT', v_r);
          END IF;
        END LOOP;
      END $$;
      GRANT publisher_worker TO p6_intermediate_role;
      GRANT p6_intermediate_role TO anon;
      GRANT phase6_evidence_writer TO p6_intermediate_role_2;
      GRANT p6_intermediate_role_2 TO service_role;
      GRANT publication_security_owner TO p6_intermediate_role_3;
      GRANT p6_intermediate_role_3 TO publication_broker;
      CREATE ROLE publisher_worker_login LOGIN PASSWORD '${workerPass}' NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
      GRANT publisher_worker TO publisher_worker_login WITH INHERIT FALSE, SET TRUE;
      CREATE ROLE phase6_runner LOGIN PASSWORD '${runnerPass}' NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
      GRANT phase6_evidence_writer TO phase6_runner WITH INHERIT FALSE, SET TRUE;
      CREATE ROLE eic_key_registry_admin_login LOGIN PASSWORD '${workerPass}' NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
      GRANT eic_key_registry_admin TO eic_key_registry_admin_login WITH INHERIT FALSE, SET TRUE;
      CREATE ROLE phase6_key_registry_admin_login LOGIN PASSWORD '${workerPass}' NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
      GRANT phase6_key_registry_admin TO phase6_key_registry_admin_login WITH INHERIT FALSE, SET TRUE;
      -- IR-001 adversarial outgoing memberships & intermediate paths (must be stripped by migration)
      GRANT pg_read_all_data TO publisher_worker_login;
      GRANT pg_read_all_data TO phase6_runner;
      GRANT service_role TO publisher_worker_login;
      GRANT service_role TO phase6_runner;
      GRANT p6_intermediate_role TO publisher_worker_login;
      GRANT pg_read_all_data TO p6_intermediate_role;
      GRANT pg_read_all_data TO publisher_worker;
      -- IR-005 multi-grantor adversarial test: TWO independent grantors grant publisher_worker -> authenticator
      CREATE ROLE p6_grantor_a NOLOGIN;
      GRANT publisher_worker TO p6_grantor_a WITH ADMIN TRUE;
      GRANT publisher_worker TO authenticator;
    `);
    await client.query(`SET LOCAL ROLE p6_grantor_a; GRANT publisher_worker TO authenticator; RESET ROLE;`);
    const { rows: [preDualGrant] } = await client.query(`
      SELECT count(DISTINCT am.grantor)::int AS grantor_cnt
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      WHERE r.rolname = 'publisher_worker' AND m.rolname = 'authenticator'
    `);
    assert(
      preDualGrant.grantor_cnt === 2,
      `${pathLabel}: IR-005 seeded 2 distinct grantors for publisher_worker -> authenticator before migration`,
    );

    if (pathLabel === 'PathB-Staging') {
      // Apply exact archived Staging 038 prerequisites + verbatim Staging 039 (20261204191311, 96,918 bytes)
      await client.query(`
        REVOKE ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events FROM PUBLIC, anon, authenticated;
        GRANT SELECT ON newsroom.story_production_runs, newsroom.story_production_audit_events TO authenticated;
        GRANT ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events TO service_role;
        ALTER TABLE newsroom.story_production_outbox
          ADD COLUMN IF NOT EXISTS lease_token uuid,
          ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;
        CREATE TABLE IF NOT EXISTS public.verified_release_authorizations (
          authorization_id TEXT PRIMARY KEY,
          story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
          nonce TEXT NOT NULL UNIQUE,
          candidate_sha256 TEXT NOT NULL,
          package_sha256 TEXT NOT NULL,
          key_id TEXT NOT NULL,
          signer_identity TEXT NOT NULL,
          decision TEXT NOT NULL DEFAULT 'authorize_release',
          verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at TIMESTAMPTZ NOT NULL,
          is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
          revoked_at TIMESTAMPTZ,
          revoked_reason TEXT,
          consumed_at TIMESTAMPTZ DEFAULT NULL
        );
        CREATE TABLE IF NOT EXISTS public.consumed_release_authorizations (
          authorization_id TEXT PRIMARY KEY,
          story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
          nonce TEXT NOT NULL UNIQUE,
          candidate_sha256 TEXT NOT NULL,
          package_sha256 TEXT NOT NULL,
          consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          consumed_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS public.publication_tokens (
          token TEXT PRIMARY KEY,
          story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          consumed_at TIMESTAMPTZ DEFAULT NULL
        );
        ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT;
        ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorized_candidate_sha256 TEXT;
        ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorized_package_sha256 TEXT;
        ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorization_consumed_at TIMESTAMPTZ;
        ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT;
        ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
        ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS published_by TEXT;
        ALTER TABLE public.publication_gate_log ADD COLUMN IF NOT EXISTS operator_id TEXT;
        ALTER TABLE public.verified_release_authorizations ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.consumed_release_authorizations ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.publication_tokens ENABLE ROW LEVEL SECURITY;
      `);
      const staging039File = path.resolve(migDir, '../../tests/security/fixtures/staging_039_20261204191311.sql');
      await applySqlFile(client, staging039File);
    }

    // Apply all 6 PR #194 forward migrations
    for (const f of forwardFiles) {
      await applySqlFile(client, path.join(migDir, f));
    }

    // Apply canonical reconciliation forward migration (and double-apply for idempotency)
    await applySqlFile(client, canonFile);
    await applySqlFile(client, canonFile);
    assert(true, `${pathLabel}: canonical forward migration applied twice idempotently`);

    // Verify adversarial intermediate-role paths were severed and all 4 allowed logins survived
    const { rows: [advCheck] } = await client.query(`
      SELECT
        pg_has_role('anon', 'publisher_worker', 'member') AS anon_via_int,
        pg_has_role('service_role', 'phase6_evidence_writer', 'member') AS sr_via_int,
        pg_has_role('publication_broker', 'publication_security_owner', 'member') AS broker_via_int,
        pg_has_role('publisher_worker_login', 'publisher_worker', 'member') AS pw_login_ok,
        pg_has_role('phase6_runner', 'phase6_evidence_writer', 'member') AS p6_runner_ok,
        pg_has_role('eic_key_registry_admin_login', 'eic_key_registry_admin', 'member') AS eic_admin_ok,
        pg_has_role('phase6_key_registry_admin_login', 'phase6_key_registry_admin', 'member') AS p6_admin_ok
    `);
    assert(
      advCheck.anon_via_int === false && advCheck.sr_via_int === false && advCheck.broker_via_int === false,
      `${pathLabel}: migration severed all 3 adversarial intermediate-role paths (anon->p6_intermediate_role->publisher_worker, service_role->p6_intermediate_role_2->phase6_evidence_writer, publication_broker->p6_intermediate_role_3->publication_security_owner)`,
    );
    assert(
      advCheck.pw_login_ok === true && advCheck.p6_runner_ok === true && advCheck.eic_admin_ok === true && advCheck.p6_admin_ok === true,
      `${pathLabel}: all 4 explicitly allowed login -> privilege-role memberships preserved`,
    );

    // IR-001: verify outgoing pg_read_all_data / service_role / intermediate memberships were stripped
    const { rows: [outCheck] } = await client.query(`
      SELECT
        pg_has_role('publisher_worker_login', 'pg_read_all_data', 'member') AS pw_read_all,
        pg_has_role('phase6_runner', 'pg_read_all_data', 'member') AS p6_read_all,
        pg_has_role('publisher_worker_login', 'service_role', 'member') AS pw_sr,
        pg_has_role('phase6_runner', 'service_role', 'member') AS p6_sr,
        pg_has_role('publisher_worker_login', 'p6_intermediate_role', 'member') AS pw_int,
        pg_has_role('publisher_worker', 'pg_read_all_data', 'member') AS prot_read_all
    `);
    assert(
      outCheck.pw_read_all === false && outCheck.p6_read_all === false
        && outCheck.pw_sr === false && outCheck.p6_sr === false
        && outCheck.pw_int === false && outCheck.prot_read_all === false,
      `${pathLabel}: IR-001 stripped all outgoing pg_read_all_data, service_role, and intermediate memberships from dedicated logins and protected roles`,
    );

    // Verify pgcrypto / Ed25519 helper existence
    const { rows: [roleCheck] } = await client.query(`
      SELECT
        pg_has_role('authenticator', 'publisher_worker', 'member') AS auth_has_pw,
        pg_has_role('service_role', 'publisher_worker', 'member') AS sr_has_pw,
        pg_has_role('service_role', 'publication_security_owner', 'member') AS sr_has_owner,
        has_function_privilege('service_role', 'public.fn_execute_publication(uuid)', 'EXECUTE') AS sr_exec,
        has_function_privilege('anon', 'public.fn_execute_publication(uuid)', 'EXECUTE') AS anon_exec,
        has_function_privilege('authenticated', 'public.fn_execute_publication(uuid)', 'EXECUTE') AS authed_exec,
        has_function_privilege('authenticator', 'public.fn_execute_publication(uuid)', 'EXECUTE') AS authenticator_exec,
        has_function_privilege('publisher_worker', 'public.fn_execute_publication(uuid)', 'EXECUTE') AS pw_exec
    `);
    assert(roleCheck.auth_has_pw === false, `${pathLabel}: authenticator does NOT hold publisher_worker`);
    assert(roleCheck.sr_has_pw === false, `${pathLabel}: service_role does NOT hold publisher_worker`);
    assert(roleCheck.sr_has_owner === false, `${pathLabel}: service_role does NOT hold publication_security_owner`);
    assert(roleCheck.sr_exec === false, `${pathLabel}: service_role denied EXECUTE on fn_execute_publication`);
    assert(roleCheck.anon_exec === false, `${pathLabel}: anon denied EXECUTE on fn_execute_publication`);
    assert(roleCheck.authed_exec === false, `${pathLabel}: authenticated denied EXECUTE on fn_execute_publication`);
    assert(roleCheck.authenticator_exec === false, `${pathLabel}: authenticator denied EXECUTE on fn_execute_publication`);
    assert(roleCheck.pw_exec === true, `${pathLabel}: publisher_worker granted EXECUTE on fn_execute_publication`);

    // Verify Ed25519 verifier RPCs are NOT executable by PostgREST or service_role
    const { rows: verifierRows } = await client.query(`
      SELECT
        has_function_privilege('anon', 'public.fn_verify_ed25519(bytea,text,text)', 'EXECUTE') AS anon_v,
        has_function_privilege('authenticated', 'public.fn_verify_ed25519(bytea,text,text)', 'EXECUTE') AS authed_v,
        has_function_privilege('authenticator', 'public.fn_verify_ed25519(bytea,text,text)', 'EXECUTE') AS auth_v,
        has_function_privilege('service_role', 'public.fn_verify_ed25519(bytea,text,text)', 'EXECUTE') AS sr_v
    `);
    const vr = verifierRows[0];
    assert(
      vr.anon_v === false && vr.authed_v === false && vr.auth_v === false && vr.sr_v === false,
      `${pathLabel}: fn_verify_ed25519 denied to anon/authenticated/authenticator/service_role`,
    );

    // Test RLS role boundaries with SET ROLE
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE publication_broker');
    await assertRejects(
      () => client.query(`INSERT INTO public.consumed_release_authorizations (authorization_id, story_id, nonce, candidate_sha256, package_sha256, consumed_by) VALUES ('x', gen_random_uuid(), 'n', 'c', 'p', 'broker')`),
      /42501|permission denied/i,
      `${pathLabel}: publication_broker denied INSERT on consumed_release_authorizations`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE eic_key_registry_admin');
    await assertRejects(
      () => client.query(`SELECT public.fn_execute_publication(gen_random_uuid())`),
      /42501|permission denied/i,
      `${pathLabel}: eic_key_registry_admin denied EXECUTE on fn_execute_publication`,
    );
    await client.query('ROLLBACK');

    // Verify retired RPCs revoked from service_role
    const { rows: retiredRows } = await client.query(`
      SELECT p.proname,
             has_function_privilege('service_role', p.oid, 'EXECUTE') AS sr_exec
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'public' AND p.proname IN ('fn_publish_scheduled_story_fenced','fn_publish_story_with_audit','publish_story_atomic'))
         OR (n.nspname = 'newsroom' AND p.proname = 'fn_autopilot_publish_story_fenced')
    `);
    for (const r of retiredRows) {
      assert(r.sr_exec === false, `${pathLabel}: service_role denied EXECUTE on retired ${r.proname}`);
    }

    // Generate a real Ed25519 keypair in-memory (NEVER stored in DB; only public PEM in eic_signing_keys)
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const pubFp = crypto.createHash('sha256').update(publicKeyPem).digest('hex');

    const { publicKey: otherPub, privateKey: otherPriv } = crypto.generateKeyPairSync('ed25519');
    const otherPubPem = otherPub.export({ type: 'spki', format: 'pem' }).toString();
    void otherPubPem;

    // Separate Phase 6 machine-runner Ed25519 keypair (never shared with EIC keys)
    const { publicKey: p6Pub, privateKey: p6Priv } = crypto.generateKeyPairSync('ed25519');
    const p6PubPem = p6Pub.export({ type: 'spki', format: 'pem' }).toString();
    const p6PubFp = crypto.createHash('sha256').update(p6PubPem).digest('hex');
    const p6KeyId = `p6-key-${crypto.randomUUID().slice(0, 8)}`;
    const p6RevKeyId = `p6-rev-${crypto.randomUUID().slice(0, 8)}`;
    await client.query(
      `INSERT INTO newsroom.gsr_phase6_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version)
       VALUES ($1, 'ed25519', $2, $3, 'phase6-runner@internal', 'phase6_machine_runner', 'active', now() - interval '1 hour', now() + interval '30 days', 'v2026-12'),
              ($4, 'ed25519', $2, $3, 'phase6-runner@internal', 'phase6_machine_runner', 'revoked', now() - interval '1 hour', now() + interval '30 days', 'v2026-12')`,
      [p6KeyId, p6PubPem, p6PubFp, p6RevKeyId],
    );
    await client.query(`UPDATE newsroom.gsr_phase6_signing_keys SET revoked_at = now() WHERE key_id = $1`, [p6RevKeyId]);

    // Also create a key in gsr_phase6_signing_keys that reuses EIC key material to verify key separation
    const p6EicSharedKeyId = `p6-eic-shared-${crypto.randomUUID().slice(0, 8)}`;
    await client.query(
      `INSERT INTO newsroom.gsr_phase6_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version)
       VALUES ($1, 'ed25519', $2, $3, 'phase6-runner@internal', 'phase6_machine_runner', 'active', now() - interval '1 hour', now() + interval '30 days', 'v2026-12')`,
      [p6EicSharedKeyId, publicKeyPem, pubFp],
    );

    // Verify phase6_evidence_writer is NOLOGIN and test pre-seeded isolated phase6_runner login assuming it
    const { rows: [writerMeta] } = await client.query(`SELECT rolcanlogin, rolinherit FROM pg_roles WHERE rolname = 'phase6_evidence_writer'`);
    assert(writerMeta.rolcanlogin === false && writerMeta.rolinherit === false, `${pathLabel}: phase6_evidence_writer is NOLOGIN NOINHERIT`);
    const { Client: PgRunnerClient } = await import('pg');
    runnerClient = new PgRunnerClient({ host: '127.0.0.1', port, user: 'phase6_runner', password: runnerPass, database: 'postgres' });
    await runnerClient.connect();
    await runnerClient.query('SET ROLE phase6_evidence_writer');
    const p6Signer: Phase6SignerContext = { runnerClient, keyId: p6KeyId, privateKey: p6Priv };

    const storyId = crypto.randomUUID();
    const schedId = crypto.randomUUID();
    const candId = crypto.randomUUID();
    const opId = crypto.randomUUID();
    const authId = `auth-${crypto.randomUUID()}`;
    const nonce = `nonce-${crypto.randomUUID()}`;
    const keyId = `eic-key-${crypto.randomUUID().slice(0, 8)}`;
    const revKeyId = `eic-rev-${crypto.randomUUID().slice(0, 8)}`;
    const regVer = 'v2026-12';
    const pkgSha = crypto.createHash('sha256').update('pkg-v1').digest('hex');
    const canonicalPayload = JSON.stringify(
      makeCanonicalPayload(
        storyId,
        `canonical-story-${storyId.slice(0, 8)}`,
        'Canonical Trust Boundary Story',
        { claims: [{ claim: 'Verified claim', archiveId: 'arch-001', isLegacy: false }] },
      ),
    );
    const candSha = crypto.createHash('sha256').update(canonicalPayload).digest('hex');
    const gsrAudit = makePassingGsrAudit(storyId, candSha);

    // Seed story (scheduled), schedule (validated), signing keys
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact, claims)
       VALUES ($1, $2, $3, 'scheduled'::public.story_status, $4, $5::jsonb, false, $6::jsonb)`,
      [
        storyId,
        `canonical-story-${storyId.slice(0, 8)}`,
        'Canonical Trust Boundary Story',
        `sha256:${candSha}`,
        JSON.stringify(gsrAudit),
        JSON.stringify([{ claim: 'Verified claim', archiveId: 'arch-001', isLegacy: false }]),
      ],
    );
    await client.query(
      `INSERT INTO public.editorial_schedule (id, story_id, slot_date, status)
       VALUES ($1, $2, CURRENT_DATE, 'validated')`,
      [schedId, storyId],
    );
    await client.query(
      `INSERT INTO public.eic_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version, provenance)
       VALUES ($1, 'ed25519', $2, $3, 'eic@example.test', 'Editor-in-Chief', 'active', now() - interval '1 hour', now() + interval '30 days', $4, 'isolated-test')`,
      [keyId, publicKeyPem, pubFp, regVer],
    );
    await client.query(
      `INSERT INTO public.eic_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, revoked_at, revocation_reason, registry_version, provenance)
       VALUES ($1, 'ed25519', $2, $3, 'eic@example.test', 'Editor-in-Chief', 'revoked', now() - interval '1 hour', now() + interval '30 days', now(), 'test revocation', $4, 'isolated-test')`,
      [revKeyId, publicKeyPem, pubFp, regVer],
    );

    // Test 1: service_role CANNOT update story to published directly
    await assertRejects(
      async () => {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE service_role');
        await client.query(`UPDATE public.stories SET status = 'published'::public.story_status, published_at = now() WHERE id = $1`, [storyId]);
        await client.query('COMMIT');
      },
      /28000|Publication Authorization Violation|permission denied/i,
      `${pathLabel}: service_role cannot directly publish story`,
    );
    await client.query('ROLLBACK').catch(() => {});

    // Test 2: postgres CANNOT update story to published directly either
    await assertRejects(
      () => client.query(`UPDATE public.stories SET status = 'published'::public.story_status, published_at = now() WHERE id = $1`, [storyId]),
      /28000|Publication Authorization Violation/i,
      `${pathLabel}: postgres cannot directly publish story`,
    );

    // Test 3: ordinary authenticated role cannot publish
    await assertRejects(
      async () => {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE authenticated');
        await client.query(`SELECT public.fn_execute_publication($1)`, [opId]);
        await client.query('COMMIT');
      },
      /42501|28000|permission denied/i,
      `${pathLabel}: authenticated cannot invoke fn_execute_publication`,
    );
    await client.query('ROLLBACK').catch(() => {});

    // Test 4: Content mutation clears content_fingerprint via trg_stories_a_binding_guard
    await client.query(`UPDATE public.stories SET title = 'Altered Title' WHERE id = $1`, [storyId]);
    const { rows: [altered] } = await client.query(`SELECT content_fingerprint FROM public.stories WHERE id = $1`, [storyId]);
    assert(altered.content_fingerprint === null, `${pathLabel}: altering story content invalidates content_fingerprint`);
    // Restore original title & fingerprint for valid execution test
    await client.query(`UPDATE public.stories SET title = 'Canonical Trust Boundary Story', content_fingerprint = $2 WHERE id = $1`, [storyId, `sha256:${candSha}`]);

    // Connect as pre-seeded allowed publisher_worker_login (only inside disposable cluster)
    const { Client: PgClient } = await import('pg');
    workerClient = new PgClient({ host: '127.0.0.1', port, user: 'publisher_worker_login', password: workerPass, database: 'postgres' });
    await workerClient.connect();
    await workerClient.query('SET ROLE publisher_worker');

    // Seed candidate
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [candId, storyId, canonicalPayload, candSha, regVer],
    );

    // Test 5: Invalid Ed25519 signature rejected
    const badOpId = crypto.randomUUID();
    const badAuthId = `auth-bad-${crypto.randomUUID()}`;
    const badExp = new Date(Date.now() + 3600_000).toISOString();
    const badNonce = `nonce-bad-${crypto.randomUUID()}`;
    const badPayload = buildV2Payload({
      authorizationId: badAuthId, storyId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: badExp, nonce: badNonce,
      packageSha256: pkgSha, candidateSha256: candSha, registryVersion: regVer, keyId,
    });
    const wrongSig = crypto.sign(null, Buffer.from(badPayload, 'utf8'), otherPriv).toString('base64');
    let badRejectedAtInsert = false;
    try {
      await insertVerifiedReleaseAuth(client, {
        authorizationId: badAuthId, storyId, nonce: badNonce, candidateSha256: `sha256:${candSha}`,
        packageSha256: pkgSha, keyId, expiresAt: badExp, candidateId: candId, registryVersion: regVer,
        authorizationPayload: badPayload, signature: wrongSig,
      });
    } catch (err: any) {
      if (err?.code === '23514' && /Ed25519 cryptographic signature verification failed/i.test(String(err?.message ?? ''))) {
        badRejectedAtInsert = true;
      } else {
        throw err;
      }
    }
    if (badRejectedAtInsert) {
      assert(true, `${pathLabel}: forged/wrong-key Ed25519 signature rejected at insert trigger (23514)`);
    } else {
      await client.query(
        `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id, schedule_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [badOpId, `op-${badOpId}`, storyId, candId, badAuthId, schedId],
      );
      const { rows: [badRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [badOpId]);
      assert(
        badRes.r.success === false
          && badRes.r.code === '23514'
          && /Ed25519 cryptographic signature verification failed/i.test(String(badRes.r.detail ?? '')),
        `${pathLabel}: forged/wrong-key Ed25519 signature rejected (23514)`,
      );
    }

    // Test 5b: JSON overallPassed=true WITHOUT authenticated GSR ledger quorum is REJECTED
    const noGsrOpId = crypto.randomUUID();
    const noGsrAuthId = `auth-nogsr-${crypto.randomUUID()}`;
    const noGsrExp = new Date(Date.now() + 3600_000).toISOString();
    const noGsrNonce = `nonce-nogsr-${crypto.randomUUID()}`;
    const noGsrPayload = buildV2Payload({
      authorizationId: noGsrAuthId, storyId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: noGsrExp, nonce: noGsrNonce,
      packageSha256: pkgSha, candidateSha256: candSha, registryVersion: regVer, keyId,
    });
    const noGsrSig = crypto.sign(null, Buffer.from(noGsrPayload, 'utf8'), privateKey).toString('base64');
    await insertVerifiedReleaseAuth(client, {
      authorizationId: noGsrAuthId, storyId, nonce: noGsrNonce, candidateSha256: `sha256:${candSha}`,
      packageSha256: pkgSha, keyId, expiresAt: noGsrExp, candidateId: candId, registryVersion: regVer,
      authorizationPayload: noGsrPayload, signature: noGsrSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id, schedule_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [noGsrOpId, `op-${noGsrOpId}`, storyId, candId, noGsrAuthId, schedId],
    );
    const { rows: [noGsrRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [noGsrOpId]);
    assert(noGsrRes.r.success === false && noGsrRes.r.code === '23514', `${pathLabel}: JSON-only overallPassed without GSR ledger quorum rejected (23514)`);

    // Seed full authenticated 7-phase GSR quorum + 2 distinct external experts + signed Phase 6 machine attestation
    await seedAuthenticatedGsrQuorum(client, storyId, candSha, { p6Signer });

    // Test 5c: Edit-then-restore-fingerprint tampering attack on an isolated story is REJECTED
    const tampStoryId = crypto.randomUUID();
    const tampCandId = crypto.randomUUID();
    const tampOpId = crypto.randomUUID();
    const tampAuthId = `auth-tamp-${crypto.randomUUID()}`;
    const tampExp = new Date(Date.now() + 3600_000).toISOString();
    const tampNonce = `nonce-tamp-${crypto.randomUUID()}`;
    const tampCandPayload = JSON.stringify(
      makeCanonicalPayload(
        tampStoryId,
        `tamp-story-${tampStoryId.slice(0, 8)}`,
        'Original Title Before Tampering',
        { claims: [{ claim: 'Verified', archiveId: 'arch-tamp-1', isLegacy: false }] },
      ),
    );
    const tampSha = crypto.createHash('sha256').update(tampCandPayload).digest('hex');
    const tampPayload = buildV2Payload({
      authorizationId: tampAuthId, storyId: tampStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: tampExp, nonce: tampNonce,
      packageSha256: pkgSha, candidateSha256: tampSha, registryVersion: regVer, keyId,
    });
    const tampSig = crypto.sign(null, Buffer.from(tampPayload, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact, claims)
       VALUES ($1, $2, 'Original Title Before Tampering', 'scheduled'::public.story_status, $3, $4::jsonb, false, $5::jsonb)`,
      [tampStoryId, `tamp-story-${tampStoryId.slice(0, 8)}`, `sha256:${tampSha}`, JSON.stringify(makePassingGsrAudit(tampStoryId, tampSha)), JSON.stringify([{ claim: 'Verified', archiveId: 'arch-tamp-1', isLegacy: false }])],
    );
    await seedAuthenticatedGsrQuorum(client, tampStoryId, tampSha, { p6Signer });
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [tampCandId, tampStoryId, tampCandPayload, tampSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: tampAuthId, storyId: tampStoryId, nonce: tampNonce, candidateSha256: `sha256:${tampSha}`,
      packageSha256: pkgSha, keyId, expiresAt: tampExp, candidateId: tampCandId, registryVersion: regVer,
      authorizationPayload: tampPayload, signature: tampSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [tampOpId, `op-${tampOpId}`, tampStoryId, tampCandId, tampAuthId],
    );
    await client.query(`UPDATE public.stories SET title = 'TAMPERED AFTER SIGNING' WHERE id = $1`, [tampStoryId]);
    await client.query(`UPDATE public.stories SET content_fingerprint = $2 WHERE id = $1`, [tampStoryId, `sha256:${tampSha}`]);
    const { rows: [tampRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [tampOpId]);
    assert(tampRes.r.success === false && tampRes.r.code === '23514', `${pathLabel}: edit-then-restore-fingerprint attack rejected (23514)`);
    const { rows: [tampAudit] } = await client.query(`SELECT count(*)::int AS c FROM public.publication_audit_events WHERE operation_id = $1 AND event_type = 'publication_executed'`, [tampOpId]);
    assert(tampAudit.c === 0, `${pathLabel}: zero publication_executed audit rows after tampering rejection`);

    // Test 6: Valid signed V2 authorization succeeds atomically + idempotent replay
    const expIso = new Date(Date.now() + 3600_000).toISOString();
    const signedPayload = buildV2Payload({
      authorizationId: authId, storyId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: expIso, nonce,
      packageSha256: pkgSha, candidateSha256: candSha, registryVersion: regVer, keyId,
    });
    const validSig = crypto.sign(null, Buffer.from(signedPayload, 'utf8'), privateKey).toString('base64');
    await insertVerifiedReleaseAuth(client, {
      authorizationId: authId, storyId, nonce, candidateSha256: `sha256:${candSha}`,
      packageSha256: pkgSha, keyId, expiresAt: expIso, candidateId: candId, registryVersion: regVer,
      authorizationPayload: signedPayload, signature: validSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id, schedule_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [opId, `op-${opId}`, storyId, candId, authId, schedId],
    );

    const { rows: [okRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [opId]);
    assert(okRes.r.success === true, `${pathLabel}: valid Ed25519 authorization executes publication atomically`);

    const { rows: [replayRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [opId]);
    assert(replayRes.r.success === true && replayRes.r.published_at === okRes.r.published_at, `${pathLabel}: replay of published operation is idempotent`);

    const { rows: [storyRow] } = await client.query(`SELECT status, publication_authorization_id FROM public.stories WHERE id = $1`, [storyId]);
    assert(storyRow.status === 'published' && storyRow.publication_authorization_id === authId, `${pathLabel}: story published with bound authorization_id`);

    const { rows: [schedRow] } = await client.query(`SELECT status, publication_authorization_id FROM public.editorial_schedule WHERE id = $1`, [schedId]);
    assert(schedRow.status === 'published' && schedRow.publication_authorization_id === authId, `${pathLabel}: schedule transitioned atomically to published`);

    const { rows: [auditCount] } = await client.query(`SELECT count(*)::int AS c FROM public.publication_audit_events WHERE operation_id = $1 AND event_type = 'publication_executed'`, [opId]);
    assert(auditCount.c === 1, `${pathLabel}: exactly 1 durable publication_executed audit event recorded`);

    // Test 7: consumed_release_authorizations is append-only
    await assertRejects(
      () => client.query(`DELETE FROM public.consumed_release_authorizations WHERE authorization_id = $1`, [authId]),
      /28000|append-only/i,
      `${pathLabel}: consumed_release_authorizations rejects DELETE`,
    );

    // Test 8: Reused authorization/nonce rejected
    const reuseOpId = crypto.randomUUID();
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id, schedule_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [reuseOpId, `op-${reuseOpId}`, storyId, candId, authId, schedId],
    );
    const { rows: [reuseRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [reuseOpId]);
    assert(reuseRes.r.success === false && reuseRes.r.code === '23505', `${pathLabel}: reused consumed authorization rejected (23505)`);

    // Test 9: Expired authorization rejected — inserted valid 300ms in future so Staging 039 insert guard accepts it, then expires before execution
    const expStoryId = crypto.randomUUID();
    const expCandId = crypto.randomUUID();
    const expAuthId = `auth-exp-${crypto.randomUUID()}`;
    const expOpId = crypto.randomUUID();
    const expNonce = `nonce-exp-${crypto.randomUUID()}`;
    const pastIso = new Date(Date.now() + 300).toISOString();
    const expPayload = JSON.stringify(makeCanonicalPayload(expStoryId, `exp-${expStoryId.slice(0, 8)}`, 'Expired'));
    const expSha = crypto.createHash('sha256').update(expPayload).digest('hex');
    const expSigned = buildV2Payload({
      authorizationId: expAuthId, storyId: expStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: pastIso, nonce: expNonce,
      packageSha256: pkgSha, candidateSha256: expSha, registryVersion: regVer, keyId,
    });
    const expSig = crypto.sign(null, Buffer.from(expSigned, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
       VALUES ($1, $2, 'Expired', 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
      [expStoryId, `exp-${expStoryId.slice(0, 8)}`, `sha256:${expSha}`, JSON.stringify(makePassingGsrAudit(expStoryId, expSha))],
    );
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [expCandId, expStoryId, expPayload, expSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: expAuthId, storyId: expStoryId, nonce: expNonce, candidateSha256: `sha256:${expSha}`,
      packageSha256: pkgSha, keyId, expiresAt: pastIso, candidateId: expCandId, registryVersion: regVer,
      authorizationPayload: expSigned, signature: expSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [expOpId, `op-${expOpId}`, expStoryId, expCandId, expAuthId],
    );
    await new Promise((r) => setTimeout(r, 450));
    const { rows: [expRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [expOpId]);
    assert(expRes.r.success === false && expRes.r.code === '23514', `${pathLabel}: expired authorization rejected (23514)`);

    // Test 10 (P0.2): Edit hero_image_alt -> restore content_fingerprint -> rejected (23514)
    const altStoryId = crypto.randomUUID();
    const altCandId = crypto.randomUUID();
    const altOpId = crypto.randomUUID();
    const altAuthId = `auth-alt-${crypto.randomUUID()}`;
    const altNonce = `nonce-alt-${crypto.randomUUID()}`;
    const altExp = new Date(Date.now() + 3600_000).toISOString();
    const altPayloadJson = JSON.stringify(
      makeCanonicalPayload(altStoryId, `alt-${altStoryId.slice(0, 8)}`, 'Hero Alt Test', {
        heroImageAlt: 'Original alt text',
        heroImageIsDecorative: false,
      }),
    );
    const altSha = crypto.createHash('sha256').update(altPayloadJson).digest('hex');
    const altSigned = buildV2Payload({
      authorizationId: altAuthId, storyId: altStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: altExp, nonce: altNonce,
      packageSha256: pkgSha, candidateSha256: altSha, registryVersion: regVer, keyId,
    });
    const altSig = crypto.sign(null, Buffer.from(altSigned, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, hero_image_alt, hero_image_is_decorative, status, content_fingerprint, gold_standard_audit, is_test_artifact)
       VALUES ($1, $2, 'Hero Alt Test', 'Original alt text', false, 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
      [altStoryId, `alt-${altStoryId.slice(0, 8)}`, `sha256:${altSha}`, JSON.stringify(makePassingGsrAudit(altStoryId, altSha))],
    );
    await seedAuthenticatedGsrQuorum(client, altStoryId, altSha, { p6Signer });
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [altCandId, altStoryId, altPayloadJson, altSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: altAuthId, storyId: altStoryId, nonce: altNonce, candidateSha256: `sha256:${altSha}`,
      packageSha256: pkgSha, keyId, expiresAt: altExp, candidateId: altCandId, registryVersion: regVer,
      authorizationPayload: altSigned, signature: altSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [altOpId, `op-${altOpId}`, altStoryId, altCandId, altAuthId],
    );
    // Tamper hero_image_alt AND restore original content_fingerprint
    await client.query(`UPDATE public.stories SET hero_image_alt = 'Tampered alt text' WHERE id = $1`, [altStoryId]);
    await client.query(`UPDATE public.stories SET content_fingerprint = $2 WHERE id = $1`, [altStoryId, `sha256:${altSha}`]);
    const { rows: [altRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [altOpId]);
    assert(altRes.r.success === false && altRes.r.code === '23514', `${pathLabel}: hero_image_alt tampering with restored fingerprint rejected (23514)`);

    // Test 11 (P0.2): Edit title then restore EXACT original title + fingerprint -> old reviewed_version reviews STILL rejected
    const revStoryId = crypto.randomUUID();
    const revCandId = crypto.randomUUID();
    const revOpId = crypto.randomUUID();
    const revAuthId = `auth-rev-${crypto.randomUUID()}`;
    const revNonce = `nonce-rev-${crypto.randomUUID()}`;
    const revExp = new Date(Date.now() + 3600_000).toISOString();
    const revPayloadJson = JSON.stringify(makeCanonicalPayload(revStoryId, `rev-${revStoryId.slice(0, 8)}`, 'Stable Original Title'));
    const revSha = crypto.createHash('sha256').update(revPayloadJson).digest('hex');
    const revSigned = buildV2Payload({
      authorizationId: revAuthId, storyId: revStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: revExp, nonce: revNonce,
      packageSha256: pkgSha, candidateSha256: revSha, registryVersion: regVer, keyId,
    });
    const revSig = crypto.sign(null, Buffer.from(revSigned, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
       VALUES ($1, $2, 'Stable Original Title', 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
      [revStoryId, `rev-${revStoryId.slice(0, 8)}`, `sha256:${revSha}`, JSON.stringify(makePassingGsrAudit(revStoryId, revSha))],
    );
    await seedAuthenticatedGsrQuorum(client, revStoryId, revSha, { p6Signer }); // rev 1
    await client.query(`UPDATE public.stories SET title = 'Temporary Edit' WHERE id = $1`, [revStoryId]); // rev 2
    await client.query(`UPDATE public.stories SET title = 'Stable Original Title', content_fingerprint = $2 WHERE id = $1`, [revStoryId, `sha256:${revSha}`]); // rev 3
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [revCandId, revStoryId, revPayloadJson, revSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: revAuthId, storyId: revStoryId, nonce: revNonce, candidateSha256: `sha256:${revSha}`,
      packageSha256: pkgSha, keyId, expiresAt: revExp, candidateId: revCandId, registryVersion: regVer,
      authorizationPayload: revSigned, signature: revSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [revOpId, `op-${revOpId}`, revStoryId, revCandId, revAuthId],
    );
    const { rows: [revRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [revOpId]);
    assert(revRes.r.success === false && revRes.r.code === '23514', `${pathLabel}: stale rev-1 GSR reviews rejected after edit+restore to rev-3 (23514)`);

    // Test 12 (P0.4): TypeScript vs PostgreSQL deterministic SHA-256 digest parity across Unicode, nested JSON, nulls & numbers
    const unicodePayloadObj: CanonicalPublicationCandidatePayload = {
      id: crypto.randomUUID(),
      slug: 'unicode-parity-check',
      title: 'नई दिल्ली — ₹1,250 Cr α/β Telemetry',
      headline: 'Nulls & numbers: 0, 42.5, -1',
      summary: null,
      heroImage: 'https://thebreakdown.in/hero.webp',
      heroImageAlt: null,
      heroImageIsDecorative: false,
      author: 'Desk Reporter',
      category: 'Policy',
      tags: ['α', 'बजट'],
      blocks: [{ nested: { b: 42.5, a: 0, c: null, u: 'भारत ✅' } }],
      sources: [{ id: 's1', url: 'https://example.gov.in/?a=1&b=2' }],
      claims: [{ claim: 'Check', archiveId: 'arch-u1', isLegacy: false, value: 123.45 }],
      timeline: [],
      faq: [],
      charts: [{ config: { z: true, a: -1 } }],
    };
    const tsCanonicalJson = canonicalizePublicationCandidatePayload(unicodePayloadObj);
    const tsDigest = computeCanonicalCandidateSha256(tsCanonicalJson);
    const { rows: [pgDigestRow] } = await client.query(
      `SELECT encode(pg_catalog.sha256(convert_to($1, 'UTF8')), 'hex') AS pg_sha`,
      [tsCanonicalJson],
    );
    assert(pgDigestRow.pg_sha === tsDigest, `${pathLabel}: TypeScript and PostgreSQL produce identical UTF-8 SHA-256 digests across Unicode, nested JSON, nulls & numbers`);

    // Test 13 (P0.4): Parameterized omission test for EVERY ONE of the 17 canonical candidate keys
    for (const omittedKey of CANONICAL_CANDIDATE_KEYS) {
      const pStoryId = crypto.randomUUID();
      const pCandId = crypto.randomUUID();
      const pOpId = crypto.randomUUID();
      const pAuthId = `auth-om-${omittedKey}-${crypto.randomUUID().slice(0, 8)}`;
      const pNonce = `nonce-om-${omittedKey}-${crypto.randomUUID().slice(0, 8)}`;
      const pExp = new Date(Date.now() + 3600_000).toISOString();
      const fullObj = makeCanonicalPayload(pStoryId, `om-${omittedKey.toLowerCase()}-${pStoryId.slice(0, 8)}`, 'Populated Title', {
        headline: 'Populated Headline',
        summary: 'Populated Summary',
        heroImage: 'https://example.test/hero.png',
        heroImageAlt: 'Populated Alt',
        author: 'Populated Author',
        category: 'Policy',
        tags: ['tag1'],
        blocks: [{ type: 'paragraph', text: 'body' }],
        sources: [{ id: 's1' }],
        claims: [{ claim: 'c1', archiveId: 'arch-1', isLegacy: false }],
        timeline: [{ date: '2026-01-01' }],
        faq: [{ q: 'q', a: 'a' }],
        charts: [{ id: 'ch1' }],
      });
      delete fullObj[omittedKey];
      const omPayloadStr = JSON.stringify(fullObj);
      const omPayloadSha = crypto.createHash('sha256').update(omPayloadStr).digest('hex');
      const omSigned = buildV2Payload({
        authorizationId: pAuthId, storyId: pStoryId, signerIdentity: 'eic@example.test',
        signerRole: 'Editor-in-Chief', expiresAtIso: pExp, nonce: pNonce,
        packageSha256: pkgSha, candidateSha256: omPayloadSha, registryVersion: regVer, keyId,
      });
      const omSig = crypto.sign(null, Buffer.from(omSigned, 'utf8'), privateKey).toString('base64');
      await client.query(
        `INSERT INTO public.stories (id, slug, title, headline, summary, hero_image, hero_image_alt, hero_image_is_decorative, author, category, status, content_fingerprint, gold_standard_audit, is_test_artifact)
         VALUES ($1, $2, 'Populated Title', 'Populated Headline', 'Populated Summary', 'https://example.test/hero.png', 'Populated Alt', false, 'Populated Author', 'Policy', 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
        [pStoryId, `om-${omittedKey.toLowerCase()}-${pStoryId.slice(0, 8)}`, `sha256:${omPayloadSha}`, JSON.stringify(makePassingGsrAudit(pStoryId, omPayloadSha))],
      );
      let omRejectedAtInsert = false;
      try {
        await client.query(
          `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
           VALUES ($1, $2, $3, $4, $5)`,
          [pCandId, pStoryId, omPayloadStr, omPayloadSha, regVer],
        );
      } catch (err: any) {
        const msg = String(err?.message ?? '');
        const where = String(err?.where ?? '');
        const expectedTriggerKey = omittedKey === 'id' ? /payload story id \(missing\)/i : new RegExp(omittedKey, 'i');
        if (
          err?.code === '23514'
          && /trg_publication_candidates_guard/i.test(where)
          && expectedTriggerKey.test(msg)
        ) {
          omRejectedAtInsert = true;
        } else {
          throw err;
        }
      }
      if (omRejectedAtInsert) {
        assert(true, `${pathLabel}: omitting canonical key "${omittedKey}" fails closed at trg_publication_candidates_guard (23514)`);
      } else {
        await insertVerifiedReleaseAuth(client, {
          authorizationId: pAuthId, storyId: pStoryId, nonce: pNonce, candidateSha256: `sha256:${omPayloadSha}`,
          packageSha256: pkgSha, keyId, expiresAt: pExp, candidateId: pCandId, registryVersion: regVer,
          authorizationPayload: omSigned, signature: omSig,
        });
        await client.query(
          `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [pOpId, `op-${pOpId}`, pStoryId, pCandId, pAuthId],
        );
        const { rows: [omRow] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [pOpId]);
        assert(omRow.r.success === false && omRow.r.code === '23514' && /missing required field/i.test(String(omRow.r.detail ?? '')), `${pathLabel}: omitting canonical key "${omittedKey}" fails closed (23514)`);
      }
      const { rows: [omAud] } = await client.query(`SELECT count(*)::int AS c FROM public.publication_audit_events WHERE story_id = $1 AND event_type = 'publication_executed'`, [pStoryId]);
      assert(omAud.c === 0, `${pathLabel}: zero audit-success rows for omitted key "${omittedKey}"`);
    }

    // Test 14 (P0.3): Unknown extra field in canonical_payload fails closed (23514)
    const exStoryId = crypto.randomUUID();
    const exCandId = crypto.randomUUID();
    const exOpId = crypto.randomUUID();
    const exAuthId = `auth-ex-${crypto.randomUUID()}`;
    const exNonce = `nonce-ex-${crypto.randomUUID()}`;
    const exExp = new Date(Date.now() + 3600_000).toISOString();
    const exJson = JSON.stringify(makeCanonicalPayload(exStoryId, `ex-${exStoryId.slice(0, 8)}`, 'Extra Field', { unexpectedField: true }));
    const exSha = crypto.createHash('sha256').update(exJson).digest('hex');
    const exSigned = buildV2Payload({
      authorizationId: exAuthId, storyId: exStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: exExp, nonce: exNonce,
      packageSha256: pkgSha, candidateSha256: exSha, registryVersion: regVer, keyId,
    });
    const exSig = crypto.sign(null, Buffer.from(exSigned, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
       VALUES ($1, $2, 'Extra Field', 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
      [exStoryId, `ex-${exStoryId.slice(0, 8)}`, `sha256:${exSha}`, JSON.stringify(makePassingGsrAudit(exStoryId, exSha))],
    );
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [exCandId, exStoryId, exJson, exSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: exAuthId, storyId: exStoryId, nonce: exNonce, candidateSha256: `sha256:${exSha}`,
      packageSha256: pkgSha, keyId, expiresAt: exExp, candidateId: exCandId, registryVersion: regVer,
      authorizationPayload: exSigned, signature: exSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [exOpId, `op-${exOpId}`, exStoryId, exCandId, exAuthId],
    );
    const { rows: [exRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [exOpId]);
    assert(exRes.r.success === false && exRes.r.code === '23514' && /unsupported field/i.test(String(exRes.r.detail ?? '')), `${pathLabel}: unknown extra field in candidate payload rejected (23514)`);

    // Test 15 (P0.4 / P0.4.1 / Role-Graph): Complete role-graph isolation + Adversarial Phase 6 Attestation
    const allTrustBoundaryNologinRoles = [
      'publisher_worker',
      'publication_security_owner',
      'publication_broker',
      'eic_key_registry_admin',
      'phase6_evidence_writer',
      'phase6_key_registry_admin',
    ] as const;
    const { rows: tbRoleAttrs } = await client.query(`
      SELECT rolname, rolcanlogin, rolinherit
      FROM pg_roles
      WHERE rolname = ANY($1::text[])
      ORDER BY rolname
    `, [allTrustBoundaryNologinRoles]);
    assert(
      tbRoleAttrs.length === allTrustBoundaryNologinRoles.length
        && tbRoleAttrs.every((r: { rolcanlogin: boolean; rolinherit: boolean }) => r.rolcanlogin === false && r.rolinherit === false),
      `${pathLabel}: all 6 trust-boundary privilege roles are NOLOGIN NOINHERIT`,
    );

    const untrustedRoles = ['anon', 'authenticated', 'authenticator', 'service_role', 'publication_broker'] as const;
    const protectedTrustRoles = [
      'publisher_worker',
      'publication_security_owner',
      'eic_key_registry_admin',
      'phase6_evidence_writer',
      'phase6_key_registry_admin',
    ] as const;
    const probeRole = 'p6_role_probe_login';
    await client.query(`CREATE ROLE ${probeRole} LOGIN PASSWORD '${workerPass}' NOINHERIT`);
    for (const untrusted of untrustedRoles) {
      await client.query(`GRANT ${untrusted} TO ${probeRole}`);
    }
    const probeClient = new PgClient({ host: '127.0.0.1', port, user: probeRole, password: workerPass, database: 'postgres' });
    await probeClient.connect();
    try {
      for (const untrusted of untrustedRoles) {
        for (const protectedRole of protectedTrustRoles) {
          const { rows: [m] } = await client.query(
            `SELECT pg_has_role($1, $2, 'member') AS has_member`,
            [untrusted, protectedRole],
          );
          assert(
            m.has_member === false,
            `${pathLabel}: ${untrusted} does NOT hold membership in ${protectedRole}`,
          );
          await probeClient.query('BEGIN');
          await probeClient.query(`SET LOCAL ROLE ${untrusted}`);
          await assertRejects(
            () => probeClient.query(`SET LOCAL ROLE ${protectedRole}`),
            /42501|permission denied/i,
            `${pathLabel}: ${untrusted} cannot SET LOCAL ROLE ${protectedRole}`,
          );
          await probeClient.query('ROLLBACK');
        }
      }
    } finally {
      await probeClient.end().catch(() => {});
    }

    // Cross-isolation & IR-001 non-superuser login checks: workerClient & runnerClient cannot assume pg_read_all_data, service_role, or other protected roles
    for (const forbiddenRole of ['pg_read_all_data', 'service_role', 'publication_security_owner', 'eic_key_registry_admin', 'phase6_evidence_writer', 'phase6_key_registry_admin'] as const) {
      await workerClient.query('BEGIN');
      await assertRejects(
        () => workerClient.query(`SET LOCAL ROLE ${forbiddenRole}`),
        /42501|permission denied/i,
        `${pathLabel}: publisher_worker_login cannot SET LOCAL ROLE ${forbiddenRole}`,
      );
      await workerClient.query('ROLLBACK');
    }
    for (const forbiddenRole of ['pg_read_all_data', 'service_role', 'publisher_worker', 'publication_security_owner', 'eic_key_registry_admin', 'phase6_key_registry_admin'] as const) {
      await runnerClient.query('BEGIN');
      await assertRejects(
        () => runnerClient.query(`SET LOCAL ROLE ${forbiddenRole}`),
        /42501|permission denied/i,
        `${pathLabel}: phase6_runner cannot SET LOCAL ROLE ${forbiddenRole}`,
      );
      await runnerClient.query('ROLLBACK');
    }

    // Audit pg_auth_members bidirectionally (including grantor):
    // 1. Incoming edges into the 5 protected roles
    const { rows: authMemberEdges } = await client.query(`
      SELECT
        r.rolname AS target_role,
        m.rolname AS member_role,
        g.rolname AS grantor_role,
        m.rolcanlogin,
        m.rolinherit,
        m.rolsuper,
        m.rolcreaterole,
        m.rolcreatedb,
        m.rolreplication,
        m.rolbypassrls,
        am.admin_option,
        am.inherit_option,
        am.set_option
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY($1::text[])
        AND NOT m.rolsuper
        AND m.rolname NOT IN ('postgres', 'supabase_admin')
      ORDER BY r.rolname, m.rolname, g.rolname
    `, [protectedTrustRoles]);
    const expectedAllowedEdges = [
      { target_role: 'eic_key_registry_admin', member_role: 'eic_key_registry_admin_login', grantor_role: 'postgres' },
      { target_role: 'phase6_evidence_writer', member_role: 'phase6_runner', grantor_role: 'postgres' },
      { target_role: 'phase6_key_registry_admin', member_role: 'phase6_key_registry_admin_login', grantor_role: 'postgres' },
      { target_role: 'publisher_worker', member_role: 'publisher_worker_login', grantor_role: 'postgres' },
    ];
    assert(
      authMemberEdges.length === expectedAllowedEdges.length
        && authMemberEdges.every((e: any, idx: number) =>
          e.target_role === expectedAllowedEdges[idx].target_role
          && e.member_role === expectedAllowedEdges[idx].member_role
          && e.grantor_role === expectedAllowedEdges[idx].grantor_role
          && e.rolcanlogin === true
          && e.rolinherit === false
          && e.rolsuper === false
          && e.rolcreaterole === false
          && e.rolcreatedb === false
          && e.rolreplication === false
          && e.rolbypassrls === false
          && e.admin_option === false
          && e.inherit_option === false
          && e.set_option === true
        ),
      `${pathLabel}: pg_auth_members incoming audit matches exact 4 least-privilege edges with expected grantor (found: ${JSON.stringify(authMemberEdges)})`,
    );

    // 2. Outgoing edges from protected roles (must be 0) and dedicated logins (must be exact 4, including grantor)
    const { rows: outgoingEdges } = await client.query(`
      SELECT r.rolname AS target_role, m.rolname AS member_role, g.rolname AS grantor_role
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE m.rolname = ANY($1::text[])
      ORDER BY r.rolname, m.rolname, g.rolname
    `, [[...protectedTrustRoles, 'publisher_worker_login', 'phase6_runner', 'eic_key_registry_admin_login', 'phase6_key_registry_admin_login']]);
    assert(
      outgoingEdges.length === expectedAllowedEdges.length
        && outgoingEdges.every((e: any, idx: number) =>
          e.target_role === expectedAllowedEdges[idx].target_role
          && e.member_role === expectedAllowedEdges[idx].member_role
          && e.grantor_role === expectedAllowedEdges[idx].grantor_role
        ),
      `${pathLabel}: pg_auth_members outgoing audit matches exact 4 documented memberships + grantor with 0 extra roles (found: ${JSON.stringify(outgoingEdges)})`,
    );

    // IR-005 Point 5: Even when postgres session executes SET LOCAL ROLE publication_security_owner,
    // fn_execute_publication MUST still reject because session_user = 'postgres'
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE publication_security_owner');
    const { rows: [who] } = await client.query(`SELECT session_user AS su, current_user AS cu`);
    assert(who.su === 'postgres' && who.cu === 'publication_security_owner', `${pathLabel}: session switched current_user to publication_security_owner while session_user remains postgres`);
    await assertRejects(
      () => client.query(`SELECT public.fn_execute_publication($1)`, [opId]),
      /28000|session role postgres may not execute publication/i,
      `${pathLabel}: IR-005 postgres session CANNOT execute fn_execute_publication even after SET LOCAL ROLE publication_security_owner`,
    );
    await client.query('ROLLBACK');

    // IR-003: fail-closed abort tests for CREATEDB, REPLICATION, BYPASSRLS
    for (const [attrSql, attrPattern] of [
      ['CREATEDB', /rolcreatedb=(?:t|true)/i],
      ['REPLICATION', /rolreplication=(?:t|true)/i],
      ['BYPASSRLS', /rolbypassrls=(?:t|true)/i],
    ] as const) {
      await client.query('BEGIN');
      await client.query(`ALTER ROLE publisher_worker_login ${attrSql}`);
      await assertRejects(
        () => applySqlFile(client, canonFile),
        attrPattern,
        `${pathLabel}: IR-003 dedicated login with ${attrSql} fails closed`,
      );
      await client.query('ROLLBACK');
    }

    // Fail-closed abort proof: indirect path via allowlisted login
    await client.query('BEGIN');
    await client.query('GRANT publisher_worker_login TO anon');
    await assertRejects(
      () => applySqlFile(client, canonFile),
      /Trust-boundary role-graph violation/i,
      `${pathLabel}: migration fails closed with explicit exception when indirect path via allowlisted login exists`,
    );
    await client.query('ROLLBACK');

    // Adversarial membership-option tests (P0.4.4): ADMIN OPTION, INHERIT OPTION, missing SET OPTION, CREATEROLE
    await client.query('BEGIN');
    await client.query('GRANT publisher_worker TO publisher_worker_login WITH ADMIN TRUE');
    await assertRejects(
      () => applySqlFile(client, canonFile),
      /Trust-boundary role-graph violation.*admin_option=(?:t|true)/i,
      `${pathLabel}: allowlisted edge with ADMIN OPTION fails closed`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('GRANT phase6_evidence_writer TO phase6_runner WITH INHERIT TRUE');
    await assertRejects(
      () => applySqlFile(client, canonFile),
      /Trust-boundary role-graph violation.*inherit_option=(?:t|true)/i,
      `${pathLabel}: allowlisted edge with INHERIT OPTION fails closed`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('GRANT eic_key_registry_admin TO eic_key_registry_admin_login WITH SET FALSE');
    await assertRejects(
      () => applySqlFile(client, canonFile),
      /Trust-boundary role-graph violation.*set_option=(?:f|false)/i,
      `${pathLabel}: allowlisted edge without SET OPTION fails closed`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('ALTER ROLE phase6_key_registry_admin_login CREATEROLE');
    await assertRejects(
      () => applySqlFile(client, canonFile),
      /Trust-boundary role-graph violation.*rolcreaterole=(?:t|true)/i,
      `${pathLabel}: allowlisted login with CREATEROLE fails closed`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');
    await assertRejects(
      () => client.query(`INSERT INTO newsroom.gsr_phase6_machine_evidence (job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version, executed_at, output_digest, passed, metrics, execution_source, run_stage_at_execution, story_content_revision) VALUES (gen_random_uuid(), 1, gen_random_uuid(), 1, 'fp', 'v1', now(), repeat('a', 64), true, '{}'::jsonb, 'server_machine_execution', 'awaiting_human_approval', 1)`),
      /42501|permission denied/i,
      `${pathLabel}: service_role denied INSERT on gsr_phase6_machine_evidence`,
    );
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');
    await assertRejects(
      () => client.query(`INSERT INTO newsroom.gsr_phase6_signing_keys (key_id, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version) VALUES ('sr-forged-p6-key', '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----', repeat('b', 64), 'sr@example.test', 'phase6_machine_runner', 'active', now(), now() + interval '1 day', 'v1')`),
      /42501|permission denied/i,
      `${pathLabel}: service_role denied INSERT on gsr_phase6_signing_keys`,
    );
    await client.query('ROLLBACK');

    // IR-002 Adversarial Canonical Ed25519 Key Tests:
    // 1. Different actual keys have different canonical_key_fingerprint values
    const { rows: [fpCompare] } = await client.query(
      `SELECT
         (SELECT canonical_key_fingerprint FROM public.eic_signing_keys WHERE key_id = $1) AS eic_cfp,
         (SELECT canonical_key_fingerprint FROM newsroom.gsr_phase6_signing_keys WHERE key_id = $2) AS p6_cfp`,
      [keyId, p6KeyId],
    );
    assert(
      typeof fpCompare.eic_cfp === 'string' && fpCompare.eic_cfp.length === 64
        && typeof fpCompare.p6_cfp === 'string' && fpCompare.p6_cfp.length === 64
        && fpCompare.eic_cfp !== fpCompare.p6_cfp,
      `${pathLabel}: IR-002 distinct Ed25519 keys have distinct 64-hex canonical_key_fingerprint values`,
    );

    // 2. Malformed SPKI, invalid curve point, and mismatched fingerprint rejected (23514)
    const badPemCases: Array<[string, string, string]> = [
      ['malformed_spki_no_markers', 'MCowBQYDK2VwAyEA' + 'A'.repeat(43) + '=', 'f'.repeat(64)],
      ['wrong_oid_spki', '-----BEGIN PUBLIC KEY-----\n' + Buffer.concat([Buffer.from('302a300506032b6571032100', 'hex'), Buffer.alloc(32, 7)]).toString('base64') + '\n-----END PUBLIC KEY-----', 'f'.repeat(64)],
      ['invalid_ed25519_point', '-----BEGIN PUBLIC KEY-----\n' + Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from('02' + '00'.repeat(31), 'hex')]).toString('base64') + '\n-----END PUBLIC KEY-----', 'f'.repeat(64)],
      ['mismatched_fingerprint', p6PubPem, '0'.repeat(64)],
    ];
    for (const [caseName, badPem, badFp] of badPemCases) {
      await client.query('BEGIN');
      await assertRejects(
        () => client.query(
          `INSERT INTO newsroom.gsr_phase6_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version)
           VALUES ($1, 'ed25519', $2, $3, 'phase6-runner@internal', 'phase6_machine_runner', 'active', now() - interval '1 hour', now() + interval '1 day', 'v1')`,
          [`bad-${caseName}-${crypto.randomUUID().slice(0, 6)}`, badPem, badFp],
        ),
        /23514|malformed|non-Ed25519|does not match/i,
        `${pathLabel}: IR-002 rejects ${caseName}`,
      );
      await client.query('ROLLBACK');
    }

    // 3. Reusing EIC key in Phase 6 with CRLF vs LF or custom PEM line-wrapping is rejected by fn_execute_publication (23514)
    const eicB64Body = publicKeyPem.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, '');
    const eicCrlfPem = publicKeyPem.replace(/\r?\n/g, '\r\n');
    const eicWrapped32Pem = `-----BEGIN PUBLIC KEY-----\n${(eicB64Body.match(/.{1,32}/g) ?? []).join('\n')}\n-----END PUBLIC KEY-----\n`;
    for (const [fmtLabel, altPem] of [['crlf_pem', eicCrlfPem], ['wrapped32_pem', eicWrapped32Pem]] as const) {
      const altKeyId = `p6-alt-${fmtLabel}-${crypto.randomUUID().slice(0, 6)}`;
      const altFp = crypto.createHash('sha256').update(altPem).digest('hex');
      await client.query(
        `INSERT INTO newsroom.gsr_phase6_signing_keys (key_id, algorithm, public_key_pem, public_key_fingerprint, owner_identity, signer_role, status, valid_from, expires_at, registry_version)
         VALUES ($1, 'ed25519', $2, $3, 'phase6-runner@internal', 'phase6_machine_runner', 'active', now() - interval '1 hour', now() + interval '30 days', 'v2026-12')`,
        [altKeyId, altPem, altFp],
      );
      const rStoryId = crypto.randomUUID();
      const rCandId = crypto.randomUUID();
      const rOpId = crypto.randomUUID();
      const rAuthId = `auth-ir002-${fmtLabel}-${crypto.randomUUID().slice(0, 6)}`;
      const rNonce = `nonce-ir002-${fmtLabel}-${crypto.randomUUID().slice(0, 6)}`;
      const rExp = new Date(Date.now() + 3600_000).toISOString();
      const rPayloadStr = JSON.stringify(makeCanonicalPayload(rStoryId, `ir002-${fmtLabel}-${rStoryId.slice(0, 6)}`, `IR002 ${fmtLabel}`));
      const rSha = crypto.createHash('sha256').update(rPayloadStr).digest('hex');
      const rSigned = buildV2Payload({
        authorizationId: rAuthId, storyId: rStoryId, signerIdentity: 'eic@example.test',
        signerRole: 'Editor-in-Chief', expiresAtIso: rExp, nonce: rNonce,
        packageSha256: pkgSha, candidateSha256: rSha, registryVersion: regVer, keyId,
      });
      const rSig = crypto.sign(null, Buffer.from(rSigned, 'utf8'), privateKey).toString('base64');
      await client.query(
        `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
         VALUES ($1, $2, $3, 'scheduled'::public.story_status, $4, $5::jsonb, false)`,
        [rStoryId, `ir002-${fmtLabel}-${rStoryId.slice(0, 6)}`, `IR002 ${fmtLabel}`, `sha256:${rSha}`, JSON.stringify(makePassingGsrAudit(rStoryId, rSha))],
      );
      await seedAuthenticatedGsrQuorum(client, rStoryId, rSha, { p6Signer: { runnerClient, keyId: altKeyId, privateKey } });
      await client.query(
        `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
         VALUES ($1, $2, $3, $4, $5)`,
        [rCandId, rStoryId, rPayloadStr, rSha, regVer],
      );
      await insertVerifiedReleaseAuth(client, {
        authorizationId: rAuthId, storyId: rStoryId, nonce: rNonce, candidateSha256: `sha256:${rSha}`,
        packageSha256: pkgSha, keyId, expiresAt: rExp, candidateId: rCandId, registryVersion: regVer,
        authorizationPayload: rSigned, signature: rSig,
      });
      await client.query(
        `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [rOpId, `op-${rOpId}`, rStoryId, rCandId, rAuthId],
      );
      const { rows: [altRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [rOpId]);
      assert(
        altRes.r.success === false && altRes.r.code === '23514' && /distinct from EIC/i.test(String(altRes.r.detail ?? '')),
        `${pathLabel}: IR-002 rejects EIC key reuse in Phase 6 via ${fmtLabel} (23514)`,
      );
    }

    for (const attCase of ['forged_sig', 'altered_metrics', 'expired_attestation', 'revoked_key', 'eic_key_reuse'] as const) {
      const aStoryId = crypto.randomUUID();
      const aCandId = crypto.randomUUID();
      const aOpId = crypto.randomUUID();
      const aAuthId = `auth-p6-${attCase}-${crypto.randomUUID().slice(0, 6)}`;
      const aNonce = `nonce-p6-${attCase}-${crypto.randomUUID().slice(0, 6)}`;
      const aExp = new Date(Date.now() + 3600_000).toISOString();
      const aPayloadStr = JSON.stringify(makeCanonicalPayload(aStoryId, `p6-${attCase}-${aStoryId.slice(0, 6)}`, `P6 ${attCase}`));
      const aSha = crypto.createHash('sha256').update(aPayloadStr).digest('hex');
      const aSigned = buildV2Payload({
        authorizationId: aAuthId, storyId: aStoryId, signerIdentity: 'eic@example.test',
        signerRole: 'Editor-in-Chief', expiresAtIso: aExp, nonce: aNonce,
        packageSha256: pkgSha, candidateSha256: aSha, registryVersion: regVer, keyId,
      });
      const aSig = crypto.sign(null, Buffer.from(aSigned, 'utf8'), privateKey).toString('base64');
      await client.query(
        `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
         VALUES ($1, $2, $3, 'scheduled'::public.story_status, $4, $5::jsonb, false)`,
        [aStoryId, `p6-${attCase}-${aStoryId.slice(0, 6)}`, `P6 ${attCase}`, `sha256:${aSha}`, JSON.stringify(makePassingGsrAudit(aStoryId, aSha))],
      );
      await seedAuthenticatedGsrQuorum(client, aStoryId, aSha, { includePhase6Evidence: false });

      const aRunId = crypto.randomUUID();
      const aExecIso = new Date().toISOString();
      const aAttExpIso = attCase === 'expired_attestation'
        ? new Date(Date.now() - 60_000).toISOString()
        : new Date(Date.now() + 3600_000).toISOString();
      const aAttNonce = `p6-bad-nonce-${crypto.randomUUID()}`;
      const aKeyToUse =
        attCase === 'revoked_key' ? p6RevKeyId : attCase === 'eic_key_reuse' ? p6EicSharedKeyId : p6KeyId;
      const aDigest = crypto.createHash('sha256').update(`p6-${aStoryId}`).digest('hex');
      const aMetricsSigned = { blocksCount: 1, claimsCount: 1 };
      const aMetricsStored = attCase === 'altered_metrics' ? { blocksCount: 99, claimsCount: 1 } : aMetricsSigned;
      const aThresh = { minClaims: 1 };
      const aAttPayload = buildPhase6AttestationPayload({
        storyId: aStoryId, jobRunId: aRunId, storyContentRevision: 1, contentFingerprint: `sha256:${aSha}`,
        rulesetVersion: 'v1', executedAtIso: aExecIso, metrics: aMetricsSigned, thresholds: aThresh,
        passed: true, outputDigest: aDigest, keyId: aKeyToUse, nonce: aAttNonce, expiresAtIso: aAttExpIso,
      });
      const aAttSig = crypto.sign(
        null,
        Buffer.from(aAttPayload, 'utf8'),
        attCase === 'forged_sig' ? otherPriv : attCase === 'eic_key_reuse' ? privateKey : p6Priv,
      ).toString('base64');
      await client.query(
        `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, created_at)
         VALUES ($1, $2, 'p6-adv', 'explainer', 'policy', 'test-editor', 'awaiting_human_approval', 1, $3, now() - interval '5 minutes')`,
        [aRunId, `idem-${aRunId}`, aStoryId],
      );
      await runnerClient.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence (
           job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version,
           executed_at, output_digest, passed, metrics, thresholds, execution_source, run_stage_at_execution,
           story_content_revision, attestation_key_id, attestation_nonce, attestation_expires_at, attestation_payload, attestation_signature
         ) VALUES ($1, 1, $2, 1, $3, 'v1', $4, $5, true, $6::jsonb, $7::jsonb, 'server_machine_execution', 'awaiting_human_approval', 1, $8, $9, $10, $11, $12)`,
        [aRunId, aStoryId, `sha256:${aSha}`, aExecIso, aDigest, JSON.stringify(aMetricsStored), JSON.stringify(aThresh), aKeyToUse, aAttNonce, aAttExpIso, aAttPayload, aAttSig],
      );
      await client.query(
        `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
         VALUES ($1, $2, $3, $4, $5)`,
        [aCandId, aStoryId, aPayloadStr, aSha, regVer],
      );
      await insertVerifiedReleaseAuth(client, {
        authorizationId: aAuthId, storyId: aStoryId, nonce: aNonce, candidateSha256: `sha256:${aSha}`,
        packageSha256: pkgSha, keyId, expiresAt: aExp, candidateId: aCandId, registryVersion: regVer,
        authorizationPayload: aSigned, signature: aSig,
      });
      await client.query(
        `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [aOpId, `op-${aOpId}`, aStoryId, aCandId, aAuthId],
      );
      const { rows: [aRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [aOpId]);
      assert(aRes.r.success === false && aRes.r.code === '23514', `${pathLabel}: Phase 6 attestation case "${attCase}" rejected (23514)`);
    }

    // Test 16 (P0.4): Replayed Phase 6 attestation_nonce rejected by UNIQUE constraint (with real run + story so BEFORE INSERT trigger passes)
    const repStoryId = crypto.randomUUID();
    const repRunId = crypto.randomUUID();
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, is_test_artifact)
       VALUES ($1, $2, 'Replay Check', 'scheduled'::public.story_status, false)`,
      [repStoryId, `rep-${repStoryId.slice(0, 8)}`],
    );
    await client.query(
      `INSERT INTO newsroom.story_production_runs (id, idempotency_key, topic, story_type, category, requested_by, stage, version, story_id, created_at)
       VALUES ($1, $2, 'p6-replay', 'explainer', 'policy', 'test-editor', 'awaiting_human_approval', 1, $3, now() - interval '5 minutes')`,
      [repRunId, `idem-${repRunId}`, repStoryId],
    );
    const { rows: [usedNonceRow] } = await client.query(`SELECT attestation_nonce FROM newsroom.gsr_phase6_consumed_attestations LIMIT 1`);
    await assertRejects(
      () => runnerClient!.query(
        `INSERT INTO newsroom.gsr_phase6_machine_evidence (
           job_run_id, production_run_version, story_id, story_version, content_fingerprint, ruleset_version,
           executed_at, output_digest, passed, metrics, thresholds, execution_source, run_stage_at_execution,
           story_content_revision, attestation_key_id, attestation_nonce, attestation_expires_at, attestation_payload, attestation_signature
         ) VALUES ($1, 1, $2, 1, 'fp', 'v1', now(), repeat('a', 64), true, '{}'::jsonb, '{}'::jsonb, 'server_machine_execution', 'awaiting_human_approval', 1, $3, $4, now() + interval '1 hour', 'p', 's')`,
        [repRunId, repStoryId, p6KeyId, usedNonceRow.attestation_nonce],
      ),
      /23505|unique/i,
      `${pathLabel}: replayed Phase 6 attestation nonce rejected (23505)`,
    );

    // Test 17 (P0.2/P0.4 LAST — mutates cluster by dropping function): Missing required GSR infrastructure fails closed
    const missStoryId = crypto.randomUUID();
    const missCandId = crypto.randomUUID();
    const missOpId = crypto.randomUUID();
    const missAuthId = `auth-miss-${crypto.randomUUID()}`;
    const missNonce = `nonce-miss-${crypto.randomUUID()}`;
    const missExp = new Date(Date.now() + 3600_000).toISOString();
    const missPayloadJson = JSON.stringify(makeCanonicalPayload(missStoryId, `miss-${missStoryId.slice(0, 8)}`, 'Missing Infra'));
    const missSha = crypto.createHash('sha256').update(missPayloadJson).digest('hex');
    const missSigned = buildV2Payload({
      authorizationId: missAuthId, storyId: missStoryId, signerIdentity: 'eic@example.test',
      signerRole: 'Editor-in-Chief', expiresAtIso: missExp, nonce: missNonce,
      packageSha256: pkgSha, candidateSha256: missSha, registryVersion: regVer, keyId,
    });
    const missSig = crypto.sign(null, Buffer.from(missSigned, 'utf8'), privateKey).toString('base64');
    await client.query(
      `INSERT INTO public.stories (id, slug, title, status, content_fingerprint, gold_standard_audit, is_test_artifact)
       VALUES ($1, $2, 'Missing Infra', 'scheduled'::public.story_status, $3, $4::jsonb, false)`,
      [missStoryId, `miss-${missStoryId.slice(0, 8)}`, `sha256:${missSha}`, JSON.stringify(makePassingGsrAudit(missStoryId, missSha))],
    );
    await client.query(
      `INSERT INTO public.publication_candidates (candidate_id, story_id, canonical_payload, candidate_sha256, registry_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [missCandId, missStoryId, missPayloadJson, missSha, regVer],
    );
    await insertVerifiedReleaseAuth(client, {
      authorizationId: missAuthId, storyId: missStoryId, nonce: missNonce, candidateSha256: `sha256:${missSha}`,
      packageSha256: pkgSha, keyId, expiresAt: missExp, candidateId: missCandId, registryVersion: regVer,
      authorizationPayload: missSigned, signature: missSig,
    });
    await client.query(
      `INSERT INTO public.publication_operations (operation_id, operation_key, story_id, candidate_id, authorization_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [missOpId, `op-${missOpId}`, missStoryId, missCandId, missAuthId],
    );
    await client.query(`DROP FUNCTION newsroom.fn_gsr_validate_criteria_responses(smallint,text,jsonb)`);
    const { rows: [missRes] } = await workerClient.query(`SELECT public.fn_execute_publication($1) AS r`, [missOpId]);
    assert(
      missRes.r.success === false &&
        missRes.r.code === '23514' &&
        /required authenticated GSR ledger infrastructure is missing/i.test(String(missRes.r.detail ?? '')),
      `${pathLabel}: missing GSR rubric function fails closed (23514) with clear rejection`,
    );
    const { rows: [missAudit] } = await client.query(`SELECT count(*)::int AS c FROM public.publication_audit_events WHERE operation_id = $1 AND event_type = 'publication_executed'`, [missOpId]);
    assert(missAudit.c === 0, `${pathLabel}: zero publication_executed audit rows when GSR infrastructure missing`);
  } finally {
    await runnerClient?.end().catch(() => {});
    await workerClient?.end().catch(() => {});
    await client.end().catch(() => {});
    await pg.stop().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  const migDir = path.resolve('supabase/migrations');
  const forwardFiles = [
    '20261216161710_reconcile_autopilot_ledger_and_outbox_fencing.sql',
    '20261216161804_reconcile_gsr_authenticated_reviewer_ledger.sql',
    '20261218090000_gsr_ledger_hardening_and_scheduler_publish.sql',
    '20261218140000_third_pass_publication_fencing_and_gsr_history.sql',
    '20261218180000_fourth_pass_checklist_phase6_chronology.sql',
    '20261218210000_fifth_pass_phase6_lifecycle_provenance.sql',
  ];
  const canonFile = path.join(migDir, '20261220160000_canonical_publication_trust_boundary.sql');

  console.log('Canonical Publication Trust-Boundary Three-Path Suite');
  await runTestsForPath('PathA-Prod', forwardFiles, migDir, canonFile);
  await runTestsForPath('PathB-Staging', forwardFiles, migDir, canonFile);

  console.log(`\nTrust-Boundary Suite Complete: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
