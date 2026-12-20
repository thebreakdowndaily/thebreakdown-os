-- Forward Migration: GSR Ledger Hardening (Phase 6 Provenance, COI Lifecycle, Atomic Submission) & Atomic Scheduler Publication Fencing
-- Builds on 20261216161710 and 20261216161804 without mutating applied migrations.

CREATE SCHEMA IF NOT EXISTS newsroom;

-- ─── 1. Server-side Phase 6 Machine Evidence Ledger ───────────────────────────
CREATE TABLE IF NOT EXISTS newsroom.gsr_phase6_machine_evidence (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_run_id UUID NOT NULL REFERENCES newsroom.story_production_runs(id) ON DELETE RESTRICT,
  production_run_version INTEGER NOT NULL CHECK (production_run_version >= 1),
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
  story_version INTEGER NOT NULL CHECK (story_version >= 1),
  content_fingerprint TEXT NOT NULL,
  ruleset_version TEXT NOT NULL,
  executed_at TIMESTAMPTZ NOT NULL,
  output_digest TEXT NOT NULL CHECK (output_digest ~ '^[a-f0-9]{64}$'),
  passed BOOLEAN NOT NULL,
  metrics JSONB NOT NULL CHECK (jsonb_typeof(metrics) = 'object'),
  thresholds JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(thresholds) = 'object'),
  execution_source TEXT NOT NULL DEFAULT 'server_machine_execution'
    CHECK (execution_source = 'server_machine_execution'),
  recorded_by_user_id UUID REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gsr_phase6_evidence_lookup
  ON newsroom.gsr_phase6_machine_evidence (story_id, story_version, content_fingerprint, executed_at DESC);

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_phase6_evidence_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'newsroom.gsr_phase6_machine_evidence is append-only; % is prohibited', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_phase6_evidence_immutable ON newsroom.gsr_phase6_machine_evidence;
CREATE TRIGGER trg_gsr_phase6_evidence_immutable
  BEFORE UPDATE OR DELETE ON newsroom.gsr_phase6_machine_evidence
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_phase6_evidence_immutable();

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_phase6_bind_and_validate()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
  v_story RECORD;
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

  IF v_run.stage NOT IN ('draft_compiled', 'gate_evaluated', 'awaiting_human_approval', 'publishing', 'published', 'blocked') THEN
    RAISE EXCEPTION 'Production run % in stage "%" is not eligible for Phase 6 machine evidence', NEW.job_run_id, v_run.stage
      USING ERRCODE = '23514';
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

  NEW.execution_source := 'server_machine_execution';
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_phase6_bind_and_validate ON newsroom.gsr_phase6_machine_evidence;
CREATE TRIGGER trg_gsr_phase6_bind_and_validate
  BEFORE INSERT ON newsroom.gsr_phase6_machine_evidence
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_phase6_bind_and_validate();

ALTER TABLE newsroom.gsr_phase6_machine_evidence ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gsr_phase6_select_editors ON newsroom.gsr_phase6_machine_evidence;
CREATE POLICY gsr_phase6_select_editors ON newsroom.gsr_phase6_machine_evidence
  FOR SELECT TO authenticated
  USING (public.current_app_role() IN ('editor', 'managing_editor', 'owner'));

REVOKE ALL ON TABLE newsroom.gsr_phase6_machine_evidence FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE newsroom.gsr_phase6_machine_evidence TO authenticated;
GRANT ALL ON TABLE newsroom.gsr_phase6_machine_evidence TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_gsr_phase6_evidence_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_phase6_bind_and_validate() FROM PUBLIC, anon, authenticated;

-- ─── 2. Atomic Review Submission, Terminal Decision Fencing & COI Constraints ─
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gsr_events_no_coi_pass'
      AND conrelid = 'newsroom.gsr_review_events'::regclass
  ) THEN
    ALTER TABLE newsroom.gsr_review_events
      ADD CONSTRAINT gsr_events_no_coi_pass
      CHECK (NOT (conflict_of_interest_declared AND decision = 'pass'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'gsr_events_coi_requires_notes'
      AND conrelid = 'newsroom.gsr_review_events'::regclass
  ) THEN
    ALTER TABLE newsroom.gsr_review_events
      ADD CONSTRAINT gsr_events_coi_requires_notes
      CHECK (NOT (conflict_of_interest_declared AND (notes IS NULL OR char_length(trim(notes)) = 0)));
  END IF;
END $$;

-- At most one terminal submitted decision (pass, fail, or COI recusal) per assignment.
CREATE UNIQUE INDEX IF NOT EXISTS uq_gsr_one_terminal_event_per_assignment
  ON newsroom.gsr_review_events (assignment_id)
  WHERE event_kind = 'submitted'
    AND (decision IN ('pass', 'fail') OR conflict_of_interest_declared = true);

-- Lock assignment FOR UPDATE during direct or RPC inserts so concurrent submissions serialize cleanly.
-- Uses SECURITY DEFINER so ordinary reviewers (who lack table-wide UPDATE RLS on gsr_review_assignments)
-- still acquire the assignment row lock while strictly enforcing auth.uid() = v_assignment.reviewer_user_id.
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

  NEW.story_id := v_assignment.story_id;
  NEW.phase_id := v_assignment.phase_id;
  NEW.reviewer_user_id := auth.uid();
  NEW.reviewer_profile_id := v_assignment.reviewer_profile_id;
  NEW.profile_type := v_profile.profile_type;
  NEW.content_fingerprint := v_assignment.content_fingerprint;
  NEW.reviewed_version := v_assignment.reviewed_version;
  NEW.event_kind := 'submitted';
  NEW.superseded_event_id := NULL;
  NEW.created_at := clock_timestamp();

  RETURN NEW;
END;
$$;

-- Atomically transition assignment status inside the same transaction as event insertion
-- even for direct PostgREST INSERTs by non-editor reviewers.
CREATE OR REPLACE FUNCTION newsroom.fn_gsr_sync_assignment_on_event_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp'
AS $$
BEGIN
  IF NEW.event_kind = 'submitted' THEN
    IF NEW.conflict_of_interest_declared = true THEN
      UPDATE newsroom.gsr_review_assignments
         SET status = 'revoked'
       WHERE id = NEW.assignment_id
         AND status = 'assigned';
    ELSIF NEW.decision IN ('pass', 'fail') THEN
      UPDATE newsroom.gsr_review_assignments
         SET status = 'completed'
       WHERE id = NEW.assignment_id
         AND status = 'assigned';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_sync_assignment_on_event_insert ON newsroom.gsr_review_events;
CREATE TRIGGER trg_gsr_sync_assignment_on_event_insert
  AFTER INSERT ON newsroom.gsr_review_events
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_sync_assignment_on_event_insert();

REVOKE ALL ON FUNCTION newsroom.fn_gsr_sync_assignment_on_event_insert() FROM PUBLIC, anon, authenticated;

-- Transactional RPC for authenticated reviewers: locks assignment, supports idempotent retries,
-- enforces auth.uid() binding, inserts immutable event, and transitions assignment atomically.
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

REVOKE ALL ON FUNCTION newsroom.fn_gsr_submit_review_decision(uuid, text, jsonb, text, boolean, text, uuid, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_submit_review_decision(uuid, text, jsonb, text, boolean, text, uuid, text)
  TO authenticated;

-- ─── 3. Append-Only COI / Review Event Adjudication Table & RPC ──────────────
CREATE TABLE IF NOT EXISTS newsroom.gsr_review_event_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_event_id UUID NOT NULL REFERENCES newsroom.gsr_review_events(id) ON DELETE RESTRICT,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
  phase_id SMALLINT NOT NULL CHECK (phase_id BETWEEN 1 AND 7),
  assignment_id UUID NOT NULL REFERENCES newsroom.gsr_review_assignments(id) ON DELETE RESTRICT,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('superseded', 'revoked')),
  actor_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('managing_editor', 'owner')),
  reason TEXT NOT NULL CHECK (char_length(trim(reason)) >= 3 AND char_length(reason) <= 5000),
  replacement_event_id UUID REFERENCES newsroom.gsr_review_events(id) ON DELETE RESTRICT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_gsr_event_actions_lookup
  ON newsroom.gsr_review_event_actions (story_id, phase_id, target_event_id, created_at ASC);

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_event_actions_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp'
AS $$
BEGIN
  RAISE EXCEPTION 'newsroom.gsr_review_event_actions is append-only; % is prohibited', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_event_actions_immutable ON newsroom.gsr_review_event_actions;
CREATE TRIGGER trg_gsr_event_actions_immutable
  BEFORE UPDATE OR DELETE ON newsroom.gsr_review_event_actions
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_event_actions_immutable();

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_bind_review_event_action()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role text;
  v_target newsroom.gsr_review_events%ROWTYPE;
  v_replacement newsroom.gsr_review_events%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'An authenticated managing_editor or owner identity is required' USING ERRCODE = '42501';
  END IF;

  v_role := public.current_app_role();
  IF v_role NOT IN ('managing_editor', 'owner') THEN
    RAISE EXCEPTION 'Only managing_editor or owner may record GSR event adjudication actions' USING ERRCODE = '42501';
  END IF;

  SELECT e.*
    INTO v_target
    FROM newsroom.gsr_review_events AS e
   WHERE e.id = NEW.target_event_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target GSR review event % not found', NEW.target_event_id USING ERRCODE = 'P0002';
  END IF;

  IF v_target.reviewer_user_id = v_uid THEN
    RAISE EXCEPTION 'Reviewers cannot supersede or clear their own review event' USING ERRCODE = '42501';
  END IF;

  IF NEW.replacement_event_id IS NOT NULL THEN
    SELECT e.*
      INTO v_replacement
      FROM newsroom.gsr_review_events AS e
     WHERE e.id = NEW.replacement_event_id
     FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Replacement review event % not found', NEW.replacement_event_id USING ERRCODE = '23503';
    END IF;

    IF v_replacement.story_id <> v_target.story_id
       OR v_replacement.phase_id <> v_target.phase_id
       OR v_replacement.content_fingerprint <> v_target.content_fingerprint THEN
      RAISE EXCEPTION 'Replacement event must match target story, phase, and content fingerprint' USING ERRCODE = '23514';
    END IF;

    IF v_replacement.event_kind <> 'submitted'
       OR v_replacement.decision <> 'pass'
       OR v_replacement.conflict_of_interest_declared = true THEN
      RAISE EXCEPTION 'Replacement event must be a non-conflicted approving submission' USING ERRCODE = '23514';
    END IF;

    IF v_replacement.reviewer_user_id = v_target.reviewer_user_id THEN
      RAISE EXCEPTION 'Replacement event must come from an independent reviewer' USING ERRCODE = '23514';
    END IF;
  END IF;

  NEW.story_id := v_target.story_id;
  NEW.phase_id := v_target.phase_id;
  NEW.assignment_id := v_target.assignment_id;
  NEW.actor_user_id := v_uid;
  NEW.actor_role := v_role;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_bind_review_event_action ON newsroom.gsr_review_event_actions;
CREATE TRIGGER trg_gsr_bind_review_event_action
  BEFORE INSERT ON newsroom.gsr_review_event_actions
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_bind_review_event_action();

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_sync_assignment_on_action_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'pg_temp'
AS $$
BEGIN
  UPDATE newsroom.gsr_review_assignments
     SET status = 'revoked'
   WHERE id = NEW.assignment_id
     AND status <> 'revoked';
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_sync_assignment_on_action_insert ON newsroom.gsr_review_event_actions;
CREATE TRIGGER trg_gsr_sync_assignment_on_action_insert
  AFTER INSERT ON newsroom.gsr_review_event_actions
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_sync_assignment_on_action_insert();

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_adjudicate_review_event(
  p_target_event_id uuid,
  p_action_kind text,
  p_reason text,
  p_replacement_event_id uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'auth', 'pg_temp'
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role text;
  v_idem text := NULLIF(trim(COALESCE(p_idempotency_key, '')), '');
  v_target newsroom.gsr_review_events%ROWTYPE;
  v_existing newsroom.gsr_review_event_actions%ROWTYPE;
  v_inserted newsroom.gsr_review_event_actions%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'An authenticated managing_editor or owner identity is required' USING ERRCODE = '42501';
  END IF;

  v_role := public.current_app_role();
  IF v_role NOT IN ('managing_editor', 'owner') THEN
    RAISE EXCEPTION 'Only managing_editor or owner may adjudicate GSR review events' USING ERRCODE = '42501';
  END IF;

  IF p_action_kind NOT IN ('superseded', 'revoked') THEN
    RAISE EXCEPTION 'Invalid adjudication action_kind: %', p_action_kind USING ERRCODE = '22023';
  END IF;

  SELECT e.*
    INTO v_target
    FROM newsroom.gsr_review_events AS e
   WHERE e.id = p_target_event_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target GSR review event not found' USING ERRCODE = 'P0002';
  END IF;

  IF v_idem IS NOT NULL THEN
    SELECT a.*
      INTO v_existing
      FROM newsroom.gsr_review_event_actions AS a
     WHERE a.idempotency_key = v_idem;

    IF FOUND THEN
      IF v_existing.target_event_id <> p_target_event_id OR v_existing.actor_user_id <> v_uid THEN
        RAISE EXCEPTION 'Idempotency key already used for another adjudication target or actor' USING ERRCODE = '23505';
      END IF;
      RETURN jsonb_build_object('idempotent', true, 'action', to_jsonb(v_existing));
    END IF;
  END IF;

  INSERT INTO newsroom.gsr_review_event_actions (
    target_event_id,
    story_id,
    phase_id,
    assignment_id,
    action_kind,
    actor_user_id,
    actor_role,
    reason,
    replacement_event_id,
    idempotency_key
  ) VALUES (
    v_target.id,
    v_target.story_id,
    v_target.phase_id,
    v_target.assignment_id,
    p_action_kind,
    v_uid,
    v_role,
    p_reason,
    p_replacement_event_id,
    v_idem
  )
  RETURNING * INTO v_inserted;

  RETURN jsonb_build_object('idempotent', false, 'action', to_jsonb(v_inserted));
END;
$$;

ALTER TABLE newsroom.gsr_review_event_actions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gsr_event_actions_select_self_or_editor ON newsroom.gsr_review_event_actions;
CREATE POLICY gsr_event_actions_select_self_or_editor ON newsroom.gsr_review_event_actions
  FOR SELECT TO authenticated
  USING (
    actor_user_id = (SELECT auth.uid())
    OR public.current_app_role() IN ('editor', 'managing_editor', 'owner')
    OR EXISTS (
      SELECT 1
        FROM newsroom.gsr_review_events AS e
       WHERE e.id = target_event_id
         AND e.reviewer_user_id = (SELECT auth.uid())
    )
  );

DROP POLICY IF EXISTS gsr_event_actions_insert_managing_editors ON newsroom.gsr_review_event_actions;
CREATE POLICY gsr_event_actions_insert_managing_editors ON newsroom.gsr_review_event_actions
  FOR INSERT TO authenticated
  WITH CHECK (
    public.current_app_role() IN ('managing_editor', 'owner')
    AND actor_user_id = (SELECT auth.uid())
    AND EXISTS (
      SELECT 1
        FROM newsroom.gsr_review_events AS e
       WHERE e.id = newsroom.gsr_review_event_actions.target_event_id
         AND e.story_id = newsroom.gsr_review_event_actions.story_id
         AND e.phase_id = newsroom.gsr_review_event_actions.phase_id
         AND e.assignment_id = newsroom.gsr_review_event_actions.assignment_id
         AND e.reviewer_user_id <> (SELECT auth.uid())
    )
  );

REVOKE ALL ON TABLE newsroom.gsr_review_event_actions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE newsroom.gsr_review_event_actions TO authenticated;
GRANT ALL ON TABLE newsroom.gsr_review_event_actions TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_gsr_event_actions_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_bind_review_event_action() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_sync_assignment_on_action_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_adjudicate_review_event(uuid, text, text, uuid, text)
  FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_adjudicate_review_event(uuid, text, text, uuid, text)
  TO authenticated;

-- ─── 4. Atomic Scheduler Publication Fenced RPC ──────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_publish_scheduled_story_fenced(
  p_schedule_id uuid,
  p_story_id uuid,
  p_claim_fence text,
  p_published_at timestamptz DEFAULT now(),
  p_updated_by uuid DEFAULT NULL,
  p_gold_standard_audit jsonb DEFAULT NULL,
  p_content_fingerprint text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_sched public.editorial_schedule%ROWTYPE;
  v_story public.stories%ROWTYPE;
  v_pub_ts timestamptz;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_claim_fence IS NULL OR char_length(trim(p_claim_fence)) = 0 THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_ownership_lost',
      'detail', 'Missing schedule claim fence token'
    );
  END IF;

  SELECT s.*
    INTO v_sched
    FROM public.editorial_schedule AS s
   WHERE s.id = p_schedule_id
     AND s.story_id = p_story_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'schedule_not_found'
    );
  END IF;

  IF v_sched.status <> 'in_progress' OR v_sched.block_reason IS DISTINCT FROM p_claim_fence THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_ownership_lost',
      'current_status', v_sched.status
    );
  END IF;

  SELECT st.*
    INTO v_story
    FROM public.stories AS st
   WHERE st.id = p_story_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'story_not_found'
    );
  END IF;

  IF v_story.status = 'published' THEN
    v_pub_ts := COALESCE(v_story.published_at, p_published_at, v_now);
    UPDATE public.editorial_schedule
       SET status = 'published',
           block_reason = NULL,
           published_at = v_pub_ts,
           updated_at = v_now
     WHERE id = p_schedule_id
       AND status = 'in_progress'
       AND block_reason = p_claim_fence;

    RETURN jsonb_build_object(
      'published', false,
      'reason', 'already_published',
      'published_at', v_pub_ts
    );
  END IF;

  IF v_story.status NOT IN ('scheduled', 'review', 'fact_check') THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'story_not_eligible',
      'story_status', v_story.status
    );
  END IF;

  v_pub_ts := COALESCE(p_published_at, v_story.published_at, v_now);

  UPDATE public.stories
     SET status = 'published'::public.story_status,
         published_at = v_pub_ts,
         updated_at = v_now,
         updated_by = COALESCE(p_updated_by, updated_by),
         gold_standard_audit = COALESCE(p_gold_standard_audit, gold_standard_audit),
         content_fingerprint = COALESCE(p_content_fingerprint, content_fingerprint),
         block_reason = NULL,
         blocked_at = NULL
   WHERE id = p_story_id
  RETURNING * INTO v_story;

  UPDATE public.editorial_schedule
     SET status = 'published',
         block_reason = NULL,
         published_at = COALESCE(v_story.published_at, v_pub_ts),
         updated_at = v_now
   WHERE id = p_schedule_id
     AND status = 'in_progress'
     AND block_reason = p_claim_fence;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Schedule ownership lost during atomic publish finalization for schedule %', p_schedule_id;
  END IF;

  RETURN jsonb_build_object(
    'published', true,
    'schedule_id', p_schedule_id,
    'story_id', p_story_id,
    'published_at', COALESCE(v_story.published_at, v_pub_ts)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_publish_scheduled_story_fenced(uuid, uuid, text, timestamptz, uuid, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_publish_scheduled_story_fenced(uuid, uuid, text, timestamptz, uuid, jsonb, text)
  TO service_role;
