# Environment Provisioning Requirements

These prerequisites are **external** to the repository and were **NOT** modified during this task (Supabase Free-plan compatible; no paid services required):

1. **Dedicated `publisher_worker` LOGIN role (out-of-band):**
   - Create a dedicated login role per environment (`NOINHERIT`, strong secret stored outside Git) and `GRANT publisher_worker TO <login_role>`.
   - Supply its PostgreSQL DSN as `PUBLICATION_EXECUTOR_DATABASE_URL` **only** to the dedicated backend publisher worker runtime (never `NEXT_PUBLIC_*`, never PostgREST).
   - PostgREST `service_role` keys **cannot** execute `public.fn_execute_publication(uuid)`.
2. **Dedicated `publication_broker` LOGIN role (optional separate broker):**
   - Create a dedicated login role with `GRANT publication_broker TO <broker_login>` for inserting `publication_candidates`, `verified_release_authorizations`, and `publication_operations`.
3. **EIC Ed25519 Public Key Registration:**
   - Generate Ed25519 keypairs offline/in HSM/KMS. **Never** store private keys in PostgreSQL or repo files.
   - Insert only the SPKI PEM public key + metadata into `public.eic_signing_keys` via `eic_key_registry_admin`.
4. **Feature Flag & Runtime Safety:**
   - Keep `DRY_RUN=true` until Staging E2E verification with provisioned `publisher_worker` credentials passes and explicit release-owner authorization is granted.
   - Keep Cloudflare cron publication disabled until authorized.
