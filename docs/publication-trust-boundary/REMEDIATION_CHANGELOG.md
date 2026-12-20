# Remediation Changelog

- **Added** `supabase/migrations/20261220160000_canonical_publication_trust_boundary.sql`: canonical forward reconciliation migration unifying Production and Staging on `public.fn_execute_publication(uuid)` (`publication_security_owner` / `publisher_worker`), pure PL/pgSQL Ed25519 verifier, hard triggers, `gsr_review_events` unresolved-COI check, scoped non-`BYPASSRLS` RLS policies, legacy `031` `authenticator` revoke, and fail-closed neutralization of `fn_publish_scheduled_story_fenced`, `fn_autopilot_publish_story_fenced`, `fn_publish_story_with_audit`, and `publish_story_atomic`.
- **Added** `lib/editorial/canonical-publication-broker.ts`: fail-closed broker interface rejecting missing `operationId`, `DRY_RUN=true`, and missing dedicated `PUBLICATION_EXECUTOR_DATABASE_URL` credentials with zero `service_role` fallback.
- **Refactored** `services/editorial/schedule.ts` and `services/editorial/topic-autopilot.ts` to route publication through `executeCanonicalPublication()` instead of calling retired direct-publication RPCs.
- **Added** `tests/security/canonical-publication-trust-boundary.test.ts` (`npm run test:trust-boundary`) and `tests/canonical-publication-broker.test.ts` (registered in `vitest.config.js`).
- **Updated** `package.json` with `test:trust-boundary`.
- **Added** 7 architecture, audit, privilege, reconciliation, test, provisioning, and changelog docs under `docs/publication-trust-boundary/`.
