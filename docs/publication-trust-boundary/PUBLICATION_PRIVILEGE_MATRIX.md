# Publication Privilege Matrix (P0.4 Verified)

| Principal / Role | `stories` UPDATE to `published` | `fn_execute_publication(uuid)` | `fn_verify_ed25519` & helpers | `newsroom.gsr_phase6_machine_evidence` INSERT | `newsroom.gsr_phase6_signing_keys` INSERT | `consumed_release_authorizations` / `gsr_phase6_consumed_attestations` |
|---|---|---|---|---|---|---|
| `PUBLIC` / `anon` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticated` | DENIED (`42501`/`28000`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `authenticator` | DENIED | DENIED | DENIED | DENIED (`42501`) | DENIED (`42501`) | NONE |
| `service_role` | DENIED (`42501`/`28000`) | DENIED (`42501` + guard) | DENIED (`42501`) | **DENIED (`42501`)** | DENIED (`42501`) | `SELECT` only |
| `eic_key_registry_admin` | DENIED | **DENIED (`42501`)** | DENIED | DENIED | DENIED | NONE |
| `phase6_key_registry_admin` | DENIED | DENIED | DENIED | DENIED | `SELECT, INSERT` | NONE |
| `phase6_evidence_writer` (`NOLOGIN NOINHERIT`, assumed by `phase6_runner`) | DENIED | DENIED | DENIED | `INSERT` (`execution_source = 'server_machine_execution'`), `SELECT` | `SELECT` | `SELECT` (`consumed_attestations`) |
| `publication_broker` | DENIED | DENIED (`42501`) | DENIED | DENIED | DENIED | **DENIED (`42501`)** |
| `publisher_worker` (`NOLOGIN NOINHERIT`, assumed by `publisher_worker` login) | DENIED directly (must call executor) | **`EXECUTE`** | Internal to owner only | `SELECT` | `SELECT` | `SELECT` |
| `publication_security_owner` | Trigger owner only | Owner (`SECURITY DEFINER`) | Owner (`SECURITY DEFINER`) | `SELECT` | `ALL` (table owner) | Owner (append-only `UPDATE`/`DELETE` blocked) |
| `postgres` | DENIED by `trg_stories_publication_fence` (`28000`) | Blocked (`28000` `session_user` guard) | Admin | Admin | Admin | Append-only blocked |
