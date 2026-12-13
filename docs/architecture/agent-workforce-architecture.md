---
title: The Breakdown OS Agent Workforce Architecture
status: proposed
owner: product-and-engineering
last_updated: 2026-12-09
---

# The Breakdown OS Agent Workforce Architecture

## Purpose and implementation boundary

This design coordinates specialist roles across newsroom, publishing, audience intelligence, reader revenue, business operations, partnerships, product and platform reliability.

Repository inspection found an existing newsroom agent library, OpenCode registries/workflows, monitoring and analytics definitions, and a durable topic-to-publication autopilot. The canonical topic autopilot explicitly requires human approval before publication. The app README still describes its in-app AI layer as deterministic with no LLM runtime dependency, and package.json does not declare an LLM agent SDK.

This branch therefore installs **agent definitions, output contracts, routing/workflow configuration, host commands and governance**. It does not activate background agents, connect credentials, create an app control panel, or prove that a compatible host has executed the definitions. Host execution and production runtime integration are later gates.

## Workforce map

### Control tower
- `chief-of-staff-agent`: intake, routing, dependencies, priorities, handoffs and decision memo. Coordinates; does not author journalism or make editorial decisions.
- `business-operations-agent`: operating cadence, SOPs, capacity, bottlenecks, action register and operational risks.

### Existing newsroom and publishing specialists
Research, source verification, fact-checking, entity extraction, timelines, knowledge modelling, editorial thinking, story architecture, writing, editorial review, legal-risk spotting, visual intelligence, website preparation, publishing asset preparation, SEO, source monitoring, analytics, memory and knowledge graph. Their definitions are in `.opencode/agents/` and existing registry. The Editor-in-Chief remains a human governance function.

### Audience and reader revenue
- `audience-insights-agent`: aggregated reader behaviour, retention, demand and feedback.
- `audience-growth-agent`: ethical discovery and measurable distribution experiments.
- `membership-revenue-agent`: reader value proposition, tiers, pricing experiments, renewals and churn.
- `reader-support-agent`: support triage, corrections routing and response drafts.

### Business, product and platform
- `finance-cfo-agent`: actuals, unit economics, cash, runway, budgets and forecasts.
- `partnerships-agent`: sourced institutional opportunities and non-binding proposals.
- `product-strategy-agent`: product requirements, experiments, acceptance criteria and priorities.
- `risk-compliance-agent`: legal, privacy, contractual, security and reputational risk spotting; not legal counsel.
- `platform-operations-agent`: CI, uptime, incidents, security evidence and remediation reports.

## Workflows added
1. `business-weekly-review`: audience insights → CFO → membership → operations → Chief of Staff.
2. `audience-insights`: reader analysis → growth experiments → Chief of Staff.
3. `membership-operations`: reader support → membership review → CFO → risk review → Chief of Staff.
4. `partnerships-development`: opportunity mapping → product fit → CFO → risk review → Chief of Staff.
5. `platform-health`: platform review → risk review → product impact → Chief of Staff.

Existing story workflows remain authoritative. Do not create a parallel newsroom pipeline.

## Shared report contract

New business/platform agents return `.opencode/schemas/workforce-report.schema.json`. It requires:
- task and agent identity, status and summary;
- evidence with source type, reference, observation date and confidence when available;
- assumptions explicitly marked for validation;
- risks and mitigations;
- prioritised recommendations;
- proposed actions with approval requirement and execution status;
- metrics with source status: actual, derived, estimate or unknown;
- explicit human approval requirement.

Unknown values stay unknown. A workflow marked complete does not prove an external action occurred.

## Permission model

| Action | Agent permission | Human requirement |
|---|---|---|
| Read approved public sources | Allowed, respecting source/site terms | No, unless access is restricted |
| Read internal metrics | Minimum necessary, scoped and de-identified by default | Data-owner access policy |
| Draft research, analysis, stories and channel assets | Allowed | Editorial review as applicable |
| Prepare internal task proposals | Draft only in this phase | Owner authorises task creation/assignment |
| Change canonical evidence or published content | Not permitted | Editorial workflow and authorised reviewer |
| Publish or correct a story | Not permitted | Named editor + canonical publication gate |
| Send posts, email, DM or prospect outreach | Draft only | Explicit human approval |
| Change price/paywall, charge, refund or customer access | Not permitted | Authorised operator through approved system |
| Sign contracts, submit grants or make commitments | Draft only | Authorised signatory |
| Deploy, migrate, alter DNS/firewall/secrets or production data | Read-only recommendations | Separate engineering approval |

## Editorial firewall

Revenue agents may optimise membership value, institutional access and sustainability. They must never sell coverage, source access, favourable conclusions, story placement or suppression. Paying members, donors and institutional customers cannot direct news judgement. Institutional proposals must include an editorial-independence clause and qualified human review.

## Data and privacy
- Use aggregated/de-identified audience information by default.
- Do not infer sensitive traits from reading behaviour.
- Never place credentials, payment details or source-protection information in agent prompts or reports.
- Minimise personal data and respect applicable retention and access rules.

## Failure and audit
- Missing or stale data yields partial/blocked results; never infer a value.
- Keep conflicting findings visible until reconciled.
- Each handoff records task ID, agent ID, input/output artifact references, timestamp and status.
- Retry only within configured limits; escalate repeat failures.
- Record human approver, scope, decision and timestamp in the authoritative application system.

## Proposed cadence (not activated)
- Daily: source monitoring, lead triage, publication queue and platform alerts.
- Weekly: audience insights, business review, membership/support review and operating priorities.
- Monthly: CFO close, product roadmap, partnership pipeline and risk review.
- Per story: existing research → verification → editorial review → visual/SEO preparation → human-approved publication.

Do not enable unattended schedules until runtime, adapters, idempotency, retries, alerting, owner and approval behaviour are verified.

## Rollout gates
1. **Definitions and governance:** versioned prompts, schemas, registries and explicit permissions (this branch).
2. **Host execution:** verify a host can load prompts, dispatch actual distinct subagents, validate outputs and persist run history. Otherwise label execution sequential.
3. **Data adapters:** scoped, least-privilege analytics, finance, membership, CRM, CI and platform-health sources.
4. **Application control plane:** authenticated queue, run history, approval inbox, agent health, cost/usage, retries and audit log. Requires separate product/runtime implementation.
5. **Limited pilot:** read-only audience insights and weekly business review first; draft-only membership and partnership workflows next.

## Known issues discovered during inspection
- README says the in-app AI engines are deterministic and have no LLM runtime.
- Existing topic autopilot correctly stops for human approval.
- Legacy `.opencode/commands/publish.md` documents a direct push-to-production sequence; reconcile it with current release controls before enabling any automated publisher.
- Some existing agent registry paths/schema references could not be found at inspection time (including legal-review and website-agent paths). Validate legacy entries separately; do not silently map them to another schema.
- No deployment, DB migration, production data change, credential operation, outbound message or external financial action is part of this branch.

## Definition of done for this phase
Every role has explicit scope and boundaries; all new workflows are proposal-only; shared output distinguishes evidence, estimates and unknowns; human editorial, financial, legal, contractual, external-communication and production authority is preserved; runtime limitations are documented.
