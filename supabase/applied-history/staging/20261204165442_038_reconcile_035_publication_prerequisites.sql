-- ─── Staging Prerequisite Reconciliation: 035 Publication Tables & Columns ────
--
-- Purpose:
--   Reconciles staging database (lvfovvidtowadmnggzzf) where migration version
--   035 was recorded as `035_publication_assurance_hardening` rather than
--   `035_atomic_publication_and_durable_gates.sql`.
--
-- Scope (Strictly Additive, Forward-Only, Idempotent):
--   - Creates missing ledger tables:
--       public.verified_release_authorizations
--       public.consumed_release_authorizations
--       public.publication_tokens
--   - Adds missing publication tracking columns to:
--       public.stories
--       public.editorial_schedule
--       public.publication_gate_log
--   - Enables RLS on the three new tables.
--   - Ensures dedicated roles (publication_broker, publisher_worker) exist.
--
-- Excluded (Obsolete / Superseded by Migration 039):
--   - Does NOT create trg_enforce_atomic_publication_fence() or trigger.
--   - Does NOT create fn_publish_story_atomic().
--   - Does NOT grant broad service_role privileges that Migration 039 revokes.
--   - Does NOT drop, delete, truncate, or modify any existing rows.

-- 1. Create Verified Release Authorizations Table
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

-- 2. Create Consumed Release Authorizations Ledger (Permanent Nonce Replay Prevention)
CREATE TABLE IF NOT EXISTS public.consumed_release_authorizations (
    authorization_id TEXT PRIMARY KEY,
    story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    nonce TEXT NOT NULL UNIQUE,
    candidate_sha256 TEXT NOT NULL,
    package_sha256 TEXT NOT NULL,
    consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumed_by TEXT NOT NULL
);

-- 3. Create Durable Publication Capability Tokens Table (TTL-backed)
CREATE TABLE IF NOT EXISTS public.publication_tokens (
    token TEXT PRIMARY KEY,
    story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    consumed_at TIMESTAMPTZ DEFAULT NULL
);

-- 4. Add Missing Publication Tracking Columns (Preserve Existing Data)
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT;
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorized_candidate_sha256 TEXT;
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorized_package_sha256 TEXT;
ALTER TABLE public.stories ADD COLUMN IF NOT EXISTS authorization_consumed_at TIMESTAMPTZ;

ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT;
ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
ALTER TABLE public.editorial_schedule ADD COLUMN IF NOT EXISTS published_by TEXT;

ALTER TABLE public.publication_gate_log ADD COLUMN IF NOT EXISTS operator_id TEXT;

-- 5. Enable Row Level Security on New Ledger Tables (Fail-Closed Default)
ALTER TABLE public.verified_release_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consumed_release_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_tokens ENABLE ROW LEVEL SECURITY;

-- 6. Ensure Dedicated Publication Roles Exist (Idempotent)
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
        CREATE ROLE publication_broker NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
        CREATE ROLE publisher_worker NOLOGIN;
    END IF;
END $$;