# The Breakdown OS — Agent Workforce Registry

This registry is the cross-host directory of specialist role definitions. OpenCode-compatible prompts and routing live in `.opencode/agents/` and `.opencode/core/registry/`. Mandatory agent-to-policy bindings live in `.opencode/core/registry/agent-policies.json`; shared standards live in `.opencode/policies/`. A configured role does not mean a background agent is currently running.

## Control tower
| Agent ID | Responsibility | Definition | Status |
|---|---|---|---|
| chief-of-staff-agent | Intake, routing, dependencies, priorities and decision memos | `.opencode/agents/chief-of-staff-agent.md` | Configured |
| business-operations-agent | Operating cadence, SOPs, capacity and risk register | `.opencode/agents/business-operations-agent.md` | Configured |

## Existing editorial and publishing roles
| Agent ID | Responsibility | Status |
|---|---|---|
| research-agent | Primary-source research | Existing |
| verification-agent | Claim/source verification | Existing |
| factcheck-agent | Standalone claim fact-checking | Prompt exists; registry activation requires validation |
| entity-agent / timeline-agent | Entity and chronology extraction | Existing |
| knowledge-agent / memory-engine / knowledge-graph | Structured knowledge and relationships | Existing |
| editorial-thinking-agent / story-architecture-agent | Editorial framing and structure | Existing |
| writer-agent / editorial-review-agent | Drafting and editorial quality review | Existing |
| legal-review-agent | Legal risk spotting for human counsel | Configured; cannot give legal clearance |
| visual-intelligence-agent / website-agent | Visual and web draft preparation | Configured; website prompt path corrected |
| publishing-agent / seo-agent | Channel assets and discovery metadata | Existing; release remains human-gated |
| monitoring-agent / analytics-agent | Source monitoring and analytics | Existing |

The Editor-in-Chief remains a human decision-maker.

## Audience and reader revenue
| Agent ID | Responsibility | Definition | Status |
|---|---|---|---|
| audience-insights-agent | Reader behaviour, retention and content demand | `.opencode/agents/audience-insights-agent.md` | Configured |
| audience-growth-agent | Search/social/newsletter experiments | `.opencode/agents/audience-growth-agent.md` | Configured |
| membership-revenue-agent | Membership value, pricing and retention | `.opencode/agents/membership-revenue-agent.md` | Configured |
| reader-support-agent | Support, complaints and correction routing | `.opencode/agents/reader-support-agent.md` | Configured |

## Business, product and platform
| Agent ID | Responsibility | Definition | Status |
|---|---|---|---|
| finance-cfo-agent | Actuals, unit economics, cash and forecast | `.opencode/agents/finance-cfo-agent.md` | Configured |
| partnerships-agent | Institutional opportunities and non-binding proposals | `.opencode/agents/partnerships-agent.md` | Configured |
| product-strategy-agent | Product scope, requirements and experiments | `.opencode/agents/product-strategy-agent.md` | Configured |
| risk-compliance-agent | Legal, privacy, contract and security risk spotting | `.opencode/agents/risk-compliance-agent.md` | Configured |
| platform-operations-agent | CI, reliability, security and incident analysis | `.opencode/agents/platform-operations-agent.md` | Configured |

## Policy inheritance

- All 30 registered agents inherit `.opencode/policies/universal-agent-integrity.md`.
- Newsroom roles also inherit `.opencode/policies/editorial-constitution-inheritance.md`, which implements (but does not amend or replace) `docs/editorial/editorial-constitution.md` v1.1.
- Editorial-thinking, story-architecture, writer, and editorial-review inherit `.opencode/policies/narrative-style-guide.md`.
- Cross-functional audience, revenue, partnership, product, finance, reader-support, risk, and platform roles inherit `.opencode/policies/commercial-editorial-firewall.md`.
- The mapping is exhaustive in `.opencode/core/registry/agent-policies.json`; CI validates registry coverage and prompt paths.

## Universal rules
1. Every role is read-only/proposal-only for consequential side effects in this phase.
2. Publication requires a named human editor and the canonical publication gate.
3. No external messaging, payments/refunds, contract/grant submission, deployment, production mutation, secret or access-control changes.
4. The Editorial Constitution overrides engagement and commercial goals.
5. Audience data is aggregate/de-identified by default; no sensitive-trait inference.
6. Reports distinguish actuals, derived metrics, estimates and unknowns.

See [Agent Workforce Architecture](../docs/architecture/agent-workforce-architecture.md) for workflow design, data boundaries, permission matrix, rollout gates and known limitations.
