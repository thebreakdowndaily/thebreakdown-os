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

## Role-Membership Isolation (P0.4.3 Fail-Closed Enforced & Tested)

- Migration `20261220160000_canonical_publication_trust_boundary.sql` enumerates all incoming `pg_auth_members` edges into the **five** protected trust-boundary roles (`publisher_worker`, `publication_security_owner`, `eic_key_registry_admin`, `phase6_evidence_writer`, `phase6_key_registry_admin`), revokes every non-superuser edge outside the explicit `LOGIN NOINHERIT` allowlist (`publisher_worker_login -> publisher_worker`, `phase6_runner -> phase6_evidence_writer`, `eic_key_registry_admin_login -> eic_key_registry_admin`, `phase6_key_registry_admin_login -> phase6_key_registry_admin`), and runs mandatory post-revocation `pg_has_role` + `pg_auth_members` assertions that raise an exception and abort the migration if any forbidden direct or transitive path remains.
- `tests/security/canonical-publication-trust-boundary.test.ts` seeds synthetic intermediate-role graphs (`anon -> p6_intermediate_role -> publisher_worker`, `service_role -> p6_intermediate_role_2 -> phase6_evidence_writer`, `publication_broker -> p6_intermediate_role_3 -> publication_security_owner`) plus both allowed logins (`publisher_worker_login`, `phase6_runner`) before applying the migration, verifies all 3 intermediate paths are severed while both allowed logins remain intact, verifies `NOLOGIN NOINHERIT` on all 6 trust-boundary privilege roles, verifies all 25 `(untrusted × protected)` edges (`pg_has_role` + non-superuser `SET LOCAL ROLE` denial), verifies cross-isolation of `publisher_worker_login` and `phase6_runner`, audits `pg_auth_members`, and proves the migration fails closed (`Trust-boundary role-graph violation`) when `anon` is granted `publisher_worker_login`.
