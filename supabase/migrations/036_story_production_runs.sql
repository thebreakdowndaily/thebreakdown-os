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
  idempotency_key text NOT NULL UNIQUE,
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
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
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
