-- =============================================================================
-- 20261220160000_canonical_publication_trust_boundary.sql
-- Canonical Publication Trust-Boundary Reconciliation (Production + Staging)
--
-- Establishes ONE canonical, database-enforced publication authority:
--   Authenticated editorial reviewers
--   -> Verified 7-phase GSR quorum (and unresolved-COI check when GSR ledger present)
--   -> EIC Ed25519 signed release authorization
--   -> Immutable publication candidate
--   -> Durable publication operation
--   -> Dedicated publication broker (publication_broker)
--   -> Restricted publisher worker (publisher_worker)
--   -> public.fn_execute_publication(uuid) [owned by publication_security_owner]
--   -> Atomic publication, schedule transition, gate log & immutable audit
--
-- Idempotent & safe on BOTH:
--   - Path A (Production baseline): no 039 yet; adds roles, tables, Ed25519
--     verifier, triggers, canonical executor; neutralizes alternate RPCs.
--   - Path B (Staging baseline): 039 already applied; preserves existing tables,
--     roles, triggers & Ed25519 verifier; reconciles executor GSR check and
--     neutralizes PR #194 / legacy direct-publication RPCs.
--
-- Does NOT seed any EIC identity, private key, or LOGIN credential.
-- =============================================================================

-- Ensure pgcrypto is available for Ed25519 SHA-512 & candidate SHA-256 digests.
-- Fail visibly rather than silently swallowing a missing extension.
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

DO $$
BEGIN
  IF to_regprocedure('extensions.digest(bytea,text)') IS NULL
     AND to_regprocedure('public.digest(bytea,text)') IS NULL THEN
    RAISE EXCEPTION 'Required cryptographic function digest(bytea, text) from pgcrypto is missing.';
  END IF;
END $$;

-- ── 1. Restricted NOLOGIN roles (no credentials seeded) ─────────────────────
DO $$
DECLARE
  v_role TEXT;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[
    'publication_security_owner',
    'publisher_worker',
    'publication_broker',
    'eic_key_registry_admin',
    'phase6_evidence_writer',
    'phase6_key_registry_admin'
  ]
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT', v_role);
    ELSE
      EXECUTE format('ALTER ROLE %I NOLOGIN NOINHERIT', v_role);
    END IF;
  END LOOP;

  -- On Supabase Cloud PostgreSQL 17, the migration role `postgres` is
  -- NOSUPERUSER with CREATEROLE and needs INHERIT + SET privileges on
  -- `publication_security_owner` (matching Staging 038_reconcile_039_role_ownership)
  -- so `ALTER TABLE/FUNCTION ... OWNER TO` and subsequent `GRANT`/`REVOKE`/
  -- `CREATE POLICY`/`CREATE TRIGGER` DDL on those owned objects succeed cleanly.
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT publication_security_owner TO %I WITH INHERIT TRUE, SET TRUE, ADMIN FALSE', current_user);
  END IF;
END $$;

-- Close legacy 031 PostgREST impersonation path and enforce fail-closed
-- transitive role-graph isolation via pg_auth_members across all protected
-- trust-boundary roles.
--
-- Explicitly permitted non-superuser incoming edges (must be LOGIN NOINHERIT,
-- NOSUPERUSER, NOCREATEROLE, with pg_auth_members options:
-- admin_option=false, inherit_option=false, set_option=true on PG16+):
--   - publisher_worker_login          -> publisher_worker
--   - phase6_runner                   -> phase6_evidence_writer
--   - eic_key_registry_admin_login    -> eic_key_registry_admin
--   - phase6_key_registry_admin_login -> phase6_key_registry_admin
DO $$
DECLARE
  v_pg_version_num INTEGER := current_setting('server_version_num')::integer;
  v_has_admin_opt BOOLEAN;
  v_has_inherit_opt BOOLEAN;
  v_has_set_opt BOOLEAN;
  v_edge RECORD;
  v_revoked_any BOOLEAN;
  v_untrusted TEXT;
  v_protected TEXT;
  v_other TEXT;
  v_audit_sql TEXT;
BEGIN
  -- 0. Major-version compatibility check for pg_auth_members option columns.
  SELECT
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'pg_catalog.pg_auth_members'::regclass AND attname = 'admin_option' AND NOT attisdropped),
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'pg_catalog.pg_auth_members'::regclass AND attname = 'inherit_option' AND NOT attisdropped),
    EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'pg_catalog.pg_auth_members'::regclass AND attname = 'set_option' AND NOT attisdropped)
  INTO v_has_admin_opt, v_has_inherit_opt, v_has_set_opt;

  IF NOT v_has_admin_opt THEN
    RAISE EXCEPTION 'Trust-boundary role-graph check failed: pg_auth_members.admin_option column unavailable on PostgreSQL %', v_pg_version_num;
  END IF;
  IF v_pg_version_num >= 160000 AND (NOT v_has_inherit_opt OR NOT v_has_set_opt) THEN
    RAISE EXCEPTION 'Trust-boundary role-graph check failed: pg_auth_members.inherit_option/set_option unavailable on PostgreSQL %', v_pg_version_num;
  END IF;

  -- 1A. Enumerate every direct incoming edge in pg_auth_members to the 5 protected
  --     trust-boundary roles and revoke any edge outside the 4-pair allowlist
  --     when the executing role is authorized for that grantor.
  --     Narrow exception for non-superuser `postgres` / `current_user`:
  --       - `publication_security_owner` (required for CREATEROLE OWNER TO DDL), OR
  --       - PG16+ `CREATEROLE` admin-only edge (`inherit_option = false` AND `set_option = false`)
  --         on the remaining 4 protected roles (cannot `SET ROLE` or `INHERIT`).
  --     Any `INHERIT TRUE` or `SET TRUE` edge to those 4 roles for `postgres`/`current_user`,
  --     or any unauthorized edge granted by an unrelated grantor (e.g. `supabase_admin`)
  --     that `current_user` does not inherit, fails closed with explicit remediation.
  IF v_pg_version_num >= 160000 THEN
    v_audit_sql := $q$
      SELECT
        r.rolname AS target_role,
        m.rolname AS member_role,
        g.rolname AS grantor_role,
        (
          am.admin_option = true
          AND EXISTS (
            SELECT 1
            FROM pg_auth_members dep
            WHERE dep.roleid = am.roleid
              AND dep.grantor = am.member
          )
          AND NOT EXISTS (
            SELECT 1
            FROM pg_auth_members alt
            WHERE alt.roleid = am.roleid
              AND alt.member = am.member
              AND alt.grantor <> am.grantor
              AND alt.admin_option = true
          )
        ) AS has_dependents
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY(ARRAY[
        'publisher_worker',
        'publication_security_owner',
        'eic_key_registry_admin',
        'phase6_evidence_writer',
        'phase6_key_registry_admin'
      ])
        AND NOT m.rolsuper
        AND m.rolname <> 'supabase_admin'
        AND NOT (
          (m.rolname = 'postgres' OR m.rolname = current_user)
          AND (
            r.rolname = 'publication_security_owner'
            OR (am.inherit_option = false AND am.set_option = false)
          )
        )
      ORDER BY has_dependents ASC, target_role, member_role, grantor_role
    $q$;
  ELSE
    v_audit_sql := $q$
      SELECT
        r.rolname AS target_role,
        m.rolname AS member_role,
        g.rolname AS grantor_role,
        (
          am.admin_option = true
          AND EXISTS (
            SELECT 1
            FROM pg_auth_members dep
            WHERE dep.roleid = am.roleid
              AND dep.grantor = am.member
          )
          AND NOT EXISTS (
            SELECT 1
            FROM pg_auth_members alt
            WHERE alt.roleid = am.roleid
              AND alt.member = am.member
              AND alt.grantor <> am.grantor
              AND alt.admin_option = true
          )
        ) AS has_dependents
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY(ARRAY[
        'publisher_worker',
        'publication_security_owner',
        'eic_key_registry_admin',
        'phase6_evidence_writer',
        'phase6_key_registry_admin'
      ])
        AND NOT m.rolsuper
        AND m.rolname <> 'supabase_admin'
        AND m.rolname <> 'postgres'
        AND m.rolname <> current_user
      ORDER BY has_dependents ASC, target_role, member_role, grantor_role
    $q$;
  END IF;

  -- Revoke unauthorized incoming edges leaf-first across passes so dependent
  -- grants (e.g. grantor_role -> target_member) are checked/revoked before the
  -- upstream admin grant without blind CASCADE bypassing grantor checks.
  LOOP
    v_revoked_any := false;
    FOR v_edge IN EXECUTE v_audit_sql LOOP
      IF NOT (
        (v_edge.target_role = 'publisher_worker' AND v_edge.member_role = 'publisher_worker_login')
        OR (v_edge.target_role = 'phase6_evidence_writer' AND v_edge.member_role = 'phase6_runner')
        OR (v_edge.target_role = 'eic_key_registry_admin' AND v_edge.member_role = 'eic_key_registry_admin_login')
        OR (v_edge.target_role = 'phase6_key_registry_admin' AND v_edge.member_role = 'phase6_key_registry_admin_login')
      ) THEN
        IF v_edge.has_dependents THEN
          CONTINUE;
        END IF;
        IF v_edge.grantor_role = current_user THEN
          EXECUTE format('REVOKE %I FROM %I', v_edge.target_role, v_edge.member_role);
          v_revoked_any := true;
        ELSIF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
              OR pg_has_role(current_user, v_edge.grantor_role, 'usage') THEN
          IF v_pg_version_num >= 160000 THEN
            EXECUTE format('REVOKE %I FROM %I GRANTED BY %I', v_edge.target_role, v_edge.member_role, v_edge.grantor_role);
          ELSE
            EXECUTE format('REVOKE %I FROM %I', v_edge.target_role, v_edge.member_role);
          END IF;
          v_revoked_any := true;
        ELSE
          RAISE EXCEPTION 'Trust-boundary role-graph violation: executing role % lacks authority to revoke unauthorized incoming pg_auth_members edge % -> % granted by %. Administrative remediation required under grantor %: REVOKE % FROM % GRANTED BY %;',
            current_user, v_edge.member_role, v_edge.target_role, v_edge.grantor_role,
            v_edge.grantor_role, v_edge.target_role, v_edge.member_role, v_edge.grantor_role;
        END IF;
      END IF;
    END LOOP;
    EXIT WHEN NOT v_revoked_any;
  END LOOP;

  -- Fail closed if any unauthorized incoming edge with dependent grants remains.
  FOR v_edge IN EXECUTE v_audit_sql LOOP
    IF NOT (
      (v_edge.target_role = 'publisher_worker' AND v_edge.member_role = 'publisher_worker_login')
      OR (v_edge.target_role = 'phase6_evidence_writer' AND v_edge.member_role = 'phase6_runner')
      OR (v_edge.target_role = 'eic_key_registry_admin' AND v_edge.member_role = 'eic_key_registry_admin_login')
      OR (v_edge.target_role = 'phase6_key_registry_admin' AND v_edge.member_role = 'phase6_key_registry_admin_login')
    ) THEN
      IF v_edge.grantor_role <> current_user
         AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
         AND NOT pg_has_role(current_user, v_edge.grantor_role, 'usage') THEN
        RAISE EXCEPTION 'Trust-boundary role-graph violation: executing role % lacks authority to revoke unauthorized incoming pg_auth_members edge % -> % granted by %. Administrative remediation required under grantor %: REVOKE % FROM % GRANTED BY %;',
          current_user, v_edge.member_role, v_edge.target_role, v_edge.grantor_role,
          v_edge.grantor_role, v_edge.target_role, v_edge.member_role, v_edge.grantor_role;
      END IF;
      RAISE EXCEPTION 'Trust-boundary role-graph violation: unauthorized incoming pg_auth_members edge % -> % (granted by %) has dependent privilege grants that block safe revocation. Revoke dependent grants first before re-running migration.',
        v_edge.member_role, v_edge.target_role, v_edge.grantor_role;
    END IF;
  END LOOP;

  -- 1B. Audit the outgoing direction of pg_auth_members:
  --     (a) Protected privilege roles must hold ZERO memberships in any role.
  --     (b) Dedicated login identities may hold ONLY their single documented edge.
  FOR v_edge IN
    SELECT
      r.rolname AS target_role,
      m.rolname AS member_role,
      g.rolname AS grantor_role
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE m.rolname = ANY(ARRAY[
      'publisher_worker',
      'publication_security_owner',
      'eic_key_registry_admin',
      'phase6_evidence_writer',
      'phase6_key_registry_admin',
      'publisher_worker_login',
      'phase6_runner',
      'eic_key_registry_admin_login',
      'phase6_key_registry_admin_login'
    ])
  LOOP
    IF NOT (
      (v_edge.member_role = 'publisher_worker_login' AND v_edge.target_role = 'publisher_worker')
      OR (v_edge.member_role = 'phase6_runner' AND v_edge.target_role = 'phase6_evidence_writer')
      OR (v_edge.member_role = 'eic_key_registry_admin_login' AND v_edge.target_role = 'eic_key_registry_admin')
      OR (v_edge.member_role = 'phase6_key_registry_admin_login' AND v_edge.target_role = 'phase6_key_registry_admin')
    ) THEN
      IF v_edge.grantor_role = current_user THEN
        EXECUTE format('REVOKE %I FROM %I', v_edge.target_role, v_edge.member_role);
      ELSIF (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
            OR pg_has_role(current_user, v_edge.grantor_role, 'usage') THEN
        IF v_pg_version_num >= 160000 THEN
          EXECUTE format('REVOKE %I FROM %I GRANTED BY %I', v_edge.target_role, v_edge.member_role, v_edge.grantor_role);
        ELSE
          EXECUTE format('REVOKE %I FROM %I', v_edge.target_role, v_edge.member_role);
        END IF;
      ELSE
        RAISE EXCEPTION 'Trust-boundary role-graph violation: executing role % lacks authority to revoke unauthorized outgoing pg_auth_members edge % -> % granted by %. Administrative remediation required under grantor %: REVOKE % FROM % GRANTED BY %;',
          current_user, v_edge.member_role, v_edge.target_role, v_edge.grantor_role,
          v_edge.grantor_role, v_edge.target_role, v_edge.member_role, v_edge.grantor_role;
      END IF;
    END IF;
  END LOOP;

  -- 2. Mandatory fail-closed verification: abort migration if ANY untrusted or
  --    low-privilege principal still holds effective (direct or transitive)
  --    membership in any protected trust-boundary role.
  FOREACH v_untrusted IN ARRAY ARRAY['anon', 'authenticated', 'authenticator', 'service_role', 'publication_broker'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_untrusted) THEN
      FOREACH v_protected IN ARRAY ARRAY[
        'publisher_worker',
        'publication_security_owner',
        'eic_key_registry_admin',
        'phase6_evidence_writer',
        'phase6_key_registry_admin'
      ] LOOP
        IF pg_has_role(v_untrusted, v_protected, 'member') THEN
          RAISE EXCEPTION 'Trust-boundary role-graph violation: principal % still holds effective membership in protected role %',
            v_untrusted, v_protected;
        END IF;
      END LOOP;
    END IF;
  END LOOP;

  -- 3. Mandatory cross-role check: protected roles must never hold effective
  --    membership in each other.
  FOREACH v_protected IN ARRAY ARRAY[
    'publisher_worker',
    'publication_security_owner',
    'eic_key_registry_admin',
    'phase6_evidence_writer',
    'phase6_key_registry_admin'
  ] LOOP
    FOREACH v_other IN ARRAY ARRAY[
      'publisher_worker',
      'publication_security_owner',
      'eic_key_registry_admin',
      'phase6_evidence_writer',
      'phase6_key_registry_admin'
    ] LOOP
      IF v_protected <> v_other AND pg_has_role(v_protected, v_other, 'member') THEN
        RAISE EXCEPTION 'Trust-boundary role-graph violation: protected role % holds effective membership in %',
          v_protected, v_other;
      END IF;
    END LOOP;
  END LOOP;

  -- 4. Mandatory pg_auth_members + pg_roles post-migration audit:
  --    Abort if any unauthorized incoming edge remains, or if any allowlisted
  --    login identity or membership option deviates from exact requirements.
  IF v_pg_version_num >= 160000 THEN
    v_audit_sql := $q$
      SELECT
        r.rolname AS target_role,
        m.rolname AS member_role,
        g.rolname AS grantor_role,
        m.rolcanlogin AS member_can_login,
        m.rolinherit AS member_inherit,
        m.rolsuper AS member_super,
        m.rolcreaterole AS member_createrole,
        am.admin_option AS admin_option,
        am.inherit_option AS inherit_option,
        am.set_option AS set_option
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY(ARRAY[
        'publisher_worker',
        'publication_security_owner',
        'eic_key_registry_admin',
        'phase6_evidence_writer',
        'phase6_key_registry_admin'
      ])
        AND (
          (
            NOT m.rolsuper
            AND m.rolname <> 'supabase_admin'
            AND NOT (
              (m.rolname = 'postgres' OR m.rolname = current_user)
              AND (
                r.rolname = 'publication_security_owner'
                OR (am.inherit_option = false AND am.set_option = false)
              )
            )
          )
          OR m.rolname = ANY(ARRAY[
            'publisher_worker_login',
            'phase6_runner',
            'eic_key_registry_admin_login',
            'phase6_key_registry_admin_login'
          ])
        )
    $q$;
  ELSE
    v_audit_sql := $q$
      SELECT
        r.rolname AS target_role,
        m.rolname AS member_role,
        g.rolname AS grantor_role,
        m.rolcanlogin AS member_can_login,
        m.rolinherit AS member_inherit,
        m.rolsuper AS member_super,
        m.rolcreaterole AS member_createrole,
        am.admin_option AS admin_option,
        false AS inherit_option,
        true AS set_option
      FROM pg_auth_members am
      JOIN pg_roles r ON r.oid = am.roleid
      JOIN pg_roles m ON m.oid = am.member
      JOIN pg_roles g ON g.oid = am.grantor
      WHERE r.rolname = ANY(ARRAY[
        'publisher_worker',
        'publication_security_owner',
        'eic_key_registry_admin',
        'phase6_evidence_writer',
        'phase6_key_registry_admin'
      ])
        AND (
          (NOT m.rolsuper AND m.rolname NOT IN ('postgres', 'supabase_admin') AND m.rolname <> current_user)
          OR m.rolname = ANY(ARRAY[
            'publisher_worker_login',
            'phase6_runner',
            'eic_key_registry_admin_login',
            'phase6_key_registry_admin_login'
          ])
        )
    $q$;
  END IF;

  FOR v_edge IN EXECUTE v_audit_sql LOOP
    IF NOT (
      (v_edge.target_role = 'publisher_worker' AND v_edge.member_role = 'publisher_worker_login')
      OR (v_edge.target_role = 'phase6_evidence_writer' AND v_edge.member_role = 'phase6_runner')
      OR (v_edge.target_role = 'eic_key_registry_admin' AND v_edge.member_role = 'eic_key_registry_admin_login')
      OR (v_edge.target_role = 'phase6_key_registry_admin' AND v_edge.member_role = 'phase6_key_registry_admin_login')
    ) THEN
      RAISE EXCEPTION 'Trust-boundary role-graph violation: unauthorized incoming pg_auth_members edge % -> % (granted by %) remains after revocation',
        v_edge.member_role, v_edge.target_role, v_edge.grantor_role;
    END IF;

    IF NOT (
      v_edge.member_can_login = true
      AND v_edge.member_inherit = false
      AND v_edge.member_super = false
      AND v_edge.member_createrole = false
    ) THEN
      RAISE EXCEPTION 'Trust-boundary role-graph violation: allowlisted login role % -> % has invalid role attributes (rolcanlogin=%, rolinherit=%, rolsuper=%, rolcreaterole=%; expected true, false, false, false)',
        v_edge.member_role, v_edge.target_role,
        v_edge.member_can_login, v_edge.member_inherit, v_edge.member_super, v_edge.member_createrole;
    END IF;

    IF NOT (
      v_edge.admin_option = false
      AND v_edge.inherit_option = false
      AND v_edge.set_option = true
    ) THEN
      RAISE EXCEPTION 'Trust-boundary role-graph violation: allowlisted membership % -> % has invalid pg_auth_members options (admin_option=%, inherit_option=%, set_option=%; expected false, false, true)',
        v_edge.member_role, v_edge.target_role,
        v_edge.admin_option, v_edge.inherit_option, v_edge.set_option;
    END IF;
  END LOOP;

  -- 4A-2. Ensure non-superuser `postgres` / `current_user` holds neither SET
  --       nor USAGE privileges on privileged execution/key-registry roles.
  IF v_pg_version_num >= 160000 THEN
    FOREACH v_untrusted IN ARRAY ARRAY['postgres', current_user] LOOP
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_untrusted AND NOT rolsuper) THEN
        FOREACH v_protected IN ARRAY ARRAY[
          'publisher_worker',
          'eic_key_registry_admin',
          'phase6_evidence_writer',
          'phase6_key_registry_admin'
        ] LOOP
          IF pg_has_role(v_untrusted, v_protected, 'SET')
             OR pg_has_role(v_untrusted, v_protected, 'USAGE') THEN
            RAISE EXCEPTION 'Trust-boundary role-graph violation: non-superuser migration role % holds unauthorized SET/USAGE privilege on protected role %',
              v_untrusted, v_protected;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
  END IF;

  -- 4B. Mandatory outgoing pg_auth_members audit:
  --     Protected roles must have ZERO outgoing memberships; dedicated login
  --     identities may hold ONLY their single documented target role.
  FOR v_edge IN
    SELECT
      r.rolname AS target_role,
      m.rolname AS member_role,
      g.rolname AS grantor_role
    FROM pg_auth_members am
    JOIN pg_roles r ON r.oid = am.roleid
    JOIN pg_roles m ON m.oid = am.member
    JOIN pg_roles g ON g.oid = am.grantor
    WHERE m.rolname = ANY(ARRAY[
      'publisher_worker',
      'publication_security_owner',
      'eic_key_registry_admin',
      'phase6_evidence_writer',
      'phase6_key_registry_admin',
      'publisher_worker_login',
      'phase6_runner',
      'eic_key_registry_admin_login',
      'phase6_key_registry_admin_login'
    ])
  LOOP
    IF NOT (
      (v_edge.member_role = 'publisher_worker_login' AND v_edge.target_role = 'publisher_worker')
      OR (v_edge.member_role = 'phase6_runner' AND v_edge.target_role = 'phase6_evidence_writer')
      OR (v_edge.member_role = 'eic_key_registry_admin_login' AND v_edge.target_role = 'eic_key_registry_admin')
      OR (v_edge.member_role = 'phase6_key_registry_admin_login' AND v_edge.target_role = 'phase6_key_registry_admin')
    ) THEN
      RAISE EXCEPTION 'Trust-boundary role-graph violation: unauthorized outgoing pg_auth_members edge % -> % (granted by %) remains after revocation',
        v_edge.member_role, v_edge.target_role, v_edge.grantor_role;
    END IF;
  END LOOP;

  -- 4C. IR-003: Least-privilege attributes for all 4 dedicated login identities
  --     (LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEROLE, NOCREATEDB, NOREPLICATION, NOBYPASSRLS).
  FOR v_edge IN
    SELECT
      rolname,
      rolcanlogin,
      rolinherit,
      rolsuper,
      rolcreaterole,
      rolcreatedb,
      rolreplication,
      rolbypassrls
    FROM pg_roles
    WHERE rolname = ANY(ARRAY[
      'publisher_worker_login',
      'phase6_runner',
      'eic_key_registry_admin_login',
      'phase6_key_registry_admin_login'
    ])
  LOOP
    IF NOT (
      v_edge.rolcanlogin = true
      AND v_edge.rolinherit = false
      AND v_edge.rolsuper = false
      AND v_edge.rolcreaterole = false
      AND v_edge.rolcreatedb = false
      AND v_edge.rolreplication = false
      AND v_edge.rolbypassrls = false
    ) THEN
      RAISE EXCEPTION 'Trust-boundary role-graph violation: dedicated login % violates least-privilege attributes (rolcanlogin=%, rolinherit=%, rolsuper=%, rolcreaterole=%, rolcreatedb=%, rolreplication=%, rolbypassrls=%)',
        v_edge.rolname, v_edge.rolcanlogin, v_edge.rolinherit, v_edge.rolsuper,
        v_edge.rolcreaterole, v_edge.rolcreatedb, v_edge.rolreplication, v_edge.rolbypassrls;
    END IF;
  END LOOP;
END $$;

-- ── 2. Trust-boundary binding columns on stories & editorial_schedule ───────
ALTER TABLE public.stories
  ADD COLUMN IF NOT EXISTS content_fingerprint TEXT,
  ADD COLUMN IF NOT EXISTS content_revision INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT,
  ADD COLUMN IF NOT EXISTS authorized_candidate_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS authorized_package_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS authorization_consumed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF to_regclass('public.editorial_schedule') IS NOT NULL THEN
    ALTER TABLE public.editorial_schedule
      ADD COLUMN IF NOT EXISTS publication_authorization_id TEXT,
      ADD COLUMN IF NOT EXISTS published_by TEXT;
  END IF;
  IF to_regclass('public.publication_gate_log') IS NOT NULL THEN
    ALTER TABLE public.publication_gate_log
      ADD COLUMN IF NOT EXISTS operator_id TEXT;
  END IF;
END $$;

-- ── 3. Trust-boundary tables (idempotent, RLS enabled, append-only) ─────────
CREATE TABLE IF NOT EXISTS public.eic_signing_keys (
  key_id TEXT PRIMARY KEY,
  algorithm TEXT NOT NULL DEFAULT 'ed25519',
  public_key_pem TEXT NOT NULL,
  public_key_fingerprint TEXT NOT NULL,
  owner_identity TEXT NOT NULL,
  signer_role TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  valid_from TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  registry_version TEXT NOT NULL,
  provenance TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT NOT NULL DEFAULT current_user
);

CREATE TABLE IF NOT EXISTS public.publication_candidates (
  candidate_id UUID PRIMARY KEY,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  canonical_payload TEXT NOT NULL,
  candidate_sha256 TEXT NOT NULL,
  registry_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by TEXT NOT NULL DEFAULT current_user
);

CREATE TABLE IF NOT EXISTS public.verified_release_authorizations (
  authorization_id TEXT PRIMARY KEY,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  nonce TEXT NOT NULL UNIQUE,
  candidate_sha256 TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  key_id TEXT NOT NULL REFERENCES public.eic_signing_keys(key_id) ON DELETE RESTRICT,
  signer_identity TEXT NOT NULL,
  decision TEXT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  is_revoked BOOLEAN NOT NULL DEFAULT false,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  consumed_at TIMESTAMPTZ,
  candidate_id UUID REFERENCES public.publication_candidates(candidate_id) ON DELETE RESTRICT,
  signer_role TEXT,
  registry_version TEXT,
  authorization_payload TEXT,
  authorization_payload_sha256 TEXT,
  authorization_record JSONB,
  signature TEXT,
  consumer_operation_id UUID,
  release_after TIMESTAMPTZ,
  schedule_id UUID
);

ALTER TABLE public.verified_release_authorizations
  ADD COLUMN IF NOT EXISTS release_after TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS schedule_id UUID,
  ADD COLUMN IF NOT EXISTS authorization_record JSONB;

CREATE TABLE IF NOT EXISTS public.consumed_release_authorizations (
  authorization_id TEXT PRIMARY KEY,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  nonce TEXT NOT NULL UNIQUE,
  candidate_sha256 TEXT NOT NULL,
  package_sha256 TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  consumed_by TEXT NOT NULL,
  operation_id UUID,
  executor_role TEXT,
  key_id TEXT
);

CREATE TABLE IF NOT EXISTS public.publication_operations (
  operation_id UUID PRIMARY KEY,
  operation_key TEXT NOT NULL UNIQUE,
  story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
  candidate_id UUID NOT NULL REFERENCES public.publication_candidates(candidate_id) ON DELETE RESTRICT,
  authorization_id TEXT NOT NULL REFERENCES public.verified_release_authorizations(authorization_id) ON DELETE RESTRICT,
  schedule_id UUID,
  intent TEXT NOT NULL DEFAULT 'publish',
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  failure_code TEXT,
  failure_detail TEXT,
  result JSONB
);

CREATE TABLE IF NOT EXISTS public.publication_audit_events (
  id BIGSERIAL PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  event_type TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  session_role TEXT NOT NULL,
  story_id UUID,
  operation_id UUID,
  authorization_id TEXT,
  candidate_sha256 TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE public.eic_signing_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.verified_release_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consumed_release_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_audit_events ENABLE ROW LEVEL SECURITY;

-- Table ownership -> publication_security_owner (so SECURITY DEFINER executor
-- owns and updates them cleanly without superuser).
-- Grant CREATE on public temporarily if needed for NOSUPERUSER CREATEROLE OWNER TO.
GRANT USAGE, CREATE ON SCHEMA public TO publication_security_owner;
ALTER TABLE public.eic_signing_keys OWNER TO publication_security_owner;
ALTER TABLE public.publication_candidates OWNER TO publication_security_owner;
ALTER TABLE public.verified_release_authorizations OWNER TO publication_security_owner;
ALTER TABLE public.consumed_release_authorizations OWNER TO publication_security_owner;
ALTER TABLE public.publication_operations OWNER TO publication_security_owner;
ALTER TABLE public.publication_audit_events OWNER TO publication_security_owner;

-- Schema USAGE for restricted roles (no CREATE).
GRANT USAGE ON SCHEMA public TO publication_security_owner, publisher_worker, publication_broker, eic_key_registry_admin;
GRANT USAGE ON SCHEMA extensions TO publication_security_owner;
GRANT USAGE, SELECT ON SEQUENCE public.publication_audit_events_id_seq TO publication_security_owner;

-- Revoke broad public/anon/authenticated/service_role mutation privileges on
-- trust-boundary tables; grant strictly least-privilege access.
REVOKE ALL ON TABLE
  public.eic_signing_keys,
  public.publication_candidates,
  public.verified_release_authorizations,
  public.consumed_release_authorizations,
  public.publication_operations,
  public.publication_audit_events
FROM PUBLIC, anon, authenticated, service_role;

GRANT SELECT ON TABLE
  public.eic_signing_keys,
  public.publication_candidates,
  public.consumed_release_authorizations,
  public.publication_operations
TO service_role;

GRANT SELECT, INSERT ON TABLE public.eic_signing_keys TO eic_key_registry_admin;

GRANT SELECT ON TABLE
  public.eic_signing_keys,
  public.consumed_release_authorizations,
  public.publication_audit_events
TO publication_broker;
GRANT SELECT, INSERT ON TABLE
  public.publication_candidates,
  public.verified_release_authorizations,
  public.publication_operations
TO publication_broker;

GRANT SELECT ON TABLE
  public.eic_signing_keys,
  public.publication_candidates,
  public.verified_release_authorizations,
  public.consumed_release_authorizations,
  public.publication_operations
TO publisher_worker;

GRANT ALL ON TABLE
  public.eic_signing_keys,
  public.publication_candidates,
  public.verified_release_authorizations,
  public.consumed_release_authorizations,
  public.publication_operations,
  public.publication_audit_events
TO publication_security_owner;

-- Allow publication_security_owner to read/update stories, editorial_schedule,
-- and insert publication_gate_log for atomic executor commits.
GRANT SELECT, UPDATE ON TABLE public.stories TO publication_security_owner;
DROP POLICY IF EXISTS publication_security_owner_select_stories ON public.stories;
CREATE POLICY publication_security_owner_select_stories ON public.stories
  FOR SELECT TO publication_security_owner USING (true);
DROP POLICY IF EXISTS publication_security_owner_update_stories ON public.stories;
CREATE POLICY publication_security_owner_update_stories ON public.stories
  FOR UPDATE TO publication_security_owner USING (true) WITH CHECK (true);

DO $$
BEGIN
  IF to_regclass('public.editorial_schedule') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, UPDATE ON TABLE public.editorial_schedule TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_schedule ON public.editorial_schedule';
    EXECUTE 'CREATE POLICY publication_security_owner_select_schedule ON public.editorial_schedule FOR SELECT TO publication_security_owner USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_update_schedule ON public.editorial_schedule';
    EXECUTE 'CREATE POLICY publication_security_owner_update_schedule ON public.editorial_schedule FOR UPDATE TO publication_security_owner USING (true) WITH CHECK (true)';
  END IF;
  IF to_regclass('public.publication_gate_log') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT, INSERT ON TABLE public.publication_gate_log TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_gate_log ON public.publication_gate_log';
    EXECUTE 'CREATE POLICY publication_security_owner_select_gate_log ON public.publication_gate_log FOR SELECT TO publication_security_owner USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_insert_gate_log ON public.publication_gate_log';
    EXECUTE 'CREATE POLICY publication_security_owner_insert_gate_log ON public.publication_gate_log FOR INSERT TO publication_security_owner WITH CHECK (true)';
  END IF;
  IF to_regclass('newsroom.gsr_review_events') IS NOT NULL THEN
    EXECUTE 'GRANT USAGE, CREATE ON SCHEMA newsroom TO publication_security_owner';
    EXECUTE 'GRANT SELECT ON TABLE newsroom.gsr_review_events TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_gsr_events ON newsroom.gsr_review_events';
    EXECUTE 'CREATE POLICY publication_security_owner_select_gsr_events ON newsroom.gsr_review_events FOR SELECT TO publication_security_owner USING (true)';
  END IF;
  IF to_regclass('newsroom.gsr_reviewer_profiles') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON TABLE newsroom.gsr_reviewer_profiles TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_gsr_profiles ON newsroom.gsr_reviewer_profiles';
    EXECUTE 'CREATE POLICY publication_security_owner_select_gsr_profiles ON newsroom.gsr_reviewer_profiles FOR SELECT TO publication_security_owner USING (true)';
  END IF;
  IF to_regclass('newsroom.gsr_review_assignments') IS NOT NULL THEN
    EXECUTE 'GRANT SELECT ON TABLE newsroom.gsr_review_assignments TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_gsr_assignments ON newsroom.gsr_review_assignments';
    EXECUTE 'CREATE POLICY publication_security_owner_select_gsr_assignments ON newsroom.gsr_review_assignments FOR SELECT TO publication_security_owner USING (true)';
  END IF;
  IF to_regprocedure('newsroom.fn_gsr_validate_criteria_responses(smallint,text,jsonb)') IS NOT NULL THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION newsroom.fn_gsr_validate_criteria_responses(smallint,text,jsonb) TO publication_security_owner';
  END IF;
  IF to_regclass('newsroom.gsr_phase6_machine_evidence') IS NOT NULL THEN
    -- Dedicated Phase 6 machine attestation signing-key registry (strictly
    -- separate from public.eic_signing_keys).
    CREATE TABLE IF NOT EXISTS newsroom.gsr_phase6_signing_keys (
      key_id TEXT PRIMARY KEY,
      algorithm TEXT NOT NULL DEFAULT 'ed25519' CHECK (algorithm = 'ed25519'),
      public_key_pem TEXT NOT NULL,
      public_key_fingerprint TEXT NOT NULL,
      owner_identity TEXT NOT NULL,
      signer_role TEXT NOT NULL CHECK (signer_role = 'phase6_machine_runner'),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
      valid_from TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ,
      revocation_reason TEXT,
      registry_version TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_by TEXT NOT NULL DEFAULT current_user
    );
    ALTER TABLE newsroom.gsr_phase6_signing_keys ENABLE ROW LEVEL SECURITY;
    ALTER TABLE newsroom.gsr_phase6_signing_keys OWNER TO publication_security_owner;

    REVOKE ALL ON TABLE newsroom.gsr_phase6_signing_keys FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT, INSERT ON TABLE newsroom.gsr_phase6_signing_keys TO phase6_key_registry_admin;
    GRANT SELECT ON TABLE newsroom.gsr_phase6_signing_keys TO publication_security_owner, phase6_evidence_writer, service_role;

    DROP POLICY IF EXISTS publication_owner_p6_keys ON newsroom.gsr_phase6_signing_keys;
    CREATE POLICY publication_owner_p6_keys ON newsroom.gsr_phase6_signing_keys
      FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
    DROP POLICY IF EXISTS p6_key_admin_select ON newsroom.gsr_phase6_signing_keys;
    CREATE POLICY p6_key_admin_select ON newsroom.gsr_phase6_signing_keys
      FOR SELECT TO phase6_key_registry_admin USING (true);
    DROP POLICY IF EXISTS p6_key_admin_insert ON newsroom.gsr_phase6_signing_keys;
    CREATE POLICY p6_key_admin_insert ON newsroom.gsr_phase6_signing_keys
      FOR INSERT TO phase6_key_registry_admin WITH CHECK (algorithm = 'ed25519' AND signer_role = 'phase6_machine_runner');
    DROP POLICY IF EXISTS p6_writer_keys_read ON newsroom.gsr_phase6_signing_keys;
    CREATE POLICY p6_writer_keys_read ON newsroom.gsr_phase6_signing_keys
      FOR SELECT TO phase6_evidence_writer USING (true);
    DROP POLICY IF EXISTS p6_sr_keys_read ON newsroom.gsr_phase6_signing_keys;
    CREATE POLICY p6_sr_keys_read ON newsroom.gsr_phase6_signing_keys
      FOR SELECT TO service_role USING (true);

    -- Add Ed25519 machine-attestation columns & replay-prevention ledger
    ALTER TABLE newsroom.gsr_phase6_machine_evidence
      ADD COLUMN IF NOT EXISTS attestation_key_id TEXT REFERENCES newsroom.gsr_phase6_signing_keys(key_id) ON DELETE RESTRICT,
      ADD COLUMN IF NOT EXISTS attestation_nonce TEXT UNIQUE,
      ADD COLUMN IF NOT EXISTS attestation_expires_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS attestation_payload TEXT,
      ADD COLUMN IF NOT EXISTS attestation_signature TEXT;

    CREATE TABLE IF NOT EXISTS newsroom.gsr_phase6_consumed_attestations (
      attestation_nonce TEXT PRIMARY KEY,
      evidence_id UUID NOT NULL REFERENCES newsroom.gsr_phase6_machine_evidence(id) ON DELETE RESTRICT,
      operation_id UUID NOT NULL REFERENCES public.publication_operations(operation_id) ON DELETE RESTRICT,
      story_id UUID NOT NULL REFERENCES public.stories(id) ON DELETE RESTRICT,
      key_id TEXT NOT NULL REFERENCES newsroom.gsr_phase6_signing_keys(key_id) ON DELETE RESTRICT,
      consumed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE newsroom.gsr_phase6_consumed_attestations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE newsroom.gsr_phase6_consumed_attestations OWNER TO publication_security_owner;
    REVOKE ALL ON TABLE newsroom.gsr_phase6_consumed_attestations FROM PUBLIC, anon, authenticated, service_role;
    GRANT SELECT ON TABLE newsroom.gsr_phase6_consumed_attestations TO service_role, phase6_evidence_writer;
    DROP POLICY IF EXISTS publication_owner_p6_consumed ON newsroom.gsr_phase6_consumed_attestations;
    CREATE POLICY publication_owner_p6_consumed ON newsroom.gsr_phase6_consumed_attestations
      FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);

    EXECUTE 'GRANT SELECT ON TABLE newsroom.gsr_phase6_machine_evidence TO publication_security_owner';
    EXECUTE 'DROP POLICY IF EXISTS publication_security_owner_select_gsr_phase6 ON newsroom.gsr_phase6_machine_evidence';
    EXECUTE 'CREATE POLICY publication_security_owner_select_gsr_phase6 ON newsroom.gsr_phase6_machine_evidence FOR SELECT TO publication_security_owner USING (true)';
    -- Dedicated least-privilege Phase 6 evidence writer boundary:
    -- `phase6_evidence_writer` remains NOLOGIN NOINHERIT; only an isolated
    -- out-of-band `phase6_runner` login role may assume it.
    EXECUTE 'REVOKE INSERT, UPDATE, DELETE ON TABLE newsroom.gsr_phase6_machine_evidence FROM PUBLIC, anon, authenticated, service_role';
    EXECUTE 'GRANT USAGE ON SCHEMA newsroom TO phase6_evidence_writer, phase6_key_registry_admin';
    EXECUTE 'GRANT SELECT, INSERT ON TABLE newsroom.gsr_phase6_machine_evidence TO phase6_evidence_writer';
    EXECUTE 'DROP POLICY IF EXISTS phase6_writer_insert_evidence ON newsroom.gsr_phase6_machine_evidence';
    EXECUTE 'CREATE POLICY phase6_writer_insert_evidence ON newsroom.gsr_phase6_machine_evidence FOR INSERT TO phase6_evidence_writer WITH CHECK (execution_source = ''server_machine_execution'')';
    EXECUTE 'DROP POLICY IF EXISTS phase6_writer_select_evidence ON newsroom.gsr_phase6_machine_evidence';
    EXECUTE 'CREATE POLICY phase6_writer_select_evidence ON newsroom.gsr_phase6_machine_evidence FOR SELECT TO phase6_evidence_writer USING (true)';
    EXECUTE 'GRANT SELECT ON TABLE newsroom.story_production_runs TO phase6_evidence_writer';
    EXECUTE 'GRANT SELECT ON TABLE public.stories TO phase6_evidence_writer';
    EXECUTE 'DROP POLICY IF EXISTS phase6_writer_select_stories ON public.stories';
    EXECUTE 'CREATE POLICY phase6_writer_select_stories ON public.stories FOR SELECT TO phase6_evidence_writer USING (true)';
    EXECUTE 'DROP POLICY IF EXISTS phase6_writer_select_runs ON newsroom.story_production_runs';
    EXECUTE 'CREATE POLICY phase6_writer_select_runs ON newsroom.story_production_runs FOR SELECT TO phase6_evidence_writer USING (true)';
  END IF;
END $$;

-- Explicit least-privilege RLS policies on all 6 trust-boundary tables
-- (mirrors and hardens Staging 039 policy model).
DROP POLICY IF EXISTS publication_owner_keys ON public.eic_signing_keys;
CREATE POLICY publication_owner_keys ON public.eic_signing_keys
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS admin_keys_select ON public.eic_signing_keys;
CREATE POLICY admin_keys_select ON public.eic_signing_keys
  FOR SELECT TO eic_key_registry_admin USING (true);
DROP POLICY IF EXISTS admin_keys_insert ON public.eic_signing_keys;
CREATE POLICY admin_keys_insert ON public.eic_signing_keys
  FOR INSERT TO eic_key_registry_admin WITH CHECK (algorithm = 'ed25519');
DROP POLICY IF EXISTS broker_keys_read ON public.eic_signing_keys;
CREATE POLICY broker_keys_read ON public.eic_signing_keys
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS worker_keys_read ON public.eic_signing_keys;
CREATE POLICY worker_keys_read ON public.eic_signing_keys
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS service_role_keys_read ON public.eic_signing_keys;
CREATE POLICY service_role_keys_read ON public.eic_signing_keys
  FOR SELECT TO service_role USING (true);

DROP POLICY IF EXISTS publication_owner_candidates ON public.publication_candidates;
CREATE POLICY publication_owner_candidates ON public.publication_candidates
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_candidates_select ON public.publication_candidates;
CREATE POLICY broker_candidates_select ON public.publication_candidates
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS broker_candidates_insert ON public.publication_candidates;
CREATE POLICY broker_candidates_insert ON public.publication_candidates
  FOR INSERT TO publication_broker WITH CHECK (true);
DROP POLICY IF EXISTS worker_candidates_read ON public.publication_candidates;
CREATE POLICY worker_candidates_read ON public.publication_candidates
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS service_role_candidates_read ON public.publication_candidates;
CREATE POLICY service_role_candidates_read ON public.publication_candidates
  FOR SELECT TO service_role USING (true);

DROP POLICY IF EXISTS publication_owner_vra ON public.verified_release_authorizations;
CREATE POLICY publication_owner_vra ON public.verified_release_authorizations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_vra_select ON public.verified_release_authorizations;
CREATE POLICY broker_vra_select ON public.verified_release_authorizations
  FOR SELECT TO publication_broker USING (decision = 'authorize_release');
DROP POLICY IF EXISTS broker_vra_insert ON public.verified_release_authorizations;
CREATE POLICY broker_vra_insert ON public.verified_release_authorizations
  FOR INSERT TO publication_broker WITH CHECK (decision = 'authorize_release');
DROP POLICY IF EXISTS broker_vra_revoke ON public.verified_release_authorizations;
CREATE POLICY broker_vra_revoke ON public.verified_release_authorizations
  FOR UPDATE TO publication_broker
  USING (COALESCE(is_revoked, false) = false AND consumed_at IS NULL)
  WITH CHECK (is_revoked IS TRUE);
DROP POLICY IF EXISTS worker_vra_select ON public.verified_release_authorizations;
CREATE POLICY worker_vra_select ON public.verified_release_authorizations
  FOR SELECT TO publisher_worker USING (decision = 'authorize_release');

DROP POLICY IF EXISTS publication_owner_cra ON public.consumed_release_authorizations;
CREATE POLICY publication_owner_cra ON public.consumed_release_authorizations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_consumed_select ON public.consumed_release_authorizations;
CREATE POLICY broker_consumed_select ON public.consumed_release_authorizations
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS worker_consumed_select ON public.consumed_release_authorizations;
CREATE POLICY worker_consumed_select ON public.consumed_release_authorizations
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS service_role_consumed_select ON public.consumed_release_authorizations;
CREATE POLICY service_role_consumed_select ON public.consumed_release_authorizations
  FOR SELECT TO service_role USING (true);

DROP POLICY IF EXISTS publication_owner_operations ON public.publication_operations;
CREATE POLICY publication_owner_operations ON public.publication_operations
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_operations_select ON public.publication_operations;
CREATE POLICY broker_operations_select ON public.publication_operations
  FOR SELECT TO publication_broker USING (true);
DROP POLICY IF EXISTS broker_operations_insert ON public.publication_operations;
CREATE POLICY broker_operations_insert ON public.publication_operations
  FOR INSERT TO publication_broker WITH CHECK (status = 'pending');
DROP POLICY IF EXISTS worker_operations_read ON public.publication_operations;
CREATE POLICY worker_operations_read ON public.publication_operations
  FOR SELECT TO publisher_worker USING (true);
DROP POLICY IF EXISTS service_role_operations_read ON public.publication_operations;
CREATE POLICY service_role_operations_read ON public.publication_operations
  FOR SELECT TO service_role USING (true);

DROP POLICY IF EXISTS publication_owner_audit ON public.publication_audit_events;
CREATE POLICY publication_owner_audit ON public.publication_audit_events
  FOR ALL TO publication_security_owner USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS broker_audit_read ON public.publication_audit_events;
CREATE POLICY broker_audit_read ON public.publication_audit_events
  FOR SELECT TO publication_broker USING (true);

-- ── 4. Pure PL/pgSQL Ed25519 signature verifier (idempotent) ────────────────
CREATE OR REPLACE FUNCTION public.fn_ed25519_decode_signature(p_sig text)
 RETURNS bytea
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_t   TEXT;
  v_raw BYTEA;
BEGIN
  IF p_sig IS NULL THEN RETURN NULL; END IF;
  v_t := btrim(p_sig);
  IF v_t ~ '^[0-9a-fA-F]{128}$' THEN
    v_raw := decode(v_t, 'hex');
  ELSE
    BEGIN
      v_raw := decode(v_t, 'base64');
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
  END IF;
  IF octet_length(v_raw) <> 64 THEN RETURN NULL; END IF;
  RETURN v_raw;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_decode_spki_pem(p_pem text)
 RETURNS bytea
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_b64 TEXT;
  v_der BYTEA;
BEGIN
  IF p_pem IS NULL THEN RETURN NULL; END IF;
  IF position('-----BEGIN PUBLIC KEY-----' IN p_pem) = 0
     OR position('-----END PUBLIC KEY-----' IN p_pem) = 0
     OR position('-----BEGIN PUBLIC KEY-----' IN p_pem) >= position('-----END PUBLIC KEY-----' IN p_pem) THEN
    RETURN NULL;
  END IF;
  v_b64 := regexp_replace(
    split_part(split_part(p_pem, '-----BEGIN PUBLIC KEY-----', 2), '-----END PUBLIC KEY-----', 1),
    '[[:space:]]+',
    '',
    'g'
  );
  IF length(v_b64) = 0 OR v_b64 ~ '[^A-Za-z0-9+/=]' THEN RETURN NULL; END IF;
  BEGIN
    v_der := decode(v_b64, 'base64');
  EXCEPTION WHEN OTHERS THEN
    RETURN NULL;
  END;
  IF octet_length(v_der) <> 44 THEN RETURN NULL; END IF;
  IF substring(v_der FROM 1 FOR 12) <> decode('302a300506032b6570032100', 'hex') THEN
    RETURN NULL;
  END IF;
  RETURN substring(v_der FROM 13 FOR 32);
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_le_bytes_to_num(p_bytes bytea)
 RETURNS numeric
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_acc NUMERIC := 0;
  v_len INT := octet_length(p_bytes);
  v_i   INT;
BEGIN
  IF p_bytes IS NULL OR v_len = 0 THEN RETURN 0; END IF;
  FOR v_i IN REVERSE (v_len - 1)..0 LOOP
    v_acc := v_acc * 256 + get_byte(p_bytes, v_i);
  END LOOP;
  RETURN v_acc;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_mod_pow(p_base numeric, p_exp numeric, p_mod numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_res NUMERIC := 1;
  v_b   NUMERIC := ((p_base % p_mod) + p_mod) % p_mod;
  v_e   NUMERIC := p_exp;
BEGIN
  WHILE v_e > 0 LOOP
    IF (v_e % 2) = 1 THEN v_res := (v_res * v_b) % p_mod; END IF;
    v_b := (v_b * v_b) % p_mod;
    v_e := div(v_e, 2);
  END LOOP;
  RETURN v_res;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_point_add(p_a numeric[], p_b numeric[])
 RETURNS numeric[]
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  c_p  CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_2d CONSTANT NUMERIC := 16295367250680780974490674513165176452449235426866156013048779062215315747161;
  v_a NUMERIC; v_b NUMERIC; v_c NUMERIC; v_d NUMERIC;
  v_e NUMERIC; v_f NUMERIC; v_g NUMERIC; v_h NUMERIC;
BEGIN
  v_a := ((((p_a[2] - p_a[1]) + c_p) % c_p) * (((p_b[2] - p_b[1]) + c_p) % c_p)) % c_p;
  v_b := (((p_a[2] + p_a[1]) % c_p) * ((p_b[2] + p_b[1]) % c_p)) % c_p;
  v_c := ((((p_a[4] * p_b[4]) % c_p) * c_2d)) % c_p;
  v_d := (((p_a[3] * p_b[3]) % c_p) * 2) % c_p;
  v_e := ((v_b - v_a) + c_p) % c_p;
  v_f := ((v_d - v_c) + c_p) % c_p;
  v_g := (v_d + v_c) % c_p;
  v_h := (v_b + v_a) % c_p;
  RETURN ARRAY[(v_e * v_f) % c_p, (v_g * v_h) % c_p, (v_f * v_g) % c_p, (v_e * v_h) % c_p];
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_scalar_mul(p_k numeric, p_pt numeric[])
 RETURNS numeric[]
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_q NUMERIC[] := ARRAY[0::NUMERIC, 1::NUMERIC, 1::NUMERIC, 0::NUMERIC];
  v_p NUMERIC[] := p_pt;
  v_k NUMERIC := p_k;
BEGIN
  WHILE v_k > 0 LOOP
    IF (v_k % 2) = 1 THEN v_q := public.fn_ed25519_point_add(v_q, v_p); END IF;
    v_p := public.fn_ed25519_point_add(v_p, v_p);
    v_k := div(v_k, 2);
  END LOOP;
  RETURN v_q;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_point_decompress(p_enc bytea)
 RETURNS numeric[]
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  c_p       CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_d       CONSTANT NUMERIC := 37095705934669439343138083508754565189542113879843219016388785533085940283555;
  c_sqrt_m1 CONSTANT NUMERIC := 19681161376707505956807079304988542015446066515923890162744021073123829784752;
  c_p5_8    CONSTANT NUMERIC := 7237005577332262213973186563042994240829374041602535252466099000494570602493;
  v_sign INT; v_last INT; v_y NUMERIC := 0; v_i INT;
  v_y2 NUMERIC; v_u NUMERIC; v_v NUMERIC; v_v3 NUMERIC; v_v7 NUMERIC; v_x NUMERIC; v_vx2 NUMERIC;
BEGIN
  IF p_enc IS NULL OR octet_length(p_enc) <> 32 THEN RETURN NULL; END IF;
  v_last := get_byte(p_enc, 31);
  v_sign := (v_last & 128) >> 7;
  v_y := v_last & 127;
  FOR v_i IN REVERSE 30..0 LOOP v_y := v_y * 256 + get_byte(p_enc, v_i); END LOOP;
  IF v_y >= c_p THEN RETURN NULL; END IF;
  v_y2 := (v_y * v_y) % c_p;
  v_u := ((v_y2 - 1) % c_p + c_p) % c_p;
  v_v := (c_d * v_y2 + 1) % c_p;
  IF v_v = 0 THEN RETURN NULL; END IF;
  v_v3 := (((v_v * v_v) % c_p) * v_v) % c_p;
  v_v7 := (v_v3 * ((((v_v * v_v) % c_p) * ((v_v * v_v) % c_p)) % c_p)) % c_p;
  v_x := (((v_u * v_v3) % c_p) * public.fn_ed25519_mod_pow((v_u * v_v7) % c_p, c_p5_8, c_p)) % c_p;
  v_vx2 := (v_v * ((v_x * v_x) % c_p)) % c_p;
  IF v_vx2 <> v_u THEN
    IF v_vx2 = (c_p - v_u) % c_p THEN v_x := (v_x * c_sqrt_m1) % c_p; ELSE RETURN NULL; END IF;
  END IF;
  IF v_x = 0 AND v_sign = 1 THEN RETURN NULL; END IF;
  IF (v_x % 2) <> v_sign THEN v_x := (c_p - v_x) % c_p; END IF;
  RETURN ARRAY[v_x, v_y, 1::NUMERIC, (v_x * v_y) % c_p];
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_ed25519_is_prime_subgroup_point(p_pt numeric[])
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  c_p CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_l CONSTANT NUMERIC := 7237005577332262213973186563042994240857116359379907606001950938285454250989;
  v_lp NUMERIC[];
BEGIN
  IF p_pt IS NULL THEN RETURN FALSE; END IF;
  IF (p_pt[1] % c_p) = 0 AND (((p_pt[2] - p_pt[3]) % c_p + c_p) % c_p) = 0 THEN RETURN FALSE; END IF;
  v_lp := public.fn_ed25519_scalar_mul(c_l, p_pt);
  RETURN (v_lp[1] % c_p) = 0 AND (((v_lp[2] - v_lp[3]) % c_p + c_p) % c_p) = 0;
END;
$function$;

CREATE OR REPLACE FUNCTION public.fn_verify_ed25519(p_message bytea, p_signature_text text, p_public_key_pem text)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'extensions', 'public', 'pg_temp'
AS $function$
DECLARE
  c_p  CONSTANT NUMERIC := 57896044618658097711785492504343953926634992332820282019728792003956564819949;
  c_l  CONSTANT NUMERIC := 7237005577332262213973186563042994240857116359379907606001950938285454250989;
  c_bx CONSTANT NUMERIC := 15112221349535400772501151409588531511454012693041857206046113283949847762202;
  c_by CONSTANT NUMERIC := 46316835694926478169428394003475163141307993866256225615783033603165251855960;
  c_bt CONSTANT NUMERIC := 46827403850823179245072216630277197565144205554125654976674165829533817101731;
  v_pk BYTEA; v_sig BYTEA; v_r_bytes BYTEA; v_s_bytes BYTEA; v_s NUMERIC;
  v_a_pt NUMERIC[]; v_r_pt NUMERIC[]; v_h BYTEA; v_k NUMERIC;
  v_sb NUMERIC[]; v_ka NUMERIC[]; v_rhs NUMERIC[];
BEGIN
  IF p_message IS NULL THEN RETURN FALSE; END IF;
  v_pk := public.fn_ed25519_decode_spki_pem(p_public_key_pem);
  IF v_pk IS NULL THEN RETURN FALSE; END IF;
  v_sig := public.fn_ed25519_decode_signature(p_signature_text);
  IF v_sig IS NULL THEN RETURN FALSE; END IF;
  v_r_bytes := substring(v_sig FROM 1 FOR 32);
  v_s_bytes := substring(v_sig FROM 33 FOR 32);
  v_s := public.fn_ed25519_le_bytes_to_num(v_s_bytes);
  IF v_s >= c_l THEN RETURN FALSE; END IF;
  v_a_pt := public.fn_ed25519_point_decompress(v_pk);
  IF NOT public.fn_ed25519_is_prime_subgroup_point(v_a_pt) THEN RETURN FALSE; END IF;
  v_r_pt := public.fn_ed25519_point_decompress(v_r_bytes);
  IF NOT public.fn_ed25519_is_prime_subgroup_point(v_r_pt) THEN RETURN FALSE; END IF;
  v_h := digest(v_r_bytes || v_pk || p_message, 'sha512');
  v_k := public.fn_ed25519_le_bytes_to_num(v_h) % c_l;
  v_sb := public.fn_ed25519_scalar_mul(v_s, ARRAY[c_bx, c_by, 1::NUMERIC, c_bt]);
  v_ka := public.fn_ed25519_scalar_mul(v_k, v_a_pt);
  v_rhs := public.fn_ed25519_point_add(v_r_pt, v_ka);
  RETURN (((v_sb[1] * v_rhs[3] - v_rhs[1] * v_sb[3]) % c_p + c_p) % c_p) = 0
     AND (((v_sb[2] * v_rhs[3] - v_rhs[2] * v_sb[3]) % c_p + c_p) % c_p) = 0;
END;
$function$;

ALTER FUNCTION public.fn_ed25519_decode_signature(text) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_decode_spki_pem(text) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_le_bytes_to_num(bytea) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_mod_pow(numeric, numeric, numeric) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_point_add(numeric[], numeric[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_scalar_mul(numeric, numeric[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_point_decompress(bytea) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_ed25519_is_prime_subgroup_point(numeric[]) OWNER TO publication_security_owner;
ALTER FUNCTION public.fn_verify_ed25519(bytea, text, text) OWNER TO publication_security_owner;

-- Canonical Ed25519 SPKI key-material fingerprint: decodes PEM SPKI, validates
-- exact 44-byte Ed25519 OID header + 32-byte curve point, and returns SHA-256
-- hex of the canonical 32-byte raw public key.
CREATE OR REPLACE FUNCTION public.fn_ed25519_canonical_fingerprint(p_pem text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_raw_pub BYTEA;
  v_pt      NUMERIC[];
BEGIN
  v_raw_pub := public.fn_ed25519_decode_spki_pem(p_pem);
  IF v_raw_pub IS NULL OR octet_length(v_raw_pub) <> 32 THEN
    RETURN NULL;
  END IF;
  v_pt := public.fn_ed25519_point_decompress(v_raw_pub);
  IF v_pt IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN encode(pg_catalog.sha256(v_raw_pub), 'hex');
END;
$function$;

ALTER FUNCTION public.fn_ed25519_canonical_fingerprint(text) OWNER TO publication_security_owner;
REVOKE ALL ON FUNCTION public.fn_ed25519_canonical_fingerprint(text) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_canonical_fingerprint(text) FROM authenticator';
  END IF;
END $$;

-- Idempotent forward-compatible canonical_key_fingerprint columns & guard triggers
ALTER TABLE public.eic_signing_keys
  ADD COLUMN IF NOT EXISTS canonical_key_fingerprint TEXT;
UPDATE public.eic_signing_keys
   SET canonical_key_fingerprint = public.fn_ed25519_canonical_fingerprint(public_key_pem)
 WHERE canonical_key_fingerprint IS NULL
   AND public.fn_ed25519_canonical_fingerprint(public_key_pem) IS NOT NULL;

DO $$
BEGIN
  IF to_regclass('newsroom.gsr_phase6_signing_keys') IS NOT NULL THEN
    ALTER TABLE newsroom.gsr_phase6_signing_keys
      ADD COLUMN IF NOT EXISTS canonical_key_fingerprint TEXT;
    UPDATE newsroom.gsr_phase6_signing_keys
       SET canonical_key_fingerprint = public.fn_ed25519_canonical_fingerprint(public_key_pem)
     WHERE canonical_key_fingerprint IS NULL
       AND public.fn_ed25519_canonical_fingerprint(public_key_pem) IS NOT NULL;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_signing_key_canonical_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
DECLARE
  v_canon_fp   TEXT;
  v_pem_sha    TEXT;
  v_stored_fp  TEXT;
BEGIN
  IF NEW.algorithm IS DISTINCT FROM 'ed25519' THEN
    RAISE EXCEPTION 'Signing key % must use ed25519 algorithm (got %).', COALESCE(NEW.key_id, '(null)'), COALESCE(NEW.algorithm, '(null)')
      USING ERRCODE = '23514';
  END IF;
  v_canon_fp := public.fn_ed25519_canonical_fingerprint(NEW.public_key_pem);
  IF v_canon_fp IS NULL THEN
    RAISE EXCEPTION 'Signing key % has malformed or non-Ed25519 SPKI public_key_pem.', COALESCE(NEW.key_id, '(null)')
      USING ERRCODE = '23514';
  END IF;
  v_pem_sha := encode(pg_catalog.sha256(convert_to(NEW.public_key_pem, 'UTF8')), 'hex');
  v_stored_fp := lower(regexp_replace(COALESCE(NEW.public_key_fingerprint, ''), '^sha256:', '', 'i'));
  IF v_stored_fp <> v_canon_fp AND v_stored_fp <> v_pem_sha THEN
    RAISE EXCEPTION 'Signing key % stored public_key_fingerprint (%) does not match decoded Ed25519 key.', COALESCE(NEW.key_id, '(null)'), COALESCE(NEW.public_key_fingerprint, '(null)')
      USING ERRCODE = '23514';
  END IF;
  IF NEW.canonical_key_fingerprint IS NOT NULL
     AND lower(regexp_replace(NEW.canonical_key_fingerprint, '^sha256:', '', 'i')) <> v_canon_fp THEN
    RAISE EXCEPTION 'Signing key % canonical_key_fingerprint (%) does not match decoded 32-byte Ed25519 public key (%).', COALESCE(NEW.key_id, '(null)'), NEW.canonical_key_fingerprint, v_canon_fp
      USING ERRCODE = '23514';
  END IF;
  NEW.canonical_key_fingerprint := v_canon_fp;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.fn_signing_key_canonical_guard() OWNER TO publication_security_owner;
REVOKE ALL ON FUNCTION public.fn_signing_key_canonical_guard() FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;

DROP TRIGGER IF EXISTS trg_eic_signing_keys_canonical_guard ON public.eic_signing_keys;
CREATE TRIGGER trg_eic_signing_keys_canonical_guard
  BEFORE INSERT OR UPDATE ON public.eic_signing_keys
  FOR EACH ROW EXECUTE FUNCTION public.fn_signing_key_canonical_guard();

DO $$
BEGIN
  IF to_regclass('newsroom.gsr_phase6_signing_keys') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_p6_signing_keys_canonical_guard ON newsroom.gsr_phase6_signing_keys;
    CREATE TRIGGER trg_p6_signing_keys_canonical_guard
      BEFORE INSERT OR UPDATE ON newsroom.gsr_phase6_signing_keys
      FOR EACH ROW EXECUTE FUNCTION public.fn_signing_key_canonical_guard();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.fn_verify_release_authorization_crypto(
  p_auth public.verified_release_authorizations,
  p_key public.eic_signing_keys,
  p_cand public.publication_candidates
)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'extensions', 'public', 'pg_temp'
AS $function$
DECLARE
  v_now         TIMESTAMPTZ := clock_timestamp();
  v_lines       TEXT[];
  v_payload_exp TIMESTAMPTZ;
  v_cand_digest TEXT;
BEGIN
  IF p_key.key_id IS NULL OR p_key.algorithm IS DISTINCT FROM 'ed25519' THEN
    RAISE EXCEPTION 'Gate Violation: registered key % is missing or does not use ed25519.', COALESCE(p_auth.key_id, '(null)')
      USING ERRCODE = '23514';
  END IF;
  IF p_key.status <> 'active' OR p_key.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is not active.', p_key.key_id USING ERRCODE = '23514';
  END IF;
  IF v_now < p_key.valid_from OR v_now >= p_key.expires_at THEN
    RAISE EXCEPTION 'Gate Violation: signing key % is outside its validity window.', p_key.key_id USING ERRCODE = '23514';
  END IF;
  IF p_key.signer_role IS NULL OR p_key.signer_role !~* 'editor[- ]in[- ]chief|^eic$' THEN
    RAISE EXCEPTION 'Gate Violation: signing key % does not hold Editor-in-Chief role.', p_key.key_id USING ERRCODE = '23514';
  END IF;
  IF lower(btrim(COALESCE(p_key.owner_identity, ''))) <> lower(btrim(COALESCE(p_auth.signer_identity, ''))) THEN
    RAISE EXCEPTION 'Gate Violation: signer_identity % does not match registered key % owner %.',
      COALESCE(p_auth.signer_identity, '(null)'), p_key.key_id, COALESCE(p_key.owner_identity, '(null)')
      USING ERRCODE = '23514';
  END IF;
  IF p_auth.authorization_payload IS NULL OR length(p_auth.authorization_payload) = 0 THEN
    RAISE EXCEPTION 'Gate Violation: authorization % has no stored canonical signed payload.', p_auth.authorization_id USING ERRCODE = '23514';
  END IF;
  IF p_auth.signature IS NULL OR length(btrim(p_auth.signature)) = 0 THEN
    RAISE EXCEPTION 'Gate Violation: authorization % has no cryptographic signature.', p_auth.authorization_id USING ERRCODE = '23514';
  END IF;

  v_lines := string_to_array(p_auth.authorization_payload, E'\n');
  IF v_lines[1] NOT IN ('TB_AUTH_ED25519_V2', 'TB_AUTH_ED25519_V3') THEN
    RAISE EXCEPTION 'Gate Violation: authorization % payload protocol header % is unsupported.',
      p_auth.authorization_id, COALESCE(v_lines[1], '(null)') USING ERRCODE = '23514';
  END IF;
  IF (v_lines[1] = 'TB_AUTH_ED25519_V2' AND COALESCE(array_length(v_lines, 1), 0) < 18)
     OR (v_lines[1] = 'TB_AUTH_ED25519_V3' AND COALESCE(array_length(v_lines, 1), 0) < 21) THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload for authorization % is truncated.', p_auth.authorization_id USING ERRCODE = '23514';
  END IF;

  v_cand_digest := lower(p_cand.candidate_sha256);
  BEGIN
    v_payload_exp := (v_lines[9])::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload for authorization % has invalid expiresAt timestamp.', p_auth.authorization_id USING ERRCODE = '23514';
  END;

  IF v_lines[2] IS DISTINCT FROM p_auth.authorization_id
     OR v_lines[3] IS DISTINCT FROM p_auth.story_id::text
     OR v_lines[4] IS DISTINCT FROM 'authorize_release'
     OR btrim(v_lines[5]) IS DISTINCT FROM btrim(p_auth.signer_identity)
     OR btrim(v_lines[7]) IS DISTINCT FROM btrim(p_auth.signer_role)
     OR v_payload_exp IS DISTINCT FROM p_auth.expires_at
     OR v_lines[10] IS DISTINCT FROM p_auth.nonce
     OR v_lines[14] IS DISTINCT FROM p_auth.package_sha256
     OR lower(regexp_replace(COALESCE(v_lines[15], ''), '^sha256:', '', 'i')) <> v_cand_digest
     OR v_lines[16] IS DISTINCT FROM p_key.registry_version
     OR v_lines[18] IS DISTINCT FROM p_key.key_id THEN
    RAISE EXCEPTION 'Gate Violation: canonical signed payload does not match authorization/candidate/key bindings for %.',
      p_auth.authorization_id USING ERRCODE = '23514';
  END IF;

  IF v_lines[1] = 'TB_AUTH_ED25519_V3' THEN
    BEGIN
      IF NULLIF(v_lines[19], '')::timestamptz IS DISTINCT FROM p_auth.release_after
         OR NULLIF(v_lines[20], '')::uuid IS DISTINCT FROM p_auth.schedule_id THEN
        RAISE EXCEPTION 'Gate Violation: canonical signed V3 payload release_after/schedule_id mismatch for %.',
          p_auth.authorization_id USING ERRCODE = '23514';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Gate Violation: canonical signed V3 payload embargo/schedule binding invalid for % (%).',
        p_auth.authorization_id, SQLERRM USING ERRCODE = '23514';
    END;
  END IF;

  IF NOT public.fn_verify_ed25519(
    convert_to(p_auth.authorization_payload, 'UTF8'),
    p_auth.signature,
    p_key.public_key_pem
  ) THEN
    RAISE EXCEPTION 'Gate Violation: Ed25519 cryptographic signature verification failed for authorization %.',
      p_auth.authorization_id USING ERRCODE = '23514';
  END IF;

  RETURN TRUE;
END;
$function$;

ALTER FUNCTION public.fn_verify_release_authorization_crypto(
  public.verified_release_authorizations,
  public.eic_signing_keys,
  public.publication_candidates
) OWNER TO publication_security_owner;

REVOKE ALL ON FUNCTION public.fn_ed25519_decode_signature(text) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_decode_spki_pem(text) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_le_bytes_to_num(bytea) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_mod_pow(numeric, numeric, numeric) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_point_add(numeric[], numeric[]) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_scalar_mul(numeric, numeric[]) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_point_decompress(bytea) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_ed25519_is_prime_subgroup_point(numeric[]) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
REVOKE ALL ON FUNCTION public.fn_verify_ed25519(bytea, text, text) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_decode_signature(text) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_decode_spki_pem(text) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_le_bytes_to_num(bytea) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_mod_pow(numeric, numeric, numeric) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_point_add(numeric[], numeric[]) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_scalar_mul(numeric, numeric[]) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_point_decompress(bytea) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_ed25519_is_prime_subgroup_point(numeric[]) FROM authenticator';
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_verify_ed25519(bytea, text, text) FROM authenticator';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.fn_verify_release_authorization_crypto(
  public.verified_release_authorizations,
  public.eic_signing_keys,
  public.publication_candidates
) FROM PUBLIC, anon, authenticated, service_role, publication_broker, publisher_worker;

-- ── 5. Canonical Sole Publication Executor: public.fn_execute_publication ───
CREATE OR REPLACE FUNCTION public.fn_execute_publication(p_operation_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_now          TIMESTAMPTZ := now();
  v_op           public.publication_operations%ROWTYPE;
  v_story        public.stories%ROWTYPE;
  v_sched        public.editorial_schedule%ROWTYPE;
  v_auth         public.verified_release_authorizations%ROWTYPE;
  v_cand         public.publication_candidates%ROWTYPE;
  v_key          public.eic_signing_keys%ROWTYPE;
  v_payload      JSONB;
  v_digest       TEXT;
  v_computed_sha TEXT;
  v_audit        JSONB;
  v_claim        JSONB;
  v_archive      TEXT;
  v_is_legacy    BOOLEAN;
  v_phase_key    TEXT;
  v_gate_checks  JSONB;
  v_triggered_by TEXT;
  v_coi_count    INT := 0;
  v_fail_count   INT := 0;
  v_passed_phases INT := 0;
  v_p1_experts   INT := 0;
  v_p6_ev_count  INT := 0;
  v_norm_fp      TEXT;
  v_gsr_ev       RECORD;
  v_valid_phases SMALLINT[] := ARRAY[]::smallint[];
  v_req_key      TEXT;
  v_extra_keys   TEXT[];
  v_p6_ev        RECORD;
  v_p6_key       RECORD;
  v_p6_lines     TEXT[];
  v_p6_exec_at   TIMESTAMPTZ;
  v_p6_exp_at    TIMESTAMPTZ;
  v_p6_metrics   JSONB;
  v_p6_thresh    JSONB;
  v_p6_passed    BOOLEAN;
  v_eic_canon_fp TEXT;
  v_p6_canon_fp  TEXT;
  v_pem_sha      TEXT;
  v_result       JSONB;
BEGIN
  -- Structural invocation guard: PostgREST terminates as `authenticator` and
  -- switches to `anon`/`authenticated`/`service_role`. None of those roles
  -- (nor postgres/supabase_admin) may execute publication directly.
  IF session_user IN ('anon', 'authenticated', 'authenticator', 'service_role',
                      'supabase_admin', 'postgres', 'supabase_auth_admin') THEN
    RAISE EXCEPTION 'Publication Authorization Violation: session role % may not execute publication.', session_user
      USING ERRCODE = '28000';
  END IF;

  IF session_user <> 'publisher_worker' AND (
    (current_setting('server_version_num')::integer >= 160000
      AND NOT pg_has_role(session_user, 'publisher_worker', 'SET')
      AND NOT pg_has_role(session_user, 'publisher_worker', 'USAGE'))
    OR (current_setting('server_version_num')::integer < 160000
      AND NOT pg_has_role(session_user, 'publisher_worker', 'member'))
  ) THEN
    RAISE EXCEPTION 'Publication Authorization Violation: session role % lacks active publisher_worker privilege.', session_user
      USING ERRCODE = '28000';
  END IF;

  SELECT * INTO v_op
    FROM public.publication_operations
   WHERE operation_id = p_operation_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Publication Operation Error: operation % does not exist.', p_operation_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_op.status = 'published' THEN RETURN v_op.result; END IF;
  IF v_op.status = 'rejected' THEN RETURN v_op.result; END IF;
  IF v_op.status <> 'pending' THEN
    RAISE EXCEPTION 'Publication Operation Error: operation % is in unsupported state %.', p_operation_id, v_op.status
      USING ERRCODE = '28000';
  END IF;

  UPDATE public.publication_operations
     SET attempt_count = attempt_count + 1
   WHERE operation_id = p_operation_id;

  BEGIN
    SELECT * INTO v_auth
      FROM public.verified_release_authorizations
     WHERE authorization_id = v_op.authorization_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: release authorization % does not exist.', v_op.authorization_id USING ERRCODE = '23514';
    END IF;
    IF v_auth.story_id <> v_op.story_id THEN
      RAISE EXCEPTION 'Gate Violation: authorization % is bound to story %, not %.', v_auth.authorization_id, v_auth.story_id, v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF v_auth.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Gate Violation: authorization % was already consumed at %.', v_auth.authorization_id, v_auth.consumed_at USING ERRCODE = '23505';
    END IF;
    IF v_auth.is_revoked IS TRUE THEN
      RAISE EXCEPTION 'Gate Violation: authorization % is revoked (%).', v_auth.authorization_id, COALESCE(v_auth.revoked_reason, 'no reason recorded') USING ERRCODE = '23514';
    END IF;
    IF v_auth.expires_at <= v_now THEN
      RAISE EXCEPTION 'Gate Violation: authorization % expired at %.', v_auth.authorization_id, v_auth.expires_at USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM public.consumed_release_authorizations
                WHERE authorization_id = v_auth.authorization_id OR nonce = v_auth.nonce) THEN
      RAISE EXCEPTION 'Gate Violation: authorization % or nonce % has already been consumed.', v_auth.authorization_id, v_auth.nonce USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_cand
      FROM public.publication_candidates
     WHERE candidate_id = v_op.candidate_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: candidate snapshot % does not exist.', v_op.candidate_id USING ERRCODE = '23514';
    END IF;
    IF v_cand.story_id <> v_op.story_id OR v_auth.candidate_id IS DISTINCT FROM v_cand.candidate_id THEN
      RAISE EXCEPTION 'Gate Violation: operation binds mismatched candidate/authorization/story.' USING ERRCODE = '23514';
    END IF;

    v_digest := lower(v_cand.candidate_sha256);
    -- Independently recompute SHA-256 over the stored canonical candidate payload
    -- bytes (never trust a caller-supplied digest column alone).
    v_computed_sha := encode(pg_catalog.sha256(convert_to(v_cand.canonical_payload, 'UTF8')), 'hex');
    IF v_computed_sha IS DISTINCT FROM v_digest THEN
      RAISE EXCEPTION 'Gate Violation: candidate_sha256 (%) does not match SHA-256 of canonical_payload (%).',
        v_digest, v_computed_sha USING ERRCODE = '23514';
    END IF;
    IF lower(regexp_replace(v_auth.candidate_sha256, '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: authorization digest does not match the immutable candidate snapshot.' USING ERRCODE = '23514';
    END IF;

    SELECT * INTO v_key
      FROM public.eic_signing_keys
     WHERE key_id = v_auth.key_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is not registered.', v_auth.key_id USING ERRCODE = '23514';
    END IF;
    IF v_key.status <> 'active' OR v_key.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is not active.', v_auth.key_id USING ERRCODE = '23514';
    END IF;
    IF v_now < v_key.valid_from OR v_now >= v_key.expires_at THEN
      RAISE EXCEPTION 'Gate Violation: signing key % is outside its validity window.', v_auth.key_id USING ERRCODE = '23514';
    END IF;
    IF v_key.registry_version <> v_auth.registry_version OR v_cand.registry_version <> v_auth.registry_version THEN
      RAISE EXCEPTION 'Gate Violation: registry version mismatch between key, authorization and candidate.' USING ERRCODE = '23514';
    END IF;

    -- Independently validate EIC canonical 32-byte Ed25519 key & stored fingerprint
    v_eic_canon_fp := public.fn_ed25519_canonical_fingerprint(v_key.public_key_pem);
    v_pem_sha := encode(pg_catalog.sha256(convert_to(v_key.public_key_pem, 'UTF8')), 'hex');
    IF v_eic_canon_fp IS NULL
       OR (lower(regexp_replace(COALESCE(v_key.public_key_fingerprint, ''), '^sha256:', '', 'i')) <> v_eic_canon_fp
           AND lower(regexp_replace(COALESCE(v_key.public_key_fingerprint, ''), '^sha256:', '', 'i')) <> v_pem_sha)
       OR (v_key.canonical_key_fingerprint IS NOT NULL
           AND lower(regexp_replace(v_key.canonical_key_fingerprint, '^sha256:', '', 'i')) <> v_eic_canon_fp) THEN
      RAISE EXCEPTION 'Gate Violation: EIC signing key % failed canonical Ed25519 SPKI/fingerprint validation.', v_key.key_id
        USING ERRCODE = '23514';
    END IF;

    PERFORM public.fn_verify_release_authorization_crypto(v_auth, v_key, v_cand);

    SELECT * INTO v_story
      FROM public.stories
     WHERE id = v_op.story_id
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: story % does not exist.', v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.is_test_artifact, false) OR v_story.slug LIKE 'test-%' THEN
      RAISE EXCEPTION 'Gate Violation: story % is a quarantined test artifact.', v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF v_story.status <> 'scheduled'::public.story_status THEN
      RAISE EXCEPTION 'Gate Violation: story % is in status %; only scheduled stories are publication-eligible.', v_op.story_id, v_story.status USING ERRCODE = '23514';
    END IF;
    IF v_story.content_fingerprint IS NULL THEN
      RAISE EXCEPTION 'Gate Violation: story % has no live candidate binding (fingerprint cleared or never registered).', v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF lower(regexp_replace(v_story.content_fingerprint, '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: story % no longer matches the authorized candidate digest.', v_op.story_id USING ERRCODE = '23514';
    END IF;

    -- Strict complete canonical payload schema validation (NO optional omissions,
    -- NO unknown keys, explicit story identity binding).
    v_payload := v_cand.canonical_payload::jsonb;
    IF jsonb_typeof(v_payload) <> 'object' THEN
      RAISE EXCEPTION 'Gate Violation: canonical_payload must be a JSON object.' USING ERRCODE = '23514';
    END IF;

    FOREACH v_req_key IN ARRAY ARRAY[
      'id', 'slug', 'title', 'headline', 'summary',
      'heroImage', 'heroImageAlt', 'heroImageIsDecorative',
      'author', 'category', 'tags',
      'blocks', 'sources', 'claims', 'timeline', 'faq', 'charts'
    ]
    LOOP
      IF NOT (v_payload ? v_req_key) THEN
        RAISE EXCEPTION 'Gate Violation: canonical_payload is missing required field "%".', v_req_key
          USING ERRCODE = '23514';
      END IF;
    END LOOP;

    SELECT array_agg(k) INTO v_extra_keys
      FROM jsonb_object_keys(v_payload) AS k
     WHERE k <> ALL(ARRAY[
       'id', 'slug', 'title', 'headline', 'summary',
       'heroImage', 'heroImageAlt', 'heroImageIsDecorative',
       'author', 'category', 'tags',
       'blocks', 'sources', 'claims', 'timeline', 'faq', 'charts'
     ]);
    IF v_extra_keys IS NOT NULL AND array_length(v_extra_keys, 1) > 0 THEN
      RAISE EXCEPTION 'Gate Violation: canonical_payload contains unsupported field(s): %.',
        array_to_string(v_extra_keys, ', ') USING ERRCODE = '23514';
    END IF;

    IF (v_payload->>'id') IS DISTINCT FROM v_op.story_id::text THEN
      RAISE EXCEPTION 'Gate Violation: canonical_payload.id does not match story_id.' USING ERRCODE = '23514';
    END IF;
    IF v_story.slug IS DISTINCT FROM (v_payload->>'slug') THEN
      RAISE EXCEPTION 'Gate Violation: story slug does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF v_story.title IS DISTINCT FROM (v_payload->>'title') THEN
      RAISE EXCEPTION 'Gate Violation: story title does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.headline, '') IS DISTINCT FROM COALESCE(v_payload->>'headline', '') THEN
      RAISE EXCEPTION 'Gate Violation: story headline does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.summary, '') IS DISTINCT FROM COALESCE(v_payload->>'summary', '') THEN
      RAISE EXCEPTION 'Gate Violation: story summary does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.hero_image, '') IS DISTINCT FROM COALESCE(v_payload->>'heroImage', '') THEN
      RAISE EXCEPTION 'Gate Violation: story hero_image does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.hero_image_alt, '') IS DISTINCT FROM COALESCE(v_payload->>'heroImageAlt', '') THEN
      RAISE EXCEPTION 'Gate Violation: story hero_image_alt does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.hero_image_is_decorative, false) IS DISTINCT FROM COALESCE((v_payload->>'heroImageIsDecorative')::boolean, false) THEN
      RAISE EXCEPTION 'Gate Violation: story hero_image_is_decorative does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.author, '') IS DISTINCT FROM COALESCE(v_payload->>'author', '') THEN
      RAISE EXCEPTION 'Gate Violation: story author does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.category, '') IS DISTINCT FROM COALESCE(v_payload->>'category', '') THEN
      RAISE EXCEPTION 'Gate Violation: story category does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(to_jsonb(v_story.tags), '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'tags', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story tags do not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.blocks, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'blocks', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story blocks do not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.sources, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'sources', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story sources do not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.claims, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'claims', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story claims do not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.timeline, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'timeline', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story timeline does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.faq, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'faq', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story faq does not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE(v_story.charts, '[]'::jsonb) IS DISTINCT FROM COALESCE(v_payload->'charts', '[]'::jsonb) THEN
      RAISE EXCEPTION 'Gate Violation: story charts do not match immutable candidate payload.' USING ERRCODE = '23514';
    END IF;

    -- 7-Phase Gold Standard Review validation (JSON structure)
    v_audit := v_story.gold_standard_audit;
    IF v_audit IS NULL THEN
      RAISE EXCEPTION 'Gate Violation: story % has no Gold Standard Review audit.', v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF COALESCE((v_audit->>'overallPassed')::boolean, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'Gate Violation: story % has not passed the 7-Phase Gold Standard Review.', v_op.story_id USING ERRCODE = '23514';
    END IF;
    IF (v_audit->>'storyId') IS DISTINCT FROM v_op.story_id::text THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit is bound to a different story.' USING ERRCODE = '23514';
    END IF;
    IF lower(regexp_replace(COALESCE(v_audit->>'contentFingerprint', ''), '^sha256:', '', 'i')) <> v_digest THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit fingerprint does not match the authorized candidate.' USING ERRCODE = '23514';
    END IF;
    IF (v_audit ? 'contentRevision')
       AND (v_audit->>'contentRevision')::int IS DISTINCT FROM COALESCE(v_story.content_revision, 1) THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit contentRevision does not match current story content_revision.' USING ERRCODE = '23514';
    END IF;
    IF COALESCE((v_audit->>'completedPhasesCount')::int, -1) <> 7 THEN
      RAISE EXCEPTION 'Gate Violation: Gold Standard audit does not record all 7 completed phases.' USING ERRCODE = '23514';
    END IF;

    FOREACH v_phase_key IN ARRAY ARRAY[
      'phase1ExpertReview', 'phase2ReaderReview', 'phase3EvidenceAudit',
      'phase4BiasAudit', 'phase5VisualAudit', 'phase6KnowledgeDensityAudit',
      'phase7DefensibilityAudit'
    ]
    LOOP
      IF COALESCE((v_audit->'phases'->v_phase_key->>'passed')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'Gate Violation: Gold Standard phase % has not passed.', v_phase_key USING ERRCODE = '23514';
      END IF;
      IF COALESCE((v_audit->'phases'->v_phase_key->>'blockingIssuesCount')::int, -1) <> 0 THEN
        RAISE EXCEPTION 'Gate Violation: Gold Standard phase % has blocking issues.', v_phase_key USING ERRCODE = '23514';
      END IF;
    END LOOP;

    -- FAIL-CLOSED: Required GSR ledger infrastructure must exist; never silently bypass.
    IF to_regclass('newsroom.gsr_review_events') IS NULL
       OR to_regclass('newsroom.gsr_review_assignments') IS NULL
       OR to_regclass('newsroom.gsr_reviewer_profiles') IS NULL
       OR to_regclass('newsroom.gsr_phase6_machine_evidence') IS NULL
       OR to_regclass('newsroom.gsr_phase6_signing_keys') IS NULL
       OR to_regclass('newsroom.gsr_phase6_consumed_attestations') IS NULL
       OR to_regprocedure('newsroom.fn_gsr_validate_criteria_responses(smallint,text,jsonb)') IS NULL THEN
      RAISE EXCEPTION 'Gate Violation: required authenticated GSR ledger infrastructure is missing.'
        USING ERRCODE = '23514';
    END IF;

    v_norm_fp := v_digest;

    -- 1) Reject unresolved COI declarations
    SELECT count(*) INTO v_coi_count
      FROM newsroom.gsr_review_events e
     WHERE e.story_id = v_op.story_id
       AND e.conflict_of_interest_declared = true
       AND e.event_kind = 'submitted'
       AND NOT EXISTS (
         SELECT 1
           FROM newsroom.gsr_review_events s
          WHERE s.superseded_event_id = e.id
            AND s.event_kind IN ('superseded', 'revoked')
       );
    IF v_coi_count > 0 THEN
      RAISE EXCEPTION 'Gate Violation: story % has % unresolved conflict-of-interest review event(s).', v_op.story_id, v_coi_count
        USING ERRCODE = '23514';
    END IF;

    -- 2) Reject any active non-passing review event for the bound digest
    SELECT count(*) INTO v_fail_count
      FROM newsroom.gsr_review_events e
     WHERE e.story_id = v_op.story_id
       AND lower(regexp_replace(e.content_fingerprint, '^sha256:', '', 'i')) = v_norm_fp
       AND e.event_kind = 'submitted'
       AND e.decision IN ('fail', 'revision_required')
       AND NOT EXISTS (
         SELECT 1
           FROM newsroom.gsr_review_events s
          WHERE s.superseded_event_id = e.id
            AND s.event_kind IN ('superseded', 'revoked')
       );
    IF v_fail_count > 0 THEN
      RAISE EXCEPTION 'Gate Violation: story % has % active failing/revision-required GSR event(s).', v_op.story_id, v_fail_count
        USING ERRCODE = '23514';
    END IF;

    -- 3) Re-validate EVERY active passing event against:
    --    - valid non-expired assignment for exact story, phase, fingerprint, and current content_revision
    --    - active verified reviewer profile bound to reviewer_user_id & profile_type
    --    - complete canonical phase checklist criteria (empty/missing/duplicate/failed criteria rejected)
    v_valid_phases := ARRAY[]::smallint[];
    FOR v_gsr_ev IN
      SELECT e.id, e.phase_id, e.decision, e.criteria_responses, e.reviewer_user_id, p.profile_type
        FROM newsroom.gsr_review_events e
        JOIN newsroom.gsr_review_assignments a
          ON a.id = e.assignment_id
         AND a.story_id = v_op.story_id
         AND a.phase_id = e.phase_id
         AND a.reviewer_user_id = e.reviewer_user_id
         AND a.reviewer_profile_id = e.reviewer_profile_id
         AND lower(regexp_replace(a.content_fingerprint, '^sha256:', '', 'i')) = v_norm_fp
         AND a.reviewed_version = COALESCE(v_story.content_revision, 1)
         AND a.status IN ('assigned', 'completed')
         AND (a.expires_at IS NULL OR a.expires_at >= v_now)
        JOIN newsroom.gsr_reviewer_profiles p
          ON p.id = e.reviewer_profile_id
         AND p.user_id = e.reviewer_user_id
         AND p.profile_type = e.profile_type
         AND p.verification_state = 'active'
       WHERE e.story_id = v_op.story_id
         AND lower(regexp_replace(e.content_fingerprint, '^sha256:', '', 'i')) = v_norm_fp
         AND e.reviewed_version = COALESCE(v_story.content_revision, 1)
         AND e.event_kind = 'submitted'
         AND e.decision = 'pass'
         AND NOT EXISTS (
           SELECT 1
             FROM newsroom.gsr_review_events s
            WHERE s.superseded_event_id = e.id
              AND s.event_kind IN ('superseded', 'revoked')
         )
    LOOP
      -- Independently enforce full canonical checklist rubric for this phase
      PERFORM newsroom.fn_gsr_validate_criteria_responses(
        v_gsr_ev.phase_id,
        v_gsr_ev.decision,
        v_gsr_ev.criteria_responses
      );
      IF NOT (v_gsr_ev.phase_id = ANY(v_valid_phases)) THEN
        v_valid_phases := array_append(v_valid_phases, v_gsr_ev.phase_id);
      END IF;
    END LOOP;

    v_passed_phases := COALESCE(array_length(v_valid_phases, 1), 0);
    IF v_passed_phases < 7 THEN
      RAISE EXCEPTION 'Gate Violation: authenticated GSR ledger has only %/7 valid fresh passing phase(s) for content_revision % and digest %.',
        v_passed_phases, COALESCE(v_story.content_revision, 1), v_norm_fp USING ERRCODE = '23514';
    END IF;

    -- 4) Phase 1 independent quorum: >= 2 distinct active external experts on current content_revision
    SELECT count(DISTINCT e.reviewer_user_id) INTO v_p1_experts
      FROM newsroom.gsr_review_events e
      JOIN newsroom.gsr_review_assignments a
        ON a.id = e.assignment_id
       AND a.story_id = v_op.story_id
       AND a.phase_id = 1
       AND a.reviewed_version = COALESCE(v_story.content_revision, 1)
       AND a.status IN ('assigned', 'completed')
       AND (a.expires_at IS NULL OR a.expires_at >= v_now)
      JOIN newsroom.gsr_reviewer_profiles p
        ON p.id = e.reviewer_profile_id
       AND p.user_id = e.reviewer_user_id
       AND p.profile_type = 'external_expert'
       AND p.verification_state = 'active'
     WHERE e.story_id = v_op.story_id
       AND e.phase_id = 1
       AND lower(regexp_replace(e.content_fingerprint, '^sha256:', '', 'i')) = v_norm_fp
       AND e.reviewed_version = COALESCE(v_story.content_revision, 1)
       AND e.event_kind = 'submitted'
       AND e.decision = 'pass'
       AND NOT EXISTS (
         SELECT 1
           FROM newsroom.gsr_review_events s
          WHERE s.superseded_event_id = e.id
            AND s.event_kind IN ('superseded', 'revoked')
       );
    IF v_p1_experts < 2 THEN
      RAISE EXCEPTION 'Gate Violation: Phase 1 requires >= 2 distinct active external_expert approvals for content_revision % (found %).',
        COALESCE(v_story.content_revision, 1), v_p1_experts USING ERRCODE = '23514';
    END IF;

    -- 5) Phase 6 signed machine-execution attestation bound to story, run, revision,
    --    fingerprint, ruleset, timestamp, metrics, thresholds, output_digest, key_id & nonce.
    SELECT ev.* INTO v_p6_ev
      FROM newsroom.gsr_phase6_machine_evidence ev
     WHERE ev.story_id = v_op.story_id
       AND lower(regexp_replace(ev.content_fingerprint, '^sha256:', '', 'i')) = v_norm_fp
       AND ev.execution_source = 'server_machine_execution'
       AND ev.run_stage_at_execution = 'awaiting_human_approval'
       AND ev.story_content_revision = COALESCE(v_story.content_revision, 1)
       AND ev.passed = true
     ORDER BY ev.created_at DESC
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: missing current passed Phase 6 server_machine_execution evidence for content_revision % and digest %.',
        COALESCE(v_story.content_revision, 1), v_norm_fp USING ERRCODE = '23514';
    END IF;

    IF v_p6_ev.attestation_key_id IS NULL
       OR v_p6_ev.attestation_nonce IS NULL
       OR length(btrim(v_p6_ev.attestation_nonce)) = 0
       OR v_p6_ev.attestation_expires_at IS NULL
       OR v_p6_ev.attestation_payload IS NULL
       OR v_p6_ev.attestation_signature IS NULL
       OR length(btrim(v_p6_ev.attestation_signature)) = 0 THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 evidence % is missing signed machine attestation metadata.', v_p6_ev.id
        USING ERRCODE = '23514';
    END IF;

    IF v_p6_ev.attestation_expires_at <= v_now THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 machine attestation % expired at %.',
        v_p6_ev.id, v_p6_ev.attestation_expires_at USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
      SELECT 1 FROM newsroom.gsr_phase6_consumed_attestations ca
       WHERE ca.attestation_nonce = v_p6_ev.attestation_nonce
    ) THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 attestation nonce % has already been consumed.',
        v_p6_ev.attestation_nonce USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_p6_key
      FROM newsroom.gsr_phase6_signing_keys k
     WHERE k.key_id = v_p6_ev.attestation_key_id
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 signing key % is not registered.', v_p6_ev.attestation_key_id
        USING ERRCODE = '23514';
    END IF;
    IF v_p6_key.status <> 'active' OR v_p6_key.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 signing key % is revoked or inactive.', v_p6_key.key_id
        USING ERRCODE = '23514';
    END IF;
    IF v_now < v_p6_key.valid_from OR v_now >= v_p6_key.expires_at THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 signing key % is outside its validity window.', v_p6_key.key_id
        USING ERRCODE = '23514';
    END IF;

    -- Independently decode & validate Phase 6 canonical 32-byte Ed25519 key & stored fingerprint
    v_p6_canon_fp := public.fn_ed25519_canonical_fingerprint(v_p6_key.public_key_pem);
    v_pem_sha := encode(pg_catalog.sha256(convert_to(v_p6_key.public_key_pem, 'UTF8')), 'hex');
    IF v_p6_canon_fp IS NULL
       OR (lower(regexp_replace(COALESCE(v_p6_key.public_key_fingerprint, ''), '^sha256:', '', 'i')) <> v_p6_canon_fp
           AND lower(regexp_replace(COALESCE(v_p6_key.public_key_fingerprint, ''), '^sha256:', '', 'i')) <> v_pem_sha)
       OR (v_p6_key.canonical_key_fingerprint IS NOT NULL
           AND lower(regexp_replace(v_p6_key.canonical_key_fingerprint, '^sha256:', '', 'i')) <> v_p6_canon_fp) THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 signing key % failed canonical Ed25519 SPKI/fingerprint validation.', v_p6_key.key_id
        USING ERRCODE = '23514';
    END IF;

    -- Keep Phase 6 machine keys strictly separate from EIC release-signing keys
    -- using canonical 32-byte Ed25519 key material (independent of PEM formatting).
    IF EXISTS (
      SELECT 1 FROM public.eic_signing_keys ek
       WHERE ek.key_id = v_p6_key.key_id
          OR public.fn_ed25519_canonical_fingerprint(ek.public_key_pem) = v_p6_canon_fp
          OR lower(regexp_replace(COALESCE(ek.canonical_key_fingerprint, ''), '^sha256:', '', 'i')) = v_p6_canon_fp
          OR lower(regexp_replace(COALESCE(ek.public_key_fingerprint, ''), '^sha256:', '', 'i')) = v_p6_canon_fp
    ) THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 machine key % must be distinct from EIC release-signing keys.', v_p6_key.key_id
        USING ERRCODE = '23514';
    END IF;

    v_p6_lines := string_to_array(v_p6_ev.attestation_payload, E'\n');
    IF v_p6_lines[1] IS DISTINCT FROM 'TB_P6_ATTEST_ED25519_V1'
       OR COALESCE(array_length(v_p6_lines, 1), 0) < 14 THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 attestation % has unsupported protocol header or truncated payload.', v_p6_ev.id
        USING ERRCODE = '23514';
    END IF;

    BEGIN
      v_p6_exec_at := (v_p6_lines[7])::timestamptz;
      v_p6_metrics := (v_p6_lines[8])::jsonb;
      v_p6_thresh  := (v_p6_lines[9])::jsonb;
      v_p6_passed  := (v_p6_lines[10])::boolean;
      v_p6_exp_at  := (v_p6_lines[14])::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 attestation % contains malformed structured payload fields (%).', v_p6_ev.id, SQLERRM
        USING ERRCODE = '23514';
    END;

    IF v_p6_lines[2] IS DISTINCT FROM v_p6_ev.story_id::text
       OR v_p6_lines[3] IS DISTINCT FROM v_p6_ev.job_run_id::text
       OR v_p6_lines[4] IS DISTINCT FROM v_p6_ev.story_content_revision::text
       OR lower(regexp_replace(COALESCE(v_p6_lines[5], ''), '^sha256:', '', 'i')) <> v_norm_fp
       OR v_p6_lines[6] IS DISTINCT FROM v_p6_ev.ruleset_version
       OR v_p6_exec_at IS DISTINCT FROM v_p6_ev.executed_at
       OR v_p6_metrics IS DISTINCT FROM v_p6_ev.metrics
       OR v_p6_thresh IS DISTINCT FROM v_p6_ev.thresholds
       OR v_p6_passed IS NOT TRUE
       OR lower(COALESCE(v_p6_lines[11], '')) <> lower(v_p6_ev.output_digest)
       OR v_p6_lines[12] IS DISTINCT FROM v_p6_ev.attestation_key_id
       OR v_p6_lines[13] IS DISTINCT FROM v_p6_ev.attestation_nonce
       OR v_p6_exp_at IS DISTINCT FROM v_p6_ev.attestation_expires_at THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 attestation payload does not match persisted evidence row %.', v_p6_ev.id
        USING ERRCODE = '23514';
    END IF;

    IF NOT public.fn_verify_ed25519(
      convert_to(v_p6_ev.attestation_payload, 'UTF8'),
      v_p6_ev.attestation_signature,
      v_p6_key.public_key_pem
    ) THEN
      RAISE EXCEPTION 'Gate Violation: Phase 6 Ed25519 machine attestation signature verification failed for %.', v_p6_ev.id
        USING ERRCODE = '23514';
    END IF;

    IF v_op.schedule_id IS NOT NULL THEN
      SELECT * INTO v_sched
        FROM public.editorial_schedule
       WHERE id = v_op.schedule_id
         FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'Gate Violation: schedule % does not exist.', v_op.schedule_id USING ERRCODE = '23514';
      END IF;
      IF v_sched.story_id <> v_op.story_id THEN
        RAISE EXCEPTION 'Gate Violation: schedule % references story %, not %.', v_sched.id, v_sched.story_id, v_op.story_id USING ERRCODE = '23514';
      END IF;
      IF v_sched.status <> 'validated' THEN
        RAISE EXCEPTION 'Gate Violation: schedule % must be validated before publication (current %).', v_sched.id, v_sched.status USING ERRCODE = '23514';
      END IF;
    END IF;

    v_payload := v_cand.canonical_payload::jsonb;
    IF jsonb_typeof(v_payload->'claims') = 'array' THEN
      FOR v_claim IN SELECT * FROM jsonb_array_elements(v_payload->'claims')
      LOOP
        v_is_legacy := COALESCE((v_claim->>'isLegacy')::boolean, false);
        v_archive := v_claim->>'archiveId';
        IF NOT v_is_legacy AND (v_archive IS NULL OR length(btrim(v_archive)) = 0) THEN
          RAISE EXCEPTION 'Gate Violation: non-legacy claim "%" lacks an Evidence Vault archiveId.',
            COALESCE(v_claim->>'claim', 'Unnamed Claim') USING ERRCODE = '23514';
        END IF;
      END LOOP;
    END IF;

    -- ── Single-transaction atomic commit ─────────────────────────────────────
    INSERT INTO newsroom.gsr_phase6_consumed_attestations (
      attestation_nonce, evidence_id, operation_id, story_id, key_id
    ) VALUES (
      v_p6_ev.attestation_nonce, v_p6_ev.id, v_op.operation_id, v_op.story_id, v_p6_ev.attestation_key_id
    );

    INSERT INTO public.consumed_release_authorizations (
      authorization_id, story_id, nonce, candidate_sha256, package_sha256,
      consumed_at, consumed_by, operation_id, executor_role, key_id
    ) VALUES (
      v_auth.authorization_id, v_auth.story_id, v_auth.nonce, v_auth.candidate_sha256,
      v_auth.package_sha256, v_now,
      v_auth.signer_identity || ' via ' || session_user,
      v_op.operation_id, session_user, v_auth.key_id
    );

    UPDATE public.verified_release_authorizations
       SET consumed_at = v_now,
           consumer_operation_id = v_op.operation_id
     WHERE authorization_id = v_auth.authorization_id;

    UPDATE public.stories
       SET status                       = 'published'::public.story_status,
           published_at                 = v_now,
           updated_at                   = v_now,
           updated_by                   = NULL,
           content_fingerprint          = 'sha256:' || v_digest,
           publication_authorization_id = v_auth.authorization_id,
           authorized_candidate_sha256  = v_auth.candidate_sha256,
           authorized_package_sha256    = v_auth.package_sha256,
           authorization_consumed_at    = v_now
     WHERE id = v_op.story_id;

    IF v_op.schedule_id IS NOT NULL THEN
      UPDATE public.editorial_schedule
         SET status = 'published',
             published_at = v_now,
             updated_at = v_now,
             publication_authorization_id = v_auth.authorization_id,
             published_by = v_auth.signer_identity
       WHERE id = v_op.schedule_id;
    END IF;

    v_triggered_by := CASE WHEN v_op.schedule_id IS NOT NULL THEN 'cron' ELSE 'manual' END;
    v_gate_checks := jsonb_build_array(
      jsonb_build_object('name', 'immutable_candidate_snapshot', 'passed', true, 'candidate_id', v_cand.candidate_id, 'candidate_sha256', v_digest),
      jsonb_build_object('name', 'quarantine_check', 'passed', true),
      jsonb_build_object('name', 'workflow_stage_check', 'passed', true, 'prior_stage', v_story.status),
      jsonb_build_object('name', 'gold_standard_review', 'passed', true, 'completed_phases', 7),
      jsonb_build_object('name', 'candidate_fingerprint_binding', 'passed', true, 'fingerprint', v_story.content_fingerprint),
      jsonb_build_object('name', 'evidence_vault_archive_ids', 'passed', true),
      jsonb_build_object('name', 'human_eic_authorization', 'passed', true, 'authorization_id', v_auth.authorization_id, 'key_id', v_auth.key_id, 'signer', v_auth.signer_identity),
      jsonb_build_object('name', 'key_revocation_window', 'passed', true, 'registry_version', v_key.registry_version),
      jsonb_build_object('name', 'schedule_consistency', 'passed', true, 'schedule_id', v_op.schedule_id),
      jsonb_build_object('name', 'executor_attribution', 'passed', true, 'executor_role', session_user)
    );

    IF to_regclass('public.publication_gate_log') IS NOT NULL THEN
      INSERT INTO public.publication_gate_log (
        story_id, schedule_id, gate_result, checks, checked_at, published_at,
        triggered_by, operator_id
      ) VALUES (
        v_op.story_id, v_op.schedule_id, 'pass', v_gate_checks, v_now, v_now,
        v_triggered_by, v_auth.signer_identity
      );
    END IF;

    v_result := jsonb_build_object(
      'success', true,
      'operation_id', v_op.operation_id,
      'operation_key', v_op.operation_key,
      'story_id', v_op.story_id,
      'schedule_id', v_op.schedule_id,
      'published_at', v_now,
      'authorization_id', v_auth.authorization_id,
      'candidate_id', v_cand.candidate_id,
      'candidate_sha256', v_digest,
      'human_authorizer', v_auth.signer_identity,
      'executor_role', session_user,
      'triggered_by', v_triggered_by
    );

    UPDATE public.publication_operations
       SET status = 'published',
           completed_at = v_now,
           published_at = v_now,
           result = v_result
     WHERE operation_id = v_op.operation_id;

    INSERT INTO public.publication_audit_events (
      event_type, actor_role, session_role, story_id, operation_id,
      authorization_id, candidate_sha256, detail
    ) VALUES (
      'publication_executed', 'publisher_worker', session_user, v_op.story_id,
      v_op.operation_id, v_auth.authorization_id, v_digest,
      jsonb_build_object(
        'candidate_id', v_cand.candidate_id,
        'schedule_id', v_op.schedule_id,
        'human_authorizer', v_auth.signer_identity,
        'key_id', v_auth.key_id,
        'registry_version', v_key.registry_version
      )
    );

    RETURN v_result;
  EXCEPTION
    WHEN SQLSTATE '23514' OR SQLSTATE '23505' OR SQLSTATE '22P02'
      OR SQLSTATE 'P0002' OR SQLSTATE '23503' THEN
      v_result := jsonb_build_object(
        'success', false,
        'operation_id', v_op.operation_id,
        'operation_key', v_op.operation_key,
        'story_id', v_op.story_id,
        'schedule_id', v_op.schedule_id,
        'code', SQLSTATE,
        'detail', SQLERRM,
        'rejected_at', v_now
      );

      UPDATE public.publication_operations
         SET status = 'rejected',
             completed_at = v_now,
             failure_code = SQLSTATE,
             failure_detail = SQLERRM,
             result = v_result
       WHERE operation_id = v_op.operation_id;

      IF to_regclass('public.publication_gate_log') IS NOT NULL THEN
        INSERT INTO public.publication_gate_log (
          story_id, schedule_id, gate_result, checks, checked_at, published_at,
          triggered_by, operator_id
        ) VALUES (
          v_op.story_id, v_op.schedule_id, 'fail',
          jsonb_build_array(jsonb_build_object(
            'name', 'publication_gate', 'passed', false,
            'code', SQLSTATE, 'detail', SQLERRM
          )),
          v_now, NULL,
          CASE WHEN v_op.schedule_id IS NOT NULL THEN 'cron' ELSE 'manual' END,
          v_auth.signer_identity
        );
      END IF;

      INSERT INTO public.publication_audit_events (
        event_type, actor_role, session_role, story_id, operation_id,
        authorization_id, candidate_sha256, detail
      ) VALUES (
        'publication_rejected', 'publisher_worker', session_user, v_op.story_id,
        v_op.operation_id, v_op.authorization_id, NULL,
        jsonb_build_object('code', SQLSTATE, 'detail', SQLERRM)
      );

      RETURN v_result;
  END;
END;
$function$;

ALTER FUNCTION public.fn_execute_publication(uuid) OWNER TO publication_security_owner;
REVOKE ALL ON FUNCTION public.fn_execute_publication(uuid) FROM PUBLIC, anon, authenticated, service_role, publication_broker;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.fn_execute_publication(uuid) FROM authenticator';
  END IF;
END $$;
GRANT EXECUTE ON FUNCTION public.fn_execute_publication(uuid) TO publisher_worker;

-- ── 6. Hard publication fence & binding triggers (039 semantics) ────────────
CREATE OR REPLACE FUNCTION public.trg_consumed_release_authorizations_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
BEGIN
  RAISE EXCEPTION 'Consumed Authorization Violation: consumed_release_authorizations is append-only (% rejected).', TG_OP
    USING ERRCODE = '28000';
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_stories_publication_binding_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_content_changed BOOLEAN;
BEGIN
  IF TG_OP <> 'UPDATE' THEN RETURN NEW; END IF;

  v_content_changed :=
       NEW.slug IS DISTINCT FROM OLD.slug
    OR NEW.title IS DISTINCT FROM OLD.title
    OR NEW.headline IS DISTINCT FROM OLD.headline
    OR NEW.summary IS DISTINCT FROM OLD.summary
    OR NEW.hero_image IS DISTINCT FROM OLD.hero_image
    OR NEW.hero_image_alt IS DISTINCT FROM OLD.hero_image_alt
    OR NEW.hero_image_is_decorative IS DISTINCT FROM OLD.hero_image_is_decorative
    OR NEW.author IS DISTINCT FROM OLD.author
    OR NEW.category IS DISTINCT FROM OLD.category
    OR NEW.tags IS DISTINCT FROM OLD.tags
    OR NEW.blocks IS DISTINCT FROM OLD.blocks
    OR NEW.sources IS DISTINCT FROM OLD.sources
    OR NEW.claims IS DISTINCT FROM OLD.claims
    OR NEW.timeline IS DISTINCT FROM OLD.timeline
    OR NEW.faq IS DISTINCT FROM OLD.faq
    OR NEW.charts IS DISTINCT FROM OLD.charts
    OR NEW.gold_standard_audit IS DISTINCT FROM OLD.gold_standard_audit
    OR NEW.is_test_artifact IS DISTINCT FROM OLD.is_test_artifact;

  IF OLD.status = 'published'::public.story_status
     AND NEW.status = 'published'::public.story_status THEN
    IF v_content_changed THEN
      RAISE EXCEPTION 'Publication Freeze Violation: published story % content is immutable; retract and re-authorize before changing it.', OLD.id
        USING ERRCODE = '23514';
    END IF;
    IF NEW.content_fingerprint IS NULL AND OLD.content_fingerprint IS NOT NULL THEN
      NEW.content_fingerprint := OLD.content_fingerprint;
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.content_fingerprint IS NOT NULL AND current_user <> 'publication_security_owner' THEN
    IF v_content_changed THEN
      NEW.content_fingerprint := NULL;
    ELSIF NEW.content_fingerprint IS NULL THEN
      NEW.content_fingerprint := OLD.content_fingerprint;
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_stories_publication_fence()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_transition BOOLEAN := FALSE;
BEGIN
  IF NEW.status = 'published'::public.story_status THEN
    IF TG_OP = 'INSERT' THEN v_transition := TRUE;
    ELSIF OLD.status IS DISTINCT FROM 'published'::public.story_status THEN v_transition := TRUE;
    END IF;
  END IF;
  IF NOT v_transition THEN RETURN NEW; END IF;

  IF current_user <> 'publication_security_owner' THEN
    RAISE EXCEPTION 'Publication Authorization Violation: role % may not set story % to published. Publication must execute through public.fn_execute_publication.', current_user, COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  IF NEW.publication_authorization_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.consumed_release_authorizations c
        WHERE c.authorization_id = NEW.publication_authorization_id
          AND c.story_id = NEW.id
     ) THEN
    RAISE EXCEPTION 'Publication Authorization Violation: story % cannot be published without a consumed release authorization.', COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  IF NEW.authorized_candidate_sha256 IS NULL
     OR NEW.content_fingerprint IS NULL
     OR lower(regexp_replace(NEW.authorized_candidate_sha256, '^sha256:', '', 'i'))
        <> lower(regexp_replace(NEW.content_fingerprint, '^sha256:', '', 'i')) THEN
    RAISE EXCEPTION 'Publication Authorization Violation: story % is not bound to the authorized candidate digest.', COALESCE(NEW.id::text, '<new>')
      USING ERRCODE = '28000';
  END IF;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_editorial_schedule_publication_fence()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $function$
DECLARE
  v_story public.stories%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = 'published' THEN
    IF NEW.status IS DISTINCT FROM 'published' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % is already published and is terminal.', OLD.id USING ERRCODE = '28000';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'published' THEN
    IF NEW.status IS DISTINCT FROM 'published' THEN RETURN NEW; END IF;
    IF current_user <> 'publication_security_owner' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: role % may not set schedule % to published.', current_user, COALESCE(NEW.id::text, '<new>') USING ERRCODE = '28000';
    END IF;
    IF TG_OP = 'INSERT' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: a schedule cannot be inserted directly in published state.' USING ERRCODE = '23514';
    END IF;
    IF OLD.status <> 'validated' THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % must be validated before publication (current status %).', OLD.id, OLD.status USING ERRCODE = '23514';
    END IF;
    SELECT * INTO v_story FROM public.stories WHERE id = NEW.story_id;
    IF NOT FOUND OR v_story.status <> 'published'::public.story_status THEN
      RAISE EXCEPTION 'Schedule Publication Violation: story % is not published; schedule % cannot be marked published.', NEW.story_id, NEW.id USING ERRCODE = '23514';
    END IF;
    IF NEW.publication_authorization_id IS NULL
       OR v_story.publication_authorization_id IS DISTINCT FROM NEW.publication_authorization_id THEN
      RAISE EXCEPTION 'Schedule Publication Violation: schedule % authorization does not match the published story authorization.', NEW.id USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.trg_stories_publication_binding_guard() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_stories_publication_fence() OWNER TO publication_security_owner;
ALTER FUNCTION public.trg_editorial_schedule_publication_fence() OWNER TO publication_security_owner;

DROP TRIGGER IF EXISTS trg_consumed_release_authorizations_append_only ON public.consumed_release_authorizations;
CREATE TRIGGER trg_consumed_release_authorizations_append_only
  BEFORE UPDATE OR DELETE ON public.consumed_release_authorizations
  FOR EACH ROW EXECUTE FUNCTION public.trg_consumed_release_authorizations_guard();

DROP TRIGGER IF EXISTS trg_stories_a_binding_guard ON public.stories;
CREATE TRIGGER trg_stories_a_binding_guard
  BEFORE UPDATE ON public.stories
  FOR EACH ROW EXECUTE FUNCTION public.trg_stories_publication_binding_guard();

DROP TRIGGER IF EXISTS trg_stories_b_publication_fence ON public.stories;
CREATE TRIGGER trg_stories_b_publication_fence
  BEFORE INSERT OR UPDATE ON public.stories
  FOR EACH ROW EXECUTE FUNCTION public.trg_stories_publication_fence();

DO $$
BEGIN
  IF to_regclass('public.editorial_schedule') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_editorial_schedule_publication_fence ON public.editorial_schedule;
    CREATE TRIGGER trg_editorial_schedule_publication_fence
      BEFORE INSERT OR UPDATE ON public.editorial_schedule
      FOR EACH ROW EXECUTE FUNCTION public.trg_editorial_schedule_publication_fence();
  END IF;
END $$;

-- ── 7. Neutralize ALL alternate direct-publication RPCs ─────────────────────
-- No second publication authority may remain executable by service_role,
-- anon, authenticated, or publisher_worker.
DO $$
BEGIN
  IF to_regprocedure('public.fn_publish_scheduled_story_fenced(uuid,uuid,text,integer,timestamptz,uuid,jsonb,text)') IS NOT NULL THEN
    EXECUTE 'DROP FUNCTION public.fn_publish_scheduled_story_fenced(uuid,uuid,text,integer,timestamptz,uuid,jsonb,text)';
    EXECUTE $f$
      CREATE FUNCTION public.fn_publish_scheduled_story_fenced(
        p_schedule_id uuid, p_story_id uuid, p_claim_fence text,
        p_expected_story_version integer, p_published_at timestamptz DEFAULT now(),
        p_updated_by uuid DEFAULT NULL, p_gold_standard_audit jsonb DEFAULT NULL,
        p_content_fingerprint text DEFAULT NULL
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$
      BEGIN
        RAISE EXCEPTION 'Publication Authorization Violation: public.fn_publish_scheduled_story_fenced is retired. Route publication through public.fn_execute_publication(uuid).'
          USING ERRCODE = '28000';
      END;
      $b$;
    $f$;
    REVOKE ALL ON FUNCTION public.fn_publish_scheduled_story_fenced(uuid,uuid,text,integer,timestamptz,uuid,jsonb,text) FROM PUBLIC, anon, authenticated, service_role, publisher_worker;
  END IF;

  IF to_regprocedure('newsroom.fn_autopilot_publish_story_fenced(uuid,integer,uuid,uuid,integer,text,timestamptz,uuid,jsonb,text,jsonb,jsonb,timestamptz)') IS NOT NULL THEN
    EXECUTE 'DROP FUNCTION newsroom.fn_autopilot_publish_story_fenced(uuid,integer,uuid,uuid,integer,text,timestamptz,uuid,jsonb,text,jsonb,jsonb,timestamptz)';
    EXECUTE $f$
      CREATE FUNCTION newsroom.fn_autopilot_publish_story_fenced(
        p_run_id uuid, p_expected_run_version integer, p_claim_token uuid,
        p_story_id uuid, p_expected_story_version integer, p_content_fingerprint text,
        p_published_at timestamptz, p_updated_by uuid DEFAULT NULL, p_gold_standard_audit jsonb DEFAULT NULL,
        p_actor_id text DEFAULT NULL, p_payload jsonb DEFAULT '{}'::jsonb, p_outbox_effects jsonb DEFAULT '[]'::jsonb, p_now timestamptz DEFAULT NULL
      ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$
      BEGIN
        RAISE EXCEPTION 'Publication Authorization Violation: newsroom.fn_autopilot_publish_story_fenced is retired. Route publication through public.fn_execute_publication(uuid).'
          USING ERRCODE = '28000';
      END;
      $b$;
    $f$;
    REVOKE ALL ON FUNCTION newsroom.fn_autopilot_publish_story_fenced(uuid,integer,uuid,uuid,integer,text,timestamptz,uuid,jsonb,text,jsonb,jsonb,timestamptz) FROM PUBLIC, anon, authenticated, service_role, publisher_worker;
  END IF;

  IF to_regprocedure('public.fn_publish_story_with_audit(uuid)') IS NOT NULL THEN
    EXECUTE $f$
      CREATE OR REPLACE FUNCTION public.fn_publish_story_with_audit(p_story_id uuid)
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$
      BEGIN
        RAISE EXCEPTION 'Publication Authorization Violation: public.fn_publish_story_with_audit is retired. Route publication through public.fn_execute_publication(uuid).'
          USING ERRCODE = '28000';
      END;
      $b$;
    $f$;
    REVOKE ALL ON FUNCTION public.fn_publish_story_with_audit(uuid) FROM PUBLIC, anon, authenticated, service_role, publisher_worker;
  END IF;

  IF to_regprocedure('public.publish_story_atomic(uuid,uuid,integer)') IS NOT NULL THEN
    EXECUTE $f$
      CREATE OR REPLACE FUNCTION public.publish_story_atomic(p_story_id uuid, p_actor_id uuid DEFAULT NULL, p_expected_version integer DEFAULT NULL)
      RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $b$
      BEGIN
        RAISE EXCEPTION 'Publication Authorization Violation: public.publish_story_atomic is retired. Route publication through public.fn_execute_publication(uuid).'
          USING ERRCODE = '28000';
      END;
      $b$;
    $f$;
    REVOKE ALL ON FUNCTION public.publish_story_atomic(uuid,uuid,integer) FROM PUBLIC, anon, authenticated, service_role, publisher_worker;
  END IF;
END $$;

REVOKE CREATE ON SCHEMA public FROM publication_security_owner;
DO $$
BEGIN
  IF to_regclass('newsroom.gsr_phase6_signing_keys') IS NOT NULL THEN
    REVOKE CREATE ON SCHEMA newsroom FROM publication_security_owner;
  END IF;
END $$;
