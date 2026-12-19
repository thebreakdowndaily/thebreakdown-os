<!--
  Authoritative contracts:
  - Engineering rules & verification: AGENTS.md
  - Editorial & publication authority: docs/editorial/editorial-constitution.md
  - Handoff workflow: docs/engineering/chatgpt-antigravity-handoff.md
  Do not include secrets, tokens, or production credentials in PRs, commits, or logs.
-->

## 1. Task Objectives & References

- **Task / Issue Reference:** `#...` (or `N/A`)
- **Related PRs:** `#...` (or `None`)
- **Branch:** `<branch-name>`
- **Head Commit SHA:** `<commit-sha>`
- **Base Branch & SHA:** `main` (`<base-sha>`)
- **Summary of Objectives:**
  - 

## 2. Files Changed & Rationale

- `path/to/file` — <!-- concise rationale -->

## 3. Acceptance Criteria

- [ ] 
- [ ] 

## 4. Security & Editorial Invariants

> Verified against `AGENTS.md` and `docs/editorial/editorial-constitution.md`.

- [ ] No secrets, API keys, tokens, or production credentials exposed.
- [ ] No direct commits to `main`, force-pushes, or unauthorized merges/deployments.
- [ ] Authentication, authorization, RLS, applied migration history, and atomic publication gates preserved.
- [ ] Editorial verification, fact-checking, audit records, and test-artifact exclusion preserved.
- [ ] Unrelated user changes and existing comments/docstrings preserved.

## 5. Test Evidence & Verification Results

| Check / Command | Outcome (`PASS` / `FAIL` / `SKIP` / `UNRUN`) | Scope / Totals | Notes / Log Link |
| :--- | :--- | :--- | :--- |
| `...` | | | |

## 6. Failed, Skipped, or Unrun Checks

- **Failed:** <!-- None | List exact failures and root cause -->
- **Skipped:** <!-- None | List skipped tests/checks and reason -->
- **Unrun:** <!-- None | List checks not run locally (e.g., CI-only or staging) and why -->

## 7. Schema, Migration, & Configuration Impact

- **Database / Migrations:** <!-- None | Describe -->
- **Environment / Config / Secrets:** <!-- None | Describe -->
- **Deployment Implications:** <!-- None | Describe -->

## 8. Remaining Risks & Unresolved Findings

- <!-- None | List concrete remaining risks, open review items, or follow-ups -->
