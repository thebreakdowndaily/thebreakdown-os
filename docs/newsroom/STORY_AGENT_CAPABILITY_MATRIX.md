---
title: The Breakdown — Story-Agent Capability Matrix (Phase 0)
date: 2026-12-30
source_of_truth: feature/ce-live-001-acceptance (NOT yet on main)
status: WORKING-TREE INVENTORY ONLY — NOT INTEGRATED INTO MAIN IN PR #221
---

# Story-Agent Capability Matrix

> **Branch Scope Warning (`PR #221`):**
> The source files inventoried below (`services/newsroom/agents/registry.ts` and `services/newsroom/skills/registry.ts`) exist on the separate working tree `feature/ce-live-001-acceptance` and were **excluded from PR #221** because they are not present on `origin/main`. This matrix documents those working-tree findings as context for a future, separately verified integration PR — it does **not** describe runtime code integrated into `main` by PR #221.

> **Key Forensic Finding — Registry Drift (Observed on `feature/ce-live-001-acceptance`):**
> 1. [`services/newsroom/agents/registry.ts`](../../services/newsroom/agents/registry.ts) registers **23 agents** (**10 legacy `agent-*` + 13 specialized v2 TB-NOS agents**). [`.agents/AGENTS.md`](../../.agents/AGENTS.md) only documents the 10 legacy agents.
> 2. **Skill-ID Drift:** `agents/registry.ts` assigns `requiredSkills` IDs that **do not match** [`services/newsroom/skills/registry.ts`](../../services/newsroom/skills/registry.ts) starting around `SK-15`–`SK-24` (e.g., `AdversarialReviewerAgent` references `SK-21`, which in `skills/registry.ts` is `untrusted-text-inspection` for `InvestigativeResearcherAgent`; `PublicationAgent` references `SK-23`, which in `skills/registry.ts` is `editorial-quality-evaluation` for `SeniorEditorAgent`).
> 3. **Universal Forbidden Operations (Enforced by `NewsroomPermissionGuard`):** Every agent is blocked from `direct_db_write`, `claim_self_approval`, `human_verification_creation`, `audit_record_forgery`, `source_snapshot_mutation`, `direct_story_publish`, `bypass_gate_evaluation`, `unbounded_network_crawl`, `secret_access`, `arbitrary_http_fetch`, and `mint_eic_authorization`.

---

## 1. Complete Registered Agent Inventory (23 Agents)

### A. Legacy 10 Newsroom Agents (`getAllAgents()`)

| Agent ID | Role | Preferred Model | Budget Ceiling | Timeout / Retries | Permitted Capabilities | Declared Skills (Drift Flag) | Primary Dependency |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- | :--- |
| `agent-assignment` | `AssignmentAgent` | `deterministic` | `$0.005` | `5s / 1` | `topic_intake`, `signal_clustering` | `SK-01` | `lib/editorial/eos/eos-assignments.ts` |
| `agent-research` | `ResearchAgent` | `gemini-3.8-flash` | `$0.020` | `15s / 1` | `query_generation`, `source_discovery` | `SK-02, SK-03` | `services/content-engine/research/evidence-harvester.ts` |
| `agent-source-acquisition` | `SourceAcquisitionAgent` | `deterministic` | `$0.010` | `20s / 1` | `document_acquisition`, `vault_archival` | `SK-04, SK-05` | `services/radar/collectors/security.ts` |
| `agent-evidence` | `EvidenceAgent` | `gemini-3.8-flash` | `$0.030` | `20s / 1` | `claim_extraction`, `quote_verification`, `evidence_checkpointing`, `citation_mapping` | `SK-06, SK-07, SK-08, SK-09` (⚠️ `SK-09` is contradiction-detection) | `services/content-engine/evidence/claim-extractor.ts` |
| `agent-investigation` | `InvestigationAgent` | `deterministic` | `$0.010` | `10s / 1` | `tabular_diffing`, `table_extraction` | `SK-10, SK-11` (⚠️ `SK-10` is corroboration-matching) | `services/radar/tables/diff-engine.ts` |
| `agent-fact-check` | `FactCheckAgent` | `deterministic` | `$0.020` | `10s / 1` | `contradiction_detection`, `corroboration_matching`, `audit_verification_check` | `SK-12, SK-13` (⚠️ `SK-12/13` are blueprint/narrative!) | `lib/editorial/audit-store.ts` |
| `agent-writing` | `WritingAgent` | `gemini-3.8-flash` | `$0.040` | `30s / 1` | `story_blueprinting`, `narrative_writing`, `block_compilation` | `SK-14, SK-15` (⚠️ `SK-15` is svg-standards!) | `services/content-engine/compilation/block-compiler.ts` |
| `agent-editorial-qa` | `EditorialQAAgent` | `deterministic` | `$0.010` | `5s / 1` | `editorial_gate_evaluation`, `quality_score_evaluation` | `SK-18` (missing `SK-17`) | `lib/editorial/publication-gate.ts` |
| `agent-visual-journalism` | `VisualJournalismAgent` | `deterministic` | `$0.010` | `5s / 1` | `svg_standards_validation`, `chart_math_verification`, `media_manifest_validation` | `SK-16, SK-17` (⚠️ `SK-17` is gold-standard!) | `lib/image-intelligence/graphics-engine.ts` |
| `agent-seo-geo` | `SEOGEOAgent` | `deterministic` | `$0.010` | `5s / 1` | `geo_attribution_scoring`, `structured_data_generation` | `SK-19, SK-20` | `lib/seo/geo-evidence.ts` |

### B. Specialized V2 TB-NOS Agents (`getSpecializedAgents()`)

| Agent ID | Role | Preferred Model | Budget Ceiling | Timeout / Retries | Permitted Capabilities | Declared Skills (Drift Flag) | Story Lifecycle Mapping |
| :--- | :--- | :--- | ---: | :--- | :--- | :--- | :--- |
| `agent-discovery` | `DiscoveryAgent` | `deterministic` | `$0.010` | `5s / 1` | `topic_intake`, `signal_clustering`, `query_generation` | `SK-01, SK-02` | `STORY_CREATED` / intake |
| `agent-story-strategist` | `StoryStrategistAgent` | `deterministic` | `$0.010` | `5s / 1` | `topic_intake`, `story_blueprinting` | `SK-01, SK-14` (⚠️ `SK-14` is block-compilation) | `STORY_CREATED` |
| `agent-investigative-researcher` | `InvestigativeResearcherAgent` | `gemini-3.8-flash` | `$0.020` | `15s / 1` | `query_generation`, `source_discovery`, `document_acquisition` | `SK-02, SK-03, SK-04` | `STORY_CREATED`, `STORY_DEVELOPMENT_DETECTED` |
| `agent-data-researcher` | `DataResearcherAgent` | `deterministic` | `$0.010` | `10s / 1` | `table_extraction`, `tabular_diffing` | `SK-05, SK-10, SK-11` (⚠️ drift) | `STORY_SOURCE_ADDED`, `STORY_EVIDENCE_UPDATED` |
| `agent-evidence-curator` | `EvidenceCuratorAgent` | `gemini-3.8-flash` | `$0.030` | `20s / 1` | `document_acquisition`, `vault_archival`, `claim_extraction`, `quote_verification`, `evidence_checkpointing`, `citation_mapping` | `SK-04, SK-06–09` (⚠️ drift) | `STORY_SOURCE_ADDED`, `STORY_EVIDENCE_UPDATED` |
| `agent-fact-checking` | `FactCheckingAgent` | `deterministic` | `$0.020` | `10s / 1` | `contradiction_detection`, `corroboration_matching`, `audit_verification_check` | `SK-12, SK-13` (⚠️ drift) | `STORY_SUBMITTED`, `STORY_CLAIM_DISPUTED` |
| `agent-investigative-writer` | `InvestigativeWriterAgent` | `gemini-3.8-flash` | `$0.040` | `30s / 1` | `story_blueprinting`, `narrative_writing`, `block_compilation` | `SK-14, SK-15` (⚠️ drift) | `STORY_CREATED`, `STORY_UPDATED` |
| `agent-adversarial-reviewer` | `AdversarialReviewerAgent` | `deterministic` | `$0.020` | `10s / 1` | `adversarial_critique` | `SK-21` (⚠️ `SK-21` is untrusted-text-inspection) | `STORY_SUBMITTED`, `STORY_REVIEWED` |
| `agent-visual-editor` | `VisualEditorAgent` | `deterministic` | `$0.010` | `5s / 1` | `svg_standards_validation`, `chart_math_verification`, `media_manifest_validation` | `SK-16, SK-17` (⚠️ drift) | `STORY_SUBMITTED`, `STORY_UPDATED` |
| `agent-seo-editor` | `SEOEditorAgent` | `deterministic` | `$0.010` | `5s / 1` | `geo_attribution_scoring`, `structured_data_generation` | `SK-19, SK-20` | `STORY_APPROVED`, `STORY_PUBLISHED` |
| `agent-senior-editor` | `SeniorEditorAgent` | `deterministic` | `$0.010` | `5s / 1` | `editorial_gate_evaluation`, `quality_score_evaluation` | `SK-18, SK-22` (⚠️ `SK-22` is claim-verification) | `STORY_REVIEWED` |
| `agent-publication` | `PublicationAgent` | `deterministic` | `$0.010` | `10s / 1` | `broker_publication_execution`, `post_publish_distribution` | `SK-23` (⚠️ `SK-23` is quality-evaluation) | `STORY_APPROVED` (requires pre-signed EIC auth) |
| `agent-monitoring` | `MonitoringAgent` | `deterministic` | `$0.010` | `10s / 1` | `source_drift_monitoring`, `geo_visibility_tracking`, `correction_trigger_evaluation` | `SK-24` (⚠️ `SK-24` is broker-publication) | `STORY_PUBLISHED`, `STORY_SOURCE_ADDED`, `STORY_CORRECTED`, `STORY_RETRACTED` |

---

## 2. Capability & Integration Coverage vs. Directive Target

| Capability Area | Current Status | Gap to Close in Phase 1–3 |
| :--- | :--- | :--- |
| **Assignment / Research / Acquisition / Evidence / Investigation** | Implemented & adapter-wrapped (`services/newsroom/adapters/index.ts`) | Bind to unified `CanonicalStoryContext` and persist structured Story Intelligence outputs per `canonical_story_id` + `story_version` |
| **Fact-Check / Adversarial Review / Senior Editor QA** | Implemented & fail-closed | Fix skill-ID drift; emit persisted `STORY_CLAIM_DISPUTED` / `STORY_REVIEWED` events |
| **Visual Journalism / SEO & GEO** | Implemented & adapter-wrapped | Connect post-publish SEO/GEO feedback back to the story intelligence workspace |
| **Publication Execution** | Implemented via `release-broker.ts` (Ed25519 human EIC auth required) | Keep human-in-the-loop invariant strictly locked |
| **Continuous Monitoring** | Implemented (`MonitoringAgent` + `services/monitoring/service.ts`) | Wire durable post-publish scheduler for live source drift & retraction checks |
| **Audience Intelligence / Analytics Agent** | **Not registered as an agent** (metrics exist in `app/api/analytics/*` and `app/api/v2/newsroom/metrics/route.ts`) | Evaluate adding read-only specialist or binding existing telemetry endpoint to Story Intelligence Layer |
| **Distribution Agent** | Partially inside `PublicationAgent` (`post_publish_distribution`) & `defaultDistributionPort` | Expand to include verified RSS/sitemap/search-index refresh + newsletter digest prep |
| **Reader-Facing Story AI ("Ask The Breakdown", `ELI15`, `30-Second Breakdown`)** | **Not implemented** (`app/api/ai/copilot/route.ts` is entity-only and trusts client context) | Build server-grounded, read-only public story Q&A with prompt-injection defense & zero access to internal newsroom records |

---

## 3. Required Immediate Fixes (Before Phase 1 Integration)

1. **Reconcile `SK-01`–`SK-24` IDs** between `services/newsroom/agents/registry.ts` and `services/newsroom/skills/registry.ts`, and add a Vitest invariant asserting every `agent.requiredSkills` entry exists and matches its intended `targetRole` / capability.
2. **Update `.agents/AGENTS.md`** to reflect all 23 registered agents (10 legacy + 13 specialized v2) rather than duplicating outdated YAML specs.
3. **Define `CanonicalStoryContext`** (split into `PublicStoryContext` and `InternalNewsroomStoryContext`) as the single read contract across agents, workspace APIs, and reader-facing AI.
4. **Verify live execution status** — note that `capabilityStatus: 'production_verified'` is currently hardcoded in `agents/registry.ts`; Phase 1 must verify each agent's live DB-persisted run and surface truthful runtime readiness in `/newsroom`.
