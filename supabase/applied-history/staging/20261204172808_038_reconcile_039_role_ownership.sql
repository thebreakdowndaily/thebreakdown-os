-- ─── Staging Prerequisite Reconciliation: PostgreSQL 17 Role Ownership ────────
--
-- Purpose:
--   Resolves SQLSTATE 42501 ("must be able to SET ROLE publication_security_owner")
--   on Supabase Cloud PostgreSQL 17, where the migration role `postgres` is
--   NOSUPERUSER with CREATEROLE and therefore does not automatically receive
--   SET ROLE privilege on newly created roles.
--
-- Scope (Strictly Minimal, Forward-Only, Idempotent):
--   - Conditionally creates `publication_security_owner` as NOLOGIN NOINHERIT.
--   - Grants `publication_security_owner` to CURRENT_USER (`postgres`) with
--     INHERIT TRUE, SET TRUE, ADMIN FALSE so `ALTER TABLE/FUNCTION ... OWNER TO`
--     and subsequent `CREATE TRIGGER`/`CREATE POLICY`/`REVOKE` DDL on those
--     owned tables succeed cleanly under PostgreSQL 17.
--   - Preserves all existing data and Migration 039 security boundaries.
--   - Grants no privileges to PUBLIC, anon, authenticated, or service_role.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_security_owner') THEN
    CREATE ROLE publication_security_owner NOLOGIN NOINHERIT;
  END IF;
END $$;

ALTER ROLE publication_security_owner NOLOGIN NOINHERIT;

DO $$
BEGIN
  EXECUTE format(
    'GRANT publication_security_owner TO %I WITH INHERIT TRUE, SET TRUE, ADMIN FALSE',
    current_user
  );
END $$;