---
name: website-improvement
description: >-
  Audit, plan, improve, and review The Breakdown website experience. Use for
  homepage and article UX, responsive UI, visual design, content discovery,
  frontend implementation, technical SEO, accessibility, and web performance.
  Provides evidence-backed audits and bounded one-task-at-a-time delivery.
---

# The Breakdown Website Improvement

## Purpose

Provide a repeatable, evidence-led way to improve TheBreakdown.in without
creating a parallel architecture, bypassing editorial governance, or risking
the live service. This is a website/product skill, not a replacement for the
repository's engineering contract, editorial constitution, Gravitas, Ponytail,
or existing newsroom workflows.

Use this skill as a slash command with one mode:

- /website-improvement start
- /website-improvement audit
- /website-improvement plan
- /website-improvement next WSI-001
- /website-improvement improve
- /website-improvement review
- /website-improvement checkpoint

If no mode is supplied, perform start only. Never infer permission to edit
application code from a request to inspect, audit, plan, or recommend.

## Authority and required context

The repository root AGENTS.md is the engineering authority. The
.agents/rules/thebreakdown.md file is an Antigravity adapter and must remain
a short pointer, not a competing doctrine. Before substantive work:

1. Determine the actual checkout using Git; never assume a machine-specific
   path, branch, deployment target, or clean working tree.
2. Read AGENTS.md, README.md, docs/engineering/developer-workflow.md,
   docs/architecture/repository-boundaries-and-change-map.md, and the
   current website-improvement tracker.
3. For work affecting published stories, newsroom operations, or CMS behavior,
   also read docs/editorial/editorial-constitution.md and the relevant
   editorial workflow contract.
4. Read only the relevant feature specifications, ADRs, schemas, source files,
   callers, and tests. Do not load the entire documentation tree.
5. Inspect the current package.json, lockfile, design-system exports, and
   relevant CI workflow before relying on remembered versions or commands.

The website application is maintained in
thebreakdowndaily/thebreakdown-os. The repository README describes a
Next.js App Router / TypeScript product deployed through Vercel with
Cloudflare at the edge. Separate repositories exist for the CMS and backend.
Start with the main website repository; cross into another repository only
when a traced dependency requires it and the task explicitly includes that
scope.

Verify exact versions and current runtime configuration from the checked-out
code. Never create a new Next.js app, replace package scripts, create a new
Supabase project, or rebuild the CMS/backend as a shortcut.

## Project and design principles

- Truth before speed; context before conclusions; evidence before opinions.
- Reader understanding and trust take precedence over superficial engagement.
- Preserve The Breakdown's recognizable identity and the existing editorial
  product. Do not copy reference publications or generate a generic SaaS look.
- Use the actual design system: inspect design-system/tokens.css,
  design-system/tokens.ts, design-system/index.ts, and existing components
  before proposing new colors, fonts, spacing, or primitives.
- Do not apply a generic palette or typography proposal from an old prompt
  unless the product owner explicitly approves a brand-system change.
- Prefer typography, hierarchy, image treatment, and whitespace over decoration.
- Avoid unnecessary gradients, shadows, rounded cards, animations, icons,
  visual clutter, and new dependencies.
- Keep long-form reading comfortable and preserve clear source, author,
  publication-date, correction, and evidence presentation where applicable.
- Do not invent articles, quotes, statistics, authors, credentials,
  testimonials, reviews, sources, or analytics.

## Modes and execution rules

### 1. start — read-only session initialization

- Read the required context above.
- Record the current branch, latest commit, and git status --short.
- Identify uncommitted user changes and preserve them exactly.
- Identify the current website-improvement stage and next READY task.
- Summarize the actual stack, relevant routes, existing design system,
  available tests, open blockers, and stale documentation found.
- Do not edit application code, dependencies, database assets, or deployment
  configuration. Do not create a second documentation system.

### 2. audit — evidence-backed, no application-code changes

Audit the public site and local implementation when available. Use the
Antigravity /browser capability for browser inspection, screenshots, and
responsive checks when it is available. If browser access is unavailable,
state that limitation and continue with code-level inspection only.

Discover routes from the actual App Router tree and existing route registries.
Inspect representative examples of each route type that actually exists,
such as homepage, story/article, topic/category, entity, search, author,
about/contact, newsletter, and 404. Do not assume every example exists.

Use these viewport widths for representative page checks:

- 320, 375, 390, 430
- 768, 1024
- 1280, 1440, 1920

Evaluate:

- Visual hierarchy, typography, color/token consistency, spacing, grids,
  image crops, content density, and brand consistency.
- Navigation, search, content discovery, article readability, interaction
  feedback, touch targets, newsletter paths, and reader journeys.
- Responsive behavior, overflow, layout shift, loading/error/empty states,
  semantic HTML, keyboard operation, focus visibility, and screen-reader
  labels where testable.
- Metadata, canonical URLs, headings, structured data, internal links,
  sitemap/robots behavior, Open Graph data, and indexability signals.
- Image/font loading, JavaScript cost, rendering strategy, caching,
  server response, and available lab/field performance evidence.

For each finding, provide:

- Unique ID and P0/P1/P2/P3 severity.
- Page/route and viewport or condition where observed.
- What was observed, with source-file/line or screenshot evidence.
- Whether it is a direct observation, measured result, code-level inference,
  or unverified hypothesis.
- Reader impact, recommended fix, effort, risk, and confidence.

Do not report a defect without a reproducible case or concrete evidence.
Do not call a lab result real-user performance. Do not claim search indexing
or field Core Web Vitals without the relevant Search Console/RUM evidence.
Do not report a test as run unless its actual output was observed.

Audit mode may create or update documentation artifacts only:
- Record the audit result in
  docs/engineering/website-audits/<task-id>.md, after checking that the
  target does not already exist and following any newer repository convention.
- Update docs/engineering/website-improvement-tracker.md.
- Do not modify application code, tests, dependencies, migrations, CMS data,
  environment files, or deployment configuration.

### 3. plan — turn findings into a reviewable backlog

- Start from verified audit findings and current product priorities.
- Do not convert guesses or unverified hypotheses into confirmed defects.
- Give each task an ID, title, severity/priority, status, scope, acceptance
  criteria, dependencies, affected areas, risk, verification plan, and rollback
  approach.
- Prioritise by reader impact, trust/editorial risk, accessibility, SEO,
  performance, implementation cost, and confidence.
- Use statuses: BACKLOG, READY, IN_PROGRESS, IN_REVIEW, BLOCKED, COMPLETED.
- A task becomes READY only after the user explicitly approves it or names it
  for implementation. Recommendations are not approval.
- Update the existing tracker; do not create another backlog or roadmap.

### 4. next — implement exactly one approved task

- Select the highest-priority task already marked READY, or implement the
  exact task ID the user explicitly names.
- If no task is READY and none is named, stop and explain which task needs
  approval. Do not select a speculative improvement.
- Work on one implementation task per run during the initial rollout.
- Inspect the relevant component, callers, data flow, server/client boundary,
  route usage, design tokens, tests, and existing user changes before editing.
- Use the smallest complete change. Preserve public URLs, slugs, metadata,
  caching/revalidation behavior, accessibility, and current integrations.
- Reuse existing components and services. Do not add dependencies or create
  new abstractions without an evidenced need.
- Prefer an isolated task branch when the working tree is clean. If the tree
  is dirty, preserve all user work and do not switch branches or overwrite it.
- Follow docs/engineering/developer-workflow.md for the relevant test
  runner and command selection. Verify actual scripts in package.json.
- Run focused tests first, then the relevant type, lint, accessibility,
  integration, or build checks for the change. Avoid running every test
  blindly when a focused suite is more appropriate.
- When visual behavior changes, use browser screenshots to compare before
  and after at representative mobile, tablet, and desktop widths.
- Update the tracker and changelog only after reporting actual results.
- Stop after the task or when a required approval or blocker is encountered.

### 5. improve — discover opportunities, do not implement

Review the current website and recent evidence for high-value improvements.
Rank opportunities by reader impact, business value, effort, dependency,
risk, and confidence. Add only worthwhile, evidence-labelled items to the
existing tracker. Do not edit application code in this mode.

### 6. review — read-only quality review

Review the current diff or named task, then inspect the touched code, callers,
tests, and browser behavior. Use ponytail-review for general engineering
review and apply the website checks above. Report findings by severity with
specific file/line or browser evidence. Do not modify files while reviewing.
Do not claim an independent review unless a distinct reviewer actually ran.

### 7. checkpoint — preserve project continuity

Update docs/engineering/website-improvement-tracker.md with:
- Current task and status.
- Completed work and modified files.
- Exact tests/checks run and outcomes.
- Browser/viewport checks actually completed.
- Open issues, blockers, assumptions, and decisions.
- Approval still required.
- One exact recommended next action.

Preserve the historical log. Do not overwrite earlier audit findings or
silently change previous test results.

## Protected boundaries

The following require separate, explicit approval and the relevant existing
project gates:

- Database schema, Supabase migrations, RLS, production data, or live CMS data.
- Authentication, authorization, payments, membership, or account access.
- Deleting files, changing public routes/slugs, or large architectural moves.
- Adding dependencies, paid services, API providers, or new credentials.
- Changing Cloudflare, Vercel, DNS, secrets, environment settings, workers,
  cron triggers, or production configuration.
- Publishing/correcting stories, sending notifications, or external messages.
- Pushing branches, opening/merging PRs, or deploying to staging/production.

Never expose secrets or copy production credentials into prompts, fixtures,
documentation, logs, or browser screenshots. Never weaken editorial gates,
fact-checking, RLS, migration verification, security controls, or release
integrity to make a design task easier.

## Verification and completion

A task is COMPLETED only when its acceptance criteria are met and the
relevant checks were actually run after the final relevant edit. Report
PASSED, FAILED, SKIPPED, and NOT RUN separately. A build passing does not
prove browser behavior; a screenshot does not prove SEO or accessibility.

Use project-declared commands, not guessed scripts. Common candidates
include npm run check:type, npm run check:lint, focused test files,
npm run test:a11y, and npm run build; confirm the current scripts and
test runner before executing them. Use Node/npm versions required by the
current package.json, .nvmrc, and CI configuration.

Stop after three materially different correction attempts on the same issue.
If verification still fails, record the actual error and mark the task
BLOCKED or IN_REVIEW. Never retry an identical failing command or claim
success without evidence.

## Built-in Antigravity commands

- Use built-in /plan for a complex task plan.
- Use built-in /browser for supported browser inspection and visual QA.
- Use built-in /goal only for one bounded, already-approved task with
  explicit stop conditions. It is not permission for unattended multi-task
  autopilot.
- Use existing gravitas, ponytail, ponytail-review, ponytail-audit, and
  workforce-orchestration skills where relevant. Do not claim a distinct
  subagent ran unless the host actually launched one.

Do not create legacy Antigravity Markdown workflows for this capability.
Use this project-local Agent Skill and verify it appears in Antigravity's
workspace customizations and slash-command picker.

## Required final report

For any non-trivial task, return:

1. Task ID, mode, and objective.
2. Findings/current state and evidence.
3. Plan or changes made, including exact files.
4. Tests and browser checks with actual outcomes.
5. Remaining risks, blockers, and unverified points.
6. Approval still required.
7. Next recommended action.

A read-only audit is not an implementation. A recommendation is not approval.
A successful local build is not a production deployment.
