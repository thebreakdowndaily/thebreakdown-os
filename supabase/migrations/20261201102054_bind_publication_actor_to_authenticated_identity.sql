DO $migration$
DECLARE
  v_definition text;
  v_anchor text := '  -- 2. Acquire row-level exclusive lock to serialize concurrent publication requests';
  v_replacement text := E'  -- Authenticated callers cannot choose or spoof the publication actor.\\n  IF auth.role() = ''authenticated'' THEN\\n    p_actor_id := auth.uid();\\n  END IF;\\n\\n' || '  -- 2. Acquire row-level exclusive lock to serialize concurrent publication requests';
BEGIN
  SELECT pg_get_functiondef(
    'public.publish_story_atomic(uuid,uuid,integer)'::regprocedure
  )
  INTO v_definition;

  IF position('p_actor_id := auth.uid();' IN v_definition) > 0 THEN
    RETURN;
  END IF;

  IF position(v_anchor IN v_definition) = 0 THEN
    RAISE EXCEPTION
      'Expected publication function anchor was not found; no function change applied.';
  END IF;

  v_definition := replace(v_definition, v_anchor, v_replacement);
  EXECUTE v_definition;
END;
$migration$;
