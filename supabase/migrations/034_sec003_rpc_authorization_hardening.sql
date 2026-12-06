-- Migration 034: SEC-003 RPC Authorization & Search-Path Hardening
-- Issue: #164 (SEC-003), related #90
-- Purpose:
--   1. Scope legacy {public} RLS policies referencing role helpers TO authenticated
--      so revoking anon EXECUTE does not break anonymous public reads.
--   2. Revoke PUBLIC, anon, and authenticated EXECUTE on trigger/event-trigger
--      functions (archive_story_version, rls_auto_enable) and pin search_path.
--   3. Restrict increment_rate_limit(text, integer, integer) EXECUTE to service_role
--      only and remove pg_temp from search_path.
--   4. Convert is_admin(), is_editor(), is_staff() to SECURITY INVOKER, revoke
--      PUBLIC/anon on all four role helpers (including current_app_role()), and
--      grant EXECUTE to authenticated and service_role.

DO $sec003$
DECLARE
  v_pol RECORD;
BEGIN
  -- 1. Scope legacy {public} policies referencing role helpers TO authenticated
  FOR v_pol IN
    SELECT schemaname, tablename, policyname
      FROM pg_policies
     WHERE schemaname IN ('public', 'identity', 'editorial', 'audit', 'newsroom')
       AND roles = ARRAY['public']::name[]
       AND (
         COALESCE(qual, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\s*\('
         OR COALESCE(with_check, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\s*\('
       )
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I TO authenticated',
      v_pol.policyname,
      v_pol.schemaname,
      v_pol.tablename
    );
  END LOOP;

  -- 2. Harden public.archive_story_version() (trigger-only)
  IF to_regprocedure('public.archive_story_version()') IS NOT NULL THEN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.archive_story_version()
      RETURNS trigger
      LANGUAGE plpgsql
      SECURITY DEFINER
      SET search_path TO ''
      AS $body$
      BEGIN
        INSERT INTO audit.story_versions (story_id, version, snapshot, created_by)
        VALUES (OLD.id, OLD.version, pg_catalog.row_to_json(OLD), OLD.updated_by);
        RETURN NEW;
      END;
      $body$;
    $fn$;
    EXECUTE 'REVOKE ALL ON FUNCTION public.archive_story_version() FROM PUBLIC, anon, authenticated, service_role';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION public.archive_story_version() FROM publisher_worker';
    END IF;
  END IF;

  -- 3. Harden public.rls_auto_enable() (event-trigger-only)
  IF to_regprocedure('public.rls_auto_enable()') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.rls_auto_enable() SET search_path TO ''pg_catalog''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated, service_role';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM publisher_worker';
    END IF;
  END IF;

  -- 4. Harden public.increment_rate_limit(text, integer, integer) (service_role only)
  IF to_regprocedure('public.increment_rate_limit(text,integer,integer)') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.increment_rate_limit(text,integer,integer) SET search_path TO ''pg_catalog'', ''public''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.increment_rate_limit(text,integer,integer) FROM PUBLIC, anon, authenticated';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
      EXECUTE 'REVOKE ALL ON FUNCTION public.increment_rate_limit(text,integer,integer) FROM publisher_worker';
    END IF;
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.increment_rate_limit(text,integer,integer) TO service_role';
  END IF;

  -- 5. Harden public.current_app_role() (SECURITY DEFINER required to avoid user_roles RLS recursion)
  IF to_regprocedure('public.current_app_role()') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.current_app_role() SET search_path TO ''pg_catalog'', ''public'', ''auth''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated, service_role';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION public.current_app_role() TO publication_broker';
    END IF;
  END IF;

  -- 6. Harden public.is_admin(), public.is_editor(), public.is_staff() (SECURITY INVOKER)
  IF to_regprocedure('public.is_admin()') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.is_admin() SECURITY INVOKER';
    EXECUTE 'ALTER FUNCTION public.is_admin() SET search_path TO ''pg_catalog'', ''public'', ''auth''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role';
  END IF;

  IF to_regprocedure('public.is_editor()') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.is_editor() SECURITY INVOKER';
    EXECUTE 'ALTER FUNCTION public.is_editor() SET search_path TO ''pg_catalog'', ''public'', ''auth''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.is_editor() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_editor() TO authenticated, service_role';
  END IF;

  IF to_regprocedure('public.is_staff()') IS NOT NULL THEN
    EXECUTE 'ALTER FUNCTION public.is_staff() SECURITY INVOKER';
    EXECUTE 'ALTER FUNCTION public.is_staff() SET search_path TO ''pg_catalog'', ''public'', ''auth''';
    EXECUTE 'REVOKE ALL ON FUNCTION public.is_staff() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_staff() TO authenticated, service_role';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_staff() TO publication_broker';
    END IF;
  END IF;
END
$sec003$;
