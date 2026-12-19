-- Forward Migration: Third-Pass Independent Review Hardening
-- 1. Database-enforced lease & claim fencing for autopilot publication (`fn_autopilot_claim_publish_run`, `fn_autopilot_publish_story_fenced`)
-- 2. Expected story version & content fingerprint binding inside `public.fn_publish_scheduled_story_fenced`
-- 3. Complete 5-field idempotency conflict verification inside `newsroom.fn_gsr_adjudicate_review_event`
-- 4. Immutable reviewer `discipline_or_perspective` snapshot on `newsroom.gsr_review_events`

-- ─── 1. Autopilot Publication Claim Lease & Atomic Story Publish Fencing ──────
ALTER TABLE newsroom.story_production_runs
  ADD COLUMN IF NOT EXISTS publish_claim_token uuid,
  ADD COLUMN IF NOT EXISTS publish_claim_expires_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_story_production_runs_publish_claim
  ON newsroom.story_production_runs (id, publish_claim_token, publish_claim_expires_at)
  WHERE stage = 'publishing';

-- Keep transition_run clean when resetting/blocking a publishing run so expired or failed
-- attempts do not leave stale claim tokens behind.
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
  v_next_stage text;
BEGIN
  v_next_stage := COALESCE(p_patch->>'stage', NULL);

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
    last_error = CASE WHEN p_patch ? 'last_error' THEN p_patch->>'last_error' ELSE last_error END,
    publish_claim_token = CASE
      WHEN p_patch ? 'publish_claim_token' THEN NULLIF(p_patch->>'publish_claim_token', '')::uuid
      WHEN v_next_stage IS NOT NULL AND v_next_stage <> 'publishing' THEN NULL
      ELSE publish_claim_token
    END,
    publish_claim_expires_at = CASE
      WHEN p_patch ? 'publish_claim_expires_at' THEN NULLIF(p_patch->>'publish_claim_expires_at', '')::timestamptz
      WHEN v_next_stage IS NOT NULL AND v_next_stage <> 'publishing' THEN NULL
      ELSE publish_claim_expires_at
    END
  WHERE id = p_run_id
    AND version = p_expected_version
    AND (
      NOT (p_patch ? 'expected_publish_claim_token')
      OR publish_claim_token IS NOT DISTINCT FROM NULLIF(p_patch->>'expected_publish_claim_token', '')::uuid
    )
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

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_claim_publish_run(
  p_run_id uuid,
  p_expected_version integer DEFAULT NULL,
  p_claim_token uuid DEFAULT NULL,
  p_lease_seconds integer DEFAULT 60,
  p_actor_id text DEFAULT 'system:autopilot',
  p_approved_by text DEFAULT NULL,
  p_approved_decision text DEFAULT 'approved',
  p_approved_at timestamptz DEFAULT now(),
  p_evidence_version integer DEFAULT 1,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_now timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, clock_timestamp());
  v_run newsroom.story_production_runs%ROWTYPE;
  v_prev_stage text;
  v_token uuid := COALESCE(p_claim_token, gen_random_uuid());
  v_lease_exp timestamptz := v_now + make_interval(secs => GREATEST(1, COALESCE(p_lease_seconds, 60)));
BEGIN
  SELECT r.*
    INTO v_run
    FROM newsroom.story_production_runs AS r
   WHERE r.id = p_run_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'run_not_found'
    );
  END IF;

  IF p_expected_version IS NOT NULL AND v_run.version <> p_expected_version THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'concurrent_run_transition',
      'current_version', v_run.version,
      'current_stage', v_run.stage
    );
  END IF;

  IF v_run.stage = 'published' THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'already_published',
      'run', to_jsonb(v_run)
    );
  END IF;

  IF v_run.stage NOT IN ('awaiting_human_approval', 'blocked', 'publishing') THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'invalid_stage',
      'current_stage', v_run.stage
    );
  END IF;

  IF v_run.stage = 'publishing'
     AND v_run.publish_claim_token IS NOT NULL
     AND v_run.publish_claim_expires_at IS NOT NULL
     AND v_run.publish_claim_expires_at > v_now THEN
    RETURN jsonb_build_object(
      'claimed', false,
      'reason', 'active_publish_claim_held',
      'current_stage', v_run.stage,
      'current_version', v_run.version,
      'lease_expires_at', v_run.publish_claim_expires_at
    );
  END IF;

  v_prev_stage := v_run.stage;

  UPDATE newsroom.story_production_runs
     SET stage = 'publishing',
         version = v_run.version + 1,
         publish_claim_token = v_token,
         publish_claim_expires_at = v_lease_exp,
         approved_by = COALESCE(p_approved_by, approved_by),
         approved_decision = COALESCE(p_approved_decision, approved_decision),
         approved_at = COALESCE(p_approved_at, approved_at),
         evidence_version = COALESCE(p_evidence_version, evidence_version),
         last_error = NULL,
         updated_at = v_now
   WHERE id = p_run_id
     AND version = v_run.version
  RETURNING * INTO v_run;

  INSERT INTO newsroom.story_production_audit_events (
    run_id,
    event_type,
    actor_id,
    from_stage,
    to_stage,
    run_version,
    payload,
    created_at
  ) VALUES (
    v_run.id,
    CASE WHEN v_prev_stage = 'publishing' THEN 'autopilot.publishing_resumed' ELSE 'autopilot.publishing_claimed' END,
    p_actor_id,
    v_prev_stage,
    'publishing',
    v_run.version,
    COALESCE(p_payload, '{}'::jsonb) || jsonb_build_object(
      'claimTokenIssued', true,
      'leaseExpiresAt', v_lease_exp
    ),
    v_now
  );

  RETURN jsonb_build_object(
    'claimed', true,
    'claim_token', v_token::text,
    'lease_expires_at', v_lease_exp,
    'run', to_jsonb(v_run)
  );
END;
$$;

CREATE OR REPLACE FUNCTION newsroom.fn_autopilot_publish_story_fenced(
  p_run_id uuid,
  p_expected_run_version integer,
  p_claim_token uuid,
  p_story_id uuid,
  p_expected_story_version integer,
  p_content_fingerprint text,
  p_published_at timestamptz DEFAULT now(),
  p_updated_by uuid DEFAULT NULL,
  p_gold_standard_audit jsonb DEFAULT NULL,
  p_actor_id text DEFAULT 'system:autopilot',
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_outbox_effects jsonb DEFAULT NULL,
  p_now timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'newsroom', 'public', 'pg_temp'
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, clock_timestamp());
  v_run newsroom.story_production_runs%ROWTYPE;
  v_story public.stories%ROWTYPE;
  v_pub_ts timestamptz;
  v_eff jsonb;
  v_audit_fp text;
BEGIN
  IF p_claim_token IS NULL THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_ownership_lost',
      'detail', 'Missing autopilot publish claim token'
    );
  END IF;

  IF p_expected_story_version IS NULL OR p_expected_story_version < 1 THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'missing_expected_story_version'
    );
  END IF;

  IF p_content_fingerprint IS NULL OR char_length(trim(p_content_fingerprint)) = 0 THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'missing_content_fingerprint'
    );
  END IF;

  SELECT r.*
    INTO v_run
    FROM newsroom.story_production_runs AS r
   WHERE r.id = p_run_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'run_not_found'
    );
  END IF;

  IF v_run.story_id IS DISTINCT FROM p_story_id::text THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'run_story_mismatch',
      'run_story_id', v_run.story_id
    );
  END IF;

  IF v_run.stage <> 'publishing' OR v_run.publish_claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_ownership_lost',
      'current_stage', v_run.stage,
      'current_version', v_run.version
    );
  END IF;

  IF v_run.publish_claim_expires_at IS NULL OR v_run.publish_claim_expires_at <= v_now THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_expired',
      'lease_expires_at', v_run.publish_claim_expires_at
    );
  END IF;

  IF v_run.version IS DISTINCT FROM p_expected_run_version THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'run_version_mismatch',
      'expected_version', p_expected_run_version,
      'actual_version', v_run.version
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

  IF v_story.version IS DISTINCT FROM p_expected_story_version THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'story_version_mismatch',
      'expected_version', p_expected_story_version,
      'actual_version', v_story.version
    );
  END IF;

  IF v_story.content_fingerprint IS NOT NULL AND v_story.content_fingerprint <> p_content_fingerprint THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'content_fingerprint_mismatch',
      'expected_fingerprint', p_content_fingerprint,
      'actual_fingerprint', v_story.content_fingerprint
    );
  END IF;

  IF p_gold_standard_audit IS NOT NULL AND (p_gold_standard_audit ? 'contentFingerprint') THEN
    v_audit_fp := p_gold_standard_audit ->> 'contentFingerprint';
    IF v_audit_fp IS DISTINCT FROM p_content_fingerprint THEN
      RETURN jsonb_build_object(
        'published', false,
        'reason', 'audit_fingerprint_mismatch'
      );
    END IF;
    IF v_story.content_fingerprint IS NOT NULL AND v_audit_fp IS DISTINCT FROM v_story.content_fingerprint THEN
      RETURN jsonb_build_object(
        'published', false,
        'reason', 'audit_story_fingerprint_mismatch'
      );
    END IF;
  END IF;

  IF v_story.status = 'published' THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'already_published',
      'published_at', v_story.published_at
    );
  END IF;

  v_pub_ts := COALESCE(p_published_at, v_now);

  UPDATE public.stories
     SET status = 'published'::public.story_status,
         published_at = v_pub_ts,
         updated_at = v_now,
         updated_by = COALESCE(p_updated_by, updated_by),
         gold_standard_audit = COALESCE(p_gold_standard_audit, gold_standard_audit),
         content_fingerprint = COALESCE(NULLIF(trim(COALESCE(content_fingerprint, '')), ''), p_content_fingerprint),
         block_reason = NULL,
         blocked_at = NULL
   WHERE id = p_story_id
     AND version = p_expected_story_version
  RETURNING * INTO v_story;

  UPDATE newsroom.story_production_runs
     SET stage = 'published',
         version = v_run.version + 1,
         published_at = COALESCE(v_story.published_at, v_pub_ts),
         publish_claim_token = NULL,
         publish_claim_expires_at = NULL,
         last_error = NULL,
         updated_at = v_now
   WHERE id = p_run_id
     AND version = p_expected_run_version
     AND publish_claim_token = p_claim_token
  RETURNING * INTO v_run;

  INSERT INTO newsroom.story_production_audit_events (
    run_id, event_type, actor_id, from_stage, to_stage, run_version, payload, created_at
  ) VALUES (
    v_run.id,
    'autopilot.published',
    p_actor_id,
    'publishing',
    'published',
    v_run.version,
    COALESCE(p_payload, '{}'::jsonb) || jsonb_build_object(
      'publishedAt', COALESCE(v_story.published_at, v_pub_ts),
      'storyVersion', v_story.version,
      'expectedStoryVersion', p_expected_story_version
    ),
    v_now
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
        v_now,
        v_now
      )
      ON CONFLICT (run_id, effect_type) DO NOTHING;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'published', true,
    'published_at', COALESCE(v_story.published_at, v_pub_ts),
    'story_version', v_story.version,
    'run', to_jsonb(v_run)
  );
END;
$$;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_claim_publish_run(uuid, integer, uuid, integer, text, text, text, timestamptz, integer, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_claim_publish_run(uuid, integer, uuid, integer, text, text, text, timestamptz, integer, jsonb, timestamptz) TO service_role;

REVOKE ALL ON FUNCTION newsroom.fn_autopilot_publish_story_fenced(uuid, integer, uuid, uuid, integer, text, timestamptz, uuid, jsonb, text, jsonb, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_autopilot_publish_story_fenced(uuid, integer, uuid, uuid, integer, text, timestamptz, uuid, jsonb, text, jsonb, jsonb, timestamptz) TO service_role;

-- ─── 2. Bind Scheduled Publication RPC to Approved Story Version & Fingerprint ───
DROP FUNCTION IF EXISTS public.fn_publish_scheduled_story_fenced(uuid, uuid, text, timestamptz, uuid, jsonb, text);

CREATE OR REPLACE FUNCTION public.fn_publish_scheduled_story_fenced(
  p_schedule_id uuid,
  p_story_id uuid,
  p_claim_fence text,
  p_expected_story_version integer,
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
  v_audit_fp text;
BEGIN
  IF p_claim_fence IS NULL OR char_length(trim(p_claim_fence)) = 0 THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'claim_ownership_lost',
      'detail', 'Missing schedule claim fence token'
    );
  END IF;

  IF p_expected_story_version IS NULL OR p_expected_story_version < 1 THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'missing_expected_story_version'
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

  -- Enforce version & fingerprint binding BEFORE allowing publication or reuse,
  -- so stale decisions against a modified story can never publish or copy old audits.
  IF v_story.version IS DISTINCT FROM p_expected_story_version THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'story_version_mismatch',
      'expected_version', p_expected_story_version,
      'actual_version', v_story.version
    );
  END IF;

  IF p_content_fingerprint IS NOT NULL
     AND v_story.content_fingerprint IS NOT NULL
     AND v_story.content_fingerprint <> p_content_fingerprint THEN
    RETURN jsonb_build_object(
      'published', false,
      'reason', 'content_fingerprint_mismatch',
      'expected_fingerprint', p_content_fingerprint,
      'actual_fingerprint', v_story.content_fingerprint
    );
  END IF;

  IF p_gold_standard_audit IS NOT NULL AND (p_gold_standard_audit ? 'contentFingerprint') THEN
    v_audit_fp := p_gold_standard_audit ->> 'contentFingerprint';
    IF p_content_fingerprint IS NOT NULL AND v_audit_fp IS DISTINCT FROM p_content_fingerprint THEN
      RETURN jsonb_build_object(
        'published', false,
        'reason', 'audit_fingerprint_mismatch'
      );
    END IF;
    IF v_story.content_fingerprint IS NOT NULL AND v_audit_fp IS DISTINCT FROM v_story.content_fingerprint THEN
      RETURN jsonb_build_object(
        'published', false,
        'reason', 'audit_story_fingerprint_mismatch'
      );
    END IF;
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
         content_fingerprint = COALESCE(NULLIF(trim(COALESCE(content_fingerprint, '')), ''), p_content_fingerprint),
         block_reason = NULL,
         blocked_at = NULL
   WHERE id = p_story_id
     AND version = p_expected_story_version
  RETURNING * INTO v_story;

  UPDATE public.editorial_schedule
     SET status = 'published',
         block_reason = NULL,
         published_at = COALESCE(v_story.published_at, v_pub_ts),
         updated_at = v_now
   WHERE id = p_schedule_id
     AND status = 'in_progress'
     AND block_reason = p_claim_fence;

  RETURN jsonb_build_object(
    'published', true,
    'published_at', COALESCE(v_story.published_at, v_pub_ts),
    'story_version', v_story.version,
    'schedule_id', p_schedule_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_publish_scheduled_story_fenced(uuid, uuid, text, integer, timestamptz, uuid, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_publish_scheduled_story_fenced(uuid, uuid, text, integer, timestamptz, uuid, jsonb, text)
  TO service_role;

-- ─── 3. Complete 5-Field Idempotency Validation on GSR Adjudications ──────────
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
  v_clean_reason text := trim(COALESCE(p_reason, ''));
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

  IF char_length(v_clean_reason) < 3 THEN
    RAISE EXCEPTION 'Adjudication reason must be at least 3 characters' USING ERRCODE = '22023';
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
      IF v_existing.target_event_id <> p_target_event_id
         OR v_existing.actor_user_id <> v_uid
         OR v_existing.action_kind <> p_action_kind
         OR trim(v_existing.reason) IS DISTINCT FROM v_clean_reason
         OR v_existing.replacement_event_id IS DISTINCT FROM p_replacement_event_id THEN
        RAISE EXCEPTION 'Idempotency key already used for a different adjudication payload' USING ERRCODE = '23505';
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
    v_clean_reason,
    p_replacement_event_id,
    v_idem
  )
  RETURNING * INTO v_inserted;

  RETURN jsonb_build_object('idempotent', false, 'action', to_jsonb(v_inserted));
END;
$$;

-- ─── 4. Snapshot Verified Reviewer Perspective on Immutable Review Events ─────
ALTER TABLE newsroom.gsr_review_events
  ADD COLUMN IF NOT EXISTS discipline_or_perspective TEXT;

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
