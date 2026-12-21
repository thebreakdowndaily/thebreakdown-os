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

## Role-Membership Isolation & Canonical Key Separation (P0.4.5 — IR-001 / IR-002 / IR-003)

- Migration `20261220160000_canonical_publication_trust_boundary.sql` audits `pg_auth_members` **bidirectionally** across the 5 protected roles and 4 dedicated login identities, revokes every non-superuser edge outside the 4-pair allowlist (`publisher_worker_login -> publisher_worker`, `phase6_runner -> phase6_evidence_writer`, `eic_key_registry_admin_login -> eic_key_registry_admin`, `phase6_key_registry_admin_login -> phase6_key_registry_admin`), requires **zero** outgoing edges on protected roles and **only** the single documented edge on each login identity, and aborts on any deviation from:
  - Login attributes: `LOGIN`, `NOINHERIT`, `NOSUPERUSER`, `NOCREATEROLE`, `NOCREATEDB`, `NOREPLICATION`, `NOBYPASSRLS`
  - `pg_auth_members` options: `admin_option = false`, `inherit_option = false`, `set_option = true` (PG16+, with explicit catalog-column checks and version-compatible PG < 16 fallback)
  - Zero remaining effective membership for `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, `pg_read_all_data`, or cross-role protected edges.
- Canonical Ed25519 key identity (`canonical_key_fingerprint = sha256(raw_32_byte_ed25519_public_key)`) is enforced on both `public.eic_signing_keys` and `newsroom.gsr_phase6_signing_keys` by `fn_signing_key_canonical_guard()` triggers and independently inside `public.fn_execute_publication(uuid)`.
