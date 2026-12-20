# Publication Security Test Report

**Date:** 2026-12-20  
**Worktree:** `C:\newsjack-content\tbos-p0-trust-boundary`  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Executed Verification

| Suite | Command | Result |
|---|---|---|
| Three-Path Trust-Boundary PG Suite | `npm run test:trust-boundary` | **PASS — 50 passed, 0 failed** (25 `PathA-Prod` + 25 `PathB-Staging`, including double-apply idempotency & real Ed25519 signing) |
| Static DDL Migration Audit | `npx tsx scripts/verify-migrations.ts` | **PASS — 44/44 files passed** |
| Canonical Broker Unit Tests | `npx vitest run tests/canonical-publication-broker.test.ts` | **PASS — 5/5 passed** |
| TypeScript | `npx tsc --noEmit` | **PASS — exit 0** |
| ESLint | `npm run check:lint -- --quiet` | **PASS — exit 0** |
| Dual-Path Migration Reconciliation | `npm run test:migration-reconciliation` | Executed in parallel (see task log / final reply) |

## Verified Adversarial Controls (Both Paths)

1. `authenticator` does NOT hold `publisher_worker` membership (legacy `031` closed).
2. `service_role` denied `EXECUTE` on `fn_execute_publication` and all retired RPCs (`fn_publish_scheduled_story_fenced`, `fn_autopilot_publish_story_fenced`, `fn_publish_story_with_audit`).
3. `service_role`, `postgres`, and `authenticated` cannot directly transition `stories.status` to `'published'`.
4. Content mutation clears `content_fingerprint` via `trg_stories_a_binding_guard`.
5. Wrong-key Ed25519 signature rejected (`23514`).
6. Valid `TB_AUTH_ED25519_V2` Ed25519 authorization executes atomically as `publisher_worker`, transitions `editorial_schedule`, writes 1 durable `publication_executed` audit row, and replays idempotently.
7. `consumed_release_authorizations` rejects `DELETE` (`28000`).
8. Reused consumed authorization rejected (`23505`).
9. Expired authorization rejected (`23514`).
