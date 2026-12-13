-- Applied on the non-production project the-breakdown-fact-check on 2026-12-01.
-- This is an applied hotfix record, not a canonical migration. Do not replay
-- automatically on the current project, production, or a fresh database.
ALTER EXTENSION btree_gist SET SCHEMA extensions;
