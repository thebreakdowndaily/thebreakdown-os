REVOKE EXECUTE
ON FUNCTION public.publish_story_atomic(uuid, uuid, integer)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION public.publish_story_atomic(uuid, uuid, integer)
TO authenticated, service_role;

REVOKE EXECUTE
ON FUNCTION public.rls_auto_enable()
FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rls_auto_enable()
RETURNS event_trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table', 'partitioned table')
      AND schema_name = 'public'
  LOOP
    EXECUTE format(
      'ALTER TABLE %s ENABLE ROW LEVEL SECURITY',
      cmd.object_identity
    );
    RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
  END LOOP;
END;
$function$;
