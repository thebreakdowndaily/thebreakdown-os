-- Migration 035: SEC-004 Search-Path Hardening & SEC-006 Identity RLS Policies
-- Issues: #165 (SEC-004), #167 (SEC-006)
-- Purpose:
--   1. Pin immutable search_path (pg_catalog first, pg_temp explicitly last) on
--      the 5 trigger/guard functions flagged by Supabase Security Advisor (SEC-004).
--   2. Add strict authenticated self-owned RLS policies to identity.follows,
--      identity.reader_profiles, and identity.reading_history (SEC-006).

-- 1. SEC-004: Pin search_path on all 5 mutable-search-path functions
ALTER FUNCTION public.set_updated_at()
  SET search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER FUNCTION public.bump_story_version()
  SET search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER FUNCTION public.enforce_completed_protocol_for_not_found()
  SET search_path TO 'pg_catalog', 'public', 'pg_temp';

ALTER FUNCTION newsroom.prevent_archived_artifact_mutation()
  SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp';

ALTER FUNCTION public.enforce_story_publication_invariants()
  SET search_path TO 'pg_catalog', 'public', 'pg_temp';

-- 2. SEC-006: Strict self-owned RLS policies on identity.follows, identity.reader_profiles, identity.reading_history
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['follows', 'reader_profiles', 'reading_history'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'identity' AND table_name = tbl
    ) THEN
      EXECUTE format('ALTER TABLE identity.%I ENABLE ROW LEVEL SECURITY', tbl);

      EXECUTE format('DROP POLICY IF EXISTS self_select_%I ON identity.%I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY self_select_%I ON identity.%I FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id::text)',
        tbl, tbl
      );

      EXECUTE format('DROP POLICY IF EXISTS self_insert_%I ON identity.%I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY self_insert_%I ON identity.%I FOR INSERT TO authenticated WITH CHECK (auth.uid() IS NOT NULL AND auth.uid()::text = user_id::text)',
        tbl, tbl
      );

      EXECUTE format('DROP POLICY IF EXISTS self_update_%I ON identity.%I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY self_update_%I ON identity.%I FOR UPDATE TO authenticated USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id::text) WITH CHECK (auth.uid() IS NOT NULL AND auth.uid()::text = user_id::text)',
        tbl, tbl
      );

      EXECUTE format('DROP POLICY IF EXISTS self_delete_%I ON identity.%I', tbl, tbl);
      EXECUTE format(
        'CREATE POLICY self_delete_%I ON identity.%I FOR DELETE TO authenticated USING (auth.uid() IS NOT NULL AND auth.uid()::text = user_id::text)',
        tbl, tbl
      );
    END IF;
  END LOOP;
END $$;
