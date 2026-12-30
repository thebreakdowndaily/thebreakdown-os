
-- Existing API-facing tables: preserve CRUD/RLS behavior, remove non-API DDL/maintenance powers.
REVOKE TRUNCATE, REFERENCES, TRIGGER, MAINTAIN
ON ALL TABLES IN SCHEMA public, editorial
FROM anon, authenticated;

-- Clients may consume sequences, but must not reset their counters with setval().
REVOKE UPDATE
ON ALL SEQUENCES IN SCHEMA public, editorial
FROM anon, authenticated;

-- Future tables and sequences are opt-in for client roles.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public, editorial
REVOKE ALL ON TABLES FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public, editorial
REVOKE ALL ON SEQUENCES FROM anon, authenticated;

-- Future RPCs require an explicit GRANT to anon/authenticated.
-- Keep service_role defaults for server-side operations.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public, editorial
REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;

-- PostgreSQL grants EXECUTE to PUBLIC on new functions unless explicitly revoked.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
