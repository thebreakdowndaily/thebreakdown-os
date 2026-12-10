
-- These helpers are used only by editorial/admin RLS predicates.
-- Those predicates cannot grant anonymous access, so scope them to real authenticated sessions.
DO $$
DECLARE
  p record;
BEGIN
  FOR p IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE roles = ARRAY['public'::name]
      AND (
        coalesce(qual, '') || ' ' || coalesce(with_check, '')
      ) ~* '(^|[^a-zA-Z0-9_])(is_admin|is_editor|is_staff)[[:space:]]*\('
  LOOP
    EXECUTE format(
      'ALTER POLICY %I ON %I.%I TO authenticated',
      p.policyname, p.schemaname, p.tablename
    );
  END LOOP;
END
$$;

-- Anonymous requests do not need to invoke role-inspection helpers directly.
-- Authenticated callers retain EXECUTE for the RLS expressions and app's role checks.
REVOKE EXECUTE ON FUNCTION public.current_app_role() FROM anon;
REVOKE EXECUTE ON FUNCTION public.is_admin() FROM anon;
REVOKE EXECUTE ON FUNCTION public.is_editor() FROM anon;
REVOKE EXECUTE ON FUNCTION public.is_staff() FROM anon;
