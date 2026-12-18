-- Forward Migration: Fifth-Pass Phase 6 Evidence Lifecycle & Immutable Provenance
-- 1. Distinguishes editorial content changes from metadata/status updates via `public.stories.content_revision`.
-- 2. Captures immutable `run_stage_at_execution` and `story_content_revision` on `newsroom.gsr_phase6_machine_evidence`,
--    enforcing at DB trigger + constraint level that normal machine evidence can only be created when
--    the production run is in `awaiting_human_approval` (preserving lock-ordered concurrency safety),
--    while historical provenance (`production_run_version`, `story_version`, `run_stage_at_execution`)
--    remains intact after subsequent transitions to `publishing` and `published`.

-- ─── 1. Story Content Revision Tracking (Distinct from Row Version) ───────────
ALTER TABLE public.stories
  ADD COLUMN IF NOT EXISTS content_revision INTEGER NOT NULL DEFAULT 1 CHECK (content_revision >= 1);

COMMENT ON COLUMN public.stories.content_revision IS
  'Monotonic counter incremented strictly when editorial content fields change; unchanged by status or publication metadata updates.';

CREATE OR REPLACE FUNCTION public.bump_story_content_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $$
DECLARE
  v_content_changed boolean;
BEGIN
  v_content_changed :=
    NEW.slug IS DISTINCT FROM OLD.slug OR
    NEW.title IS DISTINCT FROM OLD.title OR
    NEW.headline IS DISTINCT FROM OLD.headline OR
    NEW.summary IS DISTINCT FROM OLD.summary OR
    NEW.hero_image IS DISTINCT FROM OLD.hero_image OR
    NEW.hero_image_alt IS DISTINCT FROM OLD.hero_image_alt OR
    NEW.hero_image_is_decorative IS DISTINCT FROM OLD.hero_image_is_decorative OR
    NEW.author IS DISTINCT FROM OLD.author OR
    NEW.category IS DISTINCT FROM OLD.category OR
    NEW.tags IS DISTINCT FROM OLD.tags OR
    NEW.blocks IS DISTINCT FROM OLD.blocks OR
    NEW.sources IS DISTINCT FROM OLD.sources OR
    NEW.claims IS DISTINCT FROM OLD.claims OR
    NEW.timeline IS DISTINCT FROM OLD.timeline OR
    NEW.faq IS DISTINCT FROM OLD.faq OR
    NEW.charts IS DISTINCT FROM OLD.charts;

  IF v_content_changed THEN
    NEW.content_revision := COALESCE(OLD.content_revision, 1) + 1;
  ELSE
    NEW.content_revision := COALESCE(OLD.content_revision, 1);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_stories_content_revision_bump ON public.stories;
CREATE TRIGGER trg_stories_content_revision_bump
  BEFORE UPDATE ON public.stories
  FOR EACH ROW
  EXECUTE FUNCTION public.bump_story_content_revision();

REVOKE ALL ON FUNCTION public.bump_story_content_revision() FROM PUBLIC, anon, authenticated;

-- ─── 2. Immutable Phase 6 Execution-Time Provenance & Content Revision Binding ─
-- Legacy rows created prior to this migration must retain NULL (unknown) provenance
-- rather than fabricating an execution stage or content revision.
ALTER TABLE newsroom.gsr_phase6_machine_evidence
  ADD COLUMN IF NOT EXISTS run_stage_at_execution TEXT,
  ADD COLUMN IF NOT EXISTS story_content_revision INTEGER CHECK (story_content_revision IS NULL OR story_content_revision >= 1);

ALTER TABLE newsroom.gsr_phase6_machine_evidence
  DROP CONSTRAINT IF EXISTS gsr_phase6_machine_evidence_stage_source_check;

-- NOT VALID preserves pre-existing legacy rows with NULL provenance while enforcing
-- strict non-null provenance on all subsequent server_machine_execution inserts/updates.
ALTER TABLE newsroom.gsr_phase6_machine_evidence
  ADD CONSTRAINT gsr_phase6_machine_evidence_stage_source_check
  CHECK (
    execution_source <> 'server_machine_execution'
    OR (
      run_stage_at_execution = 'awaiting_human_approval'
      AND story_content_revision IS NOT NULL
      AND story_content_revision >= 1
    )
  ) NOT VALID;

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
  -- Acquire row-level share lock on the production run so any concurrent transition
  -- to 'publishing'/'published' (which takes FOR UPDATE) serializes cleanly.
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

  IF NEW.executed_at < (v_run.created_at - interval '1 second') THEN
    RAISE EXCEPTION 'Phase 6 machine evidence executed_at (%) predates production run creation (%)', NEW.executed_at, v_run.created_at
      USING ERRCODE = '23514';
  END IF;

  SELECT s.id, s.version, s.content_revision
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
    IF NEW.run_stage_at_execution IS NOT NULL AND NEW.run_stage_at_execution IS DISTINCT FROM v_run.stage THEN
      RAISE EXCEPTION 'Historical Phase 6 backfill run_stage_at_execution (%) does not match production run stage (%)', NEW.run_stage_at_execution, v_run.stage
        USING ERRCODE = '23514';
    END IF;
    IF NEW.story_content_revision IS NOT NULL AND NEW.story_content_revision IS DISTINCT FROM v_story.content_revision THEN
      RAISE EXCEPTION 'Historical Phase 6 backfill story_content_revision (%) does not match public.stories.content_revision (%)', NEW.story_content_revision, v_story.content_revision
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
    NEW.run_stage_at_execution := v_run.stage;
    NEW.story_content_revision := v_story.content_revision;
  ELSE
    -- Normal Phase 6 evidence creation is strictly restricted to pre-publication awaiting_human_approval.
    IF v_run.stage <> 'awaiting_human_approval' THEN
      RAISE EXCEPTION 'Production run % in stage "%" is not eligible for normal Phase 6 machine evidence (awaiting_human_approval required)', NEW.job_run_id, v_run.stage
        USING ERRCODE = '23514';
    END IF;
    IF NEW.run_stage_at_execution IS NOT NULL AND NEW.run_stage_at_execution IS DISTINCT FROM v_run.stage THEN
      RAISE EXCEPTION 'Phase 6 machine evidence run_stage_at_execution (%) does not match production run stage (%)', NEW.run_stage_at_execution, v_run.stage
        USING ERRCODE = '23514';
    END IF;
    IF NEW.story_content_revision IS NOT NULL AND v_story.content_revision IS DISTINCT FROM NEW.story_content_revision THEN
      RAISE EXCEPTION 'Phase 6 machine evidence story_content_revision (%) does not match public.stories.content_revision (%)', NEW.story_content_revision, v_story.content_revision
        USING ERRCODE = '23514';
    END IF;
    NEW.execution_source := 'server_machine_execution';
    NEW.run_stage_at_execution := v_run.stage;
    NEW.story_content_revision := v_story.content_revision;
    NEW.backfill_reason := NULL;
    NEW.backfill_actor_user_id := NULL;
  END IF;

  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

DROP FUNCTION IF EXISTS newsroom.fn_gsr_backfill_phase6_machine_evidence(uuid, uuid, text, text, timestamptz, text, boolean, jsonb, jsonb, uuid, text);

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
  p_backfill_reason text,
  p_expected_run_version integer,
  p_expected_run_stage text,
  p_expected_story_version integer,
  p_expected_story_content_revision integer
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

  IF v_run.story_id IS DISTINCT FROM p_story_id::text THEN
    RAISE EXCEPTION 'Production run % belongs to story %, not %', p_job_run_id, v_run.story_id, p_story_id
      USING ERRCODE = '23514';
  END IF;

  IF p_expected_run_version IS NULL OR v_run.version IS DISTINCT FROM p_expected_run_version THEN
    RAISE EXCEPTION 'Historical backfill digest metadata mismatch: expected run version %, found %', p_expected_run_version, v_run.version
      USING ERRCODE = '23514';
  END IF;

  IF p_expected_run_stage IS NULL OR v_run.stage IS DISTINCT FROM p_expected_run_stage THEN
    RAISE EXCEPTION 'Historical backfill digest metadata mismatch: expected run stage "%", found "%"', p_expected_run_stage, v_run.stage
      USING ERRCODE = '23514';
  END IF;

  SELECT s.id, s.version, s.content_revision
    INTO v_story
    FROM public.stories AS s
   WHERE s.id = p_story_id
   FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Story % not found for historical Phase 6 backfill', p_story_id USING ERRCODE = 'P0002';
  END IF;

  IF p_expected_story_version IS NULL OR v_story.version IS DISTINCT FROM p_expected_story_version THEN
    RAISE EXCEPTION 'Historical backfill digest metadata mismatch: expected story version %, found %', p_expected_story_version, v_story.version
      USING ERRCODE = '23514';
  END IF;

  IF p_expected_story_content_revision IS NULL OR v_story.content_revision IS DISTINCT FROM p_expected_story_content_revision THEN
    RAISE EXCEPTION 'Historical backfill digest metadata mismatch: expected story content_revision %, found %', p_expected_story_content_revision, v_story.content_revision
      USING ERRCODE = '23514';
  END IF;

  PERFORM set_config('newsroom.allow_phase6_backfill', 'on', true);

  INSERT INTO newsroom.gsr_phase6_machine_evidence (
    job_run_id,
    production_run_version,
    run_stage_at_execution,
    story_id,
    story_version,
    story_content_revision,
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
    v_run.stage,
    p_story_id,
    v_story.version,
    v_story.content_revision,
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
REVOKE ALL ON FUNCTION newsroom.fn_gsr_backfill_phase6_machine_evidence(uuid, uuid, text, text, timestamptz, text, boolean, jsonb, jsonb, uuid, text, integer, text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_backfill_phase6_machine_evidence(uuid, uuid, text, text, timestamptz, text, boolean, jsonb, jsonb, uuid, text, integer, text, integer, integer) TO service_role;
