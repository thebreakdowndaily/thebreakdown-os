# Environment Provisioning Requirements (P0.4.6 / IR-006 Update)

These prerequisites are **external** to the repository and were **NOT** modified during this task (Supabase Free-plan compatible; no paid services required):

## Hosted Supabase Cloud PostgreSQL 17 Grantor & `CREATEROLE` Semantics (IR-006)

Supabase Cloud executes migrations under `postgres` (`LOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`) without `supabase_admin` inheritance. Under PostgreSQL 16/17:
- `CREATEROLE` and `ADMIN OPTION` do **not** allow revoking `pg_auth_members` grants whose `grantor` is a different role (such as `supabase_admin` or another admin) — PostgreSQL rejects `REVOKE ... GRANTED BY <other>` with SQLSTATE `42501` unless the executing role holds `USAGE` / `SET ROLE` on that grantor (or is superuser).
- Migration `20261220160000_canonical_publication_trust_boundary.sql` therefore:
  1. Grants `publication_security_owner TO current_user WITH INHERIT TRUE, SET TRUE, ADMIN FALSE` (non-superuser DDL ownership path) and temporarily grants `USAGE, CREATE ON SCHEMA public` (and `newsroom`) before `OWNER TO` transfers, revoking `CREATE` at migration end.
  2. Grants `USAGE ON SCHEMA extensions TO publication_security_owner` so `SECURITY DEFINER` `fn_verify_ed25519` resolves `pgcrypto.digest`.
  3. Revokes unauthorized edges leaf-first only when `grantor = current_user`, `current_user` is superuser, or `pg_has_role(current_user, grantor, 'usage')`, and **fails closed (`P0001`)** with the exact out-of-band `REVOKE <target> FROM <member> GRANTED BY <grantor>;` command when an uninherited grantor owns an unauthorized edge. If `postgres` accidentally receives `WITH INHERIT TRUE, SET TRUE` from `supabase_admin`, run `REVOKE INHERIT OPTION FOR <role> FROM postgres GRANTED BY supabase_admin;` and `REVOKE SET OPTION FOR <role> FROM postgres GRANTED BY supabase_admin;` out-of-band (preserving any `ADMIN OPTION` grant needed by downstream logins).

## Permitted Bidirectional `pg_auth_members` Role Graph (Strict Allowlist & Attributes)

Migration `20261220160000_canonical_publication_trust_boundary.sql` audits `pg_auth_members` in **both directions** for the five protected `NOLOGIN NOINHERIT` trust-boundary roles (`publisher_worker`, `publication_security_owner`, `eic_key_registry_admin`, `phase6_evidence_writer`, `phase6_key_registry_admin`) and the four dedicated login identities, **revokes every unauthorized edge** (including intermediate `NOLOGIN` groups, `pg_read_all_data`, and `service_role`), and **aborts with an exception** if any forbidden membership or unexpected role attribute remains.

Only these four explicitly documented `LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS` edges are preserved, and on PostgreSQL 16+ they **must** be granted with `WITH ADMIN FALSE, INHERIT FALSE, SET TRUE` (`admin_option = false`, `inherit_option = false`, `set_option = true` in `pg_auth_members`; on PostgreSQL < 16 `admin_option = false` and `rolinherit = false` are enforced, and missing catalog columns fail clearly):
- `publisher_worker_login` → `publisher_worker` (`GRANT publisher_worker TO publisher_worker_login WITH INHERIT FALSE, SET TRUE;`)
- `phase6_runner` → `phase6_evidence_writer` (`GRANT phase6_evidence_writer TO phase6_runner WITH INHERIT FALSE, SET TRUE;`)
- `eic_key_registry_admin_login` → `eic_key_registry_admin` (`GRANT eic_key_registry_admin TO eic_key_registry_admin_login WITH INHERIT FALSE, SET TRUE;`)
- `phase6_key_registry_admin_login` → `phase6_key_registry_admin` (`GRANT phase6_key_registry_admin TO phase6_key_registry_admin_login WITH INHERIT FALSE, SET TRUE;`)

Any other intermediate group or unapproved login role granted to a protected role is automatically revoked during migration. If an untrusted role is granted an allowlisted login role (e.g. `anon -> publisher_worker_login`), or an allowlisted edge has `ADMIN OPTION`, `INHERIT OPTION`, missing `SET OPTION`, `CREATEROLE`, `SUPERUSER`, `INHERIT`, or `NOLOGIN`, the migration **fails closed and aborts**.

1. **Dedicated `publisher_worker_login` Execution Login (out-of-band):**
   - Preserve `publisher_worker` and `publication_security_owner` as `NOLOGIN NOINHERIT`.
   - Provision one isolated `LOGIN NOINHERIT` role per environment named `publisher_worker_login` and `GRANT publisher_worker TO publisher_worker_login`.
   - Supply its PostgreSQL DSN as `PUBLICATION_EXECUTOR_DATABASE_URL` **only** to the dedicated backend publication worker (never `NEXT_PUBLIC_*`, never PostgREST).
   - PostgREST `service_role`, `authenticator`, `anon`, and `authenticated` have **zero** membership or role-switch path to `publisher_worker`.
2. **Dedicated `phase6_runner` Execution Login (out-of-band):**
   - Preserve `phase6_evidence_writer` and `phase6_key_registry_admin` as `NOLOGIN NOINHERIT` (non-login privilege roles).
   - Provision a separate, isolated `phase6_runner` `LOGIN NOINHERIT` role per environment and `GRANT phase6_evidence_writer TO phase6_runner`.
   - Supply its PostgreSQL DSN **only** to the machine evaluation service. `service_role`, `authenticator`, `anon`, and `authenticated` have **zero** membership or role-switch path to `phase6_evidence_writer`, `phase6_key_registry_admin`, or `phase6_runner`.
3. **Separate Ed25519 Key Registries & Key-Admin Logins (NO key sharing across roles):**
   - **EIC Release Signing Keys (`public.eic_signing_keys`):** Generate offline/HSM/KMS Ed25519 keypairs for human Editors-in-Chief; insert SPKI public PEMs via `eic_key_registry_admin` (assumed only by `eic_key_registry_admin_login` `LOGIN NOINHERIT`). Never store private keys in PostgreSQL.
   - **Phase 6 Machine Attestation Keys (`newsroom.gsr_phase6_signing_keys`):** Generate a **distinct** Ed25519 keypair (`signer_role = 'phase6_machine_runner'`) for the machine runner; insert SPKI public PEMs via `phase6_key_registry_admin` (assumed only by `phase6_key_registry_admin_login` `LOGIN NOINHERIT`). `fn_execute_publication` rejects any Phase 6 key sharing `key_id`, `public_key_fingerprint`, or `public_key_pem` with `public.eic_signing_keys`.
4. **Dedicated `publication_broker` LOGIN role (optional separate broker):**
   - Create an isolated `LOGIN NOINHERIT` role with `GRANT publication_broker TO <broker_login>` for inserting `publication_candidates`, `verified_release_authorizations`, and `publication_operations`.
5. **Feature Flag & Runtime Safety:**
   - Keep `DRY_RUN=true` until Staging E2E verification with provisioned `publisher_worker` + `phase6_runner` credentials passes and explicit release-owner authorization is granted.
   - Keep Cloudflare cron publication disabled until authorized.

## Post-Provisioning Verification Queries (Read-Only)

Run these queries after provisioning roles and keys in Staging or Production to confirm the privilege boundary holds:

```sql
-- 1. Confirm protected privilege roles remain NOLOGIN NOINHERIT
SELECT rolname, rolcanlogin, rolinherit
FROM pg_roles
WHERE rolname IN (
  'publisher_worker',
  'publication_security_owner',
  'phase6_evidence_writer',
  'phase6_key_registry_admin',
  'eic_key_registry_admin'
)
ORDER BY rolname;
-- Expected: rolcanlogin = false AND rolinherit = false for every row.

-- 2. Confirm ZERO membership path from PostgREST-facing roles to protected roles
SELECT
  u.rolname AS untrusted_role,
  p.rolname AS protected_role,
  pg_has_role(u.rolname, p.rolname, 'member') AS has_membership
FROM pg_roles u
CROSS JOIN pg_roles p
WHERE u.rolname IN ('anon', 'authenticated', 'authenticator', 'service_role')
  AND p.rolname IN (
    'publisher_worker',
    'publication_security_owner',
    'phase6_evidence_writer',
    'phase6_key_registry_admin'
  )
ORDER BY u.rolname, p.rolname;
-- Expected: has_membership = false for every row (16 rows).

-- 3. Confirm phase6_runner is LOGIN NOINHERIT and can assume phase6_evidence_writer (and NOT phase6_key_registry_admin)
SELECT
  rolname,
  rolcanlogin,
  rolinherit,
  pg_has_role('phase6_runner', 'phase6_evidence_writer', 'member') AS can_assume_writer,
  pg_has_role('phase6_runner', 'phase6_key_registry_admin', 'member') AS can_assume_key_admin
FROM pg_roles
WHERE rolname = 'phase6_runner';
-- Expected: rolcanlogin = true, rolinherit = false, can_assume_writer = true, can_assume_key_admin = false.

-- 4. Confirm strict separation between EIC and Phase 6 signing keys
SELECT
  p6.key_id AS phase6_key_id,
  eic.key_id AS eic_key_id
FROM newsroom.gsr_phase6_signing_keys p6
JOIN public.eic_signing_keys eic
  ON p6.key_id = eic.key_id
  OR p6.public_key_fingerprint = eic.public_key_fingerprint
  OR p6.public_key_pem = eic.public_key_pem;
-- Expected: 0 rows.
```
