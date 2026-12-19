-- Forward Reconciliation Migration: Durable StoryProductionRun Ledger, Auth Hardening & Outbox Fencing
-- Reconciles Production (mskyhaunnlwtwvsqcmav) and Staging (lvfovvidtowadmnggzzf) to the canonical
-- hardened + fenced autopilot persistence schema without overwriting staging's existing 036/037/038 work.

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

CREATE TABLE IF NOT EXISTS newsroom.story_production_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES newsroom.story_production_runs(id) ON DELETE CASCADE,
  story_id text NOT NULL,
  effect_type text NOT NULL CHECK (
    effect_type IN ('event_bus_story_published', 'isr_revalidate_paths')
  ),
  effect_key text NOT NULL UNIQUE,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'claimed', 'completed', 'failed', 'dead_letter')
  ),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  lease_expires_at timestamptz,
  last_error text,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  claim_generation integer NOT NULL DEFAULT 0,
  UNIQUE (run_id, effect_type)
);

ALTER TABLE newsroom.story_production_outbox
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_story_production_outbox_run_status
  ON newsroom.story_production_outbox (run_id, status, lease_expires_at);

CREATE TABLE IF NOT EXISTS newsroom.story_production_outbox_consumptions (
  consumer_name text NOT NULL,
  effect_key text NOT NULL,
  run_id uuid REFERENCES newsroom.story_production_runs(id) ON DELETE CASCADE,
  consumed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_name, effect_key)
);

-- Enable Row Level Security on all autopilot tables
ALTER TABLE newsroom.story_production_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.story_production_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.story_production_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE newsroom.story_production_outbox_consumptions ENABLE ROW LEVEL SECURITY;

-- Enforce read-only SELECT for authenticated; all mutations flow exclusively through service_role RPCs
REVOKE ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA newsroom TO authenticated, service_role;
GRANT SELECT ON newsroom.story_production_runs, newsroom.story_production_audit_events TO authenticated;
GRANT ALL ON newsroom.story_production_runs, newsroom.story_production_audit_events TO service_role;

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
DROP POLICY IF EXISTS staff_update_own_or_editor_runs ON newsroom.story_production_runs;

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

REVOKE ALL ON newsroom.story_production_outbox, newsroom.story_production_outbox_consumptions FROM PUBLIC, anon, authenticated;
GRANT ALL ON newsroom.story_production_outbox, newsroom.story_production_outbox_consumptions TO service_role;

DROP POLICY IF EXISTS service_role_all_outbox ON newsroom.story_production_outbox;
CREATE POLICY service_role_all_outbox
  ON newsroom.story_production_outbox
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS service_role_all_outbox_consumptions ON newsroom.story_production_outbox_consumptions;
CREATE POLICY service_role_all_outbox_consumptions
  ON newsroom.story_production_outbox_consumptions
  FOR ALL TO service_role
  USING (true)
  WITH CHECK (true);

-- Atomic RPCs with OCC and fenced lease-token + claim-generation semantics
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

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_transition_run(
  p_run_id uuid,
  p_expected_version integer,
  p_patch jsonb,
  p_event_type text,
  p_actor_id text,
  p_from_stage text,
  p_to_stage text,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_created_at timestamptz DEFAULT now(),
  p_outbox_effects jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_run newsroom.story_production_runs%ROWTYPE;
  v_eff jsonb;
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

  IF p_outbox_effects IS NOT NULL AND jsonb_typeof(p_outbox_effects) = 'array' THEN
    FOR v_eff IN SELECT * FROM jsonb_array_elements(p_outbox_effects) LOOP
      INSERT INTO newsroom.story_production_outbox (
        run_id, story_id, effect_type, effect_key, payload, status, created_at, updated_at
      ) VALUES (
        v_run.id,
        COALESCE(v_eff->>'story_id', v_run.story_id),
        v_eff->>'effect_type',
        v_eff->>'effect_key',
        COALESCE(v_eff->'payload', '{}'::jsonb),
        'pending',
        p_created_at,
        p_created_at
      )
      ON CONFLICT (run_id, effect_type) DO NOTHING;
    END LOOP;
  END IF;

  RETURN to_jsonb(v_run);
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_claim_outbox_effects(
  p_run_id uuid,
  p_lease_seconds integer DEFAULT 60,
  p_now timestamptz DEFAULT now()
)
RETURNS SETOF newsroom.story_production_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_lease integer := COALESCE(p_lease_seconds, 60);
  v_now timestamptz := COALESCE(p_now, now());
BEGIN
  IF v_lease < 1 OR v_lease > 3600 THEN
    RAISE EXCEPTION 'Invalid outbox lease duration: % (must be between 1 and 3600 seconds)', v_lease;
  END IF;

  RETURN QUERY
  WITH claimable AS (
    SELECT id
    FROM newsroom.story_production_outbox
    WHERE run_id = p_run_id
      AND attempts < max_attempts
      AND (
        status IN ('pending', 'failed')
        OR (status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at <= v_now))
      )
    ORDER BY created_at ASC, effect_type ASC, id ASC
    FOR UPDATE SKIP LOCKED
  )
  UPDATE newsroom.story_production_outbox o
  SET
    status = 'claimed',
    attempts = o.attempts + 1,
    claim_generation = o.claim_generation + 1,
    lease_token = gen_random_uuid(),
    lease_expires_at = v_now + make_interval(secs => v_lease),
    updated_at = v_now
  FROM claimable c
  WHERE o.id = c.id
  RETURNING o.*;
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_claim_pending_outbox_batch(
  p_limit integer DEFAULT 25,
  p_lease_seconds integer DEFAULT 60,
  p_now timestamptz DEFAULT now()
)
RETURNS SETOF newsroom.story_production_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_lease integer := COALESCE(p_lease_seconds, 60);
  v_now timestamptz := COALESCE(p_now, now());
BEGIN
  IF v_lease < 1 OR v_lease > 3600 THEN
    RAISE EXCEPTION 'Invalid outbox lease duration: % (must be between 1 and 3600 seconds)', v_lease;
  END IF;

  RETURN QUERY
  WITH claimable AS (
    SELECT id
    FROM newsroom.story_production_outbox
    WHERE attempts < max_attempts
      AND (
        status IN ('pending', 'failed')
        OR (status = 'claimed' AND (lease_expires_at IS NULL OR lease_expires_at <= v_now))
      )
    ORDER BY created_at ASC, effect_type ASC, id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 25), 200))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE newsroom.story_production_outbox o
  SET
    status = 'claimed',
    attempts = o.attempts + 1,
    claim_generation = o.claim_generation + 1,
    lease_token = gen_random_uuid(),
    lease_expires_at = v_now + make_interval(secs => v_lease),
    updated_at = v_now
  FROM claimable c
  WHERE o.id = c.id
  RETURNING o.*;
END;
$$;

-- Replace legacy unfenced 2-arg/3-arg signatures if present with fenced lease-token RPCs
DROP FUNCTION IF EXISTS newsroom.fn_autopilot_complete_outbox_effect(uuid, timestamptz);
DROP FUNCTION IF EXISTS newsroom.fn_autopilot_fail_outbox_effect(uuid, text, timestamptz);

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_complete_outbox_effect(
  p_effect_id uuid,
  p_lease_token uuid,
  p_completed_at timestamptz DEFAULT now(),
  p_expected_attempts integer DEFAULT NULL,
  p_expected_generation integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_effect newsroom.story_production_outbox%ROWTYPE;
  v_remaining integer;
  v_now timestamptz := COALESCE(p_completed_at, now());
BEGIN
  IF p_lease_token IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE newsroom.story_production_outbox
  SET
    status = 'completed',
    completed_at = v_now,
    lease_expires_at = NULL,
    lease_token = NULL,
    last_error = NULL,
    updated_at = v_now
  WHERE id = p_effect_id
    AND status = 'claimed'
    AND lease_token = p_lease_token
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at > v_now
    AND (p_expected_attempts IS NULL OR attempts = p_expected_attempts)
    AND (p_expected_generation IS NULL OR claim_generation = p_expected_generation)
  RETURNING * INTO v_effect;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*)::integer INTO v_remaining
  FROM newsroom.story_production_outbox
  WHERE run_id = v_effect.run_id
    AND status <> 'completed';

  IF v_remaining = 0 THEN
    UPDATE newsroom.story_production_runs
    SET
      post_effects_completed_at = COALESCE(post_effects_completed_at, v_now),
      updated_at = v_now
    WHERE id = v_effect.run_id;
  END IF;

  RETURN to_jsonb(v_effect);
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_fail_outbox_effect(
  p_effect_id uuid,
  p_lease_token uuid,
  p_error text,
  p_now timestamptz DEFAULT now(),
  p_expected_attempts integer DEFAULT NULL,
  p_expected_generation integer DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_effect newsroom.story_production_outbox%ROWTYPE;
  v_run_version integer;
  v_now timestamptz := COALESCE(p_now, now());
BEGIN
  IF p_lease_token IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE newsroom.story_production_outbox
  SET
    status = CASE WHEN attempts >= max_attempts THEN 'dead_letter' ELSE 'failed' END,
    last_error = p_error,
    lease_expires_at = NULL,
    lease_token = NULL,
    updated_at = v_now
  WHERE id = p_effect_id
    AND status = 'claimed'
    AND lease_token = p_lease_token
    AND lease_expires_at IS NOT NULL
    AND lease_expires_at > v_now
    AND (p_expected_attempts IS NULL OR attempts = p_expected_attempts)
    AND (p_expected_generation IS NULL OR claim_generation = p_expected_generation)
  RETURNING * INTO v_effect;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_effect.status = 'dead_letter' THEN
    SELECT version INTO v_run_version
    FROM newsroom.story_production_runs
    WHERE id = v_effect.run_id;

    INSERT INTO newsroom.story_production_audit_events (
      run_id, event_type, actor_id, from_stage, to_stage, run_version, payload, created_at
    ) VALUES (
      v_effect.run_id,
      'autopilot.outbox_dead_lettered',
      'system:outbox-worker',
      'published',
      'published',
      COALESCE(v_run_version, 1),
      jsonb_build_object(
        'effectId', v_effect.id,
        'effectType', v_effect.effect_type,
        'effectKey', v_effect.effect_key,
        'attempts', v_effect.attempts,
        'claimGeneration', v_effect.claim_generation,
        'error', p_error
      ),
      v_now
    );
  END IF;

  RETURN to_jsonb(v_effect);
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_requeue_outbox_effect(
  p_effect_id uuid,
  p_actor_id text,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_effect newsroom.story_production_outbox%ROWTYPE;
  v_run_version integer;
  v_now timestamptz := COALESCE(p_now, now());
BEGIN
  UPDATE newsroom.story_production_outbox
  SET
    status = 'pending',
    attempts = 0,
    last_error = NULL,
    lease_expires_at = NULL,
    lease_token = NULL,
    updated_at = v_now
  WHERE id = p_effect_id
    AND status IN ('dead_letter', 'failed')
  RETURNING * INTO v_effect;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT version INTO v_run_version
  FROM newsroom.story_production_runs
  WHERE id = v_effect.run_id;

  INSERT INTO newsroom.story_production_audit_events (
    run_id, event_type, actor_id, from_stage, to_stage, run_version, payload, created_at
  ) VALUES (
    v_effect.run_id,
    'autopilot.outbox_requeued',
    p_actor_id,
    'published',
    'published',
    COALESCE(v_run_version, 1),
    jsonb_build_object(
      'effectId', v_effect.id,
      'effectType', v_effect.effect_type,
      'effectKey', v_effect.effect_key,
      'claimGeneration', v_effect.claim_generation
    ),
    v_now
  );

  RETURN to_jsonb(v_effect);
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_record_consumer_receipt(
  p_consumer_name text,
  p_effect_key text,
  p_run_id uuid DEFAULT NULL,
  p_now timestamptz DEFAULT now()
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
BEGIN
  INSERT INTO newsroom.story_production_outbox_consumptions (
    consumer_name, effect_key, run_id, consumed_at
  ) VALUES (
    p_consumer_name, p_effect_key, p_run_id, p_now
  )
  ON CONFLICT (consumer_name, effect_key) DO NOTHING;

  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_or_create_run(uuid, text, text, text, text, text, text, integer, integer, integer, integer, timestamptz, timestamptz, text, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_transition_run(uuid, integer, jsonb, text, text, text, text, jsonb, timestamptz, jsonb) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_outbox_effects(uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_outbox_effects(uuid, integer, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_pending_outbox_batch(integer, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_pending_outbox_batch(integer, integer, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_complete_outbox_effect(uuid, uuid, timestamptz, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_complete_outbox_effect(uuid, uuid, timestamptz, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_fail_outbox_effect(uuid, uuid, text, timestamptz, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_fail_outbox_effect(uuid, uuid, text, timestamptz, integer, integer) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_requeue_outbox_effect(uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_requeue_outbox_effect(uuid, text, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_record_consumer_receipt(text, text, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_record_consumer_receipt(text, text, uuid, timestamptz) TO service_role;
