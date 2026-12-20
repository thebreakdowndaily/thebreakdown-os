# Canonical Publication Architecture (P0.4 Update)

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
  -> Restricted publisher worker (`publisher_worker` — assumed only by isolated login, NOT PostgREST)
  -> public.fn_execute_publication(p_operation_id uuid) [owned by publication_security_owner]
  -> Single-transaction atomic publication, attestation & authorization consumption, gate log & immutable audit
```

## Security Invariants

1. **Zero alternate publication paths:** `fn_publish_scheduled_story_fenced`, `fn_autopilot_publish_story_fenced`, `fn_publish_story_with_audit`, and `publish_story_atomic` are revoked and raise `ERRCODE 28000`.
2. **Hard trigger fence & full 17-key candidate binding:** `trg_stories_b_publication_fence` and `trg_editorial_schedule_publication_fence` reject any transition to `'published'` unless `current_user = 'publication_security_owner'`; `fn_execute_publication` recomputes SHA-256 over the stored UTF-8 `canonical_payload` bytes, requires all 17 canonical keys (`CANONICAL_CANDIDATE_KEYS`), rejects unknown keys, and compares every persisted story column against the candidate JSON.
3. **Trusted Phase 6 machine provenance:** `phase6_evidence_writer` stays `NOLOGIN NOINHERIT` (assumed out-of-band only by isolated `phase6_runner`). Every publication requires an unconsumed, unexpired `TB_P6_ATTEST_ED25519_V1` Ed25519 attestation signed by an active `newsroom.gsr_phase6_signing_keys` key strictly separated from `public.eic_signing_keys`.
4. **Closed pure PL/pgSQL Ed25519 verifiers:** `fn_verify_ed25519` and helpers are revoked from `PUBLIC`, `anon`, `authenticated`, `authenticator`, `service_role`, `publication_broker`, and `publisher_worker`. Private keys are **never** stored in PostgreSQL.
5. **Fail-closed application broker:** `executeCanonicalPublication()` requires a durable `operationId`, `DRY_RUN !== 'true'`, and a dedicated `PUBLICATION_EXECUTOR_DATABASE_URL` / executor instance. Missing credentials fail closed (`503`).
