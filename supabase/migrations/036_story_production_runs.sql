-- Migration 035: Durable StoryProductionRun Ledger & Audit Events (Issue #156)
-- Purpose:
--   1. Durable newsroom.story_production_runs table with unique idempotency_key,
--      optimistic concurrency control (version), and resumable stage tracking.
--   2. Append-only newsroom.story_production_audit_events table for full auditability.
--   3. Strict fail-closed RLS (TO authenticated; zero anon access; cross-user
--      isolation for non-editor staff).

CREATE SCHEMA IF NOT EXISTS newsroom;

CREATE TABLE IF NOT EXISTS newsroom.story_production_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key text NOT NULL,
  topic text NOT NULL,
  story_type text NOT NULL,
  category text NOT NULL,
  requested_by text NOT NULL,
  stage text NOT NULL CHECK (
    stage IN (
      'intake',
      'research',
      'draft_compiled',
      'gate_evaluated',
      'awaiting_human_approval',
      'publishing',
      'published',
      'blocked',
      'failed'
    )
  ),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  research_project_id text,
  research_run_id text,
  story_id text,
  story_slug text,
  sources_count integer NOT NULL DEFAULT 0,
  claims_count integer NOT NULL DEFAULT 0,
  contradictions_count integer NOT NULL DEFAULT 0,
  gate_preview jsonb,
  approved_by text,
  approved_decision text CHECK (approved_decision IS NULL OR approved_decision IN ('approved', 'rejected')),
  approved_at timestamptz,
  evidence_version integer,
  published_at timestamptz,
  post_effects_completed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (requested_by, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_story_production_runs_stage
  ON newsroom.story_production_runs (stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_story_production_runs_requested_by
  ON newsroom.story_production_runs (requested_by, created_at DESC);

CREATE TABLE IF NOT EXISTS newsroom.story_production_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES newsroom.story_production_runs(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  actor_id text NOT NULL,
  from_stage text,
  to_stage text NOT NULL,
  run_version integer NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_story_production_audit_run_id
  ON newsroom.story_production_audit_events (run_id, created_at ASC);

ALTER TABLE newsroom.story_production_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.story_production_audit_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA newsroom TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON newsroom.story_production_runs TO authenticated;
GRANT SELECT, INSERT ON newsroom.story_production_audit_events TO authenticated;
GRANT ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events TO service_role;

-- Runs: Staff can create runs only as themselves; read own runs or any if editor+
DROP POLICY IF EXISTS staff_select_own_or_editor_runs ON newsroom.story_production_runs;
CREATE POLICY staff_select_own_or_editor_runs
  ON newsroom.story_production_runs
  FOR SELECT TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND (requested_by = auth.uid()::text OR public.is_editor())
  );

DROP POLICY IF EXISTS staff_insert_own_runs ON newsroom.story_production_runs;
CREATE POLICY staff_insert_own_runs
  ON newsroom.story_production_runs
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND requested_by = auth.uid()::text
  );

DROP POLICY IF EXISTS staff_update_own_or_editor_runs ON newsroom.story_production_runs;
CREATE POLICY staff_update_own_or_editor_runs
  ON newsroom.story_production_runs
  FOR UPDATE TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND (requested_by = auth.uid()::text OR public.is_editor())
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND (requested_by = auth.uid()::text OR public.is_editor())
  );

-- Audit Events: Append-only (SELECT + INSERT only; no UPDATE/DELETE policies)
DROP POLICY IF EXISTS staff_select_own_or_editor_audit ON newsroom.story_production_audit_events;
CREATE POLICY staff_select_own_or_editor_audit
  ON newsroom.story_production_audit_events
  FOR SELECT TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND EXISTS (
      SELECT 1 FROM newsroom.story_production_runs r
      WHERE r.id = run_id
        AND (r.requested_by = auth.uid()::text OR public.is_editor())
    )
  );

DROP POLICY IF EXISTS staff_insert_audit_events ON newsroom.story_production_audit_events;
CREATE POLICY staff_insert_audit_events
  ON newsroom.story_production_audit_events
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND public.is_staff()
    AND actor_id = auth.uid()::text
  );

-- Atomic RPC: Claim or create a StoryProductionRun + intake audit event in one transaction
CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_claim_or_create_run(
  p_id uuid,
  p_idempotency_key text,
  p_topic text,
  p_story_type text,
  p_category text,
  p_requested_by text,
  p_stage text,
  p_attempts integer,
  p_sources_count integer,
  p_claims_count integer,
  p_contradictions_count integer,
  p_created_at timestamptz,
  p_updated_at timestamptz,
  p_event_type text,
  p_actor_id text,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
BEGIN
  INSERT INTO newsroom.story_production_runs (
    id, idempotency_key, topic, story_type, category, requested_by,
    stage, version, attempts, sources_count, claims_count, contradictions_count,
    created_at, updated_at
  ) VALUES (
    p_id, p_idempotency_key, p_topic, p_story_type, p_category, p_requested_by,
    p_stage, 1, p_attempts, p_sources_count, p_claims_count, p_contradictions_count,
    p_created_at, p_updated_at
  )
  ON CONFLICT (requested_by, idempotency_key) DO NOTHING
  RETURNING * INTO v_run;

  IF v_run.id IS NOT NULL THEN
    INSERT INTO newsroom.story_production_audit_events (
      run_id, event_type, actor_id, from_stage, to_stage, run_version, payload, created_at
    ) VALUES (
      v_run.id, p_event_type, p_actor_id, NULL, v_run.stage, v_run.version, COALESCE(p_payload, '{}'::jsonb), p_created_at
    );
    RETURN jsonb_build_object('created', true, 'run', to_jsonb(v_run));
  END IF;

  SELECT * INTO v_run
  FROM newsroom.story_production_runs
  WHERE requested_by = p_requested_by
    AND idempotency_key = p_idempotency_key;

  RETURN jsonb_build_object('created', false, 'run', to_jsonb(v_run));
END;
$$;

-- Atomic RPC: OCC-guarded run transition + audit event insert in one transaction
CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_transition_run(
  p_run_id uuid,
  p_expected_version integer,
  p_patch jsonb,
  p_event_type text,
  p_actor_id text,
  p_from_stage text,
  p_to_stage text,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_created_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
BEGIN
  UPDATE newsroom.story_production_runs
  SET
    version = p_expected_version + 1,
    updated_at = COALESCE((p_patch->>'updated_at')::timestamptz, now()),
    stage = COALESCE(p_patch->>'stage', stage),
    attempts = COALESCE((p_patch->>'attempts')::integer, attempts),
    research_project_id = CASE WHEN p_patch ? 'research_project_id' THEN p_patch->>'research_project_id' ELSE research_project_id END,
    research_run_id = CASE WHEN p_patch ? 'research_run_id' THEN p_patch->>'research_run_id' ELSE research_run_id END,
    story_id = CASE WHEN p_patch ? 'story_id' THEN p_patch->>'story_id' ELSE story_id END,
    story_slug = CASE WHEN p_patch ? 'story_slug' THEN p_patch->>'story_slug' ELSE story_slug END,
    sources_count = COALESCE((p_patch->>'sources_count')::integer, sources_count),
    claims_count = COALESCE((p_patch->>'claims_count')::integer, claims_count),
    contradictions_count = COALESCE((p_patch->>'contradictions_count')::integer, contradictions_count),
    gate_preview = CASE WHEN p_patch ? 'gate_preview' THEN p_patch->'gate_preview' ELSE gate_preview END,
    approved_by = CASE WHEN p_patch ? 'approved_by' THEN p_patch->>'approved_by' ELSE approved_by END,
    approved_decision = CASE WHEN p_patch ? 'approved_decision' THEN p_patch->>'approved_decision' ELSE approved_decision END,
    approved_at = CASE WHEN p_patch ? 'approved_at' THEN (p_patch->>'approved_at')::timestamptz ELSE approved_at END,
    evidence_version = CASE WHEN p_patch ? 'evidence_version' THEN (p_patch->>'evidence_version')::integer ELSE evidence_version END,
    published_at = CASE WHEN p_patch ? 'published_at' THEN (p_patch->>'published_at')::timestamptz ELSE published_at END,
    post_effects_completed_at = CASE WHEN p_patch ? 'post_effects_completed_at' THEN (p_patch->>'post_effects_completed_at')::timestamptz ELSE post_effects_completed_at END,
    last_error = CASE WHEN p_patch ? 'last_error' THEN p_patch->>'last_error' ELSE last_error END
  WHERE id = p_run_id
    AND version = p_expected_version
  RETURNING * INTO v_run;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  INSERT INTO newsroom.story_production_audit_events (
    run_id, event_type, actor_id, from_stage, to_stage, run_version, payload, created_at
  ) VALUES (
    v_run.id, p_event_type, p_actor_id, p_from_stage, p_to_stage, v_run.version, COALESCE(p_payload, '{}'::jsonb), p_created_at
  );

  RETURN to_jsonb(v_run);
END;
$$;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz) TO service_role;
