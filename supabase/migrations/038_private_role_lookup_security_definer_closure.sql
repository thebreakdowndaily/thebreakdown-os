-- ═══════════════════════════════════════════════════════════════════════════════
-- Migration 038: Non-Exposed Private Schema Role Lookup & SECURITY DEFINER Closure
--
-- Remediates Supabase Database Advisor Lint 0029
-- (`authenticated_security_definer_function_executable`) on `public.current_app_role()`:
--   1. Creates the non-exposed `private` schema (excluded from PostgREST API
--      exposure) with fail-closed default privileges and revokes `PUBLIC`/`anon`.
--   2. Moves the authoritative `SECURITY DEFINER` role lookup into
--      `private.current_app_role()` with immutable
--      `search_path = pg_catalog, public, auth, pg_temp` and explicit `postgres`
--      ownership when present.
--   3. Converts `public.current_app_role()` to `SECURITY INVOKER` delegating to
--      `private.current_app_role()`, and ensures `public.is_staff()`,
--      `public.is_editor()`, and `public.is_admin()` remain `SECURITY INVOKER`,
--      so zero `SECURITY DEFINER` role helpers remain in `public`.
--   4. Scopes any remaining `{public}` policies referencing these helpers to
--      `TO authenticated`, preserving all existing RLS and authorization behavior.
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA private REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA private REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA private REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.current_app_role()
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
DECLARE
    v_role TEXT;
    v_status TEXT;
BEGIN
    IF auth.uid() IS NULL THEN
        RETURN 'guest';
    END IF;

    SELECT role, status INTO v_role, v_status
    FROM public.user_roles
    WHERE user_id = auth.uid()
    LIMIT 1;

    IF v_status IS NOT NULL AND v_status <> 'active' THEN
        RETURN 'guest';
    END IF;

    IF v_role IS NOT NULL THEN
        RETURN v_role;
    END IF;

    v_role := auth.jwt() -> 'app_metadata' ->> 'role';
    IF v_role IS NOT NULL THEN
        RETURN v_role;
    END IF;

    RETURN 'guest';
END;
$$;

CREATE OR REPLACE FUNCTION public.current_app_role()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public, auth, pg_temp
AS $$
    SELECT private.current_app_role();
$$;

DO $mig038_closure$
DECLARE
    v_pol RECORD;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
        EXECUTE 'ALTER FUNCTION private.current_app_role() OWNER TO postgres';
        EXECUTE 'ALTER FUNCTION public.current_app_role() OWNER TO postgres';
    END IF;

    IF to_regprocedure('public.is_staff()') IS NOT NULL THEN
        EXECUTE 'ALTER FUNCTION public.is_staff() SECURITY INVOKER';
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_staff() FROM PUBLIC, anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_staff() TO authenticated, service_role';
    END IF;

    IF to_regprocedure('public.is_editor()') IS NOT NULL THEN
        EXECUTE 'ALTER FUNCTION public.is_editor() SECURITY INVOKER';
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_editor() FROM PUBLIC, anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_editor() TO authenticated, service_role';
    END IF;

    IF to_regprocedure('public.is_admin()') IS NOT NULL THEN
        EXECUTE 'ALTER FUNCTION public.is_admin() SECURITY INVOKER';
        EXECUTE 'REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role';
    END IF;

    REVOKE ALL ON FUNCTION private.current_app_role() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION private.current_app_role() TO authenticated, service_role;

    REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon;
    GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated, service_role;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
        GRANT USAGE ON SCHEMA private TO publication_broker;
        GRANT EXECUTE ON FUNCTION private.current_app_role() TO publication_broker;
        GRANT EXECUTE ON FUNCTION public.current_app_role() TO publication_broker;
        IF to_regprocedure('public.is_staff()') IS NOT NULL THEN
            GRANT EXECUTE ON FUNCTION public.is_staff() TO publication_broker;
        END IF;
    END IF;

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
        EXECUTE format('ALTER POLICY %I ON %I.%I TO authenticated', v_pol.policyname, v_pol.schemaname, v_pol.tablename);
    END LOOP;
END
$mig038_closure$;

NOTIFY pgrst, 'reload schema';
