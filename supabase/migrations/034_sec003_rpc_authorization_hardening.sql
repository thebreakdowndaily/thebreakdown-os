-- Migration 034: SEC-003 RPC Authorization & Search-Path Hardening
-- Issue: #164 (SEC-003), related #90
-- Purpose:
--   1. Fail-closed audit and explicit allowlist scoping of the 57 legacy {public}
--      RLS policies referencing role helpers TO authenticated so revoking anon
--      EXECUTE does not break anonymous public reads.
--   2. Revoke PUBLIC, anon, and authenticated EXECUTE on trigger/event-trigger
--      functions (archive_story_version, rls_auto_enable) and pin search_path.
--   3. Restrict increment_rate_limit(text, integer, integer) EXECUTE to service_role
--      only and place pg_catalog first with pg_temp explicitly last in search_path.
--   4. Convert is_admin(), is_editor(), is_staff() to SECURITY INVOKER, revoke
--      PUBLIC/anon on all four role helpers (including current_app_role()), and
--      grant EXECUTE to authenticated and service_role.

DO $sec003$
DECLARE
  v_expected_count INT;
  v_drift_count INT;
  v_found_count INT;
  v_missing TEXT;
  v_drifted TEXT;
  v_unexpected TEXT;
  v_missing_fns TEXT;
  v_pol RECORD;
BEGIN
  -- 0. Fail-closed preflight: all seven target functions must exist before any changes
  SELECT string_agg(fn_sig, ', ')
    INTO v_missing_fns
    FROM unnest(ARRAY[
      'public.archive_story_version()',
      'public.rls_auto_enable()',
      'public.increment_rate_limit(text,integer,integer)',
      'public.current_app_role()',
      'public.is_admin()',
      'public.is_editor()',
      'public.is_staff()'
    ]) AS fn_sig
   WHERE to_regprocedure(fn_sig) IS NULL;

  IF v_missing_fns IS NOT NULL THEN
    RAISE EXCEPTION 'SEC-003 fail-closed: required functions missing: %', v_missing_fns;
  END IF;

  -- 1. Explicit 57-policy allowlist verified against production (mskyhaunnlwtwvsqcmav)
  CREATE TEMP TABLE _sec003_policy_allowlist (
    schemaname NAME NOT NULL,
    tablename NAME NOT NULL,
    policyname NAME NOT NULL,
    PRIMARY KEY (schemaname, tablename, policyname)
  ) ON COMMIT DROP;

  INSERT INTO _sec003_policy_allowlist (schemaname, tablename, policyname) VALUES
    ('identity', 'users', 'admin_insert_user'),
    ('identity', 'users', 'self_read_user'),
    ('identity', 'users', 'self_update_user'),
    ('public', 'ai_visibility_observations', 'admin_delete_geo_observations'),
    ('public', 'ai_visibility_observations', 'editor_update_geo_observations'),
    ('public', 'ai_visibility_observations', 'staff_insert_geo_observations'),
    ('public', 'ai_visibility_observations', 'staff_read_geo_observations'),
    ('public', 'dataset_dimensions', 'admin_delete_dataset_dimensions'),
    ('public', 'dataset_dimensions', 'staff_insert_dataset_dimensions'),
    ('public', 'dataset_dimensions', 'staff_update_dataset_dimensions'),
    ('public', 'dataset_metrics', 'admin_delete_dataset_metrics'),
    ('public', 'dataset_metrics', 'staff_insert_dataset_metrics'),
    ('public', 'dataset_metrics', 'staff_update_dataset_metrics'),
    ('public', 'dataset_observations', 'admin_delete_dataset_observations'),
    ('public', 'dataset_observations', 'staff_insert_dataset_observations'),
    ('public', 'dataset_observations', 'staff_update_dataset_observations'),
    ('public', 'dataset_series', 'admin_delete_dataset_series'),
    ('public', 'dataset_series', 'staff_insert_dataset_series'),
    ('public', 'dataset_series', 'staff_update_dataset_series'),
    ('public', 'dataset_versions', 'admin_delete_dataset_versions'),
    ('public', 'dataset_versions', 'staff_insert_dataset_versions'),
    ('public', 'dataset_versions', 'staff_update_dataset_versions'),
    ('public', 'dataset_visualizations', 'admin_delete_dataset_visualizations'),
    ('public', 'dataset_visualizations', 'staff_insert_dataset_visualizations'),
    ('public', 'dataset_visualizations', 'staff_update_dataset_visualizations'),
    ('public', 'datasets', 'admin_delete_datasets'),
    ('public', 'datasets', 'staff_insert_datasets'),
    ('public', 'datasets', 'staff_update_datasets'),
    ('public', 'entities', 'admin_delete_entities'),
    ('public', 'entities', 'editor_insert_entities'),
    ('public', 'entities', 'editor_update_entities'),
    ('public', 'entity_relationships', 'editor_write_entity_relationships'),
    ('public', 'fixes', 'admin_delete_fixes'),
    ('public', 'fixes', 'editor_insert_fixes'),
    ('public', 'fixes', 'editor_update_fixes'),
    ('public', 'fixes', 'staff_read_all_fixes'),
    ('public', 'media_items', 'admin_delete_media'),
    ('public', 'media_items', 'staff_insert_media'),
    ('public', 'media_items', 'staff_update_media'),
    ('public', 'stories', 'admin_delete_stories'),
    ('public', 'stories', 'staff_insert_stories'),
    ('public', 'stories', 'staff_read_all_stories'),
    ('public', 'stories', 'staff_update_stories'),
    ('public', 'story_entities', 'editor_write_story_entities'),
    ('public', 'story_timelines', 'editor_write_story_timelines'),
    ('public', 'story_topics', 'editor_write_story_topics'),
    ('public', 'timelines', 'admin_delete_timelines'),
    ('public', 'timelines', 'editor_insert_timelines'),
    ('public', 'timelines', 'editor_update_timelines'),
    ('public', 'topic_entities', 'editor_write_topic_entities'),
    ('public', 'topics', 'admin_delete_topics'),
    ('public', 'topics', 'editor_insert_topics'),
    ('public', 'topics', 'editor_update_topics'),
    ('public', 'user_roles', 'admin_delete_user_roles'),
    ('public', 'user_roles', 'admin_insert_user_roles'),
    ('public', 'user_roles', 'admin_update_user_roles'),
    ('public', 'user_roles', 'self_select_user_roles');

  -- Fail closed if any allowlisted policy is missing
  SELECT count(*),
         string_agg(a.schemaname || '.' || a.tablename || '.' || a.policyname, ', ')
    INTO v_expected_count, v_missing
    FROM _sec003_policy_allowlist a
    LEFT JOIN pg_policies p
      ON p.schemaname = a.schemaname
     AND p.tablename = a.tablename
     AND p.policyname = a.policyname
   WHERE p.policyname IS NULL;

  IF v_expected_count > 0 THEN
    RAISE EXCEPTION 'SEC-003 fail-closed: expected allowlisted policies missing: %', v_missing;
  END IF;

  -- Fail closed if any allowlisted policy has drifted from expected {public} role scope
  SELECT count(*),
         string_agg(p.schemaname || '.' || p.tablename || '.' || p.policyname || ' (roles=' || p.roles::text || ')', ', ')
    INTO v_drift_count, v_drifted
    FROM _sec003_policy_allowlist a
    JOIN pg_policies p
      ON p.schemaname = a.schemaname
     AND p.tablename = a.tablename
     AND p.policyname = a.policyname
   WHERE p.roles IS DISTINCT FROM ARRAY['public']::name[];

  IF v_drift_count > 0 THEN
    RAISE EXCEPTION 'SEC-003 fail-closed: allowlisted policies drifted from expected {public} role scope: %', v_drifted;
  END IF;

  -- Fail closed if any unexpected {public} policy references role helpers
  SELECT count(*),
         string_agg(p.schemaname || '.' || p.tablename || '.' || p.policyname, ', ')
    INTO v_found_count, v_unexpected
    FROM pg_policies p
    LEFT JOIN _sec003_policy_allowlist a
      ON a.schemaname = p.schemaname
     AND a.tablename = p.tablename
     AND a.policyname = p.policyname
   WHERE p.schemaname IN ('public', 'identity', 'editorial', 'audit', 'newsroom')
     AND p.roles = ARRAY['public']::name[]
     AND (
       COALESCE(p.qual, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\s*\('
       OR COALESCE(p.with_check, '') ~ '(is_staff|is_editor|is_admin|current_app_role)\s*\('
     )
     AND a.policyname IS NULL;

  IF v_found_count > 0 THEN
    RAISE EXCEPTION 'SEC-003 fail-closed: unexpected {public} role-helper policies found: %', v_unexpected;
  END IF;

  -- Scope only the allowlisted {public} policies TO authenticated
  FOR v_pol IN
    SELECT p.schemaname, p.tablename, p.policyname
      FROM _sec003_policy_allowlist a
      JOIN pg_policies p
        ON p.schemaname = a.schemaname
       AND p.tablename = a.tablename
       AND p.policyname = a.policyname
     WHERE p.roles = ARRAY['public']::name[]
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I TO authenticated',
      v_pol.policyname,
      v_pol.schemaname,
      v_pol.tablename
    );
  END LOOP;

  -- 2. Harden public.archive_story_version() (trigger-only)
  EXECUTE $fn$
    CREATE OR REPLACE FUNCTION public.archive_story_version()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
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

  -- 3. Harden public.rls_auto_enable() (event-trigger-only)
  EXECUTE 'ALTER FUNCTION public.rls_auto_enable() SET search_path TO ''pg_catalog'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM PUBLIC, anon, authenticated, service_role';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.rls_auto_enable() FROM publisher_worker';
  END IF;

  -- 4. Harden public.increment_rate_limit(text, integer, integer) (service_role only)
  EXECUTE 'ALTER FUNCTION public.increment_rate_limit(text,integer,integer) SET search_path TO ''pg_catalog'', ''public'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.increment_rate_limit(text,integer,integer) FROM PUBLIC, anon, authenticated';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publisher_worker') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.increment_rate_limit(text,integer,integer) FROM publisher_worker';
  END IF;
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.increment_rate_limit(text,integer,integer) TO service_role';

  -- 5. Harden public.current_app_role() (SECURITY DEFINER required to avoid user_roles RLS recursion)
  EXECUTE 'ALTER FUNCTION public.current_app_role() SET search_path TO ''pg_catalog'', ''public'', ''auth'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.current_app_role() FROM PUBLIC, anon';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.current_app_role() TO authenticated, service_role';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.current_app_role() TO publication_broker';
  END IF;

  -- 6. Harden public.is_admin(), public.is_editor(), public.is_staff() (SECURITY INVOKER)
  EXECUTE 'ALTER FUNCTION public.is_admin() SECURITY INVOKER';
  EXECUTE 'ALTER FUNCTION public.is_admin() SET search_path TO ''pg_catalog'', ''public'', ''auth'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role';

  EXECUTE 'ALTER FUNCTION public.is_editor() SECURITY INVOKER';
  EXECUTE 'ALTER FUNCTION public.is_editor() SET search_path TO ''pg_catalog'', ''public'', ''auth'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.is_editor() FROM PUBLIC, anon';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_editor() TO authenticated, service_role';

  EXECUTE 'ALTER FUNCTION public.is_staff() SECURITY INVOKER';
  EXECUTE 'ALTER FUNCTION public.is_staff() SET search_path TO ''pg_catalog'', ''public'', ''auth'', ''pg_temp''';
  EXECUTE 'REVOKE ALL ON FUNCTION public.is_staff() FROM PUBLIC, anon';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_staff() TO authenticated, service_role';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'publication_broker') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.is_staff() TO publication_broker';
  END IF;
END
$sec003$;
