# ADR: Integrating the Application with `public.fn_execute_publication`

**Status:** Proposed (Design Only — Not Implemented in Phase 10.1)  
**Date:** 2026-12-19  
**Context:** Phase 10 / Phase 10.1 Staging Publication Trust Boundary Investigation (`lvfovvidtowadmnggzzf`)

---

## 1. Observed Trust Boundary (Staging `lvfovvidtowadmnggzzf`)

Migration `039_reconstruct_publication_trust_boundary` installs a single-authority, cryptographically verified publication executor:

- **Executor function:** `public.fn_execute_publication(p_operation_id uuid)`
  - Owner: `publication_security_owner` (`NOLOGIN`, `NOINHERIT`, `rolsuper = false`, `rolbypassrls = false`)
  - Security: `SECURITY DEFINER`, `SET search_path TO 'pg_catalog', 'pg_temp'`
  - Function ACL: `{publication_security_owner=X/publication_security_owner, publisher_worker=X/publication_security_owner}`
  - `anon_exec = false`, `auth_exec = false`, `sr_exec = false`, `worker_exec = true`, `staging_exec = true`
- **Structural `session_user` guard inside `fn_execute_publication`:**
  - Rejects `session_user IN ('anon', 'authenticated', 'authenticator', 'service_role', 'supabase_admin', 'postgres', 'supabase_auth_admin')` with `ERRCODE 28000`.
  - Requires `session_user = 'publisher_worker' OR pg_has_role(session_user, 'publisher_worker', 'member')`.
- **Login role observed on Staging:**
  - `staging_executor_user`: `rolcanlogin = true`, `rolsuper = false`, `rolbypassrls = false`, `member_of = {publisher_worker}`.
- **Trigger enforcement on `public.stories` and `public.editorial_schedule`:**
  - `trg_stories_b_publication_fence` and `trg_editorial_schedule_publication_fence` reject any transition to `status = 'published'` unless `current_user = 'publication_security_owner'` and a valid consumed release authorization matches `content_fingerprint`.

## 2. Why Direct PostgREST / `service_role` Invocation Is Incompatible

- PostgREST always connects to PostgreSQL as **`authenticator`** (`member_of = {anon, authenticated, service_role}`), then switches role via `SET LOCAL ROLE`.
- `fn_execute_publication` checks **`session_user`**, not `current_user`, and explicitly denies `authenticator` and `service_role`.
- Therefore, **no Supabase JS REST client call (even with `service_role` key) can invoke `public.fn_execute_publication`**, and no REST call can transition `stories.status` to `'published'` on Staging.
- Neither the existing Next.js API routes nor the Cloudflare Worker REST scheduler can bypass this boundary — nor should they.

## 3. Recommended Architecture (Preserve the Single-Authority Executor)

Keep `fn_execute_publication`, its `session_user` checks, and the `039` trigger fences intact. Do **not** grant `publisher_worker` to `service_role`, weaken `session_user` checks, or introduce bypass tokens.

Introduce a narrow, dedicated **executor client boundary** invoked only after human-signed release authorization is persisted:

1. **Direct Postgres Connection (Dedicated Executor Role):**
   - Run the publication execution step from a runtime that supports TLS TCP PostgreSQL connections (e.g., Node.js serverless function via pooled/direct Supabase connection string or Cloudflare Hyperdrive / dedicated worker job), authenticating strictly as a dedicated login role (`staging_executor_user` in Staging; an equivalent `prod_executor_user` in Production) whose sole privilege is membership in `publisher_worker`.
   - Store the executor DB credential in a separate secret scope inaccessible to public/web routes, API read paths, and general editorial routes.
2. **Two-Phase Workflow:**
   - **Phase A (App / Newsroom via `service_role` + Authenticated Human Reviewer):** Gather evidence, verify GSR quorum, persist candidate + signed release authorization + `publication_operations` row (`status = 'pending'`).
   - **Phase B (Executor Worker via `publisher_worker` Login Role):** Claim pending `publication_operations` rows and execute `SELECT public.fn_execute_publication($1::uuid)` over direct PostgreSQL.
3. **Production Convergence Decision Required:**
   - Before implementing Phase B, the owner must decide whether to promote `039` + asymmetric signing + `prod_executor_user` to Production (`mskyhaunnlwtwvsqcmav`) so both environments share one publication trust boundary, OR standardize both environments on PR #194's GSR ledger + fenced RPCs.
4. **Operational Constraint:** Keep `DRY_RUN=true` until Phase A -> Phase B passes end-to-end on Staging with a real signed authorization.
