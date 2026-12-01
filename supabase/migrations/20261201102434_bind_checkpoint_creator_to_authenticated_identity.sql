DO $migration$
DECLARE
  v_definition text;
  v_anchor text := '  PERFORM pg_advisory_xact_lock(hashtext(p_story_id));';
  v_replacement text := E'  -- Authenticated callers cannot choose the checkpoint creator.\\n  IF auth.role() = ''authenticated'' THEN\\n    IF auth.uid() IS NULL THEN\\n      RAISE EXCEPTION ''UNAUTHORIZED_CHECKPOINT_APPEND: authenticated caller has no user identity.''\\n        USING ERRCODE = ''42501'';\\n    END IF;\\n    p_created_by := auth.uid()::text;\\n  END IF;\\n\\n' || '  PERFORM pg_advisory_xact_lock(hashtext(p_story_id));';
BEGIN
  SELECT pg_get_functiondef(
    'newsroom.append_evidence_checkpoint(text,text,text,text,text,text,text,jsonb,jsonb,jsonb,jsonb,text,text)'::regprocedure
  )
  INTO v_definition;

  IF position('p_created_by := auth.uid()::text;' IN v_definition) > 0 THEN
    RETURN;
  END IF;

  IF position(v_anchor IN v_definition) = 0 THEN
    RAISE EXCEPTION
      'Expected checkpoint function anchor not found; no change applied.';
  END IF;

  v_definition := replace(v_definition, v_anchor, v_replacement);
  EXECUTE v_definition;
END;
$migration$;
