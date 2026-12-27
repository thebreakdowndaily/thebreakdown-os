# Project-local Agent Skills

This directory contains reusable, independently maintained agent workflows used by The Breakdown OS. Skills are registered in .agents/skills.md.

## Website improvement

The website-improvement skill provides an evidence-backed workflow for improving TheBreakdown.in without creating a parallel app architecture or bypassing project safeguards.

- Entry point: website-improvement/SKILL.md
- Tracker: docs/engineering/website-improvement-tracker.md
- Start with /website-improvement start.
- Run the initial read-only audit with /website-improvement audit.
- Create or refine the backlog with /website-improvement plan.
- Implement one explicitly approved READY task with /website-improvement next <task-id>.
- Review with /website-improvement review and save continuity with /website-improvement checkpoint.

The skill reuses the repository's root AGENTS.md, existing design system,
developer workflow, Gravitas, and Ponytail skills. It does not enable an
unattended multi-task autopilot or authorize production changes.

## Gravitas Core (pilot)

GRAVITAS adds a structured engineering workflow for coding agents: inspect before editing, scope changes, adapt planning depth to risk, verify with repository-declared checks, recover from failures, and report only evidence-backed outcomes.

- Entry point: gravitas/SKILL.md
- Integration and evaluation plan: docs/engineering/gravitas-core-pilot.md
- Upstream source and license pin: gravitas/UPSTREAM.md
- Pilot status: **not yet approved for broad rollout**. Core is behavioral guidance, not mechanical enforcement. The optional Native plugin and runtime are not installed by this change.

## Instagram editorial skills

Recommended chain:

instagram-source-research → instagram-brand-voice → instagram-carousel or instagram-reels → instagram-caption → instagram-quality-auditor → human approval.

Use instagram-content-calendar and instagram-repurpose for planning. Use instagram-profile-audit and instagram-performance-audit when the user supplies profile snapshots, post examples, or native Insights data.

## Ponytail (lean engineering skills)

Ponytail provides lean coding, review, audit, and technical debt tracking capabilities. Upstream repository: https://github.com/DietrichGebert/ponytail (MIT License).

- Core skill: ponytail/SKILL.md — lean implementation guidance (smallest complete change, pattern reuse, no bloat).
- Review skill: ponytail-review/SKILL.md — correctness, safety, load, tests, speed, and lean diff review.
- Audit skill: ponytail-audit/SKILL.md — repo-wide audit for bugs, risk, load, missing tests, and bloat.
- Debt skill: ponytail-debt/SKILL.md — scans shortcut: and ponytail: comments into a tracked debt ledger.
- Gain skill: ponytail-gain/SKILL.md — benchmark savings scoreboard.
- Help skill: ponytail-help/SKILL.md — quick reference card.
- Upstream source, commit pin, and attribution: ponytail/UPSTREAM.md.

### Precedence & boundaries

Ponytail is subordinate to the root AGENTS.md and docs/editorial/editorial-constitution.md. Lean heuristics never override editorial verification, RLS, migration safety, atomic publication controls, or release gates.

## Operating rules

- Read canonical project instructions and the existing command/formatter before editing.
- Keep material factual claims connected to traceable source records.
- Do not log into Instagram, scrape at scale, publish, schedule, like, follow, comment, message, or alter account settings.
- A successful editorial audit means ready for human approval, never approved to publish.

## Cross-functional workforce orchestration

The workforce-orchestration skill coordinates the specialist agents in the cross-functional workforce registry.

- Skill entry: workforce-orchestration/SKILL.md
- Agent directory: ../agents.md
- OpenCode command: /workforce
- Architecture, permission matrix and rollout gates: docs/architecture/agent-workforce-architecture.md

The definitions and workflows are configured, but a native production LLM executor is not activated by these files. Use a compatible agent host and verify its subagent, persistence and approval capabilities before enabling unattended work. All consequential external actions remain human-approved.
