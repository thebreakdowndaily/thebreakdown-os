# Publication Privilege Matrix (P0.4.1 Verified)

| Principal / Role | `stories` UPDATE to `published` | `fn_execute_publication(uuid)` | `fn_verify_ed25519` & helpers | `newsroom.gsr_phase6_machine_evidence` INSERT | `newsroom.gsr_phase6_signing_keys` INSERT | `consumed_release_authorizations` / `gsr_phase6_consumed_attestations` |
|---|---|---|---|---|---|---|
| `PUBLIC` / `anon` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticated` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticator` | DENIED | DENIED | DENIED | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `service_role` | DENIED (`42501`/`28000`) | DENIED (`42501` + guard) | DENIED (`42501`) | **DENIED (`42501`)** | **DENIED (`42501`)** | `SELECT` only |
| `eic_key_registry_admin` | DENIED | **DENIED (`42501`)** | DENIED | DENIED | DENIED | NONE |
| `phase6_key_registry_admin` (`NOLOGIN NOINHERIT`) | DENIED | DENIED | DENIED | DENIED | `SELECT, INSERT` | NONE |
| `phase6_evidence_writer` (`NOLOGIN NOINHERIT`, assumed by `phase6_runner`) | DENIED | DENIED | DENIED | `INSERT` (`execution_source = 'server_machine_execution'`), `SELECT` | `SELECT` | `SELECT` (`consumed_attestations`) |
| `publication_broker` | DENIED | DENIED (`42501`) | DENIED | DENIED | DENIED | **DENIED (`42501`)** |
| `publisher_worker` (`NOLOGIN NOINHERIT`, assumed by `publisher_worker` login) | DENIED directly (must call executor) | **`EXECUTE`** | Internal to owner only | `SELECT` | `SELECT` | `SELECT` |
| `publication_security_owner` | Trigger owner only | Owner (`SECURITY DEFINER`) | Owner (`SECURITY DEFINER`) | `SELECT` | `ALL` (table owner) | Owner (append-only `UPDATE`/`DELETE` blocked) |
| `postgres` | DENIED by `trg_stories_publication_fence` (`28000`) | Blocked (`28000` `session_user` guard) | Admin | Admin | Admin | Append-only blocked |

## Role-Membership Isolation (P0.4.4 Exact Membership-Option Enforcement)

- Migration `20261220160000_canonical_publication_trust_boundary.sql` enumerates all incoming `pg_auth_members` edges into the **five** protected trust-boundary roles (`publisher_worker`, `publication_security_owner`, `eic_key_registry_admin`, `phase6_evidence_writer`, `phase6_key_registry_admin`), revokes every non-superuser edge outside the 4-pair allowlist (`publisher_worker_login -> publisher_worker`, `phase6_runner -> phase6_evidence_writer`, `eic_key_registry_admin_login -> eic_key_registry_admin`, `phase6_key_registry_admin_login -> phase6_key_registry_admin`), and runs mandatory post-migration validation requiring:
  - `rolcanlogin = true`, `rolinherit = false`, `rolsuper = false`, `rolcreaterole = false` on each allowlisted login role;
  - `admin_option = false`, `inherit_option = false`, `set_option = true` on `pg_auth_members` (PG16+, with explicit catalog-column checks and version-compatible PG < 16 fallback);
  - zero remaining effective membership for `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, or cross-role edges among the 5 protected roles.
- `tests/security/canonical-publication-trust-boundary.test.ts` validates all 4 permitted login memberships, all 3 synthetic intermediate-role severances, all 25 `(untrusted × protected)` checks, cross-isolation of `publisher_worker_login` and `phase6_runner`, the exact 4-row `pg_auth_members` identity + options audit, and fail-closed migration aborts for `ADMIN OPTION`, `INHERIT OPTION`, missing `SET OPTION`, `CREATEROLE`, and indirect grant via `anon -> publisher_worker_login`.
