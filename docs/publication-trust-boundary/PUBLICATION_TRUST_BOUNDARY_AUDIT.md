# Publication Trust-Boundary Audit

**Date:** 2026-12-20  
**Base Commit:** `a6265900888d6780c374890db594d3a2e8435ff5` (PR #194 reconciled head)  
**Branch:** `fix/p0-canonical-publication-trust-boundary`

## Findings

| ID | File / Object | Function / Surface | Severity | Evidence | Remediation | Verification |
|---|---|---|---|---|---|---|
| PTB-001 | `supabase/migrations/20261218140000_*.sql`, `services/editorial/schedule.ts` | `public.fn_publish_scheduled_story_fenced` | CRITICAL | `SECURITY DEFINER` owned by `postgres`, `EXECUTE` granted to `service_role`, directly updates `public.stories.status = 'published'`. Bypasses `039` on Production; fails closed (`28000`) on Staging. | Replaced with fail-closed `ERRCODE 28000` stub; revoked from `PUBLIC, anon, authenticated, service_role, publisher_worker`; caller routed to `executeCanonicalPublication()`. | `npm run test:trust-boundary` PASS (50/50) |
| PTB-002 | `supabase/migrations/20261218140000_*.sql`, `services/editorial/topic-autopilot.ts` | `newsroom.fn_autopilot_publish_story_fenced` | CRITICAL | `SECURITY DEFINER` owned by `postgres`, `EXECUTE` granted to `service_role`, directly updates `public.stories.status = 'published'`. | Replaced with fail-closed `ERRCODE 28000` stub; revoked from `PUBLIC, anon, authenticated, service_role, publisher_worker`; caller routed to `executeCanonicalPublication()`. | `npm run test:trust-boundary` PASS (50/50) |
| PTB-003 | `supabase/migrations/031_publisher_worker_authenticator_grant.sql` | `GRANT publisher_worker TO authenticator` | HIGH | Allows PostgREST's `authenticator` role to hold `publisher_worker` membership. | Revoked `publisher_worker` from `authenticator` and `service_role` in `20261220160000`. | `npm run test:trust-boundary` PASS (50/50) |
| PTB-004 | `supabase/migrations/030_publisher_worker_rpc.sql` | `public.fn_publish_story_with_audit(uuid)` | HIGH | Legacy direct mutation RPC without candidate/Ed25519/GSR checks. | Replaced with fail-closed `ERRCODE 28000` stub; revoked from all roles. | `npm run test:trust-boundary` PASS (50/50) |
| PTB-005 | Staging live DB (`lvfovvidtowadmnggzzf`) | `public.publish_story_atomic(uuid,uuid,integer)` | MEDIUM | Live ACL granted `service_role=X/postgres` (blocked by `trg_stories_b_publication_fence`, still redundant surface). | Conditionally neutralized & revoked from `PUBLIC, anon, authenticated, service_role, publisher_worker`. | Verified via Staging `pg_proc.proacl` |
| PTB-006 | Production baseline (`014_editorial_calendar.sql`) | `public.publication_gate_log.operator_id` | MEDIUM | Missing column required by Staging `039` `fn_execute_publication`. | Added idempotent `ADD COLUMN IF NOT EXISTS operator_id TEXT`. | `npm run test:trust-boundary` PASS (`PathA-Prod`) |
| PTB-007 | Production baseline | `publication_security_owner` RLS policies | HIGH | `publication_security_owner` is non-`BYPASSRLS`; without scoped policies, atomic inserts into `publication_gate_log` fail with `42501`. | Added explicit scoped RLS policies for `publication_security_owner` on `stories`, `editorial_schedule`, `publication_gate_log`, `newsroom.gsr_review_events`. | `npm run test:trust-boundary` PASS (50/50) |
| PTB-008 | `20261220160000` draft | `newsroom.gsr_review_events` COI check | MEDIUM | Initial check referenced `conflict_of_interest`/`status`; actual schema uses `conflict_of_interest_declared`/`event_kind`/`superseded_event_id`. | Corrected query to match append-only GSR schema. | `npm run test:trust-boundary` PASS (50/50) |

**Non-bypassed controls:** `newsroom.fn_autopilot_claim_publish_run` remains active strictly for lease/claim fencing and never mutates `public.stories.status` to `'published'`.
