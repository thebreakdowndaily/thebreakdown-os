DO $$
BEGIN
  IF to_regprocedure('public.publish_story_atomic(uuid, uuid, integer)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION public.publish_story_atomic(uuid, uuid, integer) FROM PUBLIC;
    REVOKE EXECUTE ON FUNCTION public.publish_story_atomic(uuid, uuid, integer) FROM anon;
    REVOKE EXECUTE ON FUNCTION public.publish_story_atomic(uuid, uuid, integer) FROM authenticated;
    GRANT EXECUTE ON FUNCTION public.publish_story_atomic(uuid, uuid, integer) TO service_role;
  END IF;
END
$$;

DO $$
BEGIN
  IF to_regprocedure('newsroom.fn_enforce_audit_immutability()') IS NOT NULL THEN
    ALTER FUNCTION newsroom.fn_enforce_audit_immutability()
      SET search_path = newsroom, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_publication_audit_events_append_only()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_publication_audit_events_append_only()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_consumed_release_authorizations_guard()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_consumed_release_authorizations_guard()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_publication_operations_guard()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_publication_operations_guard()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_stories_publication_fence()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_stories_publication_fence()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_stories_publication_binding_guard()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_stories_publication_binding_guard()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;

  IF to_regprocedure('public.trg_editorial_schedule_publication_fence()') IS NOT NULL THEN
    ALTER FUNCTION public.trg_editorial_schedule_publication_fence()
      SET search_path = public, pg_catalog, pg_temp;
  END IF;
END
$$;