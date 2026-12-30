-- ═══════════════════════════════════════════════════════════════════════════════
-- Migration 039: Canonical Publication Trust Boundary Reconstruction (Forward)
--
-- Mission: TB-NOS-PRODUCTION-PUBLISHING-PIPELINE-FINALIZATION-005
-- Source design: CLI 036 (TB-NOS-MIGRATION-035-TRUST-BOUNDARY-RECONSTRUCTION-003,
--   local verdict B) reconciled into the canonical deployment repository chain.
--
-- Governing documents:
--   - docs/editorial/editorial-constitution.md (Articles I, III, IV, XI, XIII)
--   - AGENTS.md (Security & Release Safeguards; Zero-Bypass Gate)
--   - docs/editorial/missions/TB-NOS-MIGRATION-035-PREAPPLICATION-GATE-002/
--       OPEN_SECURITY_FINDINGS.csv (SEC-035-001..010)
--   - docs/editorial/missions/TB-NOS-PRODUCTION-PUBLISHING-PIPELINE-FINALIZATION-005/
--       CANONICAL_SCHEMA_RECONNAISSANCE.md, FORWARD_SECURITY_MIGRATION_DESIGN.md
--
-- Canonical reconciliation notes (against 001–038):
--   * 034 diverges between OS and CLI; 039 must not assume CLI 034 objects.
--   * 037 revoked/contained legacy publication RPCs and hardened privileges;
--     039 preserves that intent and must not reopen revoked surfaces.
--   * 038 introduced newsroom claim-audit authority and
--     newsroom.fn_publish_story_fenced (service_role-executable direct publish
--     path). 039 neutralizes that publication bypass so public.fn_execute_publication
--     remains the sole story-publication authority.
--   * Historical migrations 001–038 are not rewritten.
--
-- Supersedes the defective publication boundary introduced by migration 035 and
-- removes/neutralizes subsequent bypass surfaces:
--   * Removes PG_CONTEXT substring matching as publication proof.
--   * Removes caller-supplied operator identity and trigger source.
--   * Replaces in-memory / PostgREST-reachable service-role publication authority
--     with dedicated, non-login execution and broker roles.
--   * Replaces "trust any row in verified_release_authorizations" with an
--     immutable candidate snapshot whose digest the database computes itself.
--   * Adds authoritative EIC signing-key registry with revocation windows.
--   * Adds a durable, idempotent publication operation ledger.
--
-- NON-DESTRUCTIVE to historical schema/data: no DROP TABLE, no DROP COLUMN, no
--   TRUNCATE, no DELETE of data. Only superseded/bypass *functions/triggers*
--   are dropped and re-created.
-- ═══════════════════════════════════════════════════════════════════════════════

-- ─── 0. Dedicated roles ───────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_security_owner') THEN
    CREATE ROLE publication_security_owner NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
    CREATE ROLE publication_broker NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
    CREATE ROLE publisher_worker NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'eic_key_registry_admin') THEN
    CREATE ROLE eic_key_registry_admin NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'staging_broker_user') THEN
    CREATE ROLE staging_broker_user LOGIN INHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'staging_executor_user') THEN
    CREATE ROLE staging_executor_user LOGIN INHERIT;
  END IF;
END $$;

-- Enforce the intended attributes even when a role already existed. Migration
-- 030 created publisher_worker and migration 035 created publication_broker
-- without NOINHERIT, so the guarded CREATE above would otherwise leave their
-- attributes unchanged.
ALTER ROLE publication_security_owner NOLOGIN NOINHERIT;
ALTER ROLE publication_broker NOLOGIN NOINHERIT;
ALTER ROLE publisher_worker NOLOGIN NOINHERIT;
ALTER ROLE eic_key_registry_admin NOLOGIN NOINHERIT;
ALTER ROLE staging_broker_user LOGIN INHERIT;
ALTER ROLE staging_executor_user LOGIN INHERIT;

-- Remove unintended Migration 031 membership of PostgREST authenticator in
-- publisher_worker and ensure authenticator holds no publication roles.
DO $$
DECLARE
  v_role TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    FOREACH v_role IN ARRAY ARRAY['publisher_worker', 'publication_broker', 'publication_security_owner', 'eic_key_registry_admin']
    LOOP
      EXECUTE format('REVOKE %I FROM authenticator', v_role);
    END LOOP;
  END IF;

  -- Bind each dedicated login identity exclusively to its corresponding NOLOGIN group role.
  -- Passwords are NEVER embedded in migrations; operators manage them out-of-band.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'authenticator', 'publisher_worker', 'publication_security_owner', 'eic_key_registry_admin']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE %I FROM staging_broker_user', v_role);
    END IF;
  END LOOP;
  GRANT publication_broker TO staging_broker_user;

  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'authenticator', 'publication_broker', 'publication_security_owner', 'eic_key_registry_admin']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('REVOKE %I FROM staging_executor_user', v_role);
    END IF;
  END LOOP;
  GRANT publisher_worker TO staging_executor_user;
END $$;

-- The owner role must be able to own objects placed in the public schema.
-- It receives no membership in service_role, anon, authenticated or authenticator.
GRANT USAGE, CREATE ON SCHEMA public TO publication_security_owner;
GRANT USAGE ON SCHEMA public TO publication_broker, publisher_worker, eic_key_registry_admin;
DO $$
BEGIN
  IF to_regnamespace('extensions') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE ON SCHEMA extensions TO publication_security_owner, publication_broker, publisher_worker';
  END IF;
END $$;

-- ─── 1. Authoritative EIC signing-key registry ────────────────────────────────
CREATE TABLE IF NOT EXISTS public.eic_signing_keys (
  key_id                  TEXT PRIMARY KEY,
  algorithm               TEXT NOT NULL DEFAULT 'ed25519'
                            CHECK (algorithm = 'ed25519'),
  public_key_pem          TEXT NOT NULL,
  public_key_fingerprint  TEXT NOT NULL,
  owner_identity          TEXT NOT NULL,
  signer_role             TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'revoked', 'deprecated')),
  valid_from              TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at              TIMESTAMPTZ NOT NULL,
  revoked_at              TIMESTAMPTZ,
  revocation_reason       TEXT,
  registry_version        TEXT NOT NULL,
  provenance              TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by              TEXT NOT NULL,
  CONSTRAINT chk_eic_key_window CHECK (expires_at > valid_from),
  CONSTRAINT chk_eic_key_eic_role CHECK (signer_role ~* 'editor[- ]in[- ]chief|^eic$'),
  CONSTRAINT chk_eic_key_revocation CHECK (
    (status = 'revoked' AND revoked_at IS NOT NULL
      AND length(btrim(COALESCE(revocation_reason, ''))) > 0)
    OR
    (status <> 'revoked' AND revoked_at IS NULL)
  )
);

COMMENT ON TABLE public.eic_signing_keys IS
  'Authoritative registry of Editor-in-Chief Ed25519 public keys. Private keys are never stored here.';

ALTER TABLE public.eic_signing_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.eic_signing_keys OWNER TO publication_security_owner;

-- Key material is immutable. Only lifecycle fields may change, and never un-revoke.
CREATE OR REPLACE FUNCTION public.trg_eic_signing_keys_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'EIC Key Registry Violation: signing keys cannot be deleted (key %).', OLD.key_id
      USING ERRCODE = '28000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.key_id IS DISTINCT FROM OLD.key_id
       OR NEW.algorithm IS DISTINCT FROM OLD.algorithm
       OR NEW.public_key_pem IS DISTINCT FROM OLD.public_key_pem
       OR NEW.public_key_fingerprint IS DISTINCT FROM OLD.public_key_fingerprint
       OR NEW.owner_identity IS DISTINCT FROM OLD.owner_identity
       OR NEW.signer_role IS DISTINCT FROM OLD.signer_role
       OR NEW.valid_from IS DISTINCT FROM OLD.valid_from
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.registry_version IS DISTINCT FROM OLD.registry_version
       OR NEW.provenance IS DISTINCT FROM OLD.provenance
       OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'EIC Key Registry Violation: key material for % is immutable; only status/revocation fields may change.', OLD.key_id
        USING ERRCODE = '28000';
    END IF;

    IF OLD.status = 'revoked' AND NEW.status IS DISTINCT FROM 'revoked' THEN
      RAISE EXCEPTION 'EIC Key Registry Violation: key % is revoked and cannot be re-activated.', OLD.key_id
        USING ERRCODE = '28000';
    END IF;

    IF NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM 'revoked'
       AND (NEW.revoked_at IS NULL
            OR length(btrim(COALESCE(NEW.revocation_reason, ''))) = 0) THEN
      RAISE EXCEPTION 'EIC Key Registry Violation: revoking key % requires revoked_at and a reason.', OLD.key_id
        USING ERRCODE = '23514';
    END IF;

    NEW.updated_at := now();
  ELSE
    NEW.status := COALESCE(NEW.status, 'active');
    NEW.created_at := now();
    NEW.updated_at := now();
    NEW.created_by := session_user;
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_eic_signing_keys_guard ON public.eic_signing_keys;
CREATE TRIGGER trg_eic_signing_keys_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.eic_signing_keys
  FOR EACH ROW EXECUTE FUNCTION public.trg_eic_signing_keys_guard();

-- ─── 2. Publication audit events (append-only) ────────────────────────────────
CREATE TABLE IF NOT EXISTS public.publication_audit_events (
  id              BIGSERIAL PRIMARY KEY,
  occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_type      TEXT NOT NULL,
  actor_role      TEXT NOT NULL,
  session_role    TEXT NOT NULL,
  story_id        UUID,
  operation_id    UUID,
  authorization_id TEXT,
  candidate_sha256 TEXT,
  detail          JSONB NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON TABLE public.publication_audit_events IS
  'Append-only audit trail for key lifecycle, candidate registration, authorization registration, and publication execution.';

ALTER TABLE public.publication_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_audit_events OWNER TO publication_security_owner;

CREATE OR REPLACE FUNCTION public.trg_publication_audit_events_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION 'Publication Audit Violation: publication_audit_events is append-only (% rejected).', TG_OP
    USING ERRCODE = '28000';
END;
$fn$;

DROP TRIGGER IF EXISTS trg_publication_audit_events_append_only ON public.publication_audit_events;
CREATE TRIGGER trg_publication_audit_events_append_only
  BEFORE UPDATE OR DELETE ON public.publication_audit_events
  FOR EACH ROW EXECUTE FUNCTION public.trg_publication_audit_events_append_only();

-- Emit an audit event for every key lifecycle operation. SECURITY DEFINER so the
-- caller does not need direct INSERT on the audit table.
CREATE OR REPLACE FUNCTION public.trg_eic_signing_keys_audit()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_event TEXT;
  v_detail JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_event := 'eic_key_registered';
    v_detail := jsonb_build_object(
      'key_id', NEW.key_id,
      'fingerprint', NEW.public_key_fingerprint,
      'registry_version', NEW.registry_version,
      'valid_from', NEW.valid_from,
      'expires_at', NEW.expires_at,
      'provenance', NEW.provenance
    );
  ELSE
    v_event := 'eic_key_updated';
    v_detail := jsonb_build_object(
      'key_id', NEW.key_id,
      'status', NEW.status,
      'revoked_at', NEW.revoked_at,
      'revocation_reason', NEW.revocation_reason
    );
  END IF;

  INSERT INTO public.publication_audit_events
    (event_type, actor_role, session_role, detail)
  VALUES
    (v_event, 'eic_key_registry_admin', session_user, v_detail);

  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_eic_signing_keys_audit ON public.eic_signing_keys;
CREATE TRIGGER trg_eic_signing_keys_audit
  AFTER INSERT OR UPDATE ON public.eic_signing_keys
  FOR EACH ROW EXECUTE FUNCTION public.trg_eic_signing_keys_audit();

-- ─── 3. Immutable candidate snapshots (Option B) ──────────────────────────────
CREATE TABLE IF NOT EXISTS public.publication_candidates (
  candidate_id      UUID PRIMARY KEY,
  story_id          UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  canonical_payload TEXT NOT NULL,
  candidate_sha256  TEXT NOT NULL,
  registry_version  TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by        TEXT NOT NULL,
  CONSTRAINT uq_publication_candidate_digest UNIQUE (story_id, candidate_sha256),
  CONSTRAINT chk_publication_candidate_payload CHECK (length(canonical_payload) > 1)
);

COMMENT ON TABLE public.publication_candidates IS
  'Immutable, byte-exact snapshot of the candidate content that the Editor-in-Chief authorized. The database computes candidate_sha256 itself.';

ALTER TABLE public.publication_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_candidates OWNER TO publication_security_owner;

CREATE OR REPLACE FUNCTION public.trg_publication_candidates_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_payload JSONB;
  v_story   public.stories%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Publication Candidate Violation: candidate snapshots are immutable (% rejected).', TG_OP
      USING ERRCODE = '28000';
  END IF;

  BEGIN
    v_payload := NEW.canonical_payload::jsonb;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Publication Candidate Violation: canonical_payload is not valid JSON.'
      USING ERRCODE = '23514';
  END;

  -- The digest is derived by the database from the exact bytes supplied. It is
  -- never trusted from the caller. This is the only digest the publisher will use.
  NEW.candidate_sha256 := encode(sha256(convert_to(NEW.canonical_payload, 'UTF8')), 'hex');
  NEW.created_at := now();
  NEW.created_by := session_user;

  IF v_payload IS NULL OR jsonb_typeof(v_payload) <> 'object' THEN
    RAISE EXCEPTION 'Publication Candidate Violation: canonical_payload must be a JSON object.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.registry_version IS NULL OR length(btrim(NEW.registry_version)) = 0 THEN
    RAISE EXCEPTION 'Publication Candidate Violation: registry_version is required.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_story FROM public.stories WHERE id = NEW.story_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publication Candidate Violation: story % does not exist.', NEW.story_id
      USING ERRCODE = '23503';
  END IF;

  IF v_story.status = 'published'::public.story_status THEN
    RAISE EXCEPTION 'Publication Candidate Violation: story % is already published; corrections require retraction and re-authorization.', NEW.story_id
      USING ERRCODE = '23514';
  END IF;

  IF (v_payload->>'id') IS DISTINCT FROM NEW.story_id::text THEN
    RAISE EXCEPTION 'Publication Candidate Violation: payload story id % does not match story %.',
      COALESCE(v_payload->>'id', '(missing)'), NEW.story_id
      USING ERRCODE = '23514';
  END IF;

  IF (v_payload->>'slug') IS DISTINCT FROM v_story.slug THEN
    RAISE EXCEPTION 'Publication Candidate Violation: payload slug % does not match story slug %.',
      COALESCE(v_payload->>'slug', '(missing)'), v_story.slug
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_publication_candidates_guard ON public.publication_candidates;
CREATE TRIGGER trg_publication_candidates_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.publication_candidates
  FOR EACH ROW EXECUTE FUNCTION public.trg_publication_candidates_guard();

-- Bind the story's stored fingerprint to the database-computed snapshot digest.
-- The broker is not permitted to write content_fingerprint directly, so this
-- SECURITY DEFINER trigger performs the binding on the broker's behalf.
CREATE OR REPLACE FUNCTION public.trg_publication_candidates_bind()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  UPDATE public.stories
     SET content_fingerprint = 'sha256:' || NEW.candidate_sha256,
         updated_at = now()
   WHERE id = NEW.story_id
     AND content_fingerprint IS DISTINCT FROM ('sha256:' || NEW.candidate_sha256);
  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_publication_candidates_bind ON public.publication_candidates;
CREATE TRIGGER trg_publication_candidates_bind
  AFTER INSERT ON public.publication_candidates
  FOR EACH ROW EXECUTE FUNCTION public.trg_publication_candidates_bind();

-- ─── 3b. Native PostgreSQL RFC 8032 Ed25519 Signature Verification ────────────
-- Ensures cryptographic authorization binding is enforced directly inside the
-- database (never trusting a caller-supplied verification boolean). Implemented
-- with pure NUMERIC + pgcrypto SHA-512 so it operates identically on Supabase Cloud
-- and isolated PostgreSQL without requiring pgsodium superuser installation.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgcrypto') THEN
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_mod_pow(p_base NUMERIC, p_exp NUMERIC, p_mod NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_res NUMERIC := 1;
  v_b   NUMERIC := ((p_base % p_mod) + p_mod) % p_mod;
  v_e   NUMERIC := p_exp;
BEGIN
  WHILE v_e > 0 LOOP
    IF (v_e % 2) = 1 THEN
      v_res := (v_res * v_b) % p_mod;
    END IF;
    v_b := (v_b * v_b) % p_mod;
    v_e := div(v_e, 2);
  END LOOP;
  RETURN v_res;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_le_bytes_to_num(p_bytes BYTEA)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_acc NUMERIC := 0;
  v_len INT := octet_length(p_bytes);
  v_i   INT;
BEGIN
  IF p_bytes IS NULL OR v_len = 0 THEN
    RETURN 0;
  END IF;
  FOR v_i IN REVERSE (v_len - 1)..0 LOOP
    v_acc := v_acc * 256 + get_byte(p_bytes, v_i);
  END LOOP;
  RETURN v_acc;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_point_decompress(p_enc BYTEA)
RETURNS NUMERIC[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  c_p       CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_d       CONSTANT NUMERIC := 37095705934669439343138083508754565189542113879843219016388785533085940283555;
  c_sqrt_m1 CONSTANT NUMERIC := 19681161376707505956807079304988542015446066515923890162744021073123829784752;
  c_p5_8    CONSTANT NUMERIC := 7237005577332262213973186563042994240829374041602535252466099000494570602493;
  v_sign    INT;
  v_last    INT;
  v_y       NUMERIC := 0;
  v_i       INT;
  v_y2      NUMERIC;
  v_u       NUMERIC;
  v_v       NUMERIC;
  v_v3      NUMERIC;
  v_v7      NUMERIC;
  v_x       NUMERIC;
  v_vx2     NUMERIC;
BEGIN
  IF p_enc IS NULL OR octet_length(p_enc) <> 32 THEN
    RETURN NULL;
  END IF;

  v_last := get_byte(p_enc, 31);
  v_sign := (v_last & 128) >> 7;
  v_y := v_last & 127;
  FOR v_i IN REVERSE 30..0 LOOP
    v_y := v_y * 256 + get_byte(p_enc, v_i);
  END LOOP;

  IF v_y >= c_p THEN
    RETURN NULL;
  END IF;

  v_y2 := (v_y * v_y) % c_p;
  v_u := ((v_y2 - 1) % c_p + c_p) % c_p;
  v_v := (c_d * v_y2 + 1) % c_p;
  IF v_v = 0 THEN
    RETURN NULL;
  END IF;

  v_v3 := (((v_v * v_v) % c_p) * v_v) % c_p;
  v_v7 := (v_v3 * ((((v_v * v_v) % c_p) * ((v_v * v_v) % c_p)) % c_p)) % c_p;
  v_x := (((v_u * v_v3) % c_p) * public.fn_ed25519_mod_pow((v_u * v_v7) % c_p, c_p5_8, c_p)) % c_p;

  v_vx2 := (v_v * ((v_x * v_x) % c_p)) % c_p;
  IF v_vx2 <> v_u THEN
    IF v_vx2 = (c_p - v_u) % c_p THEN
      v_x := (v_x * c_sqrt_m1) % c_p;
    ELSE
      RETURN NULL;
    END IF;
  END IF;

  IF v_x = 0 AND v_sign = 1 THEN
    RETURN NULL;
  END IF;

  IF (v_x % 2) <> v_sign THEN
    v_x := (c_p - v_x) % c_p;
  END IF;

  RETURN ARRAY[v_x, v_y, 1::NUMERIC, (v_x * v_y) % c_p];
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_point_add(p_a NUMERIC[], p_b NUMERIC[])
RETURNS NUMERIC[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  c_p  CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_2d CONSTANT NUMERIC := 16295367250680780974490674513165176452449235426866156013048779062215315747161;
  v_a  NUMERIC;
  v_b  NUMERIC;
  v_c  NUMERIC;
  v_d  NUMERIC;
  v_e  NUMERIC;
  v_f  NUMERIC;
  v_g  NUMERIC;
  v_h  NUMERIC;
BEGIN
  v_a := ((((p_a[2] - p_a[1]) + c_p) % c_p) * (((p_b[2] - p_b[1]) + c_p) % c_p)) % c_p;
  v_b := (((p_a[2] + p_a[1]) % c_p) * ((p_b[2] + p_b[1]) % c_p)) % c_p;
  v_c := ((((p_a[4] * p_b[4]) % c_p) * c_2d)) % c_p;
  v_d := (((p_a[3] * p_b[3]) % c_p) * 2) % c_p;
  v_e := ((v_b - v_a) + c_p) % c_p;
  v_f := ((v_d - v_c) + c_p) % c_p;
  v_g := (v_d + v_c) % c_p;
  v_h := (v_b + v_a) % c_p;
  RETURN ARRAY[(v_e * v_f) % c_p, (v_g * v_h) % c_p, (v_f * v_g) % c_p, (v_e * v_h) % c_p];
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_scalar_mul(p_k NUMERIC, p_pt NUMERIC[])
RETURNS NUMERIC[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  v_q NUMERIC[] := ARRAY[0::NUMERIC, 1::NUMERIC, 1::NUMERIC, 0::NUMERIC];
  v_p NUMERIC[] := p_pt;
  v_k NUMERIC := p_k;
BEGIN
  WHILE v_k > 0 LOOP
    IF (v_k % 2) = 1 THEN
      v_q := public.fn_ed25519_point_add(v_q, v_p);
    END IF;
    v_p := public.fn_ed25519_point_add(v_p, v_p);
    v_k := div(v_k, 2);
  END LOOP;
  RETURN v_q;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_is_prime_subgroup_point(p_pt NUMERIC[])
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  c_p  CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_l  CONSTANT NUMERIC := 7237005577332262213973186563042994240857116359379907606001950938285454250989;
  v_lp NUMERIC[];
BEGIN
  IF p_pt IS NULL THEN
    RETURN FALSE;
  END IF;
  -- Reject the neutral identity point O = (0, 1)
  IF (p_pt[1] % c_p) = 0 AND (((p_pt[2] - p_pt[3]) % c_p + c_p) % c_p) = 0 THEN
    RETURN FALSE;
  END IF;
  -- Enforce strict prime-order subgroup membership: [L]P == O.
  -- Rejects all order-2/4/8 torsion points AND all mixed-order points Q + T_8
  -- because L mod 8 = 5 is coprime to 8 ([L](Q + T_8) = [5]T_8 != O).
  v_lp := public.fn_ed25519_scalar_mul(c_l, p_pt);
  RETURN (v_lp[1] % c_p) = 0 AND (((v_lp[2] - v_lp[3]) % c_p + c_p) % c_p) = 0;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_decode_spki_pem(p_pem TEXT)
RETURNS BYTEA
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_b64 TEXT;
  v_der BYTEA;
BEGIN
  IF p_pem IS NULL THEN
    RETURN NULL;
  END IF;
  v_b64 := regexp_replace(p_pem, '-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|[[:space:]]+', '', 'g');
  IF length(v_b64) = 0 THEN
    RETURN NULL;
  END IF;
  BEGIN
    v_der := decode(v_b64, 'base64');
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  IF octet_length(v_der) <> 44 THEN
    RETURN NULL;
  END IF;
  IF substring(v_der FROM 1 FOR 12) <> decode('302a300506032b6570032100', 'hex') THEN
    RETURN NULL;
  END IF;
  RETURN substring(v_der FROM 13 FOR 32);
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_decode_signature(p_sig TEXT)
RETURNS BYTEA
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_t   TEXT;
  v_raw BYTEA;
BEGIN
  IF p_sig IS NULL THEN
    RETURN NULL;
  END IF;
  v_t := btrim(p_sig);
  IF v_t ~ '^[0-9a-fA-F]{128}$' THEN
    v_raw := decode(v_t, 'hex');
  ELSE
    BEGIN
      v_raw := decode(v_t, 'base64');
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
  END IF;
  IF octet_length(v_raw) <> 64 THEN
    RETURN NULL;
  END IF;
  RETURN v_raw;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_verify_ed25519(
  p_message        BYTEA,
  p_signature_text TEXT,
  p_public_key_pem TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, extensions, public, pg_temp
AS $fn$
DECLARE
  c_p  CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_l  CONSTANT NUMERIC := 7237005577332262213973186563042994240857116359379907606001950938285454250989;
  c_bx CONSTANT NUMERIC := 15112221349535400772501151409588531511454012693041857206046113283949847762202;
  c_by CONSTANT NUMERIC := 46316835694926478169428394003475163141307993866256225615783033603165251855960;
  c_bt CONSTANT NUMERIC := 46827403850823179245072216630277197565144205554125654976674165829533817101731;
  v_pk      BYTEA;
  v_sig     BYTEA;
  v_r_bytes BYTEA;
  v_s_bytes BYTEA;
  v_s       NUMERIC;
  v_a_pt    NUMERIC[];
  v_r_pt    NUMERIC[];
  v_h       BYTEA;
  v_k       NUMERIC;
  v_sb      NUMERIC[];
  v_ka      NUMERIC[];
  v_rhs     NUMERIC[];
BEGIN
  IF p_message IS NULL THEN
    RETURN FALSE;
  END IF;

  v_pk := public.fn_ed25519_decode_spki_pem(p_public_key_pem);
  IF v_pk IS NULL THEN
    RETURN FALSE;
  END IF;

  v_sig := public.fn_ed25519_decode_signature(p_signature_text);
  IF v_sig IS NULL THEN
    RETURN FALSE;
  END IF;

  v_r_bytes := substring(v_sig FROM 1 FOR 32);
  v_s_bytes := substring(v_sig FROM 33 FOR 32);
  v_s := public.fn_ed25519_le_bytes_to_num(v_s_bytes);
  IF v_s >= c_l THEN
    RETURN FALSE;
  END IF;

  v_a_pt := public.fn_ed25519_point_decompress(v_pk);
  IF NOT public.fn_ed25519_is_prime_subgroup_point(v_a_pt) THEN
    RETURN FALSE;
  END IF;

  v_r_pt := public.fn_ed25519_point_decompress(v_r_bytes);
  IF NOT public.fn_ed25519_is_prime_subgroup_point(v_r_pt) THEN
    RETURN FALSE;
  END IF;

  v_h := digest(v_r_bytes || v_pk || p_message, 'sha512');
  v_k := public.fn_ed25519_le_bytes_to_num(v_h) % c_l;

  v_sb := public.fn_ed25519_scalar_mul(v_s, ARRAY[c_bx, c_by, 1::NUMERIC, c_bt]);
  v_ka := public.fn_ed25519_scalar_mul(v_k, v_a_pt);
  v_rhs := public.fn_ed25519_point_add(v_r_pt, v_ka);

  RETURN (((v_sb[1] * v_rhs[3] - v_rhs[1] * v_sb[3]) % c_p + c_p) % c_p) = 0
     AND (((v_sb[2] * v_rhs[3] - v_rhs[2] * v_sb[3]) % c_p + c_p) % c_p) = 0;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.fn_verify_release_authorization_crypto(
  p_auth public.verified_release_authorizations,
  p_key  public.eic_signing_keys,
  p_cand public.publication_candidates
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, extensions, public, pg_temp
AS $fn$
DECLARE
  v_now         TIMESTAMPTZ := clock_timestamp();
  v_lines       TEXT[];
  v_payload_exp TIMESTAMPTZ;
  v_cand_digest TEXT;
BEGIN
  IF p_key.key_id IS NULL OR p_key.algorithm IS DISTINCT FROM 'ed25519' THEN
    RAISE EXCEPTION 'Gate Violation: registered key % is missing or does not use ed25519.', COALESCE(p_auth.key_id, '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF p_key.status <> 'active' OR p_key.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is not active.', p_key.key_id
      USING ERRCODE = '23514';
  END IF;

  IF v_now < p_key.valid_from OR v_now >= p_key.expires_at THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is outside its validity window.', p_key.key_id
      USING ERRCODE = '23514';
  END IF;

  IF p_key.signer_role IS NULL OR p_key.signer_role !~* 'editor[- ]in[- ]chief|^eic$' THEN
    RAISE EXCEPTION 'Gate Violation: signing key % does not hold Editor-in-Chief role.', p_key.key_id
      USING ERRCODE = '23514';
  END IF;

  IF lower(btrim(COALESCE(p_key.owner_identity, ''))) <> lower(btrim(COALESCE(p_auth.signer_identity, ''))) THEN
    RAISE EXCEPTION 'Gate Violation: signer_identity % does not match registered key % owner %.',
      COALESCE(p_auth.signer_identity, '(null)'), p_key.key_id, COALESCE(p_key.owner_identity, '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF p_auth.authorization_payload IS NULL OR length(p_auth.authorization_payload) = 0 THEN
    RAISE EXCEPTION 'Gate Violation: authorization % has no stored canonical signed payload.', p_auth.authorization_id
      USING ERRCODE = '23514';
  END IF;

  IF p_auth.signature IS NULL OR length(btrim(p_auth.signature)) = 0 THEN
    RAISE EXCEPTION 'Gate Violation: authorization % has no cryptographic signature.', p_auth.authorization_id
      USING ERRCODE = '23514';
  END IF;

  v_lines := string_to_array(p_auth.authorization_payload, E'\n');
  IF v_lines[1] NOT IN ('TB_AUTH_ED25519_V2', 'TB_AUTH_ED25519_V3') THEN
    RAISE EXCEPTION 'Gate Violation: authorization % payload protocol header % is unsupported.',
      p_auth.authorization_id, COALESCE(v_lines[1], '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF (v_lines[1] = 'TB_AUTH_ED25519_V2' AND COALESCE(array_length(v_lines, 1), 0) < 18)
     OR (v_lines[1] = 'TB_AUTH_ED25519_V3' AND COALESCE(array_length(v_lines, 1), 0) < 21) THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload for authorization % is truncated.', p_auth.authorization_id
      USING ERRCODE = '23514';
  END IF;

  v_cand_digest := lower(p_cand.candidate_sha256);
  BEGIN
    v_payload_exp := (v_lines[9])::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload for authorization % has invalid expiresAt timestamp.', p_auth.authorization_id
      USING ERRCODE = '23514';
  END;

  IF v_lines[2] IS DISTINCT FROM p_auth.authorization_id
     OR v_lines[3] IS DISTINCT FROM p_auth.story_id::text
     OR v_lines[4] IS DISTINCT FROM 'authorize_release'
     OR btrim(v_lines[5]) IS DISTINCT FROM btrim(p_auth.signer_identity)
     OR btrim(v_lines[7]) IS DISTINCT FROM btrim(p_auth.signer_role)
     OR v_payload_exp IS DISTINCT FROM p_auth.expires_at
     OR v_lines[10] IS DISTINCT FROM p_auth.nonce
     OR v_lines[14] IS DISTINCT FROM p_auth.package_sha256
     OR lower(regexp_replace(COALESCE(v_lines[15], ''), '^sha256:', '', 'i')) <> v_cand_digest
     OR v_lines[16] IS DISTINCT FROM p_key.registry_version
     OR v_lines[18] IS DISTINCT FROM p_key.key_id THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload does not match authorization/candidate/key bindings for %.',
      p_auth.authorization_id
      USING ERRCODE = '23514';
  END IF;

  IF v_lines[1] = 'TB_AUTH_ED25519_V3' THEN
    BEGIN
      IF NULLIF(v_lines[19], '')::timestamptz IS DISTINCT FROM p_auth.release_after
         OR NULLIF(v_lines[20], '')::uuid IS DISTINCT FROM p_auth.schedule_id THEN
        RAISE EXCEPTION 'Gate Violation: canonical signed V3 payload release_after/schedule_id mismatch for %.',
          p_auth.authorization_id
          USING ERRCODE = '23514';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Gate Violation: canonical signed V3 payload embargo/schedule binding invalid for % (%).',
        p_auth.authorization_id, SQLERRM
        USING ERRCODE = '23514';
    END;
  END IF;

  IF NOT public.fn_verify_ed25519(
    convert_to(p_auth.authorization_payload, 'UTF8'),
    p_auth.signature,
    p_key.public_key_pem
  ) THEN
    RAISE EXCEPTION 'Gate Violation: Ed25519 cryptographic signature verification failed for authorization %.',
      p_auth.authorization_id
      USING ERRCODE = '23514';
  END IF;

  RETURN TRUE;
END;
$fn$;

-- ─── 4. Authorizations: strengthen the existing 035 table ─────────────────────
ALTER TABLE public.verified_release_authorizations
  ADD COLUMN IF NOT EXISTS candidate_id UUID,
  ADD COLUMN IF NOT EXISTS signer_role TEXT,
  ADD COLUMN IF NOT EXISTS registry_version TEXT,
  ADD COLUMN IF NOT EXISTS authorization_payload TEXT,
  ADD COLUMN IF NOT EXISTS authorization_payload_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS authorization_record JSONB,
  ADD COLUMN IF NOT EXISTS signature TEXT,
  ADD COLUMN IF NOT EXISTS consumer_operation_id UUID;

ALTER TABLE public.verified_release_authorizations OWNER TO publication_security_owner;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_vra_candidate' AND conrelid = 'public.verified_release_authorizations'::regclass
  ) THEN
    ALTER TABLE public.verified_release_authorizations
      ADD CONSTRAINT fk_vra_candidate
      FOREIGN KEY (candidate_id) REFERENCES public.publication_candidates(candidate_id) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'fk_vra_signing_key' AND conrelid = 'public.verified_release_authorizations'::regclass
  ) THEN
    ALTER TABLE public.verified_release_authorizations
      ADD CONSTRAINT fk_vra_signing_key
      FOREIGN KEY (key_id) REFERENCES public.eic_signing_keys(key_id) NOT VALID;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.trg_verified_release_authorizations_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_cand public.publication_candidates%ROWTYPE;
  v_key  public.eic_signing_keys%ROWTYPE;
  v_rec  JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorizations are immutable and cannot be deleted.'
      USING ERRCODE = '28000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Only lifecycle transitions may change. Content binding is immutable.
    IF (to_jsonb(NEW) - 'is_revoked' - 'revoked_at' - 'revoked_reason'
                         - 'consumed_at' - 'consumer_operation_id')
       IS DISTINCT FROM
       (to_jsonb(OLD) - 'is_revoked' - 'revoked_at' - 'revoked_reason'
                         - 'consumed_at' - 'consumer_operation_id') THEN
      RAISE EXCEPTION 'Release Authorization Violation: authorization % binding fields are immutable.', OLD.authorization_id
        USING ERRCODE = '28000';
    END IF;

    IF OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at THEN
      RAISE EXCEPTION 'Release Authorization Violation: authorization % was already consumed at % and cannot be re-consumed.', OLD.authorization_id, OLD.consumed_at
        USING ERRCODE = '28000';
    END IF;

    IF OLD.is_revoked IS TRUE AND NEW.is_revoked IS NOT TRUE THEN
      RAISE EXCEPTION 'Release Authorization Violation: authorization % is revoked and cannot be reinstated.', OLD.authorization_id
        USING ERRCODE = '28000';
    END IF;

    IF NEW.is_revoked IS TRUE AND NEW.revoked_at IS NOT NULL AND OLD.is_revoked IS NOT TRUE THEN
      -- first revocation: audit it
      INSERT INTO public.publication_audit_events
        (event_type, actor_role, session_role, story_id, authorization_id,
         candidate_sha256, detail)
      VALUES
        ('release_authorization_revoked', 'authorization_lifecycle', session_user,
         OLD.story_id, OLD.authorization_id, OLD.candidate_sha256,
         jsonb_build_object('reason', NEW.revoked_reason, 'revoked_at', NEW.revoked_at));
    END IF;

    IF NEW.is_revoked IS TRUE AND (NEW.revoked_at IS NULL
        OR length(btrim(COALESCE(NEW.revoked_reason, ''))) = 0) THEN
      RAISE EXCEPTION 'Release Authorization Violation: revocation of % requires revoked_at and a reason.', OLD.authorization_id
        USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
  END IF;

  -- INSERT
  IF NEW.decision IS DISTINCT FROM 'authorize_release' THEN
    RAISE EXCEPTION 'Release Authorization Violation: decision % is not authorize_release.', COALESCE(NEW.decision, '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF NEW.candidate_id IS NULL THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorization must reference an immutable candidate snapshot.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_cand FROM public.publication_candidates WHERE candidate_id = NEW.candidate_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release Authorization Violation: candidate % does not exist.', NEW.candidate_id
      USING ERRCODE = '23503';
  END IF;

  IF v_cand.story_id <> NEW.story_id THEN
    RAISE EXCEPTION 'Release Authorization Violation: candidate % belongs to story %, not %.',
      NEW.candidate_id, v_cand.story_id, NEW.story_id
      USING ERRCODE = '23514';
  END IF;

  IF lower(regexp_replace(NEW.candidate_sha256, '^sha256:', '', 'i'))
     <> lower(v_cand.candidate_sha256) THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorized digest does not match the immutable candidate snapshot.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.key_id IS NULL THEN
    RAISE EXCEPTION 'Release Authorization Violation: key_id is required.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_key FROM public.eic_signing_keys WHERE key_id = NEW.key_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Release Authorization Violation: signing key % is not registered.', NEW.key_id
      USING ERRCODE = '23514';
  END IF;
  IF v_key.status <> 'active' OR v_key.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Release Authorization Violation: signing key % is not active.', NEW.key_id
      USING ERRCODE = '23514';
  END IF;
  IF now() < v_key.valid_from OR now() >= v_key.expires_at THEN
    RAISE EXCEPTION 'Release Authorization Violation: signing key % is outside its validity window.', NEW.key_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.registry_version IS DISTINCT FROM v_key.registry_version THEN
    RAISE EXCEPTION 'Release Authorization Violation: registry_version % does not match key registry version %.',
      COALESCE(NEW.registry_version, '(null)'), v_key.registry_version
      USING ERRCODE = '23514';
  END IF;

  IF NEW.signer_role IS NULL
     OR NEW.signer_role !~* 'editor[- ]in[- ]chief|^eic$' THEN
    RAISE EXCEPTION 'Release Authorization Violation: signer_role % is not an Editor-in-Chief role.', COALESCE(NEW.signer_role, '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF NEW.signer_identity IS NULL OR length(btrim(NEW.signer_identity)) = 0 THEN
    RAISE EXCEPTION 'Release Authorization Violation: signer_identity is required.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.nonce IS NULL OR length(btrim(NEW.nonce)) = 0 THEN
    RAISE EXCEPTION 'Release Authorization Violation: nonce is required.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.signature IS NULL OR length(btrim(NEW.signature)) = 0 THEN
    RAISE EXCEPTION 'Release Authorization Violation: cryptographic signature is required; the database refuses unsigned authorizations.'
      USING ERRCODE = '23514';
  END IF;

  -- The exact signed bytes must be stored so the executor can independently
  -- verify the Ed25519 signature before consuming the authorization. The digest
  -- is computed here; it is never trusted from the caller.
  IF NEW.authorization_payload IS NULL OR length(NEW.authorization_payload) = 0 THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorization_payload (the exact signed bytes) is required.'
      USING ERRCODE = '23514';
  END IF;

  NEW.authorization_payload_sha256 :=
    encode(sha256(convert_to(NEW.authorization_payload, 'UTF8')), 'hex');

  IF NEW.authorization_record IS NULL OR jsonb_typeof(NEW.authorization_record) <> 'object' THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorization_record must be the signed JSON object.'
      USING ERRCODE = '23514';
  END IF;

  v_rec := NEW.authorization_record;

  -- Every load-bearing identity field in the signed record must agree with the
  -- row. A broker cannot register a signature over one payload and row values
  -- describing another.
  IF (v_rec->>'authorizationId') IS DISTINCT FROM NEW.authorization_id
     OR (v_rec->>'storyId') IS DISTINCT FROM NEW.story_id::text
     OR (v_rec->>'keyId') IS DISTINCT FROM NEW.key_id
     OR (v_rec->>'nonce') IS DISTINCT FROM NEW.nonce
     OR (v_rec->>'decision') IS DISTINCT FROM 'authorize_release'
     OR (v_rec->>'signature') IS DISTINCT FROM NEW.signature THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record does not match the authorization row identity fields.'
      USING ERRCODE = '23514';
  END IF;

  IF lower(regexp_replace(COALESCE(v_rec->>'candidateSha256', ''), '^sha256:', '', 'i'))
     <> lower(v_cand.candidate_sha256) THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record is not bound to the immutable candidate snapshot digest.'
      USING ERRCODE = '23514';
  END IF;

  IF (v_rec->>'registryVersion') IS DISTINCT FROM NEW.registry_version THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record registryVersion does not match the registered key version.'
      USING ERRCODE = '23514';
  END IF;

  IF (v_rec->>'authorizedBy') IS DISTINCT FROM NEW.signer_identity THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record authorizedBy does not match signer_identity.'
      USING ERRCODE = '23514';
  END IF;

  IF COALESCE(v_rec->>'role', '') !~* 'editor[- ]in[- ]chief|^eic$' THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record role % is not an Editor-in-Chief role.', COALESCE(v_rec->>'role', '(null)')
      USING ERRCODE = '23514';
  END IF;

  IF (v_rec->>'expiresAt')::timestamptz IS DISTINCT FROM NEW.expires_at THEN
    RAISE EXCEPTION 'Release Authorization Violation: signed record expiresAt does not match the authorization expiry.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.expires_at IS NULL OR NEW.expires_at <= now() THEN
    RAISE EXCEPTION 'Release Authorization Violation: authorization must expire in the future.'
      USING ERRCODE = '23514';
  END IF;

  NEW.verified_at := COALESCE(NEW.verified_at, now());
  NEW.is_revoked := COALESCE(NEW.is_revoked, false);

  INSERT INTO public.publication_audit_events
    (event_type, actor_role, session_role, story_id, authorization_id,
     candidate_sha256, detail)
  VALUES
    ('release_authorization_registered', 'publication_broker', session_user,
     NEW.story_id, NEW.authorization_id, NEW.candidate_sha256,
     jsonb_build_object(
       'key_id', NEW.key_id,
       'signer_identity', NEW.signer_identity,
       'signer_role', NEW.signer_role,
       'registry_version', NEW.registry_version,
       'candidate_id', NEW.candidate_id,
       'expires_at', NEW.expires_at
     ));

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_verified_release_authorizations_guard ON public.verified_release_authorizations;
CREATE TRIGGER trg_verified_release_authorizations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.verified_release_authorizations
  FOR EACH ROW EXECUTE FUNCTION public.trg_verified_release_authorizations_guard();

-- Dedicated Ed25519 verification trigger at registration time (preserved across 040-050).
CREATE OR REPLACE FUNCTION public.trg_verified_release_authorizations_ed25519_verify()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, extensions, public, pg_temp
AS $fn$
DECLARE
  v_cand public.publication_candidates%ROWTYPE;
  v_key  public.eic_signing_keys%ROWTYPE;
BEGIN
  SELECT * INTO v_cand FROM public.publication_candidates WHERE candidate_id = NEW.candidate_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Gate Violation: candidate snapshot % does not exist.', NEW.candidate_id
      USING ERRCODE = '23503';
  END IF;

  SELECT * INTO v_key FROM public.eic_signing_keys WHERE key_id = NEW.key_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is not registered.', NEW.key_id
      USING ERRCODE = '23514';
  END IF;

  PERFORM public.fn_verify_release_authorization_crypto(NEW, v_key, v_cand);
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_verified_release_authorizations_z_sig_verify ON public.verified_release_authorizations;
CREATE TRIGGER trg_verified_release_authorizations_z_sig_verify
  BEFORE INSERT ON public.verified_release_authorizations
  FOR EACH ROW EXECUTE FUNCTION public.trg_verified_release_authorizations_ed25519_verify();

-- ─── 5. Consumed ledger: make it executor-owned and attributable ──────────────
ALTER TABLE public.consumed_release_authorizations
  ADD COLUMN IF NOT EXISTS operation_id UUID,
  ADD COLUMN IF NOT EXISTS executor_role TEXT,
  ADD COLUMN IF NOT EXISTS key_id TEXT;

ALTER TABLE public.consumed_release_authorizations OWNER TO publication_security_owner;

CREATE OR REPLACE FUNCTION public.trg_consumed_release_authorizations_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  RAISE EXCEPTION 'Consumed Authorization Violation: consumed_release_authorizations is append-only (% rejected).', TG_OP
    USING ERRCODE = '28000';
END;
$fn$;

DROP TRIGGER IF EXISTS trg_consumed_release_authorizations_guard ON public.consumed_release_authorizations;
CREATE TRIGGER trg_consumed_release_authorizations_guard
  BEFORE UPDATE OR DELETE ON public.consumed_release_authorizations
  FOR EACH ROW EXECUTE FUNCTION public.trg_consumed_release_authorizations_guard();

-- Dedicated Ed25519 verification trigger at consumption time (preserved across 040-050).
CREATE OR REPLACE FUNCTION public.trg_consumed_release_authorizations_ed25519_verify()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, extensions, public, pg_temp
AS $fn$
DECLARE
  v_auth public.verified_release_authorizations%ROWTYPE;
  v_key  public.eic_signing_keys%ROWTYPE;
  v_cand public.publication_candidates%ROWTYPE;
BEGIN
  IF current_user <> 'publication_security_owner' THEN
    RAISE EXCEPTION 'Consumed Authorization Violation: role % may not consume release authorizations directly.', current_user
      USING ERRCODE = '28000';
  END IF;

  SELECT * INTO v_auth
    FROM public.verified_release_authorizations
   WHERE authorization_id = NEW.authorization_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Gate Violation: release authorization % does not exist.', NEW.authorization_id
      USING ERRCODE = '23514';
  END IF;

  IF v_auth.story_id IS DISTINCT FROM NEW.story_id
     OR v_auth.nonce IS DISTINCT FROM NEW.nonce THEN
    RAISE EXCEPTION 'Gate Violation: consumed authorization % does not match bound story or nonce.', NEW.authorization_id
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_cand
    FROM public.publication_candidates
   WHERE candidate_id = v_auth.candidate_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Gate Violation: candidate snapshot % does not exist.', v_auth.candidate_id
      USING ERRCODE = '23514';
  END IF;

  IF lower(regexp_replace(NEW.candidate_sha256, '^sha256:', '', 'i')) <> lower(v_cand.candidate_sha256) THEN
    RAISE EXCEPTION 'Gate Violation: consumed digest does not match immutable candidate snapshot.'
      USING ERRCODE = '23514';
  END IF;

  SELECT * INTO v_key
    FROM public.eic_signing_keys
   WHERE key_id = v_auth.key_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is not registered.', v_auth.key_id
      USING ERRCODE = '23514';
  END IF;

  PERFORM public.fn_verify_release_authorization_crypto(v_auth, v_key, v_cand);
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_consumed_release_authorizations_sig_verify ON public.consumed_release_authorizations;
CREATE TRIGGER trg_consumed_release_authorizations_sig_verify
  BEFORE INSERT ON public.consumed_release_authorizations
  FOR EACH ROW EXECUTE FUNCTION public.trg_consumed_release_authorizations_ed25519_verify();

-- ─── 6. Durable publication operation ledger (scheduler idempotency) ──────────
CREATE TABLE IF NOT EXISTS public.publication_operations (
  operation_id     UUID PRIMARY KEY,
  operation_key    TEXT NOT NULL UNIQUE,
  story_id         UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  candidate_id     UUID NOT NULL REFERENCES public.publication_candidates(candidate_id) ON DELETE RESTRICT,
  authorization_id TEXT NOT NULL REFERENCES public.verified_release_authorizations(authorization_id) ON DELETE RESTRICT,
  schedule_id      UUID REFERENCES public.editorial_schedule(id) ON DELETE RESTRICT,
  intent           TEXT NOT NULL DEFAULT 'canonical_publication'
                     CHECK (intent IN ('canonical_publication')),
  status           TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'published', 'rejected')),
  attempt_count    INT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  published_at     TIMESTAMPTZ,
  failure_code     TEXT,
  failure_detail   TEXT,
  result           JSONB
);

COMMENT ON TABLE public.publication_operations IS
  'Durable, uniquely-keyed publication operations. One operation binds story + candidate + authorization + schedule + intent. Replays return the recorded outcome.';

ALTER TABLE public.publication_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_operations OWNER TO publication_security_owner;

CREATE OR REPLACE FUNCTION public.trg_publication_operations_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Publication Operation Violation: operations cannot be deleted.'
      USING ERRCODE = '28000';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF current_user <> 'publication_security_owner' THEN
      RAISE EXCEPTION 'Publication Operation Violation: only the publication executor may update operation state (current role %).', current_user
        USING ERRCODE = '28000';
    END IF;
    IF OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'Publication Operation Violation: operation % is terminal (%) and cannot be updated.', OLD.operation_id, OLD.status
        USING ERRCODE = '28000';
    END IF;
    IF NEW.status NOT IN ('pending', 'published', 'rejected') THEN
      RAISE EXCEPTION 'Publication Operation Violation: invalid target status %.', NEW.status
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- INSERT
  IF NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'Publication Operation Violation: new operations must start in pending state.'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM public.verified_release_authorizations a
      JOIN public.publication_candidates c ON c.candidate_id = a.candidate_id
     WHERE a.authorization_id = NEW.authorization_id
       AND c.candidate_id = NEW.candidate_id
       AND a.story_id = NEW.story_id
       AND c.story_id = NEW.story_id
  ) THEN
    RAISE EXCEPTION 'Publication Operation Violation: operation binds mismatched story/candidate/authorization.'
      USING ERRCODE = '23514';
  END IF;

  NEW.created_at := now();
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_publication_operations_guard ON public.publication_operations;
CREATE TRIGGER trg_publication_operations_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.publication_operations
  FOR EACH ROW EXECUTE FUNCTION public.trg_publication_operations_guard();

-- --- 7. Remove the superseded, defective publication boundary ----------------
DROP TRIGGER IF EXISTS a_trg_stories_atomic_publication_fence ON public.stories;
DROP FUNCTION IF EXISTS public.trg_enforce_atomic_publication_fence();

DROP FUNCTION IF EXISTS public.fn_publish_story_atomic(uuid, uuid, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.fn_publish_story_atomic(uuid, uuid, integer);
DROP FUNCTION IF EXISTS public.fn_publish_story_atomic(uuid, text, text, text, text, text, text);
DROP FUNCTION IF EXISTS public.fn_publish_story_with_audit(uuid);
DROP FUNCTION IF EXISTS public.fn_publish_story_with_audit(uuid, text, text);
DROP FUNCTION IF EXISTS public.fn_claim_due_schedule_entry();

-- Neutralize 038 direct-publication bypass (service_role-executable fenced RPC).
-- Story publication authority is exclusively public.fn_execute_publication(uuid)
-- executed by publisher_worker through the broker/executor boundary.
DROP FUNCTION IF EXISTS newsroom.fn_publish_story_fenced(text, text[], uuid, text, text);
DO $$
BEGIN
  IF to_regprocedure('newsroom.fn_publish_story_fenced(text,text[],uuid,text,text)') IS NOT NULL THEN
    EXECUTE 'REVOKE ALL ON FUNCTION newsroom.fn_publish_story_fenced(text,text[],uuid,text,text) FROM PUBLIC, anon, authenticated, service_role, publisher_worker, publication_broker, authenticator';
  END IF;
END $$;

-- ─── 8. Story publication fence + content freeze + binding invalidation ───────
CREATE OR REPLACE FUNCTION public.trg_stories_publication_binding_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_content_changed BOOLEAN;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  v_content_changed :=
       NEW.slug IS DISTINCT FROM OLD.slug
    OR NEW.title IS DISTINCT FROM OLD.title
    OR NEW.headline IS DISTINCT FROM OLD.headline
    OR NEW.summary IS DISTINCT FROM OLD.summary
    OR NEW.hero_image IS DISTINCT FROM OLD.hero_image
    OR NEW.hero_image_alt IS DISTINCT FROM OLD.hero_image_alt
    OR NEW.hero_image_is_decorative IS DISTINCT FROM OLD.hero_image_is_decorative
    OR NEW.author IS DISTINCT FROM OLD.author
    OR NEW.category IS DISTINCT FROM OLD.category
    OR NEW.tags IS DISTINCT FROM OLD.tags
    OR NEW.blocks IS DISTINCT FROM OLD.blocks
    OR NEW.sources IS DISTINCT FROM OLD.sources
    OR NEW.claims IS DISTINCT FROM OLD.claims
    OR NEW.timeline IS DISTINCT FROM OLD.timeline
    OR NEW.faq IS DISTINCT FROM OLD.faq
    OR NEW.charts IS DISTINCT FROM OLD.charts
    OR NEW.related_story_ids IS DISTINCT FROM OLD.related_story_ids
    OR NEW.related_entity_ids IS DISTINCT FROM OLD.related_entity_ids
    OR NEW.related_topic_ids IS DISTINCT FROM OLD.related_topic_ids
    OR NEW.evidence_score IS DISTINCT FROM OLD.evidence_score
    OR NEW.reading_time IS DISTINCT FROM OLD.reading_time
    OR NEW.gold_standard_audit IS DISTINCT FROM OLD.gold_standard_audit
    OR NEW.is_test_artifact IS DISTINCT FROM OLD.is_test_artifact;

  -- Freeze: published content is immutable. Corrections require retraction and a
  -- fresh candidate + authorization.
  IF OLD.status = 'published'::public.story_status
     AND NEW.status = 'published'::public.story_status THEN
    IF v_content_changed THEN
      RAISE EXCEPTION 'Publication Freeze Violation: published story % content is immutable; retract and re-authorize before changing it.', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.content_fingerprint IS NULL AND OLD.content_fingerprint IS NOT NULL THEN
      NEW.content_fingerprint := OLD.content_fingerprint;
    END IF;
    RETURN NEW;
  END IF;

  -- Binding invalidation: any non-executor content change after a candidate was
  -- bound makes the stored digest unusable. Publication will then fail closed.
  IF OLD.content_fingerprint IS NOT NULL
     AND current_user <> 'publication_security_owner' THEN
    IF v_content_changed THEN
      NEW.content_fingerprint := NULL;
    ELSIF NEW.content_fingerprint IS NULL THEN
      NEW.content_fingerprint := OLD.content_fingerprint;
    END IF;
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_stories_a_binding_guard ON public.stories;
CREATE TRIGGER trg_stories_a_binding_guard
  BEFORE UPDATE ON public.stories
  FOR EACH ROW EXECUTE FUNCTION public.trg_stories_publication_binding_guard();

CREATE OR REPLACE FUNCTION public.trg_stories_publication_fence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_transition BOOLEAN := FALSE;
BEGIN
  IF NEW.status = 'published'::public.story_status THEN
    IF TG_OP = 'INSERT' THEN
      v_transition := TRUE;
    ELSIF OLD.status IS DISTINCT FROM 'published'::public.story_status THEN
      v_transition := TRUE;
    END IF;
  END IF;

  IF NOT v_transition THEN
    RETURN NEW;
  END IF;

  -- Structural proof: only the SECURITY DEFINER publication executor, whose owner
  -- is publication_security_owner, may set status = 'published'. There is no
  -- PG_CONTEXT matching, no custom GUC, and no session variable to imitate.
  IF current_user <> 'publication_security_owner' THEN
    RAISE EXCEPTION 'Publication Authorization Violation: role % may not set story % to published. Publication must execute through public.fn_execute_publication.', current_user, COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  IF NEW.publication_authorization_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.consumed_release_authorizations c
        WHERE c.authorization_id = NEW.publication_authorization_id
          AND c.story_id = NEW.id
     ) THEN
    RAISE EXCEPTION 'Publication Authorization Violation: story % cannot be published without a consumed release authorization.', COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  IF NEW.authorized_candidate_sha256 IS NULL
     OR NEW.content_fingerprint IS NULL
     OR lower(regexp_replace(NEW.authorized_candidate_sha256, '^sha256:', '', 'i'))
        <> lower(regexp_replace(NEW.content_fingerprint, '^sha256:', '', 'i')) THEN
    RAISE EXCEPTION 'Publication Authorization Violation: story % is not bound to the authorized candidate digest.', COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_stories_b_publication_fence ON public.stories;
CREATE TRIGGER trg_stories_b_publication_fence
  BEFORE INSERT OR UPDATE ON public.stories
  FOR EACH ROW EXECUTE FUNCTION public.trg_stories_publication_fence();

-- ─── 9. Editorial schedule fence + published story/schedule consistency ───────
CREATE OR REPLACE FUNCTION public.trg_editorial_schedule_publication_fence()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_story public.stories%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'published' THEN
    IF NEW.status IS DISTINCT FROM 'published' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % is already published and is terminal.', OLD.id
        USING ERRCODE = '28000';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'published' THEN
    IF NEW.status IS DISTINCT FROM 'published' THEN
      RETURN NEW;
    END IF;

    IF current_user <> 'publication_security_owner' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: role % may not set schedule % to published.', current_user, COALESCE(NEW.id::text, '<new>')
        USING ERRCODE = '28000';
    END IF;

    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: a schedule cannot be inserted directly in published state.'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.status <> 'validated' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % must be validated before publication (current status %).', OLD.id, OLD.status
        USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_story FROM public.stories WHERE id = NEW.story_id;
    IF NOT FOUND OR v_story.status <> 'published'::public.story_status THEN
      RAISE EXCEPTION 'Schedule Publication Violation: story % is not published; schedule % cannot be marked published.', NEW.story_id, NEW.id
        USING ERRCODE = '23514';
    END IF;

    IF NEW.publication_authorization_id IS NULL
       OR v_story.publication_authorization_id IS DISTINCT FROM NEW.publication_authorization_id THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % authorization does not match the published story authorization.', NEW.id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS trg_editorial_schedule_publication_fence ON public.editorial_schedule;
CREATE TRIGGER trg_editorial_schedule_publication_fence
  BEFORE INSERT OR UPDATE ON public.editorial_schedule
  FOR EACH ROW EXECUTE FUNCTION public.trg_editorial_schedule_publication_fence();

-- ─── 10. Publication executor ─────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_execute_publication(p_operation_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  v_now        TIMESTAMPTZ := now();
  v_op         public.publication_operations%ROWTYPE;
  v_story      public.stories%ROWTYPE;
  v_sched      public.editorial_schedule%ROWTYPE;
  v_auth       public.verified_release_authorizations%ROWTYPE;
  v_cand       public.publication_candidates%ROWTYPE;
  v_key        public.eic_signing_keys%ROWTYPE;
  v_payload    JSONB;
  v_digest     TEXT;
  v_audit      JSONB;
  v_claim      JSONB;
  v_archive    TEXT;
  v_is_legacy  BOOLEAN;
  v_phase_key  TEXT;
  v_gate_checks JSONB;
  v_triggered_by TEXT;
  v_result     JSONB;
BEGIN
  -- ── Structural invocation guard ────────────────────────────────────────────
  -- PostgREST terminates as `authenticator` and switches to `anon`/`authenticated`
  -- or `service_role`. None of those may ever execute publication, even if a grant
  -- is accidentally present.
  IF session_user IN ('anon', 'authenticated', 'authenticator', 'service_role',
                      'supabase_admin', 'postgres', 'supabase_auth_admin') THEN
    RAISE EXCEPTION 'Publication Authorization Violation: session role % may not execute publication.', session_user
      USING ERRCODE = '28000';
  END IF;

  IF session_user <> 'publisher_worker'
     AND NOT pg_has_role(session_user, 'publisher_worker', 'member') THEN
    RAISE EXCEPTION 'Publication Authorization Violation: session role % lacks publisher_worker membership.', session_user
      USING ERRCODE = '28000';
  END IF;

  -- ── Durable idempotency ────────────────────────────────────────────────────
  SELECT * INTO v_op
    FROM public.publication_operations
   WHERE operation_id = p_operation_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publication Operation Error: operation % does not exist.', p_operation_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_op.status = 'published' THEN
    RETURN v_op.result;          -- idempotent replay of a successful publication
  END IF;
  IF v_op.status = 'rejected' THEN
    RETURN v_op.result;          -- idempotent replay of a recorded rejection
  END IF;
  IF v_op.status <> 'pending' THEN
    RAISE EXCEPTION 'Publication Operation Error: operation % is in unsupported state %.', p_operation_id, v_op.status
      USING ERRCODE = '28000';
  END IF;

  UPDATE public.publication_operations
     SET attempt_count = attempt_count + 1
   WHERE operation_id = p_operation_id;

  -- ── Business gates (recorded rejections) ───────────────────────────────────
  BEGIN
    SELECT * INTO v_auth
      FROM public.verified_release_authorizations
     WHERE authorization_id = v_op.authorization_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: release authorization % does not exist.', v_op.authorization_id
        USING ERRCODE = '23514';
    END IF;

    IF v_auth.story_id <> v_op.story_id THEN
      RAISE EXCEPTION 'Gate Violation: authorization % is bound to story %, not %.', v_auth.authorization_id, v_auth.story_id, v_op.story_id
        USING ERRCODE = '23514';
    END IF;

    IF v_auth.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Gate Violation: authorization % was already consumed at %.', v_auth.authorization_id, v_auth.consumed_at
        USING ERRCODE = '23505';
    END IF;

    IF v_auth.is_revoked IS TRUE THEN
      RAISE EXCEPTION 'Gate Violation: authorization % is revoked (%).', v_auth.authorization_id, COALESCE(v_auth.revoked_reason, 'no reason recorded')
        USING ERRCODE = '23514';
    END IF;

    IF v_auth.expires_at <= v_now THEN
      RAISE EXCEPTION 'Gate Violation: authorization % expired at %.', v_auth.authorization_id, v_auth.expires_at
        USING ERRCODE = '23514';
    END IF;

    IF EXISTS (SELECT 1 FROM public.consumed_release_authorizations
                WHERE authorization_id = v_auth.authorization_id OR nonce = v_auth.nonce) THEN
      RAISE EXCEPTION 'Gate Violation: authorization % or nonce % has already been consumed.', v_auth.authorization_id, v_auth.nonce
        USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_cand
      FROM public.publication_candidates
     WHERE candidate_id = v_op.candidate_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: candidate snapshot % does not exist.', v_op.candidate_id
        USING ERRCODE = '23514';
    END IF;

    IF v_cand.story_id <> v_op.story_id
       OR v_auth.candidate_id IS DISTINCT FROM v_cand.candidate_id THEN
      RAISE EXCEPTION 'Gate Violation: operation binds mismatched candidate/authorization/story.'
        USING ERRCODE = '23514';
    END IF;

    v_digest := lower(v_cand.candidate_sha256);
    IF lower(regexp_replace(v_auth.candidate_sha256, '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: authorization digest does not match the immutable candidate snapshot.'
        USING ERRCODE = '23514';
    END IF;

    -- Lock the key row so a concurrent revocation either lands before this
    -- publication (and is therefore observed) or after it (never mid-flight).
    SELECT * INTO v_key
      FROM public.eic_signing_keys
     WHERE key_id = v_auth.key_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is not registered.', v_auth.key_id
        USING ERRCODE = '23514';
    END IF;
    IF v_key.status <> 'active' OR v_key.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is not active.', v_auth.key_id
        USING ERRCODE = '23514';
    END IF;
    IF v_now < v_key.valid_from OR v_now >= v_key.expires_at THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is outside its validity window.', v_auth.key_id
        USING ERRCODE = '23514';
    END IF;
    IF v_key.registry_version <> v_auth.registry_version
       OR v_cand.registry_version <> v_auth.registry_version THEN
      RAISE EXCEPTION 'Gate Violation: registry version mismatch between key, authorization and candidate.'
        USING ERRCODE = '23514';
    END IF;

    -- Cryptographically verify the Ed25519 signature over the exact signed payload bytes
    -- against the registered EIC public key and candidate digest before consumption.
    PERFORM public.fn_verify_release_authorization_crypto(v_auth, v_key, v_cand);

    SELECT * INTO v_story
      FROM public.stories
     WHERE id = v_op.story_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: story % does not exist.', v_op.story_id
        USING ERRCODE = '23514';
    END IF;

    IF COALESCE(v_story.is_test_artifact, false) OR v_story.slug LIKE 'test-%' THEN
      RAISE EXCEPTION 'Gate Violation: story % is a quarantined test artifact.', v_op.story_id
        USING ERRCODE = '23514';
    END IF;

    IF v_story.status <> 'scheduled'::public.story_status THEN
      RAISE EXCEPTION 'Gate Violation: story % is in status %; only scheduled stories are publication-eligible.', v_op.story_id, v_story.status
        USING ERRCODE = '23514';
    END IF;

    IF v_story.content_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Gate Violation: story % has no live candidate binding (fingerprint cleared or never registered).', v_op.story_id
        USING ERRCODE = '23514';
    END IF;
    IF lower(regexp_replace(v_story.content_fingerprint, '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: story % no longer matches the authorized candidate digest.', v_op.story_id
        USING ERRCODE = '23514';
    END IF;

    v_audit := v_story.gold_standard_audit;
    IF v_audit IS NULL THEN
      RAISE EXCEPTION 'Gate Violation: story % has no Gold Standard Review audit.', v_op.story_id
        USING ERRCODE = '23514';
    END IF;
    IF COALESCE((v_audit->>'overallPassed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'Gate Violation: story % has not passed the 7-Phase Gold Standard Review.', v_op.story_id
        USING ERRCODE = '23514';
    END IF;
    IF (v_audit->>'storyId') IS DISTINCT FROM v_op.story_id::text THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit is bound to a different story.'
        USING ERRCODE = '23514';
    END IF;
    IF lower(regexp_replace(COALESCE(v_audit->>'contentFingerprint', ''), '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit fingerprint does not match the authorized candidate.'
        USING ERRCODE = '23514';
    END IF;
    IF COALESCE((v_audit->>'completedPhasesCount')::int, -1) <> 7 THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit does not record all 7 completed phases.'
        USING ERRCODE = '23514';
    END IF;

    FOREACH v_phase_key IN ARRAY ARRAY[
      'phase1ExpertReview', 'phase2ReaderReview', 'phase3EvidenceAudit',
      'phase4BiasAudit', 'phase5VisualAudit', 'phase6KnowledgeDensityAudit',
      'phase7DefensibilityAudit'
    ]
    LOOP
      IF COALESCE((v_audit->'phases'->v_phase_key->>'passed')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Gate Violation: Gold Standard phase % has not passed.', v_phase_key
          USING ERRCODE = '23514';
      END IF;
      IF COALESCE((v_audit->'phases'->v_phase_key->>'blockingIssuesCount')::int, -1) <> 0 THEN
        RAISE EXCEPTION 'Gate Violation: Gold Standard phase % has blocking issues.', v_phase_key
          USING ERRCODE = '23514';
      END IF;
    END LOOP;

    IF v_op.schedule_id IS NOT NULL THEN
      SELECT * INTO v_sched
        FROM public.editorial_schedule
       WHERE id = v_op.schedule_id
         FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Gate Violation: schedule % does not exist.', v_op.schedule_id
          USING ERRCODE = '23514';
      END IF;
      IF v_sched.story_id <> v_op.story_id THEN
        RAISE EXCEPTION 'Gate Violation: schedule % references story %, not %.', v_sched.id, v_sched.story_id, v_op.story_id
          USING ERRCODE = '23514';
      END IF;
      IF v_sched.status <> 'validated' THEN
        RAISE EXCEPTION 'Gate Violation: schedule % must be validated before publication (current %).', v_sched.id, v_sched.status
          USING ERRCODE = '23514';
      END IF;
    END IF;

    v_payload := v_cand.canonical_payload::jsonb;

    -- Evidence Vault archive identifiers are checked against the exact candidate
    -- bytes, not against whatever currently sits in the stories row.
    IF jsonb_typeof(v_payload->'claims') = 'array' THEN
      FOR v_claim IN SELECT * FROM jsonb_array_elements(v_payload->'claims')
      LOOP
        v_is_legacy := COALESCE((v_claim->>'isLegacy')::boolean, false);
        v_archive := v_claim->>'archiveId';
        IF NOT v_is_legacy AND (v_archive IS NULL OR length(btrim(v_archive)) = 0) THEN
          RAISE EXCEPTION 'Gate Violation: non-legacy claim "%" lacks an Evidence Vault archiveId.',
            COALESCE(v_claim->>'claim', 'Unnamed Claim')
            USING ERRCODE = '23514';
        END IF;
      END LOOP;
    END IF;

    -- ── Commit path (all within one transaction) ─────────────────────────────
    INSERT INTO public.consumed_release_authorizations (
      authorization_id, story_id, nonce, candidate_sha256, package_sha256,
      consumed_at, consumed_by, operation_id, executor_role, key_id
    ) VALUES (
      v_auth.authorization_id, v_auth.story_id, v_auth.nonce, v_auth.candidate_sha256,
      v_auth.package_sha256, v_now,
      v_auth.signer_identity || ' via ' || session_user,
      v_op.operation_id, session_user, v_auth.key_id
    );

    UPDATE public.verified_release_authorizations
       SET consumed_at = v_now,
           consumer_operation_id = v_op.operation_id
     WHERE authorization_id = v_auth.authorization_id;

    UPDATE public.stories
       SET slug                      = COALESCE(v_payload->>'slug', v_story.slug),
           title                     = COALESCE(v_payload->>'title', v_story.title),
           headline                  = COALESCE(v_payload->>'headline', ''),
           summary                   = COALESCE(v_payload->>'summary', ''),
           hero_image                = COALESCE(v_payload->>'heroImage', ''),
           hero_image_alt            = v_payload->>'heroImageAlt',
           hero_image_is_decorative  = COALESCE((v_payload->>'heroImageIsDecorative')::boolean, false),
           author                    = COALESCE(v_payload->>'author', ''),
           category                  = COALESCE(v_payload->>'category', ''),
           tags                      = ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'tags', '[]'::jsonb))),
           blocks                    = COALESCE(v_payload->'blocks', '[]'::jsonb),
           sources                   = COALESCE(v_payload->'sources', '[]'::jsonb),
           claims                    = COALESCE(v_payload->'claims', '[]'::jsonb),
           timeline                  = COALESCE(v_payload->'timeline', '[]'::jsonb),
           faq                       = COALESCE(v_payload->'faq', '[]'::jsonb),
           charts                    = COALESCE(v_payload->'charts', '[]'::jsonb),
           related_story_ids         = ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'relatedStoryIds', '[]'::jsonb))),
           related_entity_ids        = ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'relatedEntityIds', '[]'::jsonb))),
           related_topic_ids         = ARRAY(SELECT jsonb_array_elements_text(COALESCE(v_payload->'relatedTopicIds', '[]'::jsonb))),
           evidence_score            = COALESCE((v_payload->>'evidenceScore')::real, 0),
           reading_time              = COALESCE((v_payload->>'readingTime')::int, 0),
           status                    = 'published'::public.story_status,
           published_at              = v_now,
           updated_at                = v_now,
           updated_by                = NULL,
           content_fingerprint       = 'sha256:' || v_digest,
           publication_authorization_id = v_auth.authorization_id,
           authorized_candidate_sha256  = v_auth.candidate_sha256,
           authorized_package_sha256    = v_auth.package_sha256,
           authorization_consumed_at    = v_now
     WHERE id = v_op.story_id;

    IF v_op.schedule_id IS NOT NULL THEN
      UPDATE public.editorial_schedule
         SET status = 'published',
             published_at = v_now,
             updated_at = v_now,
             publication_authorization_id = v_auth.authorization_id,
             published_by = v_auth.signer_identity
       WHERE id = v_op.schedule_id;
    END IF;

    v_triggered_by := CASE WHEN v_op.schedule_id IS NOT NULL THEN 'cron' ELSE 'manual' END;

    v_gate_checks := jsonb_build_array(
      jsonb_build_object('name', 'immutable_candidate_snapshot', 'passed', true, 'candidate_id', v_cand.candidate_id, 'candidate_sha256', v_digest),
      jsonb_build_object('name', 'quarantine_check', 'passed', true),
      jsonb_build_object('name', 'workflow_stage_check', 'passed', true, 'prior_stage', v_story.status),
      jsonb_build_object('name', 'gold_standard_review', 'passed', true, 'completed_phases', 7),
      jsonb_build_object('name', 'candidate_fingerprint_binding', 'passed', true, 'fingerprint', v_story.content_fingerprint),
      jsonb_build_object('name', 'evidence_vault_archive_ids', 'passed', true),
      jsonb_build_object('name', 'human_eic_authorization', 'passed', true, 'authorization_id', v_auth.authorization_id, 'key_id', v_auth.key_id, 'signer', v_auth.signer_identity),
      jsonb_build_object('name', 'key_revocation_window', 'passed', true, 'registry_version', v_key.registry_version),
      jsonb_build_object('name', 'schedule_consistency', 'passed', true, 'schedule_id', v_op.schedule_id),
      jsonb_build_object('name', 'executor_attribution', 'passed', true, 'executor_role', session_user)
    );

    INSERT INTO public.publication_gate_log (
      story_id, schedule_id, gate_result, checks, checked_at, published_at,
      triggered_by, operator_id
    ) VALUES (
      v_op.story_id, v_op.schedule_id, 'pass', v_gate_checks, v_now, v_now,
      v_triggered_by, v_auth.signer_identity
    );

    v_result := jsonb_build_object(
      'success', true,
      'operation_id', v_op.operation_id,
      'operation_key', v_op.operation_key,
      'story_id', v_op.story_id,
      'schedule_id', v_op.schedule_id,
      'published_at', v_now,
      'authorization_id', v_auth.authorization_id,
      'candidate_id', v_cand.candidate_id,
      'candidate_sha256', v_digest,
      'human_authorizer', v_auth.signer_identity,
      'executor_role', session_user,
      'triggered_by', v_triggered_by
    );

    UPDATE public.publication_operations
       SET status = 'published',
           completed_at = v_now,
           published_at = v_now,
           result = v_result
     WHERE operation_id = v_op.operation_id;

    INSERT INTO public.publication_audit_events (
      event_type, actor_role, session_role, story_id, operation_id,
      authorization_id, candidate_sha256, detail
    ) VALUES (
      'publication_executed', 'publisher_worker', session_user, v_op.story_id,
      v_op.operation_id, v_auth.authorization_id, v_digest,
      jsonb_build_object(
        'candidate_id', v_cand.candidate_id,
        'schedule_id', v_op.schedule_id,
        'human_authorizer', v_auth.signer_identity,
        'key_id', v_auth.key_id,
        'registry_version', v_key.registry_version
      )
    );

    RETURN v_result;
  EXCEPTION
    WHEN SQLSTATE '23514' OR SQLSTATE '23505' OR SQLSTATE '22P02'
      OR SQLSTATE 'P0002' OR SQLSTATE '23503' THEN
      -- Deterministic business rejection: record it durably so a replay returns
      -- the same outcome instead of re-evaluating (and possibly racing).
      v_result := jsonb_build_object(
        'success', false,
        'operation_id', v_op.operation_id,
        'operation_key', v_op.operation_key,
        'story_id', v_op.story_id,
        'schedule_id', v_op.schedule_id,
        'code', SQLSTATE,
        'detail', SQLERRM,
        'rejected_at', v_now
      );

      UPDATE public.publication_operations
         SET status = 'rejected',
             completed_at = v_now,
             failure_code = SQLSTATE,
             failure_detail = SQLERRM,
             result = v_result
       WHERE operation_id = v_op.operation_id;

      INSERT INTO public.publication_gate_log (
        story_id, schedule_id, gate_result, checks, checked_at, published_at,
        triggered_by, operator_id
      ) VALUES (
        v_op.story_id, v_op.schedule_id, 'fail',
        jsonb_build_array(jsonb_build_object(
          'name', 'publication_gate', 'passed', false,
          'code', SQLSTATE, 'detail', SQLERRM
        )),
        v_now, NULL,
        CASE WHEN v_op.schedule_id IS NOT NULL THEN 'cron' ELSE 'manual' END,
        v_auth.signer_identity
      );

      INSERT INTO public.publication_audit_events (
        event_type, actor_role, session_role, story_id, operation_id,
        authorization_id, candidate_sha256, detail
      ) VALUES (
        'publication_rejected', 'publisher_worker', session_user, v_op.story_id,
        v_op.operation_id, v_op.authorization_id, NULL,
        jsonb_build_object('code', SQLSTATE, 'detail', SQLERRM)
      );

      RETURN v_result;
  END;
END;
$fn$;

COMMENT ON FUNCTION public.fn_execute_publication(UUID) IS
  'Sole publication authority. SECURITY DEFINER owned by publication_security_owner. Derives all identity from the durable operation, authorization and key registry.';

-- ─── 11. Privilege reconstruction ─────────────────────────────────────────────

-- 11a. Remove the over-broad 035 grants on authorization/token tables.
REVOKE ALL ON TABLE public.verified_release_authorizations
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;
REVOKE ALL ON TABLE public.consumed_release_authorizations
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;
REVOKE ALL ON TABLE public.publication_tokens
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;

REVOKE ALL ON TABLE public.eic_signing_keys
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;
REVOKE ALL ON TABLE public.publication_candidates
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;
REVOKE ALL ON TABLE public.publication_operations
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;
REVOKE ALL ON TABLE public.publication_audit_events
  FROM PUBLIC, anon, authenticated, service_role, authenticator, publisher_worker, publication_broker;

-- 11b. Broker: may register immutable candidates, verified authorizations and
--      operations. It can never set story/schedule state or execute publication.
GRANT SELECT, INSERT ON TABLE public.publication_candidates TO publication_broker;
GRANT SELECT, INSERT ON TABLE public.verified_release_authorizations TO publication_broker;
GRANT SELECT, INSERT ON TABLE public.publication_operations TO publication_broker;
GRANT SELECT ON TABLE public.consumed_release_authorizations TO publication_broker;
GRANT SELECT ON TABLE public.eic_signing_keys TO publication_broker;
GRANT SELECT ON TABLE public.publication_audit_events TO publication_broker;
GRANT SELECT ON TABLE public.stories TO publication_broker;
GRANT SELECT ON TABLE public.editorial_schedule TO publication_broker;
GRANT SELECT ON TABLE public.publication_gate_log TO publication_broker;

-- Authorizations may only be revoked, never re-bound.
GRANT UPDATE (is_revoked, revoked_at, revoked_reason)
  ON TABLE public.verified_release_authorizations TO publication_broker;

-- 11c. Execution worker: may read the operation feed and execute the executor.
--      It receives no INSERT/UPDATE/DELETE on stories, schedules or ledgers.
GRANT SELECT ON TABLE public.publication_operations TO publisher_worker;
GRANT SELECT ON TABLE public.verified_release_authorizations TO publisher_worker;
GRANT SELECT ON TABLE public.publication_candidates TO publisher_worker;
GRANT SELECT ON TABLE public.eic_signing_keys TO publisher_worker;
GRANT SELECT ON TABLE public.consumed_release_authorizations TO publisher_worker;
GRANT SELECT ON TABLE public.publication_gate_log TO publisher_worker;

-- 11d. Key registry lifecycle administration (human-controlled credential only).
GRANT SELECT, INSERT ON TABLE public.eic_signing_keys TO eic_key_registry_admin;
GRANT UPDATE (status, revoked_at, revocation_reason)
  ON TABLE public.eic_signing_keys TO eic_key_registry_admin;

-- 11e. Legacy capability-token table: retained for the app-side guard only, and
--      reduced from ALL to the minimum the non-authoritative guard needs.
GRANT SELECT, INSERT, UPDATE ON TABLE public.publication_tokens TO service_role;

-- 11f. Read visibility retained for the app; no write authority over ledgers.
GRANT SELECT ON TABLE public.consumed_release_authorizations TO service_role;
GRANT SELECT ON TABLE public.publication_operations TO service_role;
GRANT SELECT ON TABLE public.publication_candidates TO service_role;
GRANT SELECT ON TABLE public.eic_signing_keys TO service_role;

-- 11g. Audit + gate logs become append-only for application roles.
-- APPROVED_DESTRUCTIVE: TB-NOS-MIGRATION-035-TRUST-BOUNDARY-RECONSTRUCTION-003 — the
-- TRUNCATE keyword below appears only inside REVOKE statements (privilege removal;
-- no rows or tables are deleted).
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.publication_gate_log
  FROM anon, authenticated, service_role, authenticator;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit.story_versions
  FROM anon, authenticated, service_role, authenticator;
GRANT SELECT, INSERT ON TABLE public.publication_gate_log TO service_role;

-- 11h. Strip DDL-ish privileges that app roles never need.
REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE public.stories
  FROM anon, authenticated, service_role, authenticator;
REVOKE TRUNCATE, TRIGGER, REFERENCES ON TABLE public.editorial_schedule
  FROM anon, authenticated, service_role, authenticator;

-- 11i. RLS policies for the new broker/worker-owned tables. The table owner
--      (publication_security_owner) bypasses RLS by ownership.
DROP POLICY IF EXISTS broker_candidates ON public.publication_candidates;
CREATE POLICY broker_candidates ON public.publication_candidates
  FOR ALL TO publication_broker USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_operations ON public.publication_operations;
CREATE POLICY broker_operations ON public.publication_operations
  FOR ALL TO publication_broker USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS worker_operations_read ON public.publication_operations;
CREATE POLICY worker_operations_read ON public.publication_operations
  FOR SELECT TO publisher_worker USING (true);
-- The executor re-hashes the stored snapshot immediately before consumption.
-- Without a read policy, RLS silently hides the candidate row and a valid
-- publication fails closed as "operation unbound".
DROP POLICY IF EXISTS worker_candidates_read ON public.publication_candidates;
CREATE POLICY worker_candidates_read ON public.publication_candidates
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS broker_keys_read ON public.eic_signing_keys;
CREATE POLICY broker_keys_read ON public.eic_signing_keys
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS worker_keys_read ON public.eic_signing_keys;
CREATE POLICY worker_keys_read ON public.eic_signing_keys
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS admin_keys_all ON public.eic_signing_keys;
CREATE POLICY admin_keys_all ON public.eic_signing_keys
  FOR ALL TO eic_key_registry_admin USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_audit_read ON public.publication_audit_events;
CREATE POLICY broker_audit_read ON public.publication_audit_events
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS broker_vra_select ON public.verified_release_authorizations;
CREATE POLICY broker_vra_select ON public.verified_release_authorizations
  FOR SELECT TO publication_broker USING (decision = 'authorize_release');
DROP POLICY IF EXISTS broker_vra_insert ON public.verified_release_authorizations;
CREATE POLICY broker_vra_insert ON public.verified_release_authorizations
  FOR INSERT TO publication_broker WITH CHECK (decision = 'authorize_release');
DROP POLICY IF EXISTS broker_vra_revoke ON public.verified_release_authorizations;
CREATE POLICY broker_vra_revoke ON public.verified_release_authorizations
  FOR UPDATE TO publication_broker
  USING (COALESCE(is_revoked, false) = false AND consumed_at IS NULL)
  WITH CHECK (is_revoked IS TRUE);
DROP POLICY IF EXISTS broker_consumed_select ON public.consumed_release_authorizations;
CREATE POLICY broker_consumed_select ON public.consumed_release_authorizations
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS worker_vra_select ON public.verified_release_authorizations;
CREATE POLICY worker_vra_select ON public.verified_release_authorizations
  FOR SELECT TO publisher_worker USING (decision = 'authorize_release');
DROP POLICY IF EXISTS worker_consumed_select ON public.consumed_release_authorizations;
CREATE POLICY worker_consumed_select ON public.consumed_release_authorizations
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS broker_gate_log_read ON public.publication_gate_log;
CREATE POLICY broker_gate_log_read ON public.publication_gate_log
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS worker_gate_log_read ON public.publication_gate_log;
CREATE POLICY worker_gate_log_read ON public.publication_gate_log
  FOR SELECT TO publisher_worker USING (true);

-- 11j. The SECURITY DEFINER execution role is not the owner of the long-lived
--      content tables, so RLS applies to it. Give it explicit, narrow policies
--      on exactly the rows it must read and write inside the executor. Without
--      these, a correctly-constructed publication would fail closed with
--      "story does not exist" — a false negative that hides real errors.
DROP POLICY IF EXISTS publication_owner_stories ON public.stories;
CREATE POLICY publication_owner_stories ON public.stories
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_schedule ON public.editorial_schedule;
CREATE POLICY publication_owner_schedule ON public.editorial_schedule
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_gate_log ON public.publication_gate_log;
CREATE POLICY publication_owner_gate_log ON public.publication_gate_log
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_vra ON public.verified_release_authorizations;
CREATE POLICY publication_owner_vra ON public.verified_release_authorizations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_cra ON public.consumed_release_authorizations;
CREATE POLICY publication_owner_cra ON public.consumed_release_authorizations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_candidates ON public.publication_candidates;
CREATE POLICY publication_owner_candidates ON public.publication_candidates
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_operations ON public.publication_operations;
CREATE POLICY publication_owner_operations ON public.publication_operations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_keys ON public.eic_signing_keys;
CREATE POLICY publication_owner_keys ON public.eic_signing_keys
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS publication_owner_audit ON public.publication_audit_events;
CREATE POLICY publication_owner_audit ON public.publication_audit_events
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

-- ─── 12. Function ownership and execution grants ──────────────────────────────
ALTER FUNCTION public.fn_execute_publication(UUID) OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_stories_publication_fence() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_stories_publication_binding_guard() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_editorial_schedule_publication_fence() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_publication_candidates_guard() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_publication_candidates_bind() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_verified_release_authorizations_guard() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_eic_signing_keys_guard() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_eic_signing_keys_audit() OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_mod_pow(NUMERIC, NUMERIC, NUMERIC) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_le_bytes_to_num(BYTEA) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_point_decompress(BYTEA) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_point_add(NUMERIC[], NUMERIC[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_scalar_mul(NUMERIC, NUMERIC[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_is_prime_subgroup_point(NUMERIC[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_decode_spki_pem(TEXT) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_decode_signature(TEXT) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_verify_ed25519(BYTEA, TEXT, TEXT) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_verify_release_authorization_crypto(
  public.verified_release_authorizations, public.eic_signing_keys, public.publication_candidates
) OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_verified_release_authorizations_ed25519_verify() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_consumed_release_authorizations_ed25519_verify() OWNER TO publication_security_owner;

REVOKE ALL ON FUNCTION public.fn_ed25519_mod_pow(NUMERIC, NUMERIC, NUMERIC) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_le_bytes_to_num(BYTEA) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_point_decompress(BYTEA) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_point_add(NUMERIC[], NUMERIC[]) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_scalar_mul(NUMERIC, NUMERIC[]) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_is_prime_subgroup_point(NUMERIC[]) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_decode_spki_pem(TEXT) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_ed25519_decode_signature(TEXT) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_verify_ed25519(BYTEA, TEXT, TEXT) FROM PUBLIC, anon, authenticated, authenticator;
REVOKE ALL ON FUNCTION public.fn_verify_release_authorization_crypto(
  public.verified_release_authorizations, public.eic_signing_keys, public.publication_candidates
) FROM PUBLIC, anon, authenticated, authenticator, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.trg_verified_release_authorizations_ed25519_verify() FROM PUBLIC, anon, authenticated, authenticator, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.trg_consumed_release_authorizations_ed25519_verify() FROM PUBLIC, anon, authenticated, authenticator, service_role, publication_broker, publisher_worker;

GRANT EXECUTE ON FUNCTION public.fn_verify_ed25519(BYTEA, TEXT, TEXT)
  TO publication_security_owner, publication_broker, publisher_worker, service_role;
GRANT EXECUTE ON FUNCTION public.fn_verify_release_authorization_crypto(
  public.verified_release_authorizations, public.eic_signing_keys, public.publication_candidates
) TO publication_security_owner;

-- The owner role needs the table privileges exercised inside SECURITY DEFINER
-- bodies. These are intentionally absent for every application-facing role.
GRANT SELECT, UPDATE ON TABLE public.stories TO publication_security_owner;
GRANT SELECT, UPDATE ON TABLE public.editorial_schedule TO publication_security_owner;
GRANT SELECT, UPDATE ON TABLE public.verified_release_authorizations TO publication_security_owner;
GRANT SELECT, INSERT ON TABLE public.consumed_release_authorizations TO publication_security_owner;
GRANT SELECT ON TABLE public.publication_candidates TO publication_security_owner;
GRANT SELECT ON TABLE public.eic_signing_keys TO publication_security_owner;
GRANT SELECT, INSERT, UPDATE ON TABLE public.publication_operations TO publication_security_owner;
GRANT SELECT, INSERT ON TABLE public.publication_gate_log TO publication_security_owner;
GRANT SELECT, INSERT ON TABLE public.publication_audit_events TO publication_security_owner;
-- The audit table's identity sequence is not reassigned by ALTER TABLE OWNER,
-- so the execution role needs an explicit sequence grant.
GRANT USAGE, SELECT ON SEQUENCE public.publication_audit_events_id_seq TO publication_security_owner;

REVOKE ALL ON FUNCTION public.fn_execute_publication(UUID)
  FROM PUBLIC, anon, authenticated, authenticator, service_role,
       publication_broker, eic_key_registry_admin;
GRANT EXECUTE ON FUNCTION public.fn_execute_publication(UUID) TO publisher_worker;

-- ─── 13. Explicitly deny the legacy universal service credential ──────────────
-- service_role keeps normal content/editorial privileges, but the publication
-- authority tables above are the capability boundary. Any attempt to reproduce
-- authority through service_role fails at the table/trigger/function layer.
REVOKE ALL ON FUNCTION public.fn_execute_publication(UUID) FROM service_role;

-- ─── 14. Schema cache hint (PostgREST) ────────────────────────────────────────
NOTIFY pgrst, 'reload schema';