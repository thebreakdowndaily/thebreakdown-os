# ADR: Integrating the Application with `public.fn_execute_publication`

**Status:** Proposed / Design Only — Not Implemented  
**Date:** 2026-12-19  
**Context:** Phase 10 / Phase 10.1 Staging Publication Trust Boundary Investigation (`lvfovvidtowadmnggzzf`)

---

## 1. Observed Trust Boundary (Staging `lvfovvidtowadmnggzzf`)

Migration `039_reconstruct_publication_trust_boundary` enforces a strict separation between the **publication broker** role (persisting candidates, signed authorizations, and pending operations), the **publication executor** role (executing atomic publication), and the **application API role** (`service_role`).

### Verified Staging Roles & ACLs

| Role | Login? | Member Of | Verified Privileges on Publication Tables / Executor |
|---|---|---|---|
| `publication_broker` | `NOLOGIN` group role | — | `INSERT, SELECT` on `public.publication_candidates`, `public.publication_operations`, `public.verified_release_authorizations`; `SELECT` on `public.consumed_release_authorizations`, `public.eic_signing_keys`, `public.publication_audit_events` |
| `staging_broker_user` | `LOGIN` | `publication_broker` | Inherits `publication_broker` privileges (dedicated staging broker login) |
| `publisher_worker` | `NOLOGIN` group role | — | `EXECUTE` on `public.fn_execute_publication(uuid)`; `SELECT` on `publication_candidates`, `publication_operations`, `verified_release_authorizations`, `consumed_release_authorizations`, `eic_signing_keys` |
| `staging_executor_user` | `LOGIN` | `publisher_worker` | Inherits `publisher_worker` privileges (dedicated staging executor login) |
| `publication_security_owner` | `NOLOGIN` owner role | — | Owns `public.fn_execute_publication(uuid)` (`SECURITY DEFINER`); full table privileges on trust-boundary tables; only role allowed by publication fence triggers to set `status = 'published'` |
| `service_role` | `NOLOGIN` (`BYPASSRLS`) | — | **`SELECT` only** on `publication_candidates`, `publication_operations`, `consumed_release_authorizations`, `eic_signing_keys`; **no privileges** on `verified_release_authorizations` or `publication_audit_events`; **no `EXECUTE`** on `fn_execute_publication` |
| `authenticator` | `LOGIN` | `anon`, `authenticated`, `service_role` | PostgREST connection role; explicitly rejected by `fn_execute_publication`'s `session_user` guard |

### Executor & Trigger Enforcement

- **Executor function:** `public.fn_execute_publication(p_operation_id uuid)` (`SECURITY DEFINER`, owned by `publication_security_owner`, `SET search_path TO 'pg_catalog', 'pg_temp'`).
- **Function ACL:** `{publication_security_owner=X/publication_security_owner, publisher_worker=X/publication_security_owner}` (`anon_exec = false`, `auth_exec = false`, `sr_exec = false`, `worker_exec = true`, `staging_exec = true`).
- **Structural `session_user` guard:** rejects `session_user IN ('anon', 'authenticated', 'authenticator', 'service_role', 'supabase_admin', 'postgres', 'supabase_auth_admin')` with `ERRCODE 28000`, and requires `session_user = 'publisher_worker' OR pg_has_role(session_user, 'publisher_worker', 'member')`.
- **Trigger fences:** `trg_stories_b_publication_fence` and `trg_editorial_schedule_publication_fence` reject any transition to `status = 'published'` unless `current_user = 'publication_security_owner'` and a valid consumed release authorization matches `content_fingerprint`.

## 2. Why Direct PostgREST / `service_role` Calls Are Incompatible

- PostgREST connects as **`authenticator`** and switches roles via `SET LOCAL ROLE` (so `session_user` remains `authenticator`).
- `fn_execute_publication` checks **`session_user`**, not `current_user`, and explicitly denies `authenticator` and `service_role`.
- Furthermore, live staging ACLs grant **`INSERT`** on `publication_candidates`, `publication_operations`, and `verified_release_authorizations` to **`publication_broker`**, **not** to `service_role`. A Supabase JS REST client using `service_role` can neither persist broker-managed publication records nor invoke `public.fn_execute_publication(uuid)`.

## 3. Recommended Two-Phase Architecture (Design Only)

Preserve `publication_broker`, `publisher_worker`, `fn_execute_publication`, `session_user` checks, and the `039` trigger fences intact. Do **not** conflate `publication_broker` with `publisher_worker`, and do **not** treat either `NOLOGIN` group role as a direct login identity.

### Phase A — Broker Operation (Dedicated Broker Login)

- After editorial review and **mandatory human reviewer authorization/signature**, use a dedicated direct PostgreSQL connection authenticated as **`staging_broker_user`** in staging (or an equivalent separately provisioned broker login role in production once authorized) to execute broker-authorized `INSERT` operations into:
  - `public.publication_candidates`
  - `public.verified_release_authorizations`
  - `public.publication_operations` (`status = 'pending'`)
- Do **not** attempt to perform these broker inserts via a Supabase JS REST client using `service_role`.

### Phase B — Executor Operation (Dedicated Executor Login)

- Run a separate executor worker over a TLS TCP direct PostgreSQL connection authenticated strictly as **`staging_executor_user`** in staging (or an equivalent separately provisioned production executor login once authorized), whose role membership is `publisher_worker`.
- Claim pending `publication_operations` rows and execute `SELECT public.fn_execute_publication($1::uuid)` while preserving all existing function guards and trigger fences.

## 4. Explicit Security Invariants

1. `service_role` is **not** the publication broker.
2. `service_role` must **not** be granted membership in `publication_broker` or `publisher_worker` merely to make integration convenient.
3. PostgREST cannot satisfy a function guard based on the restricted direct PostgreSQL `session_user` identity.
4. Broker credentials (`staging_broker_user` / future production equivalent) and executor credentials (`staging_executor_user` / future production equivalent) must be stored in **separate secret scopes**.
5. General public and editorial API routes must **not** have access to executor credentials.
6. Human reviewer authorization/signature remains mandatory before publication can execute.
7. Production role existence, ACL parity, and connectivity must **not** be presented as verified facts unless independently demonstrated on `mskyhaunnlwtwvsqcmav`.

## 5. Production Convergence Decision & Operational Hold

- Before implementing Phase A or Phase B, the owner must decide whether to promote `039` + asymmetric signing + separately provisioned production broker/executor logins to `mskyhaunnlwtwvsqcmav`, or standardize both environments on a single canonical publication model.
- Keep `DRY_RUN=true` until Phase A → Phase B passes end-to-end on staging with a real human-signed authorization.
