---
title: Canonical Story Context Contract (Phase 1 Spec)
date: 2026-12-30
status: SPECIFICATION — NO CODE OR SCHEMA CHANGES APPLIED
canonical_source: types/canonical.ts & app/api/v2/newsroom/stories/[id]/workspace/route.ts
---

# Canonical Story Context Contract

## 1. Purpose & Reuse Principle

Every published story is the single canonical intelligence object across the CMS, database, public pages, 23 registered newsroom agents, reader-facing AI, search, and distribution.

This specification **extends** [`types/canonical.ts`](../../types/canonical.ts) — it does **not** create a duplicate story model, database, or registry.

## 2. Two-Tier Permission-Scoped Projection

To prevent leaking confidential newsroom records, right-of-reply drafts, disputed claims, or internal editorial deliberations to public surfaces, story context construction MUST be split into two distinct types:

### A. `PublicStoryContext` (Strict Allowlist — Reader UI, SEO, Search, "Ask The Breakdown")
Allowed fields (only when `isCanonicalStoryPublic(story)` is `true` and `!story.retractedAt`):
- `canonical_story_id` (`Story.id`)
- `story_version` (`Story.version ?? 1`)
- `title`, `headline`, `summary`, `dek` (`Story.summary` / view model)
- `content` (compiled public `StoryBlock[]` only)
- `author` (public display name / verified author slug only)
- `published_at`, `updated_at`, `canonical_url`
- `categories`, `topics`, `entities`, `locations`
- `claims` (public verified/documented claims only — no internal audit notes)
- `sources` (public source URLs, titles, tiers, retrieval timestamps — no internal notes)
- `evidence_references` (publicly linked `evidenceId` / `archiveId` metadata only)
- `verification_status` (reader-facing `VerificationState`)
- `correction_history` (published corrections from `listPublishedCorrections(slug)`)
- `media_assets` (approved, non-placeholder media manifests only)
- `related_stories` (published public stories only)
- `answerSummary` / `openQuestions` (optional AEO fields)

**Structurally excluded from `PublicStoryContext`:** `notes`, `editorial_escalations`, `rightOfReply` drafts, `unpublished` claims, `auditRecords`, `workflow` transitions, `blockReason`, `authorId` internal UUIDs, `apiKeys`, and raw agent prompts/errors.

### B. `InternalNewsroomStoryContext` (Authenticated `guardIntelModule('newsroom')` & Agents)
Extends `PublicStoryContext` with:
- `cms_record_id`, `editor`, `editorial_status`, `publicationStatus`
- `provenance` (`contentFingerprint`, `manuscriptSha256`, `packageSha256`)
- `policy_version` (`Editorial Constitution v1.1`)
- `workflowRunId`, `integratedState`
- `claimAudits`, `contradictions`, `mutations`, `escalations`, `qualityReport`, `publicationGate`
- **Scoped by agent role:** Each agent only receives the subset required by its `permittedCapabilities` (enforced by `NewsroomPermissionGuard`).

## 3. Canonical Builder Boundary (Target Phase 2 Implementation)
- **Public builder:** Server-side only (`buildPublicStoryContext(slugOrId)`). Reader AI (`app/api/ai/copilot/route.ts`) MUST call this server-side and MUST reject client-supplied `context` payloads for story Q&A.
- **Internal builder:** Reuses `app/api/v2/newsroom/stories/[id]/workspace/route.ts` query logic as the single canonical owner.

## 4. Database Migration Requirements
**None required for initial DTO/projection layer.** Existing `stories`, `newsroom.workflow_runs`, `newsroom.editorial_escalations`, `newsroom.claim_contradictions`, `newsroom.document_mutations`, and `newsroom.archived_artifacts` tables already cover required fields. Any future persisted snapshot cache requires a separately approved migration.
