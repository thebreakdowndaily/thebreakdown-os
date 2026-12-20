-- Forward Reconciliation Migration: Authenticated Gold Standard Review Ledger (Issue #181)
-- Resolves staging version-037 collision cleanly using a forward timestamped version and enforces
-- DB-level anti-self-approval + least-privilege search_path hardening on scheduler RPCs.

CREATE SCHEMA IF NOT EXISTS newsroom;

CREATE TABLE IF NOT EXISTS newsroom.gsr_reviewer_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  display_name TEXT NOT NULL,
  profile_type TEXT NOT NULL CHECK (
    profile_type IN (
      'external_expert',
      'upsc_aspirant',
      'ma_history_student',
      'journalist',
      'curious_layperson',
      'fact_checker',
      'editor',
      'visual_reviewer',
      'editor_in_chief'
    )
  ),
  discipline_or_perspective TEXT,
  verification_state TEXT NOT NULL DEFAULT 'pending' CHECK (
    verification_state IN ('pending', 'active', 'suspended', 'revoked')
  ),
  verification_evidence_ref TEXT,
  approved_by_user_id UUID REFERENCES auth.users(id),
  approved_at TIMESTAMPTZ,
  revoked_by_user_id UUID REFERENCES auth.users(id),
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, profile_type),
  CONSTRAINT gsr_reviewer_profiles_id_user_unique UNIQUE (id, user_id),
  CONSTRAINT gsr_reviewer_profiles_id_user_type_unique UNIQUE (id, user_id, profile_type),
  CONSTRAINT gsr_reviewer_profiles_no_self_approval CHECK (
    verification_state <> 'active'
    OR (approved_by_user_id IS NOT NULL AND approved_by_user_id <> user_id)
  )
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'gsr_reviewer_profiles_no_self_approval'
      AND conrelid = 'newsroom.gsr_reviewer_profiles'::regclass
  ) THEN
    ALTER TABLE newsroom.gsr_reviewer_profiles
      ADD CONSTRAINT gsr_reviewer_profiles_no_self_approval
      CHECK (
        verification_state <> 'active'
        OR (approved_by_user_id IS NOT NULL AND approved_by_user_id <> user_id)
      );
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS newsroom.gsr_review_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
  phase_id SMALLINT NOT NULL CHECK (phase_id BETWEEN 1 AND 7),
  reviewer_profile_id UUID NOT NULL,
  reviewer_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  assigned_by_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  content_fingerprint TEXT NOT NULL,
  reviewed_version INTEGER NOT NULL DEFAULT 1 CHECK (reviewed_version > 0),
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (
    status IN ('assigned', 'completed', 'stale', 'revoked')
  ),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  CONSTRAINT gsr_assignments_profile_user_fk
    FOREIGN KEY (reviewer_profile_id, reviewer_user_id)
    REFERENCES newsroom.gsr_reviewer_profiles (id, user_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT gsr_assignments_binding_unique UNIQUE (
    id, story_id, phase_id, reviewer_user_id, reviewer_profile_id,
    content_fingerprint, reviewed_version
  )
);

CREATE INDEX IF NOT EXISTS idx_gsr_assignments_story_phase
  ON newsroom.gsr_review_assignments (story_id, phase_id, content_fingerprint);

CREATE TABLE IF NOT EXISTS newsroom.gsr_review_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id UUID NOT NULL,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE CASCADE,
  phase_id SMALLINT NOT NULL CHECK (phase_id BETWEEN 1 AND 7),
  reviewer_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  reviewer_profile_id UUID NOT NULL,
  profile_type TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  reviewed_version INTEGER NOT NULL CHECK (reviewed_version > 0),
  decision TEXT NOT NULL CHECK (decision IN ('pass', 'fail', 'revision_required')),
  event_kind TEXT NOT NULL DEFAULT 'submitted' CHECK (event_kind IN ('submitted', 'superseded', 'revoked')),
  criteria_responses JSONB NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(criteria_responses) = 'array'),
  notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 10000),
  conflict_of_interest_declared BOOLEAN NOT NULL,
  superseded_event_id UUID REFERENCES newsroom.gsr_review_events(id) ON DELETE RESTRICT,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT gsr_events_assignment_binding_fk
    FOREIGN KEY (
      assignment_id, story_id, phase_id, reviewer_user_id, reviewer_profile_id,
      content_fingerprint, reviewed_version
    )
    REFERENCES newsroom.gsr_review_assignments (
      id, story_id, phase_id, reviewer_user_id, reviewer_profile_id,
      content_fingerprint, reviewed_version
    )
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT gsr_events_profile_identity_fk
    FOREIGN KEY (reviewer_profile_id, reviewer_user_id, profile_type)
    REFERENCES newsroom.gsr_reviewer_profiles (id, user_id, profile_type)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_gsr_events_story_phase_fp
  ON newsroom.gsr_review_events (story_id, phase_id, content_fingerprint);

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_events_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, newsroom, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'newsroom.gsr_review_events is append-only; % is prohibited', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_gsr_events_immutable ON newsroom.gsr_review_events;
CREATE TRIGGER trg_gsr_events_immutable
  BEFORE UPDATE OR DELETE ON newsroom.gsr_review_events
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_events_immutable();

CREATE OR REPLACE FUNCTION newsroom.fn_gsr_bind_review_event()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, newsroom, public, auth, pg_temp
AS $$
DECLARE
  v_assignment newsroom.gsr_review_assignments%ROWTYPE;
  v_profile newsroom.gsr_reviewer_profiles%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'An authenticated reviewer identity is required';
  END IF;

  SELECT a.*
    INTO v_assignment
    FROM newsroom.gsr_review_assignments AS a
   WHERE a.id = NEW.assignment_id
     AND a.reviewer_user_id = auth.uid()
     AND a.status = 'assigned'
     AND (a.expires_at IS NULL OR a.expires_at >= clock_timestamp());

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No active, unexpired assignment belongs to this reviewer';
  END IF;

  SELECT p.*
    INTO v_profile
    FROM newsroom.gsr_reviewer_profiles AS p
   WHERE p.id = v_assignment.reviewer_profile_id
     AND p.user_id = auth.uid()
     AND p.verification_state = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'An active, verified reviewer profile is required';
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

DROP TRIGGER IF EXISTS trg_gsr_bind_review_event ON newsroom.gsr_review_events;
CREATE TRIGGER trg_gsr_bind_review_event
  BEFORE INSERT ON newsroom.gsr_review_events
  FOR EACH ROW
  EXECUTE FUNCTION newsroom.fn_gsr_bind_review_event();

ALTER TABLE newsroom.gsr_reviewer_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.gsr_review_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.gsr_review_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS gsr_profiles_select_self_or_editor ON newsroom.gsr_reviewer_profiles;
CREATE POLICY gsr_profiles_select_self_or_editor ON newsroom.gsr_reviewer_profiles
  FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR public.current_app_role() IN ('editor', 'managing_editor', 'owner')
  );

DROP POLICY IF EXISTS gsr_profiles_manage_editors ON newsroom.gsr_reviewer_profiles;
DROP POLICY IF EXISTS gsr_profiles_insert_managing_editors ON newsroom.gsr_reviewer_profiles;
CREATE POLICY gsr_profiles_insert_managing_editors ON newsroom.gsr_reviewer_profiles
  FOR INSERT TO authenticated
  WITH CHECK (
    public.current_app_role() IN ('managing_editor', 'owner')
    AND (
      verification_state <> 'active'
      OR (
        user_id <> (SELECT auth.uid())
        AND approved_by_user_id = (SELECT auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS gsr_profiles_update_managing_editors ON newsroom.gsr_reviewer_profiles;
CREATE POLICY gsr_profiles_update_managing_editors ON newsroom.gsr_reviewer_profiles
  FOR UPDATE TO authenticated
  USING (public.current_app_role() IN ('managing_editor', 'owner'))
  WITH CHECK (
    public.current_app_role() IN ('managing_editor', 'owner')
    AND (
      verification_state <> 'active'
      OR (
        user_id <> (SELECT auth.uid())
        AND approved_by_user_id = (SELECT auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS gsr_assignments_select_self_or_editor ON newsroom.gsr_review_assignments;
CREATE POLICY gsr_assignments_select_self_or_editor ON newsroom.gsr_review_assignments
  FOR SELECT TO authenticated
  USING (
    reviewer_user_id = (SELECT auth.uid())
    OR public.current_app_role() IN ('editor', 'managing_editor', 'owner')
  );

DROP POLICY IF EXISTS gsr_assignments_manage_editors ON newsroom.gsr_review_assignments;
DROP POLICY IF EXISTS gsr_assignments_insert_editors ON newsroom.gsr_review_assignments;
CREATE POLICY gsr_assignments_insert_editors ON newsroom.gsr_review_assignments
  FOR INSERT TO authenticated
  WITH CHECK (
    public.current_app_role() IN ('editor', 'managing_editor', 'owner')
    AND assigned_by_user_id = (SELECT auth.uid())
  );

DROP POLICY IF EXISTS gsr_assignments_update_editors ON newsroom.gsr_review_assignments;
CREATE POLICY gsr_assignments_update_editors ON newsroom.gsr_review_assignments
  FOR UPDATE TO authenticated
  USING (public.current_app_role() IN ('editor', 'managing_editor', 'owner'))
  WITH CHECK (public.current_app_role() IN ('editor', 'managing_editor', 'owner'));

DROP POLICY IF EXISTS gsr_events_select_self_or_editor ON newsroom.gsr_review_events;
CREATE POLICY gsr_events_select_self_or_editor ON newsroom.gsr_review_events
  FOR SELECT TO authenticated
  USING (
    reviewer_user_id = (SELECT auth.uid())
    OR public.current_app_role() IN ('editor', 'managing_editor', 'owner')
  );

DROP POLICY IF EXISTS gsr_events_insert_own_active_assignment ON newsroom.gsr_review_events;
CREATE POLICY gsr_events_insert_own_active_assignment ON newsroom.gsr_review_events
  FOR INSERT TO authenticated
  WITH CHECK (
    reviewer_user_id = (SELECT auth.uid())
    AND event_kind = 'submitted'
    AND superseded_event_id IS NULL
    AND EXISTS (
      SELECT 1
        FROM newsroom.gsr_reviewer_profiles AS p
        JOIN newsroom.gsr_review_assignments AS a
          ON a.reviewer_profile_id = p.id
       WHERE p.id = newsroom.gsr_review_events.reviewer_profile_id
         AND p.user_id = (SELECT auth.uid())
         AND p.profile_type = newsroom.gsr_review_events.profile_type
         AND p.verification_state = 'active'
         AND a.id = newsroom.gsr_review_events.assignment_id
         AND a.reviewer_user_id = (SELECT auth.uid())
         AND a.reviewer_profile_id = newsroom.gsr_review_events.reviewer_profile_id
         AND a.story_id = newsroom.gsr_review_events.story_id
         AND a.phase_id = newsroom.gsr_review_events.phase_id
         AND a.content_fingerprint = newsroom.gsr_review_events.content_fingerprint
         AND a.reviewed_version = newsroom.gsr_review_events.reviewed_version
         AND a.status = 'assigned'
         AND (a.expires_at IS NULL OR a.expires_at >= now())
    )
  );

REVOKE ALL ON TABLE
  newsroom.gsr_reviewer_profiles,
  newsroom.gsr_review_assignments,
  newsroom.gsr_review_events
FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA newsroom TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE
  newsroom.gsr_reviewer_profiles,
  newsroom.gsr_review_assignments
TO authenticated;
GRANT SELECT, INSERT ON TABLE newsroom.gsr_review_events TO authenticated;
GRANT ALL ON TABLE
  newsroom.gsr_reviewer_profiles,
  newsroom.gsr_review_assignments,
  newsroom.gsr_review_events
TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_gsr_events_immutable() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION newsroom.fn_gsr_bind_review_event() FROM PUBLIC, anon, authenticated;

-- Harden search_path on scheduler SECURITY DEFINER RPCs without altering grants
DO $$
BEGIN
  IF to_regprocedure('public.fn_claim_due_schedule_entry()') IS NOT NULL THEN
    ALTER FUNCTION public.fn_claim_due_schedule_entry()
      SET search_path TO 'pg_catalog', 'public', 'pg_temp';
  END IF;
  IF to_regprocedure('public.fn_publish_story_with_audit(uuid)') IS NOT NULL THEN
    ALTER FUNCTION public.fn_publish_story_with_audit(uuid)
      SET search_path TO 'pg_catalog', 'public', 'pg_temp';
  END IF;
END $$;
