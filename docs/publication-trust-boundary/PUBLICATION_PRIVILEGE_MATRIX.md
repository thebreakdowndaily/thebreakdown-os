# Publication Privilege Matrix

| Principal / Role | `stories` UPDATE to `published` | `fn_execute_publication(uuid)` | Retired publish RPCs | `publication_candidates` / `verified_release_authorizations` / `publication_operations` | `consumed_release_authorizations` | `eic_signing_keys` |
|---|---|---|---|---|---|---|
| `PUBLIC` / `anon` | DENIED (`42501` / `28000`) | DENIED (`42501`) | DENIED (`42501`) | NONE | NONE | NONE |
| `authenticated` | DENIED (`42501` / `28000`) | DENIED (`42501`) | DENIED (`42501`) | NONE | NONE | NONE |
| `authenticator` (PostgREST) | DENIED | DENIED (`publisher_worker` revoked) | DENIED | NONE | NONE | NONE |
| `service_role` | DENIED (`42501` / `28000`) | DENIED (`42501` + internal guard) | DENIED (`42501` + `28000` stub) | `SELECT` only (`operations`, `candidates`) | `SELECT` only | `SELECT` only |
| `eic_key_registry_admin` | DENIED | DENIED | DENIED | NONE | NONE | `SELECT, INSERT` |
| `publication_broker` | DENIED | DENIED (`42501`) | DENIED | `SELECT, INSERT` | `SELECT` | `SELECT` |
| `publisher_worker` | DENIED directly (must use executor) | **`EXECUTE`** | DENIED | `SELECT` | `SELECT` | `SELECT` |
| `publication_security_owner` | Executor trigger owner only | Owner (`SECURITY DEFINER`) | N/A | `ALL` (table owner) | `ALL` (append-only trigger blocks `UPDATE`/`DELETE`) | `ALL` (table owner) |
| `postgres` | DENIED by `trg_stories_b_publication_fence` (`28000`) | Blocked by internal `session_user` guard (`28000`) | Stub raises `28000` | Owner/admin | Append-only trigger blocks `UPDATE`/`DELETE` | Admin |
