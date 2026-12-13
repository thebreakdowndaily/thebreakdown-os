REVOKE EXECUTE ON FUNCTION public.archive_story_version()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.enforce_story_publication_authority()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.enforce_story_publication_invariants()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.invalidate_approvals_on_story_change()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION editorial.trg_claim_verifications_invalidate_approvals()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION editorial.trg_claims_invalidate_approvals()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION editorial.trg_fact_checks_invalidate_approvals()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION editorial.trg_reviews_invalidate_approvals()
FROM PUBLIC, anon, authenticated, service_role;

REVOKE EXECUTE ON FUNCTION editorial.trg_story_claims_invalidate_approvals()
FROM PUBLIC, anon, authenticated, service_role;
