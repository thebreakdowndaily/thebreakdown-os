# Canonical Publication Architecture

## Sole Database Authority

```text
Authenticated editorial reviewers (Supabase Auth)
  -> Verified 7-phase GSR quorum + zero unresolved COI (`newsroom.gsr_review_events`)
  -> EIC Ed25519 signed release authorization (`TB_AUTH_ED25519_V2` / `V3`)
  -> Immutable publication candidate (`public.publication_candidates`)
  -> Durable publication operation (`public.publication_operations`)
  -> Dedicated publication broker (`publication_broker` / `lib/editorial/canonical-publication-broker.ts`)
  -> Restricted publisher worker (`publisher_worker` — dedicated PostgreSQL login, NOT PostgREST)
  -> public.fn_execute_publication(p_operation_id uuid) [owned by publication_security_owner]
  -> Single-transaction atomic publication, schedule transition, gate log & immutable audit
```

## Security Invariants

1. **Zero alternate publication paths:** `fn_publish_scheduled_story_fenced`, `fn_autopilot_publish_story_fenced`, `fn_publish_story_with_audit`, and `publish_story_atomic` are revoked and raise `ERRCODE 28000`.
2. **Hard trigger fence:** `trg_stories_b_publication_fence` and `trg_editorial_schedule_publication_fence` reject any transition to `'published'` unless `current_user = 'publication_security_owner'` and a matching row exists in `public.consumed_release_authorizations`.
3. **Content binding invalidation:** `trg_stories_a_binding_guard` clears `content_fingerprint` on any non-executor content mutation prior to publication and freezes published story content.
4. **Pure PL/pgSQL Ed25519:** `fn_verify_ed25519` verifies Ed25519 signatures over `TB_AUTH_ED25519_V2` / `V3` canonical payloads directly inside PostgreSQL against active, unrevoked, unexpired keys in `public.eic_signing_keys`. Private keys are **never** stored in PostgreSQL.
5. **Fail-closed application broker:** `executeCanonicalPublication()` requires a durable `operationId`, `DRY_RUN !== 'true'`, and a dedicated `PUBLICATION_EXECUTOR_DATABASE_URL` (`postgres://` or `postgresql://`) / executor instance. Missing credentials throw `CanonicalPublicationBrokerError` (`503`).
