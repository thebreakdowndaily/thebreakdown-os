ALTER FUNCTION audit.prevent_mutation()
  SET search_path = pg_catalog;

ALTER FUNCTION editorial.trg_claims_version_bump()
  SET search_path = pg_catalog;

ALTER FUNCTION newsroom.prevent_checkpoint_truncate()
  SET search_path = pg_catalog;

ALTER FUNCTION newsroom.prevent_evidence_checkpoint_mutation()
  SET search_path = pg_catalog;

ALTER FUNCTION public.bump_story_version()
  SET search_path = pg_catalog;

ALTER FUNCTION public.enforce_completed_protocol_for_not_found()
  SET search_path = pg_catalog, public;

ALTER FUNCTION public.set_updated_at()
  SET search_path = pg_catalog;

ALTER FUNCTION public.trg_workspace_cases_version_bump()
  SET search_path = pg_catalog;

ALTER FUNCTION public.update_updated_at()
  SET search_path = pg_catalog;
