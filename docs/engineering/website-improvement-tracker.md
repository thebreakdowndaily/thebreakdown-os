---
title: The Breakdown Website Improvement Tracker
status: active
owner: product-and-engineering
last_updated: 2026-12-27
---

# The Breakdown Website Improvement Tracker

This is the working tracker for the website experience improvement initiative.
It does not replace the product roadmap, engineering backlog, editorial
workflow, or the main repository's source-of-truth documentation.

## Current status

**Stage:** Agent setup prepared; initial audit is ready but has not been run.  
**Application changes:** None as part of this setup.  
**Audit evidence:** Not yet collected.  
**Baseline screenshots:** Not yet captured.  
**Performance baseline:** Not measured in this initiative.  
**Production changes:** None.

## Verified starting context

- Main website application repository: thebreakdowndaily/thebreakdown-os.
- The repository README describes a Next.js App Router / TypeScript application.
- Exact framework/runtime versions must be read from the current package.json,
  .nvmrc, and CI configuration at the start of each session.
- The project has an established design system under design-system/,
  including tokens.css, tokens.ts, and the design-system/index.ts export.
  Reuse it; do not replace it with an unapproved palette.
- The project has separate CMS and backend repositories. Do not include them
  in a website task unless a traced dependency requires it.
- Existing authority: root AGENTS.md, .agents/rules/thebreakdown.md,
  docs/editorial/editorial-constitution.md where applicable, and the
  relevant architecture/developer-workflow documents.
- Existing reusable engineering capabilities include Gravitas, Ponytail
  review/audit skills, and the cross-functional workforce definitions.
  These do not prove that an independent subagent runtime is active.

## Ready queue

| Task ID | Task | Priority | Status | Scope |
|---|---|---:|---|---|
| WSI-001 | Initial read-only website and UI/UX audit | P1 | READY | Public website plus local code inspection; documentation outputs only |

### WSI-001 acceptance criteria

- Discover current routes from the repository rather than assuming a fixed
  page list.
- Inspect the homepage and representative existing page types.
- Check representative mobile, tablet, and desktop widths from the
  website-improvement skill.
- Record design, reader experience, responsive, technical SEO, performance,
  and accessibility findings with evidence and severity.
- Capture baseline screenshots where Antigravity browser access permits.
- Distinguish direct observations, measurements, code-level inferences,
  assumptions, and checks not run.
- Make no application-code, dependency, database, CMS, environment, or
  deployment changes.
- Update this tracker with the actual audit outcome and next approved task.

## Decision log

| Date | Decision | Reason |
|---|---|---|
| 2026-12-27 | Use the repository's existing Agent Skills and engineering rules. | Antigravity's current documentation directs new reusable prompt workflows to Agent Skills; the repository already has an established .agents/skills/ system. |
| 2026-12-27 | Do not introduce a new Next.js app, replace package scripts, or create a Supabase project. | The existing production application and data integrations must be preserved. |
| 2026-12-27 | Begin with a read-only audit and one approved implementation task at a time. | This limits regressions and gives the owner an evidence-based review gate. |
| 2026-12-27 | Do not enable unattended autopilot. | The existing project has human approval boundaries; agent runtime and independent verification must be proven before autonomous multi-task execution. |

## Work log

### 2026-12-27 — Agent configuration prepared

- Added a project-local Antigravity website-improvement skill on a feature branch.
- Added this tracker and registered the skill in the project skill catalog.
- No application source, tests, dependencies, migrations, CMS data,
  environment settings, hosting configuration, or production content changed.
- The initial website audit has not yet been executed.
