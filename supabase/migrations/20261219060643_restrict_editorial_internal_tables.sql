-- Forward-only, idempotent least-privilege remediation for internal editorial tables.
--
-- Scope (Phase 10.1):
--   Closes unauthenticated and ordinary-authenticated Data API access to the seven
--   internal editorial tables exposed in staging (`lvfovvidtowadmnggzzf`) via
--   `pgrst.db_schemas` + explicit table grants + `public_read_*` policies:
--     1. editorial.claims
--     2. editorial.sources
--     3. editorial.claim_citations
--     4. editorial.story_claims
--     5. editorial.evidence_items
--     6. editorial.claim_verifications
--     7. editorial.claim_verification_evidence
--
-- Safety invariants:
--   - Conditional on each table's existence (`to_regclass`) so production
--     (`mskyhaunnlwtwvsqcmav`, which only has 5 of the 7 tables) and staging
--     converge cleanly without DDL errors.
--   - Enables RLS without FORCE ROW LEVEL SECURITY (owners/BYPASSRLS unaffected).
--   - Drops only the broad `public_read_*` SELECT policies on those 7 tables.
--   - Preserves existing `service_role_*` policies and does NOT grant new
--     privileges to `service_role` or alter schema USAGE globally.
--   - Does NOT touch `editorial.reviews`, `editorial.fact_checks`, `audit.*`,
--     `newsroom.signing_keys`, publication triggers, or signing roles.
--   - Does NOT delete or rewrite any editorial rows.

DO $$
DECLARE
  v_table text;
  v_qualified text;
  v_policy_name text;
  v_tables text[] := ARRAY[
    'claims',
    'sources',
    'claim_citations',
    'story_claims',
    'evidence_items',
    'claim_verifications',
    'claim_verification_evidence'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    v_qualified := format('editorial.%I', v_table);
    v_policy_name := format('public_read_%s', v_table);

    IF to_regclass(v_qualified) IS NOT NULL THEN
      -- 1. Enable RLS (without FORCE ROW LEVEL SECURITY).
      EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', v_qualified);

      -- 2. Remove the broad public-read policy if present.
      EXECUTE format('DROP POLICY IF EXISTS %I ON %s', v_policy_name, v_qualified);

      -- 3. Revoke table-level privileges from PUBLIC, anon, and authenticated.
      --    Guard role checks so the migration remains portable in minimal PG environments.
      EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', v_qualified);

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE format('REVOKE ALL ON TABLE %s FROM anon', v_qualified);
      END IF;

      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE format('REVOKE ALL ON TABLE %s FROM authenticated', v_qualified);
      END IF;
    END IF;
  END LOOP;
END;
$$;
