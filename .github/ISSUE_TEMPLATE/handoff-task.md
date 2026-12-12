---
name: Engineering Handoff Task
about: Bounded task specification for ChatGPT ↔ Antigravity collaboration
title: "[HANDOFF] <short task title>"
labels: ["engineering", "handoff"]
---

<!--
  Authoritative contracts:
  - Engineering rules & verification: AGENTS.md
  - Editorial & publication authority: docs/editorial/editorial-constitution.md
  - Handoff workflow: docs/engineering/chatgpt-antigravity-handoff.md
  Do not include secrets, tokens, or production credentials in this issue.
-->

## 1. Task Objectives

- **Task ID:** `TASK-...`
- **Objective:** <!-- Concise statement of what must be achieved -->
- **Observed Problem / Context:** <!-- Concrete issue, file paths, or failing behavior -->
- **In Scope:**
  - 
- **Non-Goals (Out of Scope):**
  - 

## 2. Base & Target Modules

- **Base Branch:** `main` (or specify)
- **Verified Base Commit SHA:** `<sha>`
- **Expected Files / Modules:**
  - `path/to/file` (or explain why exact files are not yet known)

## 3. Acceptance Criteria

- [ ] 
- [ ] 
- [ ] 

## 4. Security & Editorial Invariants

> Root `AGENTS.md` and `docs/editorial/editorial-constitution.md` remain authoritative.

- **Prohibited Changes:**
  - Do not commit secrets, tokens, or environment values.
  - Do not modify applied database migrations, production data, or deployment targets without explicit human authorization.
  - Do not weaken authentication, authorization, RLS, `fn_publish_story_fenced`, editorial review, fact-checking, or test-artifact exclusion.
- **Task-Specific Invariants:**
  - 

## 5. Required Verification & Evidence

- **Focused Tests:**
  - `...`
- **Static / Regression Checks:**
  - `...`
- **Impact Assessment:**
  - Security / Auth / RLS: <!-- None | Describe -->
  - Editorial / Publication Gates: <!-- None | Describe -->
  - Database / Migrations: <!-- None | Describe -->
  - Deployment / Config: <!-- None | Describe -->
- **Completion Evidence Required:**
  - Branch name, commit SHA, and PR URL
  - Exact commands run with passed, failed, skipped, and unrun counts
  - Remaining risks and unresolved findings
