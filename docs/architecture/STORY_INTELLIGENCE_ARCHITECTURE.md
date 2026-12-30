---
title: Story Intelligence Layer Architecture (Phase 1 Spec)
date: 2026-12-30
status: SPECIFICATION — NO CODE OR SCHEMA CHANGES APPLIED
canonical_source: app/api/v2/newsroom/stories/[id]/workspace/route.ts
---

# Story Intelligence Layer Architecture

## 1. Design Goal
Give every published story a single, structured, versioned intelligence workspace — anchored on `canonical_story_id` + `story_version` — connecting all 7 intelligence dimensions to their originating agent execution, provenance, and verification status.

**Non-negotiable invariant:** Agent-generated outputs MUST NEVER be presented as independently verified facts. Every output carries `origin: 'agent' | 'human'`, `agentId`, `executionId`, `modelVersion`, `promptVersion`, `isMockResult`, and `verificationState`.

## 2. Seven Intelligence Dimensions (Built on Existing Workspace API)

| Dimension | Existing Backend Assets | Gap / Target Extension | Public Visibility |
| :--- | :--- | :--- | :--- |
| **1. Research** | `services/content-engine/research/`, `newsroom.workflow_steps` | Link research briefs & new developments directly to `canonical_story_id` | Internal only (except published citations) |
| **2. Evidence** | `newsroom.archived_artifacts`, `Story.sources` | Preserve SHA-256 hash & archive linkage across story versions | Public metadata only (no internal notes) |
| **3. Fact-Check** | `Story.claims`, `newsroom.claim_contradictions`, `auditRecords` | Surface verification status & correction recommendations per claim | Published status only; disputes internal until verified |
| **4. Investigative** | `services/radar/tables/diff-engine.ts`, `newsroom.document_mutations` | Track entity links, unresolved questions, and tabular diffs | Internal only |
| **5. Editorial** | `QualityBuilder`, `publication-gate.ts`, `newsroom.editorial_escalations` | Record quality score, missing context, right-of-reply status | Internal only |
| **6. Distribution** | `lib/seo/geo-evidence.ts`, `lib/seo/jsonld-story.ts`, `app/api/analytics/*` | Attach SEO metadata checks, internal links, and story telemetry | Internal only (rendered JSON-LD public) |
| **7. Visual** | `lib/image-intelligence/graphics-engine.ts`, `manifest.ts` | Store SVG CSP validation, chart math checks, visual asset approval | Approved rendered assets only |

## 3. UI Surfaces
- **Internal Newsroom:** Existing 5-tab workstation (`/newsroom/stories/[id]`, backed by `/api/v2/newsroom/stories/[id]/workspace`) — extend with Distribution & Visual summary cards.
- **Public Reader Surface:** Existing `/story/[slug]` Evidence Ledger, `answerSummary` (30-Second Breakdown), and approved visualizations — populated strictly via `PublicStoryContext`.

## 4. Database Migration Requirements
No new schema required to surface existing workspace tables. If persisting a dedicated `newsroom.story_intelligence_outputs` ledger for historical agent runs, author a new migration **only after explicit approval**.
