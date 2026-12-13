CREATE OR REPLACE FUNCTION newsroom.append_evidence_checkpoint(
  p_story_id text,
  p_story_slug text,
  p_checkpoint_type text,
  p_fingerprint text,
  p_expected_prior_fingerprint text,
  p_narrative_fingerprint text,
  p_synthesis_fingerprint text,
  p_claim_fingerprints jsonb,
  p_evidence_fingerprints jsonb,
  p_archive_ids jsonb,
  p_canonical_envelope jsonb,
  p_created_by text,
  p_legacy_fingerprint text DEFAULT NULL::text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = newsroom, pg_catalog, pg_temp
AS $function$
DECLARE
  v_current_head_fingerprint TEXT;
  v_checkpoint_id UUID;
  v_existing_rec RECORD;
  v_artifact_id_text TEXT;
BEGIN
  -- current_user is the SECURITY DEFINER owner, not the original caller.
  IF auth.role() = 'service_role'
     OR session_user IN ('postgres', 'supabase_admin') THEN
    NULL;
  ELSIF auth.role() = 'authenticated' THEN
    IF COALESCE(
      (auth.jwt() -> 'app_metadata' ->> 'research_role')
        IN ('researcher', 'editor', 'admin'),
      false
    ) IS NOT TRUE THEN
      RAISE EXCEPTION
        'UNAUTHORIZED_CHECKPOINT_APPEND: authenticated caller requires research_role of researcher, editor, or admin.'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION
      'UNAUTHORIZED_CHECKPOINT_APPEND: caller role "%" is not authorized to append checkpoints.',
      COALESCE(auth.role(), '<null>')
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_story_id));

  SELECT id, story_slug, checkpoint_type, prior_fingerprint,
         legacy_fingerprint, narrative_fingerprint, synthesis_fingerprint,
         claim_fingerprints, evidence_fingerprints, archive_ids,
         canonical_envelope
  INTO v_existing_rec
  FROM newsroom.evidence_checkpoints
  WHERE story_id = p_story_id AND fingerprint = p_fingerprint;

  IF FOUND THEN
    IF v_existing_rec.story_slug <> p_story_slug
       OR v_existing_rec.checkpoint_type <> p_checkpoint_type
       OR v_existing_rec.prior_fingerprint IS DISTINCT FROM p_expected_prior_fingerprint
       OR v_existing_rec.legacy_fingerprint IS DISTINCT FROM p_legacy_fingerprint
       OR v_existing_rec.narrative_fingerprint <> p_narrative_fingerprint
       OR v_existing_rec.synthesis_fingerprint <> p_synthesis_fingerprint
       OR v_existing_rec.claim_fingerprints <> p_claim_fingerprints
       OR v_existing_rec.evidence_fingerprints <> p_evidence_fingerprints
       OR v_existing_rec.archive_ids <> p_archive_ids
       OR v_existing_rec.canonical_envelope <> p_canonical_envelope
    THEN
      RAISE EXCEPTION
        'IDEMPOTENT_CHECKPOINT_CONFLICT: Checkpoint % already exists for story % with conflicting payload or artifact parameters.',
        p_fingerprint, p_story_id
        USING ERRCODE = '23505';
    END IF;

    RETURN v_existing_rec.id;
  END IF;

  SELECT fingerprint INTO v_current_head_fingerprint
  FROM newsroom.evidence_checkpoints
  WHERE story_id = p_story_id
  ORDER BY sequence_id DESC
  LIMIT 1;

  IF v_current_head_fingerprint IS NULL THEN
    IF p_expected_prior_fingerprint IS NOT NULL THEN
      RAISE EXCEPTION
        'INVALID_GENESIS_CHECKPOINT: Story has no prior checkpoints, but expected_prior_fingerprint was provided.'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    IF p_expected_prior_fingerprint IS NULL
       OR p_expected_prior_fingerprint <> v_current_head_fingerprint THEN
      RAISE EXCEPTION
        'STALE_CHECKPOINT_CONFLICT: Expected prior fingerprint (%) does not match current head (%).',
        p_expected_prior_fingerprint, v_current_head_fingerprint
        USING ERRCODE = '23514';
    END IF;
  END IF;

  INSERT INTO newsroom.evidence_checkpoints (
    story_id, story_slug, checkpoint_type, fingerprint,
    prior_fingerprint, legacy_fingerprint, narrative_fingerprint,
    synthesis_fingerprint, claim_fingerprints, evidence_fingerprints,
    archive_ids, canonical_envelope, created_by
  ) VALUES (
    p_story_id, p_story_slug, p_checkpoint_type, p_fingerprint,
    p_expected_prior_fingerprint, p_legacy_fingerprint,
    p_narrative_fingerprint, p_synthesis_fingerprint,
    p_claim_fingerprints, p_evidence_fingerprints, p_archive_ids,
    p_canonical_envelope, p_created_by
  )
  RETURNING id INTO v_checkpoint_id;

  IF p_archive_ids IS NOT NULL
     AND jsonb_typeof(p_archive_ids) = 'array'
     AND jsonb_array_length(p_archive_ids) > 0 THEN
    FOR v_artifact_id_text IN
      SELECT jsonb_array_elements_text(p_archive_ids)
    LOOP
      IF v_artifact_id_text ~
        '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$' THEN
        INSERT INTO newsroom.evidence_checkpoint_artifacts (
          checkpoint_id, artifact_id
        )
        VALUES (v_checkpoint_id, v_artifact_id_text::uuid)
        ON CONFLICT DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  RETURN v_checkpoint_id;
END;
$function$;

REVOKE EXECUTE
ON FUNCTION newsroom.append_evidence_checkpoint(
  text, text, text, text, text, text, text,
  jsonb, jsonb, jsonb, jsonb, text, text
)
FROM PUBLIC, anon;

GRANT EXECUTE
ON FUNCTION newsroom.append_evidence_checkpoint(
  text, text, text, text, text, text, text,
  jsonb, jsonb, jsonb, jsonb, text, text
)
TO authenticated, service_role;
