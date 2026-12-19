-- Issue #156 Security Remediation (F-06):
-- Outbox lease-token & claim-generation fencing, bounded lease validation,
-- and status/expiry enforcement on complete/fail RPCs.

-- 1. Add fencing columns to newsroom.story_production_outbox
ALTER TABLE newsroom.story_production_outbox
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS claim_generation integer NOT NULL DEFAULT 0;

-- 2. Replace claim RPCs with bounded lease validation (1..3600s, NULL -> 60s) and fencing token generation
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

-- 3. Drop legacy unfenced complete/fail signatures and create fenced versions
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

-- 4. Update requeue RPC to clear lease_token while preserving claim_generation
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

-- 5. Re-assert service_role-only execution privileges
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
