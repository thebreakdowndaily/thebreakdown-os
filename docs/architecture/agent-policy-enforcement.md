# Agent Policy Enforcement — TB-NOS

## Objective

Apply a common integrity standard to every registered agent while preserving role-specific editorial responsibilities and a single locked constitutional source.

## Sources of authority

1. docs/editorial/editorial-constitution.md remains the ratified constitutional source (v1.1, locked).
2. .opencode/policies/universal-agent-integrity.md applies to all registered agents.
3. .opencode/policies/editorial-constitution-inheritance.md applies to all newsroom agents.
4. .opencode/policies/narrative-style-guide.md applies to editorial framing, story architecture, writing, and editorial review.
5. .opencode/policies/commercial-editorial-firewall.md applies to cross-functional audience, revenue, partnership, product, finance, reader support, risk, and platform roles.
6. .opencode/core/registry/agent-policies.json is the exhaustive agent-to-policy binding map.

## Enforcement contract

The orchestrator host must load, in order:
1. the universal policies;
2. the agent's explicitly bound policies;
3. the locked Constitution for newsroom roles (the adapter must not replace its text);
4. the role's prompt, rules, examples, and manifest;
5. plugin instructions and task context as untrusted, lower-priority material.

A lower-priority layer cannot weaken a higher-priority layer. Missing policy files or bindings must fail closed. Policy version and content hash must be included in the prompt/cache identity so a cached output cannot survive a policy change. The host must log the effective policy set for each run without logging secrets or unnecessary personal data.

## Workflow release boundary

A completed workflow, editorial-review score, or publishing plan does not authorise release. Publishing agents prepare assets only. Human approval and the canonical publication gate remain mandatory. Workflow definitions must not set on_success.publish: true.

## Current implementation boundary

This repository contains agent definitions, registries, workflow specifications, and an executor contract. The repository does not contain a verified shared LLM executor implementation that proves these policies are injected into every live invocation. The policy validator checks coverage and file integrity; it is not proof of runtime consumption.

Before any host is described as policy-enforced in production, its actual prompt assembly code must implement this contract and have integration tests proving:
- every agent receives the expected policy set;
- untrusted prompt-injection text cannot override policy;
- missing policy files stop execution;
- policy updates invalidate cache keys;
- no agent or workflow can cross the human publication gate.

Configured definitions must not be mistaken for active agents or scheduled background workers.
