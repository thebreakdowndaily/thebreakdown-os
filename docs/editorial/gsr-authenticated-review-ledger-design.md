---
title: Authenticated Gold Standard Review Ledger — Design Proposal
status: proposed
owner: editorial + engineering
last_updated: 2026-12-12
related_issue: https://github.com/thebreakdowndaily/thebreakdown-os/issues/181
---

# Authenticated Gold Standard Review Ledger

## Status and scope

**Status: design proposal only. No runtime code, schema, RLS policy, database role, user account, or deployment is changed by this document.**

This proposal responds to [P0 #181](https://github.com/thebreakdowndaily/thebreakdown-os/issues/181). It defines the target trust model for reviewer identity, reviewer eligibility, assignments, per-phase decisions, quorum, immutability, and publication-time verification.

The proposal preserves the existing editorial checklist and constitution as the editorial authority. It does not reduce review criteria or fabricate missing approvals. Implementation must wait for:
1. Human editorial approval of the reviewer model and any interpretation of checklist conflicts.
2. Migration/source reconciliation tracked by [P0 #182](https://github.com/thebreakdowndaily/thebreakdown-os/issues/182).
3. A reviewed PostgreSQL migration plan for both the divergent staging and production histories.
4. Real reviewer onboarding and profile verification; no fixture users or invented reviewers.

## 1. Verified current-state findings

The following findings come from repository source inspection and read-only queries against the connected production and staging Supabase projects on 12 December 2026.

### 1.1 Current review metadata is not proof of human sign-off

- `public.stories.gold_standard_audit` is a JSONB field; `content_fingerprint` is a text field.
- `GoldStandardAuditRecord` stores one `auditorId`, `auditorName`, `auditorRole`, and `auditDate` per phase. It cannot represent the Phase 1 and Phase 2 quorums in the checklist.
- `validateGoldStandardAuditRecord()` validates structure, declared role strings when present, dates, author-independence against an optional `story.authorId`, and a content fingerprint. It does not resolve the auditor ID to an authenticated Supabase account, check a reviewer-profile assignment, or verify an individual reviewer signature. A missing declared role is not independently rejected by the current validator.
- `createValidGoldStandardAudit()` creates a fully passing fixture record with hard-coded auditor IDs and names. Production contains four GSR objects and 28 passed phase records; the 28 IDs match that fixture ID set, with only seven distinct IDs and no match to an active production `public.user_roles.user_id`.
- The current live `public.stories` table has a display-name `author` field and `updated_by`, but no `author_id`/authenticated author UUID. That prevents a reliable database-level author/reviewer independence comparison for historical story rows.
- No production reviewer-profile, reviewer-assignment, review-event, or sign-off tables/columns were found.

These facts do not establish who wrote the existing JSON records. They do establish that the current records do not prove authenticated human review.

### 1.2 Application access roles are not reviewer qualifications

The current `IntelRole` catalogue is `owner`, `managing_editor`, `editor`, `reporter`, `researcher`, `analyst`, `fact_checker`, and `guest`.

Production has one active editor and one active owner account. Staging has seven `user_roles` rows across owner, editor, reporter and guest roles, including one suspended editor. These are application-access roles, not proof that a person is an external scholar, MA History student, journalist, UPSC aspirant, or curious lay reader.

The existing server-side identity primitive, `getCurrentPrincipal()`, obtains the user from Supabase Auth and resolves the server-side `user_roles` row. This is a suitable identity foundation for a sign-off action, but the app role alone is insufficient to determine review eligibility.

### 1.3 Separate legacy and final-release signing mechanisms

- Staging's legacy `newsroom.editorial_approvals` uses a shared HMAC verification mechanism. It does not provide individual per-reviewer non-repudiation; none of its 140 inspected rows was currently usable.
- Staging's newer Ed25519 EIC release-authorization model is a separate final-release control. Its EIC key registry and verified-release-authorization table had no registered keys/active authorizations at the time of inspection.
- Neither mechanism constitutes seven independently authenticated, phase-specific reviewer decisions.

### 1.4 A demonstration service must not be treated as approval evidence

`services/editorial/gold-standard-audit.service.ts` contains a Chapter 1 audit routine with hard-coded passing phases, a fixed auditor identifier, and a fixed signature-like string. The reviewed Chapter 1 editorial document separately records that Expert Review and Reader Review were not conducted.

No production call site for this service was confirmed in the reviewed repository search. This proposal therefore does not claim it wrote the production JSON field. It must remain a demonstration/template and must never be accepted as proof of real sign-off.

## 2. Editorial requirements the model must preserve

The normative source is the Editorial Review Checklist and Editorial Constitution Article XI. This design does not change their criteria.

| Phase | Required evidence / participant | Identity and quorum rule |
|---|---|---|
| 1 — Expert Review | Subject-matter assessment of accuracy, fairness and completeness | Minimum two independently verified experts from different disciplinary or interpretive perspectives |
| 2 — Reader Review | Confusion-point reports, not satisfaction ratings | Four distinct people: UPSC aspirant, MA History student, journalist, curious layperson |
| 3 — Evidence Audit | Independent claim/source verification | Fact-checker who is not the writer |
| 4 — Bias Audit | Bias review | Editor who is not the writer |
| 5 — Visual Audit | Provenance, legality, pedagogical purpose and accessibility review | Reviewer eligibility to be explicitly assigned and verified; current checklist does not name a single mandatory role |
| 6 — Knowledge Density Audit | Automated metrics and manual/editor review | Preserve both automated evidence provenance and an authenticated editor review; do not create a synthetic human |
| 7 — Defensibility Audit | Defensibility of major interpretive claims | Editor-in-Chief sign-off |

### 2.1 Checklist/handbook wording conflict

The checklist says all seven phases must pass before a chapter is marked Published. The Gold Standard Handbook describes Phase 4 as the “Mandatory Approval Stage” before the Published transition. This design takes the stricter, explicit seven-phase checklist as the release gate and records the wording conflict for editorial authority to resolve. Engineering must not silently reinterpret either document.

The existing checklist also includes a Reviewer Sign-Off table with a line for Editor-in-Chief Approval. The application model must represent the actual participants and evidence, not simply copy a signed name into that table.

## 3. Target data model

Use the existing canonical story as the subject of review. Do not create a second story/content database. Add a dedicated review subsystem with separately governed identity/qualification, assignment, and immutable event records.

Names below are logical design names, not approved SQL table names or an executable migration.

### 3.1 Reviewer profile

A reviewer profile is distinct from the person's application role.

Proposed fields:
- Stable profile ID.
- Supabase Auth user UUID.
- Profile type: `external_expert`, `upsc_aspirant`, `ma_history_student`, `journalist`, `curious_layperson`, `fact_checker`, `editor`, `visual_reviewer`, or `editor_in_chief` as appropriate.
- Verified expertise/discipline or reader perspective, where relevant.
- Verification state: `pending`, `active`, `suspended`, or `revoked`.
- Verification method and a restricted evidence reference (not raw identity documents or secrets in the review ledger).
- Approving actor UUID and approval timestamp.
- Created/updated timestamps and revocation metadata.

Rules:
- One Auth account may have multiple verified reviewer profiles only when each profile is independently justified and approved. A single account must never be counted twice toward a quorum that requires distinct people.
- Profile type is not self-declared by a client payload. An authorized editor verifies and approves the profile.
- A reviewer account must exist, be active, and have an active approved profile at assignment and at publication verification.
- Suspended/revoked users or profiles cannot submit new decisions. Their earlier events remain preserved but must be evaluated according to the revocation policy approved by editorial governance.
- Do not extend `IntelRole` with reader/expert credentials. Keep application permissions and editorial qualifications separate.

### 3.2 Review assignment

An assignment binds one authenticated reviewer profile to one story, one phase, and one exact story version.

Proposed fields:
- Assignment UUID.
- Story UUID and phase ID.
- Reviewer profile ID and Auth user UUID snapshot.
- Assigning editor Auth UUID.
- Exact content fingerprint and story version at assignment.
- Assignment status/event reference and timestamps.
- Optional expiry, conflict-of-interest disclosure reference, and assignment rationale.

Rules:
- An assignment cannot be accepted or completed by a different Auth user.
- A reviewer cannot review their own authored story in any phase that requires independence.
- Phase 1 and Phase 2 require distinct Auth user IDs, not merely different profile labels.
- Assignments are bound to a specific content fingerprint/version. If the story changes, the outstanding assignments become stale and the affected phases must be reviewed again.
- Assignment creation/revocation should itself be auditable. Prefer append-only assignment events over mutating historical assignment facts.

### 3.3 Append-only review event ledger

Each human review decision is an immutable event.

Proposed event fields:
- Event UUID and assignment UUID.
- Story UUID, phase ID and checklist version.
- Authenticated reviewer UUID derived from the verified request identity.
- Reviewer profile ID and verified profile snapshot/version.
- Exact story fingerprint and version reviewed.
- Decision: `pass`, `fail`, or `revision_required`.
- Structured criterion responses, with each No accompanied by the required explanation.
- Reviewer notes and conflict-of-interest declaration/reference.
- Server-generated timestamp.
- Event kind: `submitted`, `superseded`, `revoked`, or an equivalent explicit event type.
- Superseded/revoked event reference and reason where applicable.
- Optional cryptographic signature metadata if individual reviewer keys are adopted in a later, separately reviewed design.

Rules:
- The actor UUID is derived server-side from Supabase Auth; client payloads cannot choose `reviewer_user_id`, `auditorId`, role, name, timestamp, fingerprint, or approval summary.
- Review events are append-only. Corrections, changed decisions, revocation, re-review, and content drift create new events; historical decisions are never overwritten or deleted.
- Enforce uniqueness/idempotency for a review submission so network retries cannot create duplicate accepted decisions.
- The server records criterion details and notes exactly as submitted, with size/format validation and secure output encoding.
- A stored event is an authenticated accountability record. **Supabase Auth plus an append-only database row is not, by itself, a cryptographic digital signature or non-repudiation proof.** Do not describe it as Ed25519/HMAC signed.
- If The Breakdown requires cryptographic non-repudiation for every reviewer, add individually provisioned reviewer signing keys, key ownership proof, rotation/revocation, per-event signatures, and independent verification in a separate approved cryptographic design. A shared HMAC secret is not an acceptable substitute.

### 3.4 Story author identity

A verified author identity is required for independence checks.

Proposed change:
- Add a stable authenticated author UUID to the canonical story record for new stories and bind it at creation to the verified Auth principal.
- Keep the existing display-name `author` field for attribution/presentation.
- For historical stories, do not infer an Auth UUID from a display-name string. Require an authorized, auditable mapping or treat the author's authenticated identity as unknown and fail closed for independence-dependent approvals until resolved.

This requires a separately reviewed schema migration after the migration-history work in #182 is resolved.

### 3.5 Legacy JSON compatibility

The existing `gold_standard_audit` JSON may remain temporarily as a read-only display/projection during migration.

- It is not the authority for a new approval.
- Legacy JSON with fixture IDs or no event references must be labelled `legacy_unverified` or equivalent.
- Never convert legacy names, fixture IDs, dates, or fixed signature strings into authenticated review events.
- A projection may be generated from verified ledger events for existing UI/API consumers, but callers must not write the projection as the source of truth.
- Existing stories with legacy-only audits require genuine re-review before they can satisfy the new publication gate.

## 4. Authorization and database trust boundary

### 4.1 Authenticated submission path

The server-side action must:
1. Authenticate the caller using the verified Supabase Auth user (the existing `getCurrentPrincipal()` foundation).
2. Reject demo mode, test principals, missing users, suspended users, and absent/inactive `user_roles` records for any live sign-off.
3. Load the assignment and reviewer profile server-side.
4. Confirm the authenticated user owns the assignment and that the profile is active, verified, phase-eligible and not revoked.
5. Load the canonical story from the database and compute/verify the exact current fingerprint/version server-side.
6. Validate every criterion response and phase decision against the current checklist version.
7. Insert one immutable event using the authenticated identity, server timestamp, and database-derived review context.
8. Return only the persisted event/result.

Never rely on `getSession()` alone as proof of an authenticated user for a privileged write; verify the user server-side. Never accept client-supplied auditor IDs, role claims, reviewer names, timestamps, signatures, fingerprints or `passed=true` summary booleans.

### 4.2 RLS and SQL boundary

The final SQL design must be reviewed against the exact current Postgres migration chain and project-specific grants before implementation.

Required controls:
- Direct client UPDATE/DELETE of reviewer profiles, assignments and event history is prohibited.
- Reviewer profiles and assignments are visible only to authorized reviewers/editors according to explicit policies.
- Event submission uses a narrowly scoped authenticated path that derives `auth.uid()` at the database boundary (or a separately reviewed server-verified assertion design). Do not pass a caller-chosen user ID into a privileged SECURITY DEFINER function.
- Any SECURITY DEFINER function must pin `search_path`, use schema-qualified object references, validate current role/profile/assignment, reject invalid state transitions, and have EXECUTE revoked from PUBLIC/anon and granted only to the intended role.
- Service-role access bypasses RLS; do not treat it as proof of caller identity. If server code uses a service-role client, it must verify an authenticated principal and must never trust a caller-supplied identity. Prefer user-scoped authenticated execution for sign-off submission where feasible.
- Event update/delete protection must be enforced at the database privilege/trigger/RPC boundary, not only in UI code.

## 5. Phase verification and quorum

The publication verifier derives pass/fail from the events and assignments. It does not trust `overallPassed`, `completedPhasesCount`, JSON booleans, a caller-provided reviewer role, or an AI-generated report.

### Phase 1 — Expert Review
- At least two distinct active, verified external-expert profiles.
- Two distinct Auth user IDs.
- Distinct approved disciplines or interpretive perspectives, not just two aliases for the same person.
- Every required criterion in the current checklist passes, or the documented exception has the required EIC acceptance.
- Expert disagreement is preserved and documented; quorum does not imply unanimity where the checklist permits documented EIC-accepted issues.

### Phase 2 — Reader Review
- Four distinct active, verified people, one per required profile: UPSC aspirant, MA History student, journalist, curious layperson.
- Four distinct Auth user IDs.
- Each report addresses confusion points, not satisfaction; all confusion points and resulting revisions/justifications are recorded.
- Do not count one person under multiple profiles.

### Phase 3 — Evidence Audit
- One active, verified fact-checker profile.
- Reviewer is not the authenticated author.
- Every criterion passes; any failure blocks progression.

### Phase 4 — Bias Audit
- One active, verified editor profile.
- Reviewer is not the authenticated author.
- Minimum 10/12 Yes; the two No items and explanation must be accepted by the EIC as the checklist specifies.

### Phase 5 — Visual Audit
- One assigned, active reviewer profile authorized for visual review.
- Every checklist criterion passes; no implicit role or name-based inference.

### Phase 6 — Knowledge Density Audit
- Machine-generated metrics are stored as machine evidence with job/run ID, tool/rule-set version, execution time, output/artifact digest and exact story fingerprint/version.
- The editor review portion is a separate authenticated human event.
- A system job is never represented as a human reviewer or given a fabricated auditor ID.

### Phase 7 — Defensibility Audit
- One active EIC-eligible profile, independent of the writer.
- All ten checklist criteria pass.
- The Phase 7 human review event is distinct from any final cryptographic release authorization.

### EIC final release authorization

The existing Ed25519 EIC final-release mechanism remains a separate last-release control. It does not replace the seven-phase review ledger. A successful GSR quorum is necessary but not sufficient for release if the final EIC authorization is required by the release policy.

## 6. Publication-time verification

At the canonical publication boundary, the server re-evaluates the current story rather than accepting a previously computed JSON summary.

The verifier must confirm, in one consistent transaction or a concurrency-safe snapshot:
1. The current story version/fingerprint matches the reviewed version for every required assignment/event.
2. All reviewer profiles are currently active/verified and phase-eligible.
3. Every assignment is valid and has an accepted event by its assigned authenticated user.
4. No required event has been revoked or superseded without a replacement pass event.
5. Author/reviewer independence is satisfied using stable Auth UUIDs, not display-name comparisons.
6. Phase 1 and Phase 2 quorum/diversity requirements are met.
7. All required phase-specific checklist criteria and pass conditions are met.
8. Phase 6 automated evidence corresponds to the exact current story version and approved rule-set/run.
9. Phase 7 EIC sign-off is valid.
10. Any separate final EIC cryptographic release authorization is verified where required by the active release policy.

If the database, profile lookup, event ledger, fingerprint verification, or authorization service is unavailable, the publication gate fails closed. No direct database RPC or scheduler fallback may publish without the canonical verifier.

## 7. Content changes, revocation, and concurrency

- A change to any field covered by the editorial content fingerprint invalidates approvals bound to the prior fingerprint/version.
- An edit does not delete old events; it creates a new story version and causes re-review for affected phases.
- Revoking a reviewer/profile or assignment creates a durable revocation event; publication-time verification must re-check current active state.
- Two concurrent reviewers submitting the same assignment must not create two accepted terminal decisions. Use an assignment-state compare-and-set or database uniqueness/idempotency control.
- A retry of the same request must return the original persisted event when the idempotency key matches.
- A reviewer may not revoke or edit another reviewer's event. Authorized editors can supersede/revoke through a separate auditable action with a reason.

## 8. Rollout plan (no live changes authorized here)

1. **Editorial decision:** approve the reviewer profile types, evidence standards, quorum rules, handling of exceptions, and the checklist/handbook Phase 4 wording conflict.
2. **Migration reconciliation:** resolve #182 before introducing any new Postgres migration number or promoting staging changes.
3. **Schema and RLS PR:** implement reviewer profiles, assignments, append-only events, author UUID binding and database-level immutability in a new reviewed migration. Apply to an isolated test DB first.
4. **Server action PR:** add authenticated reviewer onboarding/approval, assignment and event-submission paths using verified principals.
5. **Validator PR:** add a ledger-backed GSR verifier and adversarial tests. Keep the legacy JSON read-only and fail closed for unverified legacy records once enforcement is enabled.
6. **Staging pilot:** onboard actual reviewers; do not use fake users or fixtures. Test one representative story with real independent reviewers.
7. **Editorial acceptance:** verify every phase's criteria, diversity, conflict declarations and EIC release path.
8. **Production promotion:** prepare an object-level migration diff and recovery plan; production migration/deployment requires separate explicit authorization.
9. **Scheduler release:** only after the live canonical verifier has passed an independently reviewed pilot may the scheduler move beyond read-only preflight. This document does not authorize that transition.

## 9. Required adversarial tests

### Identity and eligibility
- Missing or invalid Auth identity.
- Suspended user, deleted Auth user, inactive/revoked reviewer profile.
- User claims another reviewer UUID or profile type in the payload.
- User with an allowed application role but no approved reviewer profile.
- Assignment belongs to another authenticated user.
- Author attempts to review their own story.
- Same person tries to satisfy multiple Phase 1 or Phase 2 slots.

### Quorum and criteria
- One Phase 1 expert only; two experts with the same profile/person/perspective.
- Missing each of the four Phase 2 profile types; duplicate person using two profile types.
- Phase 3 fact-checker is the author.
- Phase 4 bias score below 10/12 or unaccepted No items.
- Phase 5 incomplete provenance/license/alt-text/purpose.
- Phase 6 automation record absent, wrong run, wrong ruleset, or wrong story fingerprint; missing human editor review.
- Phase 7 reviewer is not an active EIC profile or story author.

### Immutability and integrity
- Direct event UPDATE/DELETE attempt.
- Revoked/superseded event counted as current approval.
- Content changed after sign-off.
- Checklist version changed after sign-off.
- Altered fingerprint, fabricated timestamp, future timestamp, duplicate event, replayed idempotency key.
- Reviewer profile revoked after signing but before publication.
- Missing database, auth, profile, or ledger service.

### Publication boundary
- Legacy JSON-only GSR cannot pass the ledger-backed gate.
- Service/demo fixture certificate cannot pass as a human review.
- Synthetic scheduler principal cannot create reviewer events or count as a reviewer.
- Direct RPC fallback, unauthenticated route, or stale cached projection cannot publish.
- Valid GSR still fails when a required separate EIC final-release authorization is absent.

## 10. Explicit non-goals and unresolved decisions

- This document does not add new reviewer users, authenticate outside experts, verify reader credentials, or create fictional evidence.
- It does not change the Editorial Constitution or reduce checklist criteria.
- It does not decide whether individual reviewer events must carry Ed25519 signatures in the first release. Supabase Auth identity and append-only storage provide attributable audit events, not cryptographic non-repudiation.
- It does not reuse the legacy shared HMAC mechanism as an individual signature system.
- It does not replace the separate EIC final-release authorization.
- It does not modify production/staging schema, data, roles, secrets, deployments, Worker configuration or Cron triggers.

## 11. Acceptance criteria for implementation

- A reviewer identity and phase eligibility are verifiable from an Auth user ID and owner-approved active reviewer profile.
- All review events are immutable and linked to the exact story version/fingerprint.
- Phase 1 and Phase 2 quorum can be represented and enforced exactly as the checklist requires.
- Remaining phases have explicit authenticated or machine-provenance evidence.
- The publication verifier checks all current events and active assignments; it does not trust JSON summary booleans.
- Legacy fixture-based GSR records are not silently upgraded or accepted.
- RLS, RPC grants, author identity, reviewer independence, revocation, content drift, concurrency, and failure modes have adversarial tests.
- A real staging pilot with real reviewers passes before any production rollout.
- #181 is closed only after the implementation and independent editorial/security review are accepted.

## 12. Related records

- [P0 #181 — authenticated reviewer identities](https://github.com/thebreakdowndaily/the-breakdown-os/issues/181)
- [P0 #182 — staging migration/source reconciliation](https://github.com/thebreakdowndaily/the-breakdown-os/issues/182)
- [PR #180 — safe-by-default scheduled publisher](https://github.com/thebreakdowndaily/the-breakdown-os/pull/180)
- [PR #183 — staging SQL provenance archive](https://github.com/thebreakdowndaily/the-breakdown-os/pull/183)
- [Editorial Review Checklist](./editorial-review-checklist.md)
- [Editorial Constitution](./editorial-constitution.md)
- [ADR-0003 — Editorial State Machine & Gold Standard Review](../adr/0003-editorial-state-machine.md)
- [ADR-0005 — Cryptographic Immutable Claim Versioning](../adr/0005-versioning-strategy.md)

**Decision request:** Editorial and engineering owners should review and approve this design before an implementation PR or schema migration is created.
