-- ─── Migration 038 (Revised): Authoritative Claim Audit Ledger & Atomic Human Approval ──────
--
-- Module: Editorial Operating System / Newsroom Persistence
-- Governing Contract: TB-NEWSROOM-UI-002E Database Integration, Identity Binding & Audit Integrity Closure
-- Target Schemas: newsroom, audit
--
-- PREPARED MIGRATION ASSET — STAGING CANONICAL IMPLEMENTATION (REVISED)
-- Strict Invariants:
--   1. Pure append-only audit trail: DELETE, UPDATE, and TRUNCATE are permanently prohibited by triggers.
--   2. Genuine claim-level CAS on newsroom.claim_records: missing claim fails closed (TB003);
--      stale or omitted version returns TBC01; successful writes increment version.
--   3. Complete transactional atomicity: authority check -> claim existence check -> row lock (FOR UPDATE)
--      -> CAS version check -> persistent claim state update -> immutable audit insert -> activity log.
--      Failure at any step rolls back the complete transaction.
--   4. Cryptographic canonical request digests: validates story, claim, decision, reviewer, role,
--      evidence hash, notes, and expected version. Identical replay returns original; conflicting throws TBC02.
--   5. UUID-based event identifiers with key_version recording.
--   6. Revocation is an append-only superseding event that updates claim state to 'Needs Verification';
--      double-revocation fails closed with TB005.
--   7. Least privilege containment: RPC execution REVOKED from PUBLIC, anon, authenticated; granted to service_role.
--   8. Activity log contract: uses actual audit.activity_log columns and valid enum_type values ('claim:verified', 'claim:revoked').

-- 1. Ensure target schemas exist
CREATE SCHEMA IF NOT EXISTS newsroom;
CREATE SCHEMA IF NOT EXISTS audit;

GRANT USAGE ON SCHEMA newsroom TO authenticated, service_role;
GRANT USAGE ON SCHEMA audit TO authenticated, service_role;

-- Ensure audit.activity_log event_type enum supports claim events
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'event_type' AND n.nspname = 'public'
  ) THEN
    CREATE TYPE public.event_type AS ENUM ('claim:verified', 'claim:revoked');
  ELSE
    BEGIN
      ALTER TYPE public.event_type ADD VALUE IF NOT EXISTS 'claim:verified';
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER TYPE public.event_type ADD VALUE IF NOT EXISTS 'claim:revoked';
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;

-- 1b. Create newsroom.editor_in_chief_authority table (Protected Singleton Authority Record)
-- Enforces that exactly one human Editor-in-Chief can exist and exercise editorial sign-off.
CREATE TABLE IF NOT EXISTS newsroom.editor_in_chief_authority (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'editor_in_chief',
  is_active BOOLEAN NOT NULL DEFAULT true,
  singleton_guard BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_singleton_eic_guard CHECK (singleton_guard = true)
);

-- Unique index on singleton_guard guarantees at most one row can ever exist
CREATE UNIQUE INDEX IF NOT EXISTS uq_eic_singleton_row 
  ON newsroom.editor_in_chief_authority (singleton_guard);

-- Seed the single canonical human Editor-in-Chief (Nitin Sharma)
INSERT INTO newsroom.editor_in_chief_authority (id, email, role, is_active, singleton_guard)
VALUES ('b1e919c2-ffdb-4664-aa00-b23c8a0a1417', 'hello@thebreakdown.in', 'editor_in_chief', true, true)
ON CONFLICT (id) DO UPDATE
  SET email = EXCLUDED.email, is_active = true, singleton_guard = true, updated_at = now();

REVOKE ALL ON TABLE newsroom.editor_in_chief_authority FROM PUBLIC, anon;
GRANT SELECT ON TABLE newsroom.editor_in_chief_authority TO authenticated, service_role;

-- 1c. Helper Function for RLS: check if caller is active Editor-in-Chief
CREATE OR REPLACE FUNCTION newsroom.is_active_editor_in_chief(p_uid UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = newsroom, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM newsroom.editor_in_chief_authority
    WHERE id = p_uid AND is_active = true
  );
$$;

REVOKE ALL ON FUNCTION newsroom.is_active_editor_in_chief(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION newsroom.is_active_editor_in_chief(UUID) TO authenticated, service_role;

-- 2. Create newsroom.claim_records table (Authoritative Mutable Claim State with Versioning)
CREATE TABLE IF NOT EXISTS newsroom.claim_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  story_id TEXT NOT NULL,
  claim_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Needs Verification',
  version INTEGER NOT NULL DEFAULT 1,
  checked_by UUID REFERENCES auth.users(id),
  checked_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT uq_newsroom_claim_record UNIQUE (story_id, claim_id),
  CONSTRAINT chk_claim_record_status 
    CHECK (status IN ('Verified', 'Partially Verified', 'Needs Verification', 'Unsupported'))
);

CREATE INDEX IF NOT EXISTS idx_claim_records_lookup 
  ON newsroom.claim_records (story_id, claim_id);
CREATE INDEX IF NOT EXISTS idx_claim_records_status 
  ON newsroom.claim_records (status);

-- 3. Create newsroom.authoritative_claim_audits table (Immutable Event Ledger)
CREATE TABLE IF NOT EXISTS newsroom.authoritative_claim_audits (
  audit_id TEXT PRIMARY KEY, -- 'aud-eos-' || UUID
  claim_id TEXT NOT NULL,
  story_id TEXT NOT NULL,
  reviewer_id UUID NOT NULL REFERENCES auth.users(id),
  reviewer_role TEXT NOT NULL,
  review_timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  evidence_snapshot_hash TEXT NOT NULL,
  decision TEXT NOT NULL, -- 'verified' | 'rejected' | 'revocation'
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'revoked' | 'superseded'
  supersedes_audit_id TEXT REFERENCES newsroom.authoritative_claim_audits(audit_id),
  revoked_reason TEXT,
  integrity_digest TEXT NOT NULL,
  key_version TEXT NOT NULL DEFAULT 'v1',
  idempotency_key TEXT,
  request_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_audit_decision CHECK (decision IN ('verified', 'rejected', 'revocation')),
  CONSTRAINT chk_audit_status CHECK (status IN ('active', 'revoked', 'superseded')),
  CONSTRAINT chk_audit_reviewer_role CHECK (reviewer_role IN ('editor_in_chief', 'managing_editor', 'senior_editor', 'owner')),
  CONSTRAINT uq_authoritative_claim_audits_idemp UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_authoritative_audits_lookup 
  ON newsroom.authoritative_claim_audits (story_id, claim_id);
CREATE INDEX IF NOT EXISTS idx_authoritative_audits_reviewer 
  ON newsroom.authoritative_claim_audits (reviewer_id);
CREATE INDEX IF NOT EXISTS idx_authoritative_audits_supersedes 
  ON newsroom.authoritative_claim_audits (supersedes_audit_id);
CREATE INDEX IF NOT EXISTS idx_authoritative_audits_request_digest 
  ON newsroom.authoritative_claim_audits (request_digest);
-- Concurrency invariant: only one active revocation can supersede an audit record
CREATE UNIQUE INDEX IF NOT EXISTS uq_authoritative_audits_single_revocation
  ON newsroom.authoritative_claim_audits (supersedes_audit_id)
  WHERE decision = 'revocation';

-- 4. Strictly Append-Only Immutability Trigger (Prohibits DELETE, UPDATE, and TRUNCATE)
CREATE OR REPLACE FUNCTION newsroom.fn_enforce_audit_immutability()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Audit records are permanently immutable; DELETE is strictly prohibited.'
      USING ERRCODE = 'TB001';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Audit records are permanently immutable; UPDATE is strictly prohibited. Revocations must be recorded as append-only superseding events.'
      USING ERRCODE = 'TB002';
  END IF;

  -- APPROVED_DESTRUCTIVE: TB-NEWSROOM-UI-002G Trigger permanently blocking TRUNCATE on authoritative audit records
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Audit records are permanently immutable; TRUNCATE is strictly prohibited.'
      USING ERRCODE = 'TB006';
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_immutability ON newsroom.authoritative_claim_audits;
CREATE TRIGGER trg_audit_immutability
BEFORE UPDATE OR DELETE ON newsroom.authoritative_claim_audits
FOR EACH ROW EXECUTE FUNCTION newsroom.fn_enforce_audit_immutability();

DROP TRIGGER IF EXISTS trg_audit_immutability_truncate ON newsroom.authoritative_claim_audits;
CREATE TRIGGER trg_audit_immutability_truncate
BEFORE TRUNCATE ON newsroom.authoritative_claim_audits
FOR EACH STATEMENT EXECUTE FUNCTION newsroom.fn_enforce_audit_immutability();

-- 5. Row-Level Security Configuration
ALTER TABLE newsroom.editor_in_chief_authority ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.claim_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.authoritative_claim_audits ENABLE ROW LEVEL SECURITY;

-- editor_in_chief_authority RLS: Editor can view their own authority row
DROP POLICY IF EXISTS p_select_eic_authority ON newsroom.editor_in_chief_authority;
CREATE POLICY p_select_eic_authority ON newsroom.editor_in_chief_authority
  FOR SELECT TO authenticated USING (
    auth.uid() = id
  );

-- claim_records RLS: authenticated access restricted strictly to the authorized Editor-in-Chief
DROP POLICY IF EXISTS p_select_claims ON newsroom.claim_records;
CREATE POLICY p_select_claims ON newsroom.claim_records
  FOR SELECT TO authenticated USING (
    newsroom.is_active_editor_in_chief(auth.uid())
  );

DROP POLICY IF EXISTS p_mod_claims ON newsroom.claim_records;
CREATE POLICY p_mod_claims ON newsroom.claim_records
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- authoritative_claim_audits RLS: authenticated access restricted strictly to the authorized Editor-in-Chief
DROP POLICY IF EXISTS p_select_claim_audits ON newsroom.authoritative_claim_audits;
CREATE POLICY p_select_claim_audits ON newsroom.authoritative_claim_audits
  FOR SELECT TO authenticated USING (
    newsroom.is_active_editor_in_chief(auth.uid())
  );

DROP POLICY IF EXISTS p_mod_claim_audits ON newsroom.authoritative_claim_audits;
CREATE POLICY p_mod_claim_audits ON newsroom.authoritative_claim_audits
  FOR INSERT TO service_role WITH CHECK (true);

-- 6. Helper Function: Register Claim Record if Missing (Constrained Registration)
-- Constrained invariant: newly registered records strictly start as 'Needs Verification' with version 1.
-- Validates story-claim association against editorial.story_claims if present.
CREATE OR REPLACE FUNCTION newsroom.fn_register_claim_record(
  p_story_id TEXT,
  p_claim_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, audit, editorial, public, extensions
AS $$
DECLARE
  v_rec newsroom.claim_records%ROWTYPE;
BEGIN
  -- Validate story-claim association in editorial.story_claims if table exists
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'editorial' AND table_name = 'story_claims') THEN
    IF NOT EXISTS (
      SELECT 1 
      FROM editorial.story_claims sc
      JOIN public.stories s ON s.id = sc.story_id
      LEFT JOIN editorial.claims c ON c.id = sc.claim_id
      WHERE (s.id::text = p_story_id OR s.slug = p_story_id)
        AND (sc.claim_id::text = p_claim_id OR (c.id IS NOT NULL AND c.id::text = p_claim_id))
    ) THEN
      RAISE EXCEPTION 'Claim % is not associated with story % in editorial.story_claims.', p_claim_id, p_story_id
        USING ERRCODE = 'TB007';
    END IF;
  END IF;

  INSERT INTO newsroom.claim_records (story_id, claim_id, status, version)
  VALUES (p_story_id, p_claim_id, 'Needs Verification', 1)
  ON CONFLICT (story_id, claim_id) DO UPDATE
  SET updated_at = now()
  RETURNING * INTO v_rec;

  RETURN jsonb_build_object(
    'success', true,
    'story_id', v_rec.story_id,
    'claim_id', v_rec.claim_id,
    'status', v_rec.status,
    'version', v_rec.version
  );
END;
$$;

-- 7. Authoritative Atomic Claim Approval RPC Function
CREATE OR REPLACE FUNCTION newsroom.fn_record_human_claim_approval(
  p_story_id TEXT,
  p_claim_id TEXT,
  p_status TEXT,
  p_reviewer_id UUID,
  p_reviewer_role TEXT,
  p_evidence_hash TEXT,
  p_integrity_digest TEXT,
  p_notes TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_expected_version INTEGER DEFAULT NULL,
  p_audit_id TEXT DEFAULT NULL,
  p_review_timestamp TIMESTAMPTZ DEFAULT now(),
  p_key_version TEXT DEFAULT 'v1'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, audit, editorial, public, extensions
AS $$
DECLARE
  v_decision TEXT;
  v_request_digest TEXT;
  v_existing_audit newsroom.authoritative_claim_audits%ROWTYPE;
  v_claim newsroom.claim_records%ROWTYPE;
  v_new_version INTEGER;
  v_audit_id TEXT;
BEGIN
  -- Step 1: Validate Authenticated Editorial Authority against singleton EIC authority
  IF p_reviewer_role NOT IN ('editor_in_chief', 'managing_editor', 'senior_editor', 'owner') THEN
    RAISE EXCEPTION 'Caller role % is not authorized for human claim sign-off.', p_reviewer_role
      USING ERRCODE = 'TBC04';
  END IF;

  IF auth.uid() IS NOT NULL AND auth.uid() != p_reviewer_id THEN
    RAISE EXCEPTION 'Caller identity % does not match asserted reviewer identity %.', auth.uid(), p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  -- Enforce reviewer identity exists in auth.users
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_reviewer_id) THEN
    RAISE EXCEPTION 'Asserted reviewer % does not exist in auth.users.', p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  -- Enforce reviewer identity and role match active singleton authority in newsroom.editor_in_chief_authority
  IF NOT EXISTS (
    SELECT 1 FROM newsroom.editor_in_chief_authority
    WHERE id = p_reviewer_id AND role = p_reviewer_role AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Asserted reviewer % with role % does not match active authority in newsroom.editor_in_chief_authority.', p_reviewer_id, p_reviewer_role
      USING ERRCODE = 'TBC03';
  END IF;

  -- Step 1b: Validate story-claim association in editorial.story_claims if table exists
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'editorial' AND table_name = 'story_claims') THEN
    IF NOT EXISTS (
      SELECT 1 
      FROM editorial.story_claims sc
      JOIN public.stories s ON s.id = sc.story_id
      LEFT JOIN editorial.claims c ON c.id = sc.claim_id
      WHERE (s.id::text = p_story_id OR s.slug = p_story_id)
        AND (sc.claim_id::text = p_claim_id OR (c.id IS NOT NULL AND c.id::text = p_claim_id))
    ) THEN
      RAISE EXCEPTION 'Claim % is not associated with story % in editorial.story_claims.', p_claim_id, p_story_id
        USING ERRCODE = 'TB007';
    END IF;
  END IF;

  -- Validate Mandatory Expected Version (Compare-And-Swap)
  IF p_expected_version IS NULL THEN
    RAISE EXCEPTION 'Concurrency violation: expected_version is mandatory for claim approvals.'
      USING ERRCODE = 'TBC01';
  END IF;

  v_decision := CASE WHEN p_status = 'Verified' THEN 'verified' ELSE 'rejected' END;

  -- Step 2: Compute Canonical Request Digest
  v_request_digest := encode(
    digest(
      p_story_id || '|' ||
      p_claim_id || '|' ||
      v_decision || '|' ||
      p_reviewer_id::text || '|' ||
      p_reviewer_role || '|' ||
      p_evidence_hash || '|' ||
      coalesce(p_notes, '') || '|' ||
      p_expected_version::text,
      'sha256'
    ),
    'hex'
  );

  -- Step 3: Strict Idempotency Check (Fast Path before Row Lock)
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing_audit
    FROM newsroom.authoritative_claim_audits
    WHERE idempotency_key = p_idempotency_key;

    IF FOUND THEN
      IF v_existing_audit.request_digest = v_request_digest THEN
        SELECT version INTO v_new_version
        FROM newsroom.claim_records
        WHERE story_id = p_story_id AND claim_id = p_claim_id;

        RETURN jsonb_build_object(
          'success', true,
          'idempotent_replay', true,
          'audit_id', v_existing_audit.audit_id,
          'claim_version', coalesce(v_new_version, 1),
          'status', p_status
        );
      ELSE
        RAISE EXCEPTION 'Idempotency conflict: key % already exists with conflicting request payload.', p_idempotency_key
          USING ERRCODE = 'TBC02';
      END IF;
    END IF;
  END IF;

  -- Step 4: Find and Lock Claim Record FOR UPDATE
  SELECT * INTO v_claim
  FROM newsroom.claim_records
  WHERE story_id = p_story_id AND claim_id = p_claim_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Claim record for story % and claim % does not exist in authoritative claim_records table.', p_story_id, p_claim_id
      USING ERRCODE = 'TB003';
  END IF;

  -- Step 5: Validate Expected Version (CAS Optimistic Concurrency Control)
  IF v_claim.version != p_expected_version THEN
    -- If a concurrent request with the identical idempotency key already committed while waiting for lock:
    IF p_idempotency_key IS NOT NULL THEN
      SELECT * INTO v_existing_audit
      FROM newsroom.authoritative_claim_audits
      WHERE idempotency_key = p_idempotency_key;

      IF FOUND THEN
        IF v_existing_audit.request_digest = v_request_digest THEN
          RETURN jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'audit_id', v_existing_audit.audit_id,
            'claim_version', v_claim.version,
            'status', p_status
          );
        ELSE
          RAISE EXCEPTION 'Idempotency conflict: key % already exists with conflicting request payload.', p_idempotency_key
            USING ERRCODE = 'TBC02';
        END IF;
      END IF;
    END IF;

    RAISE EXCEPTION 'Optimistic concurrency conflict: Claim version has changed from % to %.', p_expected_version, v_claim.version
      USING ERRCODE = 'TBC01';
  END IF;

  -- Step 6: Update Persistent Claim State and Increment Version
  v_new_version := v_claim.version + 1;

  UPDATE newsroom.claim_records
  SET
    status = p_status,
    version = v_new_version,
    checked_by = p_reviewer_id,
    checked_at = now(),
    notes = p_notes,
    updated_at = now()
  WHERE story_id = p_story_id AND claim_id = p_claim_id;

  -- Step 7: Mint and Insert Immutable Audit Record (Concurrency-Safe Idempotent Insert)
  v_audit_id := coalesce(p_audit_id, 'aud-eos-' || gen_random_uuid()::text);

  BEGIN
    INSERT INTO newsroom.authoritative_claim_audits (
      audit_id,
      claim_id,
      story_id,
      reviewer_id,
      reviewer_role,
      review_timestamp,
      evidence_snapshot_hash,
      decision,
      status,
      integrity_digest,
      key_version,
      idempotency_key,
      request_digest
    ) VALUES (
      v_audit_id,
      p_claim_id,
      p_story_id,
      p_reviewer_id,
      p_reviewer_role,
      coalesce(p_review_timestamp, now()),
      p_evidence_hash,
      v_decision,
      'active',
      p_integrity_digest,
      coalesce(p_key_version, 'v1'),
      p_idempotency_key,
      v_request_digest
    );
  EXCEPTION WHEN unique_violation THEN
    -- If concurrent execution inserted with the same idempotency key
    IF p_idempotency_key IS NOT NULL THEN
      SELECT * INTO v_existing_audit
      FROM newsroom.authoritative_claim_audits
      WHERE idempotency_key = p_idempotency_key;

      IF FOUND THEN
        IF v_existing_audit.request_digest = v_request_digest THEN
          SELECT version INTO v_new_version
          FROM newsroom.claim_records
          WHERE story_id = p_story_id AND claim_id = p_claim_id;

          RETURN jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'audit_id', v_existing_audit.audit_id,
            'claim_version', coalesce(v_new_version, 1),
            'status', p_status
          );
        ELSE
          RAISE EXCEPTION 'Idempotency conflict: key % already exists with conflicting request payload.', p_idempotency_key
            USING ERRCODE = 'TBC02';
        END IF;
      END IF;
    END IF;
    RAISE;
  END;

  -- Step 8: Record Immutable Activity in audit.activity_log if present
  IF to_regclass('audit.activity_log') IS NOT NULL THEN
    INSERT INTO audit.activity_log (
      event_type,
      entity_type,
      entity_id,
      entity_slug,
      user_id,
      metadata
    ) VALUES (
      'claim:verified'::public.event_type,
      'claim',
      p_claim_id,
      p_story_id,
      p_reviewer_id,
      jsonb_build_object(
        'story_id', p_story_id,
        'claim_id', p_claim_id,
        'status', p_status,
        'version', v_new_version,
        'audit_id', v_audit_id,
        'notes', p_notes
      )
    );
  END IF;

  -- Step 9: Return Committed Audit Reference & Version
  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'audit_id', v_audit_id,
    'claim_version', v_new_version,
    'status', p_status,
    'created_at', now()
  );
END;
$$;

-- 8. Authoritative Idempotent Revocation RPC Function
CREATE OR REPLACE FUNCTION newsroom.fn_revoke_human_claim_approval(
  p_audit_id TEXT,
  p_reason TEXT,
  p_reviewer_id UUID,
  p_reviewer_role TEXT,
  p_integrity_digest TEXT,
  p_idempotency_key TEXT DEFAULT NULL,
  p_revocation_audit_id TEXT DEFAULT NULL,
  p_revocation_timestamp TIMESTAMPTZ DEFAULT now(),
  p_key_version TEXT DEFAULT 'v1'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, audit, public, extensions
AS $$
DECLARE
  v_orig_record newsroom.authoritative_claim_audits%ROWTYPE;
  v_existing_revocation newsroom.authoritative_claim_audits%ROWTYPE;
  v_request_digest TEXT;
  v_new_audit_id TEXT;
  v_claim newsroom.claim_records%ROWTYPE;
BEGIN
  -- Step 1: Validate Authority
  IF p_reviewer_role NOT IN ('editor_in_chief', 'managing_editor', 'senior_editor', 'owner') THEN
    RAISE EXCEPTION 'Caller role % is not authorized for human claim revocation.', p_reviewer_role
      USING ERRCODE = 'TBC04';
  END IF;

  IF auth.uid() IS NOT NULL AND auth.uid() != p_reviewer_id THEN
    RAISE EXCEPTION 'Caller identity % does not match asserted reviewer identity %.', auth.uid(), p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  -- Enforce reviewer identity exists in auth.users
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_reviewer_id) THEN
    RAISE EXCEPTION 'Asserted reviewer % does not exist in auth.users.', p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  -- Enforce revoking reviewer identity and role match active singleton authority in newsroom.editor_in_chief_authority
  IF NOT EXISTS (
    SELECT 1 FROM newsroom.editor_in_chief_authority
    WHERE id = p_reviewer_id AND role = p_reviewer_role AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Revoking reviewer % with role % does not match active authority in newsroom.editor_in_chief_authority.', p_reviewer_id, p_reviewer_role
      USING ERRCODE = 'TBC03';
  END IF;

  -- Step 2: Compute Canonical Revocation Digest
  v_request_digest := encode(
    digest(
      p_audit_id || '|' ||
      p_reason || '|' ||
      p_reviewer_id::text || '|' ||
      p_reviewer_role,
      'sha256'
    ),
    'hex'
  );

  -- Step 3: Idempotency Check
  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing_revocation
    FROM newsroom.authoritative_claim_audits
    WHERE idempotency_key = p_idempotency_key;

    IF FOUND THEN
      IF v_existing_revocation.request_digest = v_request_digest AND v_existing_revocation.supersedes_audit_id = p_audit_id THEN
        RETURN jsonb_build_object(
          'success', true,
          'idempotent_replay', true,
          'audit_id', v_existing_revocation.audit_id,
          'supersedes_audit_id', p_audit_id,
          'claim_id', v_existing_revocation.claim_id,
          'story_id', v_existing_revocation.story_id,
          'decision', 'revocation',
          'status', 'revoked',
          'revoked_reason', v_existing_revocation.revoked_reason,
          'integrity_digest', v_existing_revocation.integrity_digest
        );
      ELSE
        RAISE EXCEPTION 'Idempotency conflict: revocation key % already exists with conflicting request payload.', p_idempotency_key
          USING ERRCODE = 'TBC02';
      END IF;
    END IF;
  END IF;

  -- Step 4: Find and Lock Original Audit Record FOR UPDATE
  SELECT * INTO v_orig_record
  FROM newsroom.authoritative_claim_audits
  WHERE audit_id = p_audit_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target audit record % not found for revocation.', p_audit_id
      USING ERRCODE = 'TB004';
  END IF;

  -- Step 5: Fail-Closed Double-Revocation Prevention
  IF EXISTS (
    SELECT 1 FROM newsroom.authoritative_claim_audits
    WHERE supersedes_audit_id = p_audit_id AND decision = 'revocation'
  ) OR v_orig_record.decision = 'revocation' THEN
    -- If a concurrent revocation with identical idempotency key already committed while waiting for lock:
    IF p_idempotency_key IS NOT NULL THEN
      SELECT * INTO v_existing_revocation
      FROM newsroom.authoritative_claim_audits
      WHERE idempotency_key = p_idempotency_key;

      IF FOUND THEN
        IF v_existing_revocation.request_digest = v_request_digest AND v_existing_revocation.supersedes_audit_id = p_audit_id THEN
          RETURN jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'audit_id', v_existing_revocation.audit_id,
            'supersedes_audit_id', p_audit_id,
            'claim_id', v_existing_revocation.claim_id,
            'story_id', v_existing_revocation.story_id,
            'decision', 'revocation',
            'status', 'revoked',
            'revoked_reason', v_existing_revocation.revoked_reason,
            'integrity_digest', v_existing_revocation.integrity_digest
          );
        ELSE
          RAISE EXCEPTION 'Idempotency conflict: revocation key % already exists with conflicting request payload.', p_idempotency_key
            USING ERRCODE = 'TBC02';
        END IF;
      END IF;
    END IF;

    RAISE EXCEPTION 'Target audit record % is already revoked (TB005).', p_audit_id
      USING ERRCODE = 'TB005';
  END IF;

  -- Step 6: Lock and Reset Claim Record in newsroom.claim_records (Fail closed if missing)
  SELECT * INTO v_claim
  FROM newsroom.claim_records
  WHERE story_id = v_orig_record.story_id AND claim_id = v_orig_record.claim_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Claim record for story % and claim % does not exist in authoritative claim_records table.', v_orig_record.story_id, v_orig_record.claim_id
      USING ERRCODE = 'TB003';
  END IF;

  UPDATE newsroom.claim_records
  SET
    status = 'Needs Verification',
    version = v_claim.version + 1,
    checked_by = NULL,
    checked_at = now(),
    notes = p_reason,
    updated_at = now()
  WHERE story_id = v_orig_record.story_id AND claim_id = v_orig_record.claim_id;

  -- Step 7: Mint Superseding Revocation Record (Append-Only, Concurrency-Safe Idempotent Insert)
  v_new_audit_id := coalesce(p_revocation_audit_id, 'aud-rev-' || gen_random_uuid()::text);

  BEGIN
    INSERT INTO newsroom.authoritative_claim_audits (
      audit_id,
      claim_id,
      story_id,
      reviewer_id,
      reviewer_role,
      review_timestamp,
      evidence_snapshot_hash,
      decision,
      status,
      supersedes_audit_id,
      revoked_reason,
      integrity_digest,
      key_version,
      idempotency_key,
      request_digest
    ) VALUES (
      v_new_audit_id,
      v_orig_record.claim_id,
      v_orig_record.story_id,
      p_reviewer_id,
      p_reviewer_role,
      coalesce(p_revocation_timestamp, now()),
      v_orig_record.evidence_snapshot_hash,
      'revocation',
      'revoked',
      p_audit_id,
      p_reason,
      p_integrity_digest,
      coalesce(p_key_version, 'v1'),
      p_idempotency_key,
      v_request_digest
    );
  EXCEPTION WHEN unique_violation THEN
    -- If concurrent execution inserted with the same idempotency key
    IF p_idempotency_key IS NOT NULL THEN
      SELECT * INTO v_existing_revocation
      FROM newsroom.authoritative_claim_audits
      WHERE idempotency_key = p_idempotency_key;

      IF FOUND THEN
        IF v_existing_revocation.request_digest = v_request_digest AND v_existing_revocation.supersedes_audit_id = p_audit_id THEN
          RETURN jsonb_build_object(
            'success', true,
            'idempotent_replay', true,
            'audit_id', v_existing_revocation.audit_id,
            'supersedes_audit_id', p_audit_id,
            'claim_id', v_existing_revocation.claim_id,
            'story_id', v_existing_revocation.story_id,
            'decision', 'revocation',
            'status', 'revoked',
            'revoked_reason', v_existing_revocation.revoked_reason,
            'integrity_digest', v_existing_revocation.integrity_digest
          );
        ELSE
          RAISE EXCEPTION 'Idempotency conflict: revocation key % already exists with conflicting request payload.', p_idempotency_key
            USING ERRCODE = 'TBC02';
        END IF;
      END IF;
    END IF;
    RAISE;
  END;

  -- Step 8: Activity Log
  IF to_regclass('audit.activity_log') IS NOT NULL THEN
    INSERT INTO audit.activity_log (
      event_type,
      entity_type,
      entity_id,
      entity_slug,
      user_id,
      metadata
    ) VALUES (
      'claim:revoked'::public.event_type,
      'claim',
      v_orig_record.claim_id,
      v_orig_record.story_id,
      p_reviewer_id,
      jsonb_build_object(
        'original_audit_id', p_audit_id,
        'revocation_audit_id', v_new_audit_id,
        'reason', p_reason
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'audit_id', v_new_audit_id,
    'supersedes_audit_id', p_audit_id,
    'claim_id', v_orig_record.claim_id,
    'story_id', v_orig_record.story_id,
    'decision', 'revocation',
    'status', 'revoked',
    'revoked_reason', p_reason,
    'integrity_digest', p_integrity_digest,
    'review_timestamp', now()
  );
END;
$$;

-- 8b. Publication Authorization & Concurrency Serialization Function (TB-002M / CONC-01)
-- Acquires row locks on claim_records to serialize publication authorization against concurrent revocations.
CREATE OR REPLACE FUNCTION newsroom.fn_authorize_story_claims_for_publication(
  p_story_id TEXT,
  p_claim_ids TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, audit, public, extensions
AS $$
DECLARE
  v_claim_count INT;
  v_unverified_claims TEXT[];
  v_revoked_audits TEXT[];
BEGIN
  -- Acquire locks in deterministic order (by claim_id) to serialize with any concurrent fn_revoke_human_claim_approval
  PERFORM 1
  FROM newsroom.claim_records
  WHERE story_id = p_story_id AND claim_id = ANY(p_claim_ids)
  ORDER BY claim_id
  FOR SHARE;

  SELECT count(*) INTO v_claim_count
  FROM newsroom.claim_records
  WHERE story_id = p_story_id AND claim_id = ANY(p_claim_ids);

  -- 1. Check all requested claims exist in durable claim_records
  IF v_claim_count <> array_length(p_claim_ids, 1) THEN
    RETURN jsonb_build_object(
      'authorized', false,
      'error', 'One or more claims do not exist in authoritative claim records (TB003).',
      'code', 'TB003'
    );
  END IF;

  -- 2. Check for any non-verified claim status
  SELECT array_agg(claim_id) INTO v_unverified_claims
  FROM newsroom.claim_records
  WHERE story_id = p_story_id AND claim_id = ANY(p_claim_ids) AND status <> 'Verified';

  IF v_unverified_claims IS NOT NULL AND array_length(v_unverified_claims, 1) > 0 THEN
    RETURN jsonb_build_object(
      'authorized', false,
      'error', format('Publication blocked: claims %s are not in Verified status.', v_unverified_claims::text),
      'code', 'TB007',
      'unverified_claims', v_unverified_claims
    );
  END IF;

  -- 3. Check for any committed revocation superseding active audit records
  SELECT array_agg(a.audit_id) INTO v_revoked_audits
  FROM newsroom.authoritative_claim_audits a
  JOIN newsroom.authoritative_claim_audits rev 
    ON rev.supersedes_audit_id = a.audit_id AND rev.decision = 'revocation'
  WHERE a.story_id = p_story_id AND a.claim_id = ANY(p_claim_ids);

  IF v_revoked_audits IS NOT NULL AND array_length(v_revoked_audits, 1) > 0 THEN
    RETURN jsonb_build_object(
      'authorized', false,
      'error', format('Publication blocked: audit records %s have committed revocations.', v_revoked_audits::text),
      'code', 'TB008',
      'revoked_audits', v_revoked_audits
    );
  END IF;

  RETURN jsonb_build_object(
    'authorized', true,
    'story_id', p_story_id,
    'verified_claims_count', v_claim_count,
    'verified_at', now()
  );
END;
$$;

-- 8c. Atomic Fenced Story Publication RPC Function (TB-NEWSROOM-COMPLETION-001)
-- Executes claim authorization checks (acquiring FOR SHARE row locks) and the durable
-- status update to public.stories within a SINGLE database transaction boundary.
-- Guarantees zero Time-of-Check to Time-of-Use (TOCTOU) gap between authorization and publication.
CREATE OR REPLACE FUNCTION newsroom.fn_publish_story_fenced(
  p_story_id TEXT,
  p_claim_ids TEXT[],
  p_reviewer_id UUID,
  p_publication_token TEXT,
  p_notes TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, audit, public, extensions
AS $$
DECLARE
  v_auth_result JSONB;
  v_story_uuid UUID;
  v_updated_rows INTEGER := 0;
BEGIN
  -- 1. Validate caller identity / role against active singleton authority
  IF p_reviewer_id IS NULL THEN
    RAISE EXCEPTION 'Reviewer identity is required for story publication.'
      USING ERRCODE = 'TBC03';
  END IF;

  IF auth.uid() IS NOT NULL AND auth.uid() != p_reviewer_id THEN
    RAISE EXCEPTION 'Caller identity % does not match asserted reviewer identity %.', auth.uid(), p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM newsroom.editor_in_chief_authority
    WHERE id = p_reviewer_id AND is_active = true
  ) THEN
    RAISE EXCEPTION 'Reviewer % does not possess active singleton Editor-in-Chief authority.', p_reviewer_id
      USING ERRCODE = 'TBC03';
  END IF;

  -- 2. Execute claim authorization within the same transaction (takes FOR SHARE locks)
  v_auth_result := newsroom.fn_authorize_story_claims_for_publication(p_story_id, p_claim_ids);
  IF NOT (v_auth_result->>'authorized')::boolean THEN
    RETURN v_auth_result;
  END IF;

  -- 3. Resolve story UUID if p_story_id is UUID or slug
  BEGIN
    v_story_uuid := p_story_id::uuid;
  EXCEPTION WHEN OTHERS THEN
    v_story_uuid := NULL;
  END;

  -- 4. Atomically transition public.stories status to 'published'
  IF v_story_uuid IS NOT NULL THEN
    UPDATE public.stories
    SET status = 'published'::public.story_status,
        published_at = COALESCE(published_at, now()),
        updated_at = now()
    WHERE id = v_story_uuid AND status <> 'published';
    GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  ELSE
    UPDATE public.stories
    SET status = 'published'::public.story_status,
        published_at = COALESCE(published_at, now()),
        updated_at = now()
    WHERE slug = p_story_id AND status <> 'published';
    GET DIAGNOSTICS v_updated_rows = ROW_COUNT;
  END IF;

  -- 5. Record activity log entry if audit.activity_log exists
  IF to_regclass('audit.activity_log') IS NOT NULL THEN
    INSERT INTO audit.activity_log (
      event_type,
      entity_type,
      entity_id,
      entity_slug,
      user_id,
      metadata
    ) VALUES (
      'story:published'::public.event_type,
      'story',
      p_story_id,
      p_story_id,
      p_reviewer_id,
      jsonb_build_object(
        'story_id', p_story_id,
        'claim_count', array_length(p_claim_ids, 1),
        'publication_token', p_publication_token,
        'notes', p_notes,
        'published_at', now()
      )
    );
  END IF;

  RETURN jsonb_build_object(
    'authorized', true,
    'success', true,
    'story_id', p_story_id,
    'rows_updated', v_updated_rows,
    'published_at', now()
  );
END;
$$;

-- 9. Explicit Privilege Revocation and Grants (Least Privilege)
REVOKE ALL ON FUNCTION newsroom.fn_record_human_claim_approval(
  TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TIMESTAMPTZ, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION newsroom.fn_record_human_claim_approval(
  TEXT, TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, TEXT, TIMESTAMPTZ, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_revoke_human_claim_approval(
  TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION newsroom.fn_revoke_human_claim_approval(
  TEXT, TEXT, UUID, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_register_claim_record(
  TEXT, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION newsroom.fn_register_claim_record(
  TEXT, TEXT
) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_authorize_story_claims_for_publication(
  TEXT, TEXT[]
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION newsroom.fn_authorize_story_claims_for_publication(
  TEXT, TEXT[]
) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_publish_story_fenced(
  TEXT, TEXT[], UUID, TEXT, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION newsroom.fn_publish_story_fenced(
  TEXT, TEXT[], UUID, TEXT, TEXT
) TO service_role;

-- Table privileges
-- Strict Invariant: Revoke all direct modification privileges from application roles.
-- The tables can ONLY be modified via the SECURITY DEFINER RPCs!
-- Audit reads are mediated strictly through service_role to protect editorial integrity.
-- APPROVED_DESTRUCTIVE: TB-NEWSROOM-UI-002G Revoke direct TRUNCATE and DML on newsroom tables
REVOKE ALL ON TABLE newsroom.claim_records FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE newsroom.claim_records FROM authenticated, service_role;
GRANT SELECT ON TABLE newsroom.claim_records TO authenticated, service_role;

REVOKE ALL ON TABLE newsroom.authoritative_claim_audits FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE newsroom.authoritative_claim_audits FROM authenticated, service_role;
GRANT SELECT ON TABLE newsroom.authoritative_claim_audits TO authenticated, service_role;

-- ─── 10. Claim Records Initial Population & Mapping ──────────────────────────
-- Maps existing editorial claims and story relationships from editorial.story_claims
-- into newsroom.claim_records.
-- CONSERVATIVE INTEGRITY INVARIANT: All historical claims are initialized as 'Needs Verification'.
-- Zero synthetic or invented human approval provenance is granted to pre-existing claims.

DO $$
BEGIN
  -- Map from editorial.story_claims joined with editorial.claims
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'editorial' AND table_name = 'story_claims')
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'editorial' AND table_name = 'claims') THEN
    INSERT INTO newsroom.claim_records (story_id, claim_id, status, version)
    SELECT
      sc.story_id::text,
      sc.claim_id::text,
      'Needs Verification',
      1
    FROM editorial.story_claims sc
    JOIN editorial.claims c ON c.id = sc.claim_id
    ON CONFLICT (story_id, claim_id) DO NOTHING;
  END IF;
END $$;