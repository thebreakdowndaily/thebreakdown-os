
-- These wrappers only delegate to current_app_role(), which remains the sole
-- SECURITY DEFINER function required to read role data without RLS recursion.
-- They therefore do not need elevated execution context themselves.
ALTER FUNCTION public.is_admin() SECURITY INVOKER;
ALTER FUNCTION public.is_editor() SECURITY INVOKER;
ALTER FUNCTION public.is_staff() SECURITY INVOKER;
