# ChatGPT ↔ Antigravity Engineering Handoff

**Status:** Proposed workflow  
**Scope:** Engineering collaboration for The Breakdown OS (TB-NOS)

This protocol connects ChatGPT and Antigravity through the canonical Git repository and pull requests. It does not imply a live agent-to-agent connection or grant either agent access to the other's private runtime.

## 1. Roles

- **Human owner:** Sets priorities, supplies credentials through approved secret stores, approves consequential changes, and authorizes merges and production deployments.
- **ChatGPT:** Architecture partner, task/specification author, independent reviewer of pushed code and supplied evidence, and reviewer of CI/PR outcomes.
- **Antigravity:** Local execution agent responsible for repository inspection, implementation, tests, debugging, and publishing changes on a dedicated Git branch.
- **GitHub:** Shared source of truth for committed code, task specifications, diffs, review comments, and CI evidence.

## 2. Standard task lifecycle

1. ChatGPT prepares a bounded task brief: objective, observed problem, scope, non-goals, invariants, acceptance criteria, and required verification.
2. The human gives that brief to Antigravity in the local TB-NOS workspace.
3. Before editing, Antigravity reads `AGENTS.md`, checks `git status`, current branch, recent commits, and relevant architecture/editorial/security contracts. It preserves unrelated user changes.
4. Antigravity creates a dedicated branch from the verified base and implements the smallest complete change.
5. Antigravity runs focused tests first, then risk-appropriate checks. It records exact commands and outcomes, including failed, skipped, and unrun checks.
6. Antigravity pushes the branch and opens a PR. The PR includes a concise summary, risk/invariant analysis, test evidence, migration/deployment implications, and known limitations.
7. ChatGPT reviews only the code and evidence actually available through the pushed commit/PR or explicitly supplied artifacts. It returns findings by severity with file/line references and concrete remediation.
8. Antigravity addresses findings in the same branch and updates the PR. ChatGPT rechecks the updated diff and evidence.
9. The human approves and merges. Production deployment remains separately gated by the existing release process and explicit human authorization.

## 3. Handoff packet

Every implementation task must include:

- Task ID and objective
- Base branch and base commit SHA
- Exact files/modules expected to change (or a reason they cannot be known yet)
- Invariants and prohibited changes
- Acceptance criteria
- Required focused and regression tests
- Security, editorial, database, publication, and deployment impact assessment
- Evidence format and completion report requirements

Every completion report must state:

- Branch, commit SHA, and PR URL
- Files changed and concise rationale
- Commands run with pass/fail/skip/unrun status
- Test totals and relevant logs/artifact links
- Any schema/migration/configuration changes
- Remaining risks and unresolved findings

## 4. Review rules

- A passing test suite is evidence, not proof of correctness; review the actual diff and relevant test logic.
- Do not treat an agent's own assertion of completion as independent verification.
- Distinguish code facts, test evidence, inference, and unknowns.
- Findings must be reproducible and tied to concrete code or evidence.
- Re-run or request missing checks when evidence is incomplete or stale.
- Never claim to have inspected unpushed local changes. ChatGPT cannot see Antigravity's local working tree unless changes are pushed or supplied in the conversation.
- Avoid broad semantic rewrites and unrelated cleanup. Keep changes small and reversible.

## 5. Safety and authority boundaries

- No secrets, API keys, access tokens, private keys, or production credentials in prompts, issues, PRs, commits, or logs.
- Use environment variables and approved secret stores; redact sensitive output before sharing.
- No direct commits to `main`, force-pushes, destructive database operations, applied-migration rewrites, production data changes, merges, or production deployments without explicit human authorization.
- Preserve authentication, authorization, RLS, migration history, editorial review, source verification, publication eligibility, audit records, and test-artifact exclusion.
- The repository's root `AGENTS.md`, current implementation, accepted architecture/security contracts, and editorial constitution remain authoritative. This handoff protocol is subordinate to them.
- If the local checkout and GitHub disagree, stop and reconcile the exact base commit and uncommitted work before proceeding.

## 6. Practical operating model

Use GitHub PRs as the durable handoff boundary:

- ChatGPT → Antigravity: task brief in the conversation or a linked issue/spec.
- Antigravity → ChatGPT: pushed branch + PR URL + verification report.
- ChatGPT → Antigravity: review findings on the PR or in a structured review report.
- Antigravity → ChatGPT: follow-up commit + updated evidence.
- Human → GitHub: final merge/deploy authorization.

A future remote MCP/SDK bridge may automate task dispatch and status reporting, but it must be separately designed, authenticated, permission-scoped, audited, and reviewed. Do not introduce one merely to duplicate the reliable Git/PR workflow.
