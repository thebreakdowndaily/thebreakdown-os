# Canonical Publication Architecture (P0.4.6 / IR-006 Update)

## Sole Database Authority

```text
Authenticated editorial reviewers (Supabase Auth)
  -> Verified 7-phase GSR quorum + rubric criteria + zero unresolved COI (`newsroom.gsr_review_events`)
  -> Isolated `phase6_runner` login assumes `phase6_evidence_writer` (`NOLOGIN NOINHERIT`)
     and persists Ed25519-signed `TB_P6_ATTEST_ED25519_V1` machine attestation (`newsroom.gsr_phase6_machine_evidence`)
     verified against separate `newsroom.gsr_phase6_signing_keys`
  -> EIC Ed25519 signed release authorization (`TB_AUTH_ED25519_V2` / `V3`, `public.eic_signing_keys`)
  -> Immutable 17-key canonical publication candidate (`public.publication_candidates`)
  -> Durable publication operation (`public.publication_operations`)
  -> Dedicated publication broker (`publication_broker` / `lib/editorial/canonical-publication-broker.ts`)
  -> Restricted publisher worker (`publisher_worker` — assumed only by isolated `publisher_worker_login`, NOT PostgREST)
  -> public.fn_execute_publication(p_operation_id uuid) [owned by publication_security_owner]
  -> Single-transaction atomic publication, attestation & authorization consumption, gate log & immutable audit
```

## Exact Allowed Role Graph (IR-001 / IR-003 / IR-005 / IR-006)

Only four `LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS` identities may hold non-superuser `pg_auth_members` edges into the five protected `NOLOGIN NOINHERIT` trust-boundary roles (with `admin_option=false`, `inherit_option=false`, `set_option=true` on PostgreSQL 16+):
- `publisher_worker_login` → `publisher_worker`
- `phase6_runner` → `phase6_evidence_writer`
- `eic_key_registry_admin_login` → `eic_key_registry_admin`
- `phase6_key_registry_admin_login` → `phase6_key_registry_admin`

Protected roles (`publisher_worker`, `publication_security_owner`, `eic_key_registry_admin`, `phase6_evidence_writer`, `phase6_key_registry_admin`) hold **zero** outgoing memberships, dedicated logins hold **only** their single documented membership (no `pg_read_all_data`, `service_role`, or intermediate roles), and non-superuser migration roles (`postgres` / `current_user`) are permitted **only** `publication_security_owner` (DDL ownership) or `CREATEROLE` admin-only edges (`inherit_option=false, set_option=false`) on the other 4 protected roles (`SET` and `USAGE` forbidden). Unauthorized incoming edges owned by uninherited grantors fail closed transactionally (`P0001`) with explicit out-of-band remediation rather than failing with unguarded `42501` or `2BP01` errors.

**Active Execution Guard:** `public.fn_execute_publication(uuid)` rejects `postgres`, `supabase_admin`, and PostgREST roles by `session_user`, and on PostgreSQL 16+ requires `pg_has_role(session_user, 'publisher_worker', 'SET') OR pg_has_role(session_user, 'publisher_worker', 'USAGE')` (preventing a `CREATEROLE` migration role holding only `ADMIN OPTION` + inherited `publication_security_owner` from invoking publication).

## Canonical Ed25519 Key Fingerprint Definition (IR-002)

- Both `public.eic_signing_keys` and `newsroom.gsr_phase6_signing_keys` enforce `canonical_key_fingerprint = lower(encode(sha256(raw_32_byte_ed25519_public_key), 'hex'))` via `public.fn_ed25519_canonical_fingerprint(public_key_pem)`.
- SPKI PEM decoding requires valid `-----BEGIN PUBLIC KEY-----` / `-----END PUBLIC KEY-----` markers, exact 44-byte DER length, exact Ed25519 ASN.1 SPKI prefix `302a300506032b6570032100`, and valid Ed25519 curve-point decompression (`fn_ed25519_point_decompress`).
- Both `BEFORE INSERT OR UPDATE` guard triggers and `fn_execute_publication(uuid)` independently validate SPKI keys, stored fingerprints, and canonical 32-byte key separation across `public.eic_signing_keys` and `newsroom.gsr_phase6_signing_keys` (preventing reuse across CRLF/LF or PEM wrapping variations).

## Security Invariants

1. **Zero alternate publication paths:** `fn_publish_scheduled_story_fenced`, `fn_autopilot_publish_story_fenced`, `fn_publish_story_with_audit`, and `publish_story_atomic` are revoked and raise `ERRCODE 28000`.
2. **Hard trigger fence & full 17-key candidate binding:** `trg_stories_b_publication_fence` and `trg_editorial_schedule_publication_fence` reject any transition to `'published'` unless `current_user = 'publication_security_owner'`; `fn_execute_publication` recomputes SHA-256 over the stored UTF-8 `canonical_payload` bytes, requires all 17 canonical keys (`CANONICAL_CANDIDATE_KEYS`), rejects unknown keys, and compares every persisted story column against the candidate JSON.
3. **Trusted Phase 6 machine provenance:** `phase6_evidence_writer` stays `NOLOGIN NOINHERIT` (assumed out-of-band only by isolated `phase6_runner`). Every publication requires an unconsumed, unexpired `TB_P6_ATTEST_ED25519_V1` Ed25519 attestation signed by an active `newsroom.gsr_phase6_signing_keys` key whose canonical 32-byte key material is strictly distinct from `public.eic_signing_keys`.
4. **Closed pure PL/pgSQL Ed25519 verifiers:** `fn_verify_ed25519` and helpers (including `fn_ed25519_canonical_fingerprint`) are revoked from `PUBLIC`, `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, and `publisher_worker`. Private keys are **never** stored in PostgreSQL.
5. **Fail-closed application broker:** `executeCanonicalPublication()` requires a durable `operationId`, `DRY_RUN !== 'true'`, and a dedicated `PUBLICATION_EXECUTOR_DATABASE_URL` / executor instance. Missing credentials fail closed (`503`).
