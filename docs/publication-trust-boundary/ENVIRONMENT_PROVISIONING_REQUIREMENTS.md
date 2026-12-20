# Environment Provisioning Requirements (P0.4 Update)

These prerequisites are **external** to the repository and were **NOT** modified during this task (Supabase Free-plan compatible; no paid services required):

1. **Dedicated `publisher_worker` Execution Login (out-of-band):**
   - Preserve `publisher_worker` and `publication_security_owner` as `NOLOGIN NOINHERIT`.
   - Provision one isolated `LOGIN NOINHERIT` role per environment (e.g. `publisher_worker_login`) and `GRANT publisher_worker TO publisher_worker_login`.
   - Supply its PostgreSQL DSN as `PUBLICATION_EXECUTOR_DATABASE_URL` **only** to the dedicated backend publication worker (never `NEXT_PUBLIC_*`, never PostgREST).
   - PostgREST `service_role`, `authenticator`, `anon`, and `authenticated` have **zero** membership or role-switch path to `publisher_worker`.
2. **Dedicated `phase6_runner` Execution Login (out-of-band):**
   - Preserve `phase6_evidence_writer` as `NOLOGIN NOINHERIT` (non-login privilege role).
   - Provision a separate, isolated `phase6_runner` `LOGIN NOINHERIT` role per environment and `GRANT phase6_evidence_writer TO phase6_runner`.
   - Supply its PostgreSQL DSN **only** to the machine evaluation service. `service_role`, `authenticator`, `anon`, and `authenticated` have **zero** membership or role-switch path to `phase6_evidence_writer` or `phase6_runner`.
3. **Separate Ed25519 Key Registries (NO key sharing across roles):**
   - **EIC Release Signing Keys (`public.eic_signing_keys`):** Generate offline/HSM/KMS Ed25519 keypairs for human Editors-in-Chief; insert SPKI public PEMs via `eic_key_registry_admin`. Never store private keys in PostgreSQL.
   - **Phase 6 Machine Attestation Keys (`newsroom.gsr_phase6_signing_keys`):** Generate a **distinct** Ed25519 keypair (`signer_role = 'phase6_machine_runner'`) for the machine runner; insert SPKI public PEMs via `phase6_key_registry_admin`. `fn_execute_publication` rejects any Phase 6 key sharing `key_id`, `public_key_fingerprint`, or `public_key_pem` with `public.eic_signing_keys`.
4. **Dedicated `publication_broker` LOGIN role (optional separate broker):**
   - Create an isolated `LOGIN NOINHERIT` role with `GRANT publication_broker TO <broker_login>` for inserting `publication_candidates`, `verified_release_authorizations`, and `publication_operations`.
5. **Feature Flag & Runtime Safety:**
   - Keep `DRY_RUN=true` until Staging E2E verification with provisioned `publisher_worker` + `phase6_runner` credentials passes and explicit release-owner authorization is granted.
   - Keep Cloudflare cron publication disabled until authorized.
