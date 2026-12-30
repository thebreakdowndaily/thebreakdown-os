---
title: Story Event Architecture (Phase 1 Spec)
date: 2026-12-30
status: SPECIFICATION — NO CODE OR SCHEMA CHANGES APPLIED
canonical_source: lib/events/event-bus.ts & services/newsroom/workflow/end-to-end.ts
---

# Story Event Architecture

## 1. Current Baseline & Problem
The repository currently has **two disconnected event mechanisms**:
1. [`lib/events/event-bus.ts`](../../lib/events/event-bus.ts) — in-memory pub/sub (`MAX_HISTORY = 500`), zero persistence, zero retry, zero DLQ. Lost on serverless cold starts.
2. `newsroom.workflow_jobs` (used by [`services/newsroom/workflow/end-to-end.ts`](../../services/newsroom/workflow/end-to-end.ts)) — durable Postgres queue with `FOR UPDATE SKIP LOCKED` leasing, idempotency keys, retries, and dead-letter status.

## 2. Architecture Decision: Single Durable Queue
**Do not build a second orchestration system.** Route all story lifecycle events that trigger agent work through the existing `newsroom.workflow_jobs` durable queue. Keep in-memory `EventBus` strictly for ephemeral in-process UI/telemetry listeners.

## 3. Canonical Story Lifecycle Events

| Event | Trigger | Primary Subscribed Agents | Required Action |
| :--- | :--- | :--- | :--- |
| `STORY_CREATED` | CMS / intake creates story | `agent-assignment`, `agent-discovery`, `agent-story-strategist` | Scope Six Questions & research plan |
| `STORY_SUBMITTED` | Writer submits draft | `agent-fact-checking`, `agent-adversarial-reviewer`, `agent-visual-editor` | Verify claims, detect contradictions, validate media/SVG |
| `STORY_REVIEWED` | Review completed | `agent-senior-editor`, `agent-editorial-qa` | Evaluate 14 fail-closed gates & quality score |
| `STORY_APPROVED` | Human EIC signs Ed25519 auth | `agent-seo-editor`, `agent-publication` | Prepare JSON-LD; dispatch via `release-broker.ts` |
| `STORY_PUBLISHED` | Atomic publish commits | `agent-seo-geo`, `agent-monitoring` | Search/feed/sitemap refresh + register source drift watchers |
| `STORY_UPDATED` | Material revision saved | `agent-evidence-curator`, `agent-visual-editor`, `agent-seo-editor` | Re-verify changed claims/citations & refresh metadata |
| `STORY_CORRECTED` | Published correction added | `agent-monitoring`, `agent-seo-editor` | Append correction metadata & notify search/RSS |
| `STORY_RETRACTED` | Atomic retraction commits | `agent-monitoring`, `agent-seo-editor` | Ensure `RetractionTombstone`, `noindex`, sitemap removal |
| `STORY_SOURCE_ADDED` | New source archived | `agent-source-acquisition`, `agent-evidence-curator`, `agent-data-researcher` | SSRF-check, hash snapshot, extract claims/tables |
| `STORY_EVIDENCE_UPDATED` | Snapshot/hash mutates | `agent-investigation`, `agent-fact-checking` | Tabular/evidence diff + contradiction check |
| `STORY_CLAIM_DISPUTED` | Reader/editor disputes claim | `agent-fact-checking`, `agent-adversarial-reviewer` | Open escalation for human review (never auto-edit story) |
| `STORY_DEVELOPMENT_DETECTED` | Upstream watcher detects change | `agent-monitoring`, `agent-investigative-researcher` | Draft follow-up alert for newsroom inbox |

## 4. Reliability & Safety Guarantees
- **Idempotency key:** `story-evt:{event}:{canonical_story_id}:{story_version}:{payload_sha256}` — duplicate deliveries are no-ops.
- **Correlation ID:** Propagated across API → workflow job → `AgentTaskEnvelope.context.correlationId` → execution monitor logs.
- **Bounded retries & timeouts:** Inherit per-agent `executionPolicy` (`timeoutMs`, `maxRetries`, `backoffMs`).
- **Failure isolation:** One failing subscriber moves only its own job to `retry` / `dead_letter` without blocking publication or sibling agents.
- **Replay safeguard:** Replaying `STORY_PUBLISHED` or `STORY_APPROVED` never re-mints EIC authorization or re-executes `direct_story_publish`.

## 5. Database Migration Requirements
No new table is strictly required for Phase 2 — `newsroom.workflow_jobs` already supports `job_type`, `payload`, `idempotency_key`, `status` (`queued`/`running`/`completed`/`dead_letter`), `attempts`, and lease fields. Check `job_type` CHECK constraint before adding new event job types (any constraint change requires an approved migration).
