-- Forward Migration: Fourth-Pass Independent Review Hardening
-- 1. Database-enforced canonical 7-phase GSR checklist validation in both
--    `newsroom.fn_gsr_bind_review_event()` (direct PostgREST INSERTs) and
--    `newsroom.fn_gsr_submit_review_decision()` (RPC).
-- 2. Phase 6 evidence chronology: restrict normal Phase 6 evidence production
--    strictly to pre-publication `awaiting_human_approval`, while providing an
--    explicitly classified, audited `historical_backfill` RPC that never deletes
--    or rewrites historical evidence.

-- ─── 1. Canonical 7-Phase GSR Checklist Validation Function ──────────────────
CREATE OR REPLACE FUNCTION newsroom.fn_gsr_validate_criteria_responses(
  p_phase_id smallint,
  p_decision text,
  p_criteria_responses jsonb
)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp'
AS $$
DECLARE
  v_expected_ids text[];
  v_seen_ids text[] := ARRAY[]::text[];
  v_failed_ids text[] := ARRAY[]::text[];
  v_item jsonb;
  v_id text;
  v_passed boolean;
  v_note text;
BEGIN
  CASE p_phase_id
    WHEN 1 THEN
      v_expected_ids := ARRAY['1.1','1.2','1.3','1.4','1.5','1.6','1.7','1.8'];
    WHEN 2 THEN
      v_expected_ids := ARRAY['2.1','2.2','2.3','2.4','2.5','2.6'];
    WHEN 3 THEN
      v_expected_ids := ARRAY['3.1','3.2','3.3','3.4','3.5','3.6','3.7','3.8','3.9','3.10'];
    WHEN 4 THEN
      v_expected_ids := ARRAY['4.1','4.2','4.3','4.4','4.5','4.6','4.7','4.8','4.9','4.10','4.11','4.12'];
    WHEN 5 THEN
      v_expected_ids := ARRAY['5.1','5.2','5.3','5.4','5.5','5.6','5.7','5.8','5.9','5.10','5.11','5.12'];
    WHEN 6 THEN
      v_expected_ids := ARRAY['6.1','6.2','6.3','6.4','6.5','6.6','6.7','6.8','6.9','6.10','6.11','6.12'];
    WHEN 7 THEN
      v_expected_ids := ARRAY['7.1','7.2','7.3','7.4','7.5','7.6','7.7','7.8','7.9','7.10'];
    ELSE
      RAISE EXCEPTION 'Unknown GSR review phase: %', p_phase_id USING ERRCODE = '22023';
  END CASE;

  IF p_criteria_responses IS NULL
     OR jsonb_typeof(p_criteria_responses) <> 'array'
     OR jsonb_array_length(p_criteria_responses) = 0 THEN
    RAISE EXCEPTION 'Phase % requires non-empty checklist criteria_responses', p_phase_id
      USING ERRCODE = '23514';
  END IF;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_criteria_responses) LOOP
    IF jsonb_typeof(v_item) <> 'object'
       OR NOT (v_item ? 'id')
       OR jsonb_typeof(v_item->'id') <> 'string' THEN
      RAISE EXCEPTION 'Phase % contains malformed criterion response entry', p_phase_id
        USING ERRCODE = '23514';
    END IF;

    v_id := trim(v_item->>'id');

    IF NOT (v_id = ANY(v_expected_ids)) THEN
      RAISE EXCEPTION 'Unknown criterion ID "%" for Phase %', v_id, p_phase_id
        USING ERRCODE = '23514';
    END IF;

    IF v_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'Duplicate criterion ID "%" in Phase % submission', v_id, p_phase_id
        USING ERRCODE = '23514';
    END IF;

    v_seen_ids := array_append(v_seen_ids, v_id);

    IF NOT (v_item ? 'passed') OR jsonb_typeof(v_item->'passed') <> 'boolean' THEN
      RAISE EXCEPTION 'Criterion "%" in Phase % must specify boolean passed', v_id, p_phase_id
        USING ERRCODE = '23514';
    END IF;

    v_passed := (v_item->>'passed')::boolean;

    IF NOT v_passed THEN
      v_failed_ids := array_append(v_failed_ids, v_id);
      IF NOT (v_item ? 'notes') OR jsonb_typeof(v_item->'notes') <> 'string' THEN
        RAISE EXCEPTION 'Negative response for criterion "%" in Phase % requires explanatory notes', v_id, p_phase_id
          USING ERRCODE = '23514';
      END IF;
      v_note := trim(v_item->>'notes');
      IF char_length(v_note) = 0 THEN
        RAISE EXCEPTION 'Negative response for criterion "%" in Phase % requires non-empty explanatory notes', v_id, p_phase_id
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  IF p_decision = 'pass' THEN
    IF array_length(v_failed_ids, 1) IS NOT NULL THEN
      RAISE EXCEPTION 'Phase % passing decision cannot contain failed criteria: %', p_phase_id, array_to_string(v_failed_ids, ', ')
        USING ERRCODE = '23514';
    END IF;

    IF COALESCE(array_length(v_seen_ids, 1), 0) <> array_length(v_expected_ids, 1) THEN
      RAISE EXCEPTION 'Phase % passing decision is missing required checklist criteria (expected %, got %)',
        p_phase_id, array_length(v_expected_ids, 1), COALESCE(array_length(v_seen_ids, 1), 0)
        USING ERRCODE = '23514';
    END IF;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION newsroom.fn_gsr_validate_criteria_responses(smallint, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_validate_criteria_responses(smallint, text, jsonb) TO authenticated, service_role;

-- Enforce complete canonical checklist validation in BOTH direct INSERT trigger and RPC
CREATE OR REPLACE FUNCTION newsroom.fn_gsr_bind_review_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_assignment newsroom.gsr_review_assignments%ROWTYPE;
  v_profile newsroom.gsr_reviewer_profiles%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'An authenticated reviewer identity is required' USING ERRCODE = '42501';
  END IF;

  SELECT a.*
    INTO v_assignment
    FROM newsroom.gsr_review_assignments AS a
   WHERE a.id = NEW.assignment_id
   FOR UPDATE;

  IF NOT FOUND OR v_assignment.reviewer_user_id <> auth.uid() THEN
    RAISE EXCEPTION 'No active, unexpired assignment belongs to this reviewer' USING ERRCODE = '42501';
  END IF;

  IF v_assignment.status <> 'assigned' THEN
    RAISE EXCEPTION 'Assignment status "%" is not open for submission', v_assignment.status USING ERRCODE = '23505';
  END IF;

  IF v_assignment.expires_at IS NOT NULL AND v_assignment.expires_at < clock_timestamp() THEN
    RAISE EXCEPTION 'Review assignment has expired' USING ERRCODE = '22000';
  END IF;

  SELECT p.*
    INTO v_profile
    FROM newsroom.gsr_reviewer_profiles AS p
   WHERE p.id = v_assignment.reviewer_profile_id
     AND p.user_id = auth.uid()
     AND p.verification_state = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'An active, verified reviewer profile is required' USING ERRCODE = '42501';
  END IF;

  IF COALESCE(NEW.conflict_of_interest_declared, false) THEN
    IF NEW.decision = 'pass' THEN
      RAISE EXCEPTION 'Conflicted reviewer cannot submit an approving pass decision' USING ERRCODE = '23514';
    END IF;
    IF NEW.notes IS NULL OR char_length(trim(NEW.notes)) = 0 THEN
      RAISE EXCEPTION 'Conflict-of-interest disclosure requires explanatory notes' USING ERRCODE = '23514';
    END IF;
  END IF;

  PERFORM newsroom.fn_gsr_validate_criteria_responses(
    v_assignment.phase_id,
    NEW.decision,
    NEW.criteria_responses
  );

  NEW.story_id := v_assignment.story_id;
  NEW.phase_id := v_assignment.phase_id;
  NEW.reviewer_user_id := auth.uid();
  NEW.reviewer_profile_id := v_assignment.reviewer_profile_id;
  NEW.profile_type := v_profile.profile_type;
  NEW.discipline_or_perspective := NULLIF(trim(COALESCE(v_profile.discipline_or_perspective, '')), '');
  NEW.content_fingerprint := v_assignment.content_fingerprint;
  NEW.reviewed_version := v_assignment.reviewed_version;
  NEW.event_kind := 'submitted';
  NEW.superseded_event_id := NULL;
  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_submit_review_decision(
  p_assignment_id uuid,
  p_decision text,
  p_criteria_responses jsonb DEFAULT '[]'::jsonb,
  p_notes text DEFAULT NULL,
  p_conflict_of_interest_declared boolean DEFAULT false,
  p_idempotency_key text DEFAULT NULL,
  p_expected_story_id uuid DEFAULT NULL,
  p_expected_fingerprint text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_idem text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_coi boolean := COALESCE(p_conflict_of_interest_declared, false);
  v_assignment newsroom.gsr_review_assignments%ROWTYPE;
  v_profile newsroom.gsr_reviewer_profiles%ROWTYPE;
  v_existing newsroom.gsr_review_events%ROWTYPE;
  v_inserted newsroom.gsr_review_events%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'An authenticated reviewer identity is required' USING ERRCODE = '42501';
  END IF;

  IF p_decision NOT IN ('pass', 'fail', 'revision_required') THEN
    RAISE EXCEPTION 'Invalid review decision: %', p_decision USING ERRCODE = '22023';
  END IF;

  SELECT a.*
    INTO v_assignment
    FROM newsroom.gsr_review_assignments AS a
   WHERE a.id = p_assignment_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Review assignment not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_assignment.reviewer_user_id <> v_uid THEN
    RAISE EXCEPTION 'Assignment is bound to a different reviewer identity' USING ERRCODE = '42501';
  END IF;

  IF v_idem IS NOT NULL THEN
    SELECT e.*
      INTO v_existing
      FROM newsroom.gsr_review_events AS e
     WHERE e.idempotency_key = v_idem;

    IF FOUND THEN
      IF v_existing.assignment_id <> p_assignment_id OR v_existing.reviewer_user_id <> v_uid THEN
        RAISE EXCEPTION 'Idempotency key already used for another assignment or reviewer' USING ERRCODE = '23505';
      END IF;
      IF v_existing.decision <> p_decision
         OR v_existing.conflict_of_interest_declared IS DISTINCT FROM v_coi
         OR v_existing.criteria_responses IS DISTINCT FROM COALESCE(p_criteria_responses, '[]'::jsonb)
         OR v_existing.notes IS DISTINCT FROM p_notes THEN
        RAISE EXCEPTION 'Idempotency key payload mismatch for existing submission' USING ERRCODE = '23505';
      END IF;

      RETURN jsonb_build_object(
        'idempotent', true,
        'event', to_jsonb(v_existing),
        'assignment_status', v_assignment.status
      );
    END IF;
  END IF;

  IF v_assignment.status <> 'assigned' THEN
    RAISE EXCEPTION 'Assignment status "%" is not open for submission', v_assignment.status USING ERRCODE = '23505';
  END IF;

  IF v_assignment.expires_at IS NOT NULL AND v_assignment.expires_at < clock_timestamp() THEN
    RAISE EXCEPTION 'Review assignment has expired' USING ERRCODE = '22000';
  END IF;

  IF p_expected_story_id IS NOT NULL AND v_assignment.story_id <> p_expected_story_id THEN
    RAISE EXCEPTION 'Assignment belongs to a different story' USING ERRCODE = '22000';
  END IF;

  IF p_expected_fingerprint IS NOT NULL AND v_assignment.content_fingerprint <> p_expected_fingerprint THEN
    RAISE EXCEPTION 'Story content changed after assignment; assignment is stale and must be re-issued' USING ERRCODE = '40001';
  END IF;

  IF v_coi THEN
    IF p_decision = 'pass' THEN
      RAISE EXCEPTION 'Conflicted reviewer cannot submit an approving pass decision' USING ERRCODE = '23514';
    END IF;
    IF p_notes IS NULL OR char_length(trim(p_notes)) = 0 THEN
      RAISE EXCEPTION 'Conflict-of-interest disclosure requires explanatory notes' USING ERRCODE = '23514';
    END IF;
  END IF;

  PERFORM newsroom.fn_gsr_validate_criteria_responses(
    v_assignment.phase_id,
    p_decision,
    COALESCE(p_criteria_responses, '[]'::jsonb)
  );

  SELECT p.*
    INTO v_profile
    FROM newsroom.gsr_reviewer_profiles AS p
   WHERE p.id = v_assignment.reviewer_profile_id
     AND p.user_id = v_uid
     AND p.verification_state = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'An active, verified reviewer profile is required' USING ERRCODE = '42501';
  END IF;

  INSERT INTO newsroom.gsr_review_events (
    assignment_id,
    story_id,
    phase_id,
    reviewer_user_id,
    reviewer_profile_id,
    profile_type,
    discipline_or_perspective,
    content_fingerprint,
    reviewed_version,
    decision,
    event_kind,
    criteria_responses,
    notes,
    conflict_of_interest_declared,
    idempotency_key
  ) VALUES (
    v_assignment.id,
    v_assignment.story_id,
    v_assignment.phase_id,
    v_uid,
    v_assignment.reviewer_profile_id,
    v_profile.profile_type,
    NULLIF(trim(COALESCE(v_profile.discipline_or_perspective, '')), ''),
    v_assignment.content_fingerprint,
    v_assignment.reviewed_version,
    p_decision,
    'submitted',
    COALESCE(p_criteria_responses, '[]'::jsonb),
    p_notes,
    v_coi,
    v_idem
  )
  RETURNING * INTO v_inserted;

  SELECT status INTO v_assignment.status
    FROM newsroom.gsr_review_assignments
   WHERE id = v_assignment.id;

  RETURN jsonb_build_object(
    'idempotent', false,
    'event', to_jsonb(v_inserted),
    'assignment_status', v_assignment.status
  );
END;
$$;

-- ─── 2. Phase 6 Evidence Chronology & Separate Audited Backfill ──────────────
ALTER TABLE newsroom.gsr_phase6_machine_evidence
  ADD COLUMN IF NOT EXISTS backfill_reason text,
  ADD COLUMN IF NOT EXISTS backfill_actor_user_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT;

ALTER TABLE newsroom.gsr_phase6_machine_evidence
  DROP CONSTRAINT IF EXISTS gsr_phase6_machine_evidence_execution_source_check;

ALTER TABLE newsroom.gsr_phase6_machine_evidence
  ADD CONSTRAINT gsr_phase6_machine_evidence_execution_source_check
  CHECK (execution_source IN ('server_machine_execution', 'historical_backfill'));

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_phase6_bind_and_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
  v_story RECORD;
  v_is_backfill boolean := false;
BEGIN
  SELECT r.*
    INTO v_run
    FROM newsroom.story_production_runs AS r
   WHERE r.id = NEW.job_run_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Phase 6 machine evidence requires an existing newsroom.story_production_runs row (id=%)', NEW.job_run_id
      USING ERRCODE = '23503';
  END IF;

  IF v_run.story_id IS DISTINCT FROM NEW.story_id::text THEN
    RAISE EXCEPTION 'Phase 6 machine evidence story_id (%) does not match production run story_id (%)', NEW.story_id, v_run.story_id
      USING ERRCODE = '23514';
  END IF;

  IF v_run.version IS DISTINCT FROM NEW.production_run_version THEN
    RAISE EXCEPTION 'Phase 6 machine evidence production_run_version (%) does not match production run version (%)', NEW.production_run_version, v_run.version
      USING ERRCODE = '23514';
  END IF;

  v_is_backfill :=
    NEW.execution_source = 'historical_backfill'
    AND current_setting('newsroom.allow_phase6_backfill', true) = 'on';

  IF v_is_backfill THEN
    IF NEW.backfill_reason IS NULL OR char_length(trim(NEW.backfill_reason)) < 5 THEN
      RAISE EXCEPTION 'Historical Phase 6 backfill requires an explanatory backfill_reason (>= 5 chars)'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.backfill_actor_user_id IS NULL THEN
      RAISE EXCEPTION 'Historical Phase 6 backfill requires backfill_actor_user_id'
        USING ERRCODE = '23514';
    END IF;
    IF v_run.stage NOT IN ('awaiting_human_approval', 'published', 'blocked') THEN
      RAISE EXCEPTION 'Production run % in stage "%" is not eligible for historical Phase 6 backfill', NEW.job_run_id, v_run.stage
        USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1
        FROM newsroom.gsr_phase6_machine_evidence AS existing
       WHERE existing.job_run_id = NEW.job_run_id
         AND existing.story_version = NEW.story_version
    ) THEN
      RAISE EXCEPTION 'Historical Phase 6 backfill cannot overwrite or duplicate existing evidence for run % story_version %', NEW.job_run_id, NEW.story_version
        USING ERRCODE = '23505';
    END IF;
  ELSE
    -- Normal Phase 6 evidence production is strictly restricted to pre-publication awaiting_human_approval.
    IF v_run.stage <> 'awaiting_human_approval' THEN
      RAISE EXCEPTION 'Production run % in stage "%" is not eligible for normal Phase 6 machine evidence (awaiting_human_approval required)', NEW.job_run_id, v_run.stage
        USING ERRCODE = '23514';
    END IF;
    NEW.execution_source := 'server_machine_execution';
    NEW.backfill_reason := NULL;
    NEW.backfill_actor_user_id := NULL;
  END IF;

  IF NEW.executed_at < (v_run.created_at - interval '1 second') THEN
    RAISE EXCEPTION 'Phase 6 machine evidence executed_at (%) predates production run creation (%)', NEW.executed_at, v_run.created_at
      USING ERRCODE = '23514';
  END IF;

  SELECT s.id, s.version
    INTO v_story
    FROM public.stories AS s
   WHERE s.id = NEW.story_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Story % not found for Phase 6 machine evidence', NEW.story_id
      USING ERRCODE = '23503';
  END IF;

  IF v_story.version IS DISTINCT FROM NEW.story_version THEN
    RAISE EXCEPTION 'Phase 6 machine evidence story_version (%) does not match public.stories.version (%)', NEW.story_version, v_story.version
      USING ERRCODE = '23514';
  END IF;

  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_backfill_phase6_machine_evidence(
  p_job_run_id uuid,
  p_story_id uuid,
  p_content_fingerprint text,
  p_ruleset_version text,
  p_executed_at timestamptz,
  p_output_digest text,
  p_passed boolean,
  p_metrics jsonb,
  p_thresholds jsonb,
  p_actor_user_id uuid,
  p_backfill_reason text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
  v_story RECORD;
  v_inserted newsroom.gsr_phase6_machine_evidence%ROWTYPE;
BEGIN
  IF p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Historical Phase 6 backfill requires p_actor_user_id' USING ERRCODE = '42501';
  END IF;

  IF p_backfill_reason IS NULL OR char_length(trim(p_backfill_reason)) < 5 THEN
    RAISE EXCEPTION 'Historical Phase 6 backfill requires p_backfill_reason (>= 5 chars)' USING ERRCODE = '22023';
  END IF;

  SELECT r.*
    INTO v_run
    FROM newsroom.story_production_runs AS r
   WHERE r.id = p_job_run_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Production run % not found for historical Phase 6 backfill', p_job_run_id USING ERRCODE = 'P0002';
  END IF;

  SELECT s.id, s.version
    INTO v_story
    FROM public.stories AS s
   WHERE s.id = p_story_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Story % not found for historical Phase 6 backfill', p_story_id USING ERRCODE = 'P0002';
  END IF;

  PERFORM set_config('newsroom.allow_phase6_backfill', 'on', true);

  INSERT INTO newsroom.gsr_phase6_machine_evidence (
    job_run_id,
    production_run_version,
    story_id,
    story_version,
    content_fingerprint,
    ruleset_version,
    executed_at,
    output_digest,
    passed,
    metrics,
    thresholds,
    execution_source,
    recorded_by_user_id,
    backfill_reason,
    backfill_actor_user_id
  ) VALUES (
    v_run.id,
    v_run.version,
    p_story_id,
    v_story.version,
    p_content_fingerprint,
    p_ruleset_version,
    p_executed_at,
    p_output_digest,
    p_passed,
    COALESCE(p_metrics, '{}'::jsonb),
    COALESCE(p_thresholds, '{}'::jsonb),
    'historical_backfill',
    p_actor_user_id,
    trim(p_backfill_reason),
    p_actor_user_id
  )
  RETURNING * INTO v_inserted;

  PERFORM set_config('newsroom.allow_phase6_backfill', 'off', true);

  RETURN to_jsonb(v_inserted);
END;
$$;

REVOKE ALL ON FUNCTION newsroom.fn_gsr_phase6_bind_and_validate() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_backfill_phase6_machine_evidence(uuid, uuid, text, text, timestamptz, text, boolean, jsonb, jsonb, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_backfill_phase6_machine_evidence(uuid, uuid, text, text, timestamptz, text, boolean, jsonb, jsonb, uuid, text) TO service_role;
