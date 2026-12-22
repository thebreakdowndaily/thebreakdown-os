# Publication Privilege Matrix (P0.4.6 / IR-006 Verified)

| Principal / Role | `stories` UPDATE to `published` | `fn_execute_publication(uuid)` | `fn_verify_ed25519` & helpers | `newsroom.gsr_phase6_machine_evidence` INSERT | `newsroom.gsr_phase6_signing_keys` INSERT | `consumed_release_authorizations` / `gsr_phase6_consumed_attestations` |
|---|---|---|---|---|---|---|
| `PUBLIC` / `anon` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticated` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticator` | DENIED | DENIED | DENIED | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `service_role` | DENIED (`42501`) | DENIED (`42501` + guard) | DENIED (`42501`) | **DENIED (`42501`)** | **DENIED (`42501`)** | `SELECT` only |
| `eic_key_registry_admin` | DENIED | **DENIED (`42501`)** | DENIED | DENIED | DENIED | NONE |
| `phase6_key_registry_admin` (`NOLOGIN NOINHERIT`) | DENIED | DENIED | DENIED | DENIED | `SELECT, INSERT` | NONE |
| `phase6_evidence_writer` (`NOLOGIN NOINHERIT`, assumed by `phase6_runner`) | DENIED | DENIED | DENIED | `INSERT` (`execution_source = 'server_machine_execution'`), `SELECT` | `SELECT` | `SELECT` (`consumed_attestations`) |
| `publication_broker` | DENIED | DENIED (`42501`) | DENIED | DENIED | DENIED | **DENIED (`42501`)** |
| `publisher_worker` (`NOLOGIN NOINHERIT`, assumed by `publisher_worker_login`) | DENIED directly (must call executor) | **`EXECUTE`** | Internal to owner only | `SELECT` | `SELECT` | `SELECT` |
| `publication_security_owner` | Trigger owner only (`28000` direct `UPDATE` blocked without consumed auth) | Owner (`SECURITY DEFINER`; blocked via `session_user` / `SET`/`USAGE` guard) | Owner (`SECURITY DEFINER`; `USAGE ON SCHEMA extensions`) | `SELECT` | `ALL` (table owner) | Owner (append-only `UPDATE`/`DELETE` blocked `28000`) |
| `postgres` / `hosted_postgres` (`NOSUPERUSER CREATEROLE`) | DENIED directly (`28000` `trg_stories_publication_fence`) | Blocked (`28000` `session_user = 'postgres'` or lacks `SET`/`USAGE` on `publisher_worker`) | Admin / Schema `extensions` `USAGE` | Admin | Admin | Append-only blocked (`28000`) |

## Role-Membership Isolation & Canonical Key Separation (P0.4.6 — IR-001 / IR-002 / IR-003 / IR-005 / IR-006)

- Migration `20261220160000_canonical_publication_trust_boundary.sql` audits `pg_auth_members` **bidirectionally** across the 5 protected roles and 4 dedicated login identities, revokes every authorized non-superuser edge leaf-first (`GRANTED BY` checked against `current_user`, `rolsuper`, or `pg_has_role(current_user, grantor, 'usage')`) outside the 4-pair allowlist (`publisher_worker_login -> publisher_worker`, `phase6_runner -> phase6_evidence_writer`, `eic_key_registry_admin_login -> eic_key_registry_admin`, `phase6_key_registry_admin_login -> phase6_key_registry_admin`), **fails closed (`P0001`)** with exact `REVOKE ... GRANTED BY ...;` remediation if an unauthorized edge belongs to an uninherited grantor (e.g., `supabase_admin` when run under Supabase Cloud `NOSUPERUSER CREATEROLE` `postgres`), and aborts on any deviation from:
  - Login attributes: `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEROLE`, `NOCREATEDB`, `NOREPLICATION`, `NOBYPASSRLS`
  - `pg_auth_members` options: `admin_option = false`, `inherit_option = false`, `set_option = true` (PG16+, with explicit catalog-column checks and version-compatible PG < 16 fallback)
  - Narrow non-superuser `postgres` / `current_user` exceptions ONLY for: (1) `publication_security_owner` (`WITH INHERIT TRUE, SET TRUE, ADMIN FALSE` for `CREATEROLE` DDL ownership), or (2) PG16+ `CREATEROLE` admin-only edges (`inherit_option = false AND set_option = false`) on the other 4 protected roles (`SET` and `USAGE` privileges forbidden).
  - Zero remaining effective membership for `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, `pg_read_all_data`, or cross-role protected edges.
- Canonical Ed25519 key identity (`canonical_key_fingerprint = sha256(raw_32_byte_ed25519_public_key)`) is enforced on both `public.eic_signing_keys` and `newsroom.gsr_phase6_signing_keys` by `fn_signing_key_canonical_guard()` triggers and independently inside `public.fn_execute_publication(uuid)`.
