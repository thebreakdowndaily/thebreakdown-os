---
name: workforce-orchestration
description: Coordinate The Breakdown OS specialist agents across editorial, publishing, audience intelligence, reader revenue, business operations, partnerships and platform health. Use for cross-functional tasks and evidence-backed decision memos.
---

# Workforce Orchestration

## Before running
1. Read `AGENTS.md`, `.agents/agents.md` and `docs/architecture/agent-workforce-architecture.md`.
2. Classify the task: newsroom, publishing, audience, product, finance, membership, partnerships, support, operations or platform.
3. Gather canonical records and a reporting period. A role definition is not proof that a connector or data source is available.
4. Keep unknowns unknown. Label derived metrics and estimates.

## Delegation
Use the narrowest set of specialists. Run independent work in parallel only where the agent host supports actual distinct subagents. Otherwise run sequentially and disclose that mode. New business/platform reports must conform to `.opencode/schemas/workforce-report.schema.json`.

## Approval boundaries
AI may research, analyse, draft, recommend and propose. It may not autonomously publish, send external messages, move money, charge/refund, sign or submit contracts/grants, deploy, migrate, change production data, credentials or permissions. The existing canonical publication approval gate remains mandatory.

## Final report
Return completed work, blockers, sources, actuals vs assumptions, risks, recommendations, responsible role, approval required and checks not run. A complete analysis does not mean an external action was executed.
