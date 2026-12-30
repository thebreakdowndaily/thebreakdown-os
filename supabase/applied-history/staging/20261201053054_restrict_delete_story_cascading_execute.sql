REVOKE EXECUTE
ON FUNCTION public.delete_story_cascading(uuid)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE
ON FUNCTION public.delete_story_cascading(uuid)
TO service_role;