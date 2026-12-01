REVOKE EXECUTE
ON FUNCTION editorial.record_claim_verification_atomic(
  uuid, uuid, uuid, text, text, uuid[]
)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE
ON FUNCTION editorial.record_claim_verification_atomic(
  uuid, uuid, uuid, text, text, uuid[]
)
TO service_role;

REVOKE EXECUTE
ON FUNCTION public.increment_rate_limit(
  text, integer, integer
)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE
ON FUNCTION public.increment_rate_limit(
  text, integer, integer
)
TO service_role;
