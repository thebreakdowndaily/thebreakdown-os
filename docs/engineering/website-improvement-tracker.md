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

- **Stage:** `WSI-005` (`CONDITIONALLY ACCEPTED`), `WSI-006` (`COMPLETED`), `WSI-007` (`COMPLETED`), `WSI-008` (`COMPLETED`), `WSI-009` (`COMPLETED`), and `WSI-010` (`COMPLETED`) verified; `WSI-013` is `IN_PROGRESS` (`H-01` search heading hierarchy remediated and verified; `H-02`–`H-06` remain open per [`WSI-013.md`](./website-audits/WSI-013.md)); remaining follow-up tasks (`WSI-002`–`WSI-004`, `WSI-011`–`WSI-012`, `WSI-014`–`WSI-022`) remain `BACKLOG` pending explicit owner approval.
- **Application changes:** `components/entity/TerminalHeader.tsx` (`WSI-007` + `WSI-008`), `components/layout/RootMainBoundary.tsx` + `app/layout.tsx` + public route/layout `<main>` cleanup (`WSI-005`), `packages/editorial/` + `components/entity/EntityTerminal.tsx` (`WSI-006`), `features/entity/view-model.ts` + `services/entities/` + `lib/bootstrap.ts` + `services/repositories/supabase/entity.ts` + `components/entity/` stats/signals/heatmap (`WSI-008`), `components/story/MobileStoryContext.tsx` + `components/rxs/StoryShell.tsx` (`WSI-009` + `WSI-010`), and `layouts/SearchLayout.tsx` + `app/search/page.tsx` + `components/layout/Sidebar.tsx` (`WSI-013` `H-01`); uncommitted.
- **Audit evidence:** Baselines and audits recorded in [`WSI-001.md`](./website-audits/WSI-001.md), [`WSI-010.md`](./website-audits/WSI-010.md), and [`WSI-013.md`](./website-audits/WSI-013.md). Not independently re-verified by a separate reviewer.
- **Baseline screenshots:** Live browser capture (`final_step_28.png` on `https://thebreakdown.in/story/accountability-in-india`) was observed during the `WSI-001` session as a local, non-repository artifact outside git; it is not committed or portable across machines/CI, so durable visual baselines must be re-captured or committed when needed.
- **Performance baseline:** Not measured locally (`node_modules` is not installed in this worktree; Lighthouse, RUM, and Search Console data were not collected).
- **Production changes:** None.

## Verified starting context

- Main website application repository: `thebreakdowndaily/thebreakdown-os`.
- Worktree audited: `C:\newsjack-content\thebreakdown-website-improvement` on branch `feat/antigravity-website-improvement-skill-20261227` (`e08de141`).
- Package runtime: `next` `^15.5.31` (App Router), `react` `^19.2.7`, `typescript` `^5.5.0`, `tailwindcss` `^3.4.0`, Node `>=22.0.0` (`.nvmrc` `v22.0.0`).
- Design system: `design-system/index.ts`, `design-system/tokens.css`, `design-system/tokens/index.ts` (note: `design-system/tokens.ts` does not exist at top level; tokens live under `design-system/tokens/`).
- App Router inventory: 127 `page.*` files and 128 `route.*` handlers under `app/`.
- Verification prerequisite: `node_modules` is absent in this worktree (`npm ci` is required before running any local `npm run` / `npx tsx` / Playwright verification command).
- Existing authority: root `AGENTS.md`, `.agents/rules/thebreakdown.md`, `docs/editorial/editorial-constitution.md` where applicable, and `docs/architecture/repository-boundaries-and-change-map.md`.

## Audit baseline reconciliation (`WSI-001` findings)

Each `WSI-001` baseline finding is classified below by evidence type before task splitting. None are treated as pre-approved or independently verified implementation instructions.

| Audit ID | Baseline summary | Refined severity | Evidence classification & limitations | Mapped backlog tasks |
|---|---|---|---|---|
| `AUD-001` | GA4 / DoubleClick requests blocked by CSP on live pages | P1 | Direct live console/network observation + verified in `next.config.js:27-37` | `WSI-002` |
| `AUD-002` | Story JSON-LD emits 404 `/author/<slug>` URLs; pages emit double `<title>` suffixes | P1 (JSON-LD) / P2 (`<title>`) | Code-verified (`lib/seo/jsonld-story.ts:31-42`, `app/author/` absent); live `<title>` observed on `/about/contact`, `/search`, 404; live story JSON-LD payload not directly parsed | `WSI-003`, `WSI-004` |
| `AUD-003` | Nested `<main>`, duplicate `id="main-content"`, and duplicate `<header role="banner">` | P1 | Direct live DOM counts (`2`–`3` `<main>`) + verified in `app/layout.tsx:182`, `packages/editorial/`, `components/entity/EntityTerminal.tsx:103`, and 30+ routes/layouts | `WSI-005`, `WSI-006` |
| `AUD-004` | Mobile `<h1>` clipping, sub-header wrapping, and empty/duplicate entity stats on `/entity/cag` | P1 (clipping) / P2 (stats/sparkline) | Direct live mobile observation + verified in `TerminalHeader.tsx:9,36,62` and `TerminalStats.tsx:21-24`; origin of duplicated stats in `features/entity/view-model.ts` / data not yet traced | `WSI-007`, `WSI-008` |
| `AUD-005` | Mobile `"Context & Timeline"` pill overlaps prose; dual reading-mode controls | P1 (mobile overlap) / P2 (dual controls — product decision needed) | Direct live observation + local session screenshot (`final_step_28.png`, non-repo artifact) + verified in `StoryShell.tsx`, `StoryProgress.tsx`, `MobileStoryContext.tsx` | `WSI-009`, `WSI-010` |
| `AUD-006` | Placeholder Signal number (`+91-XXXXXXXXXX`), footer Privacy/Terms -> `/about`, duplicate `/about/methodology` | P1 (contact placeholder & legal links) / P3 (duplicate route) | Direct live observation + verified in `app/about/contact/page.tsx:24` and `Footer.tsx:37-38` | `WSI-011`, `WSI-012` (methodology consolidation deferred) |
| `AUD-007` | Missing `<h1>` on `/search`, footer `<h4>` headings, `TopicHubs` hover-only CTA, `MobileMenu` keyboard/focus gaps | P2 | Direct live observation (`/search`, headings) + code inspection (`SearchLayout.tsx`, `Footer.tsx`, `TopicHubs.tsx`, `Navigation.tsx`) | `WSI-013`, `WSI-014`, `WSI-015`, `WSI-016` |
| `AUD-008` | `HomepageLayout` double horizontal padding, mixed visual tokens, raw `<img>` in `DeepDivesGrid` | P2 | Code inspection (`HomepageLayout.tsx:47-69`, `DeepDivesGrid.tsx:19-62`); visual alignment requires before/after browser check | `WSI-017`, `WSI-018`, `WSI-019` |
| `AUD-009` | Placeholder `*-placeholder.svg` prevalence, generic entity alt text, missing `Governance` filter tab | P2 (`Governance` filter & alt text) / Content gap (missing images) | Direct live observation (`/stories`, `/topic/economy`, `/entity/cag`) + code inspection (`StoriesArchive.tsx:12-21`, `IntelligentImage.tsx:39`, `TerminalHeader.tsx:13,27`, `TerminalMedia.tsx:21`) | `WSI-020`, `WSI-021` |
| `AUD-010` | Possible duplicate RSS `<link rel="alternate">` from `app/layout.tsx`; CWV/RUM unmeasured | P3 | Code inspection (`app/layout.tsx:103-152`); rendered `<head>` RSS tag count and Lighthouse/RUM baseline are unverified | `WSI-022` |

## Queue & backlog

All follow-up tasks (`WSI-002`–`WSI-022`) remain `BACKLOG` until explicitly approved by the owner. Execute one approved task at a time.

| Task ID | Task | Priority | Status | Scope / Affected areas |
|---|---|---:|---|---|
| `WSI-001` | Initial read-only website and UI/UX audit | P1 | COMPLETED | Public website (`https://thebreakdown.in`) + local code inspection; recorded in `docs/engineering/website-audits/WSI-001.md` |
| `WSI-002` | Align GA4 CSP directives in `next.config.js` (or Signals config) | P1 | BACKLOG | `next.config.js`, `app/layout.tsx` (`AUD-001`) |
| `WSI-003` | Remove 404 `/author/<slug>` URL emission from Story JSON-LD | P1 | BACKLOG | `lib/seo/jsonld-story.ts`, `tests/seo.test.ts` (`AUD-002`) |
| `WSI-004` | Remove duplicate `— The Breakdown` suffixes from page `metadata.title` | P2 | BACKLOG | `app/about/*`, `app/search/page.tsx`, `app/subscribe/page.tsx`, `app/not-found.tsx`, dynamic fallbacks (`AUD-002`) |
| `WSI-005` | Enforce single root `<main id="main-content">` across public app pages/layouts | P1 | COMPLETED | `app/layout.tsx`, `components/layout/RootMainBoundary.tsx`, `app/not-found.tsx`, public routes, `layouts/*`, `components/rxs/StoryShell.tsx` (`AUD-003`; Conditionally Accepted) |
| `WSI-006` | Resolve duplicate `<header role="banner">` and nested `<main>`/`role="main"` in `EditorialLayout` & `EntityTerminal` | P1 | COMPLETED | `packages/editorial/`, `app/entity/[slug]/page.tsx`, `app/up403/[slug]/page.tsx`, `components/entity/EntityTerminal.tsx` (`AUD-003`) |
| `WSI-007` | Fix mobile `<h1>` horizontal clipping in `TerminalHeader.tsx` | P1 | COMPLETED | `components/entity/TerminalHeader.tsx` (`AUD-004`) |
| `WSI-008` | Trace duplicate/unavailable entity stats and distinguish genuine `0` values from mock placeholders | P2 | COMPLETED | `features/entity/view-model.ts`, `services/entities/`, `lib/bootstrap.ts`, `services/repositories/supabase/entity.ts`, `components/entity/TerminalStats.tsx`, `TerminalSignals.tsx`, `CoverageHeatmap.tsx` (`AUD-004`) |
| `WSI-009` | Fix mobile `"Context & Timeline"` pill overlapping story prose | P1 | COMPLETED | `components/story/MobileStoryContext.tsx`, `components/rxs/StoryShell.tsx` (`AUD-005`) |
| `WSI-010` | **[Completed — Option A]** Removed redundant `StoryProgress` control from `StoryShell.tsx`, preserving `StoryProgressBar`, Control B (`?mode=`), and Control C (`Reading depth`) ([`WSI-010.md`](./website-audits/WSI-010.md)) | P2 | COMPLETED | `components/rxs/StoryShell.tsx`, `tests/story-page.test.ts` (`AUD-005`) |
| `WSI-011` | Remove/replace placeholder Signal number and verify `@thebreakdown` on `/about/contact` | P1 | BACKLOG | `app/about/contact/page.tsx` (`AUD-006`) |
| `WSI-012` | Add dedicated Privacy and Terms pages and update `Footer.tsx` links | P1 | BACKLOG | `app/privacy/page.tsx`, `app/terms/page.tsx`, `components/layout/Footer.tsx` (`AUD-006`) |
| `WSI-013` | Add explicit `<h1>` and logical, meaningful heading hierarchy across `/search`, topic/entity widgets, and story readers (`H-01` completed; `H-02`–`H-06` open in [`WSI-013.md`](./website-audits/WSI-013.md)) | P1/P2 | IN_PROGRESS | `app/search/page.tsx`, `layouts/SearchLayout.tsx`, `components/layout/Sidebar.tsx` (`H-01` done); `CoverageHeatmap.tsx`, `TopicGraphSection.tsx`, `StoryShell.tsx` (`AUD-007`) |
| `WSI-014` | Fix footer `<h4>` heading semantics in `Footer.tsx` | P2 | BACKLOG | `components/layout/Footer.tsx` (`AUD-007`) |
| `WSI-015` | Make `TopicHubs` CTA discoverable on touch and keyboard focus | P2 | BACKLOG | `components/home/TopicHubs.tsx` (`AUD-007`) |
| `WSI-016` | Add `Escape`-to-close and focus management to `Navigation` `MobileMenu` | P2 | BACKLOG | `components/navigation/Navigation.tsx` (`AUD-007`) |
| `WSI-017` | Remove redundant `HomepageLayout` horizontal padding wrapper | P2 | BACKLOG | `components/home/HomepageLayout.tsx` (`AUD-008`) |
| `WSI-018` | Align `DeepDivesGrid` surface/accent styling with `design-system/tokens.css` | P2 | BACKLOG | `components/home/DeepDivesGrid.tsx`, `design-system/tokens.css` (`AUD-008`) |
| `WSI-019` | Migrate raw `<img>` in `DeepDivesGrid` to `next/image` | P2 | BACKLOG | `components/home/DeepDivesGrid.tsx`, `next.config.js` (`AUD-008`) |
| `WSI-020` | Add `Governance` (or active story categories) to `StoriesArchive` filters | P2 | BACKLOG | `components/stories/StoriesArchive.tsx` (`AUD-009`) |
| `WSI-021` | Distinguish decorative (`alt=""`) vs informative entity images and replace generic alt strings | P2 | BACKLOG | `components/entity/TerminalHeader.tsx`, `TerminalMedia.tsx`, `IntelligentImage.tsx`, entity media data (`AUD-009`) |
| `WSI-022` | Verify rendered RSS `<head>` output and remove manual link in `app/layout.tsx` only if redundant | P3 | BACKLOG | `app/layout.tsx`, `tests/rss-integrity.test.ts` (`AUD-010`) |

### Task specifications (reviewable backlog details)

All local verification commands below require `npm ci` first because `node_modules` is not present in this worktree.

- **`WSI-002` — Align GA4 CSP directives (P1, `BACKLOG`)**
  - *Acceptance criteria:* GA4 beacons execute without `connect-src`/`img-src` CSP errors under production headers (or Google Signals/Ads audience beacons are disabled per owner decision); existing `frame-ancestors 'none'` and script restrictions remain intact.
  - *Dependencies:* Owner confirmation on whether Google Signals/Ads audience tracking should stay enabled or be disabled.
  - *Risk & verification:* Low–Medium risk (CSP header change). Verify with `npm run check:type`, `npm run build`, and browser console/network CSP check. Rollback: revert `next.config.js`.
- **`WSI-003` — Remove 404 `/author/<slug>` URL in Story JSON-LD (P1, `BACKLOG`)**
  - *Acceptance criteria:* `createStoryJsonLd` does not emit non-existent `/author/*` URLs while preserving valid `Person`/`Organization` author metadata.
  - *Dependencies:* None (unless `/author/[slug]` routes are planned separately).
  - *Risk & verification:* Low risk. Verify with `npx tsx tests/seo.test.ts` and `npm run verify:aeo-geo`. Rollback: revert `lib/seo/jsonld-story.ts`.
- **`WSI-004` — Deduplicate `— The Breakdown` page `<title>` suffixes (P2, `BACKLOG`)**
  - *Acceptance criteria:* Routes inheriting `app/layout.tsx` `title.template` render `"<Page> — The Breakdown"` once without double suffixes.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npm run check:type` and rendered `<title>` inspection across affected routes. Rollback: revert metadata edits.
- **`WSI-005` — Enforce single root `<main id="main-content">` across public app pages/layouts (P1, `COMPLETED` — `CONDITIONALLY ACCEPTED`)**
  - *Scope boundary:* Public `app/` routes (`app/not-found.tsx`, `app/stories/page.tsx`, `app/topics/page.tsx`, `app/about/page.tsx`, etc.), `layouts/*`, and `components/rxs/StoryShell.tsx`, keeping `<main id="main-content">` owned by `app/layout.tsx` via `components/layout/RootMainBoundary.tsx` on public routes while omitting root `<main>` on standalone internal/sub-product routes. Excludes `EditorialLayout` (`WSI-006`).
  - *Acceptance criteria:* Inspected public non-`EditorialLayout` routes expose exactly one `<main id="main-content">` landmark; internal shells (`/cms`, `/editor`, `/intel`, `/up403`) are audited so standalone routes do not lose their `<main>`.
  - *Dependencies:* None. Blocks `WSI-006` (establishes canonical root-landmark ownership contract).
  - *Risk & verification:* Low–Medium risk (CSS/test selectors targeting `main`). Verify with `npm run test:a11y`, `npm run check:type`, `npx playwright test tests/e2e/accessibility.spec.ts`, and `npx playwright test tests/e2e/story.spec.ts`. Rollback: revert affected route/layout diffs.
- **`WSI-006` — Resolve duplicate `<header role="banner">` and nested `<main>`/`role="main"` in `EditorialLayout` & `EntityTerminal` (P1, `COMPLETED`)**
  - *Scope boundary:* Shared `packages/editorial/` (`EditorialLayout`, `EditorialHeader`) and its callers (`app/entity/[slug]/page.tsx`, `app/up403/[slug]/page.tsx`), plus `components/entity/EntityTerminal.tsx` (`role="main"`).
  - *Acceptance criteria:* `/entity/[slug]` and `/up403/[slug]` render a single `<header role="banner">` and single `<main id="main-content">` while preserving breadcrumbs, skip links, and command-palette access across all `EditorialLayout` callers.
  - *Dependencies:* Depends on `WSI-005` confirming root `<main id="main-content">` ownership.
  - *Risk & verification:* Medium risk (shared package boundary across `/entity/*` and `/up403/*`). Verify with `npm run check:type`, `npm run test:a11y`, `npx tsx tests/entity-page.test.ts`, and `npx playwright test tests/e2e/accessibility.spec.ts`. Rollback: revert `packages/editorial/`, `EntityTerminal.tsx`, and caller diffs.
- **`WSI-007` — Fix mobile `<h1>` horizontal clipping in `TerminalHeader.tsx` (P1, `COMPLETED`)**
  - *Acceptance criteria:* Long entity names (e.g., `"Comptroller and Auditor General of India"`) wrap cleanly with zero horizontal clipping at `320`–`430px`.
  - *Dependencies:* None (coordinate with `WSI-006` if `EditorialHeader` mobile spacing is also changed).
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npx tsx tests/entity-page.test.ts`, and browser checks at `320`, `375`, `1440` widths. Rollback: revert `TerminalHeader.tsx`.
- **`WSI-008` — Trace duplicate/unavailable entity stats and distinguish genuine `0` values from mock placeholders (P2, `BACKLOG`)**
  - *Acceptance criteria:* Origin of duplicated stat cards in `Statistics & Trends` is traced in `features/entity/view-model.ts` and entity data; genuine measured counts of `0` (e.g., `0` claims or `0` timeline events when queried) are preserved accurately as `0`, while unavailable/uncomputed values (e.g., blank rank) and hardcoded mock placeholders (`'▃▄▅▇█'` in `TerminalStats.tsx:21-24`) are clearly distinguished, replaced with real data, or omitted rather than masquerading as `0` or live trends.
  - *Dependencies:* Read-only data trace in `features/entity/view-model.ts` and entity data sources before editing UI.
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npx tsx tests/entity-page.test.ts`, and `/entity/cag` inspection. Rollback: revert entity view-model/stats diffs.
- **`WSI-009` — Fix mobile `"Context & Timeline"` pill overlapping story prose (P1, `BACKLOG`)**
  - *Acceptance criteria:* On `320`–`430px` viewports, the mobile context trigger never obscures active article paragraphs or footer links.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npx tsx tests/story-page.test.ts`, `npx playwright test tests/e2e/story.spec.ts`, and `375x812` scroll checks (top, middle, bottom). Rollback: revert `MobileStoryContext.tsx`.
- **`WSI-010` — [Investigation & Decision] Investigate dual story reading-mode controls before consolidation (P2, `BACKLOG`)**
  - *Acceptance criteria:* Produce a written decision note tracing all callers and semantics of `StoryProgress.tsx` / `ReadingModeToggle.tsx` (`ReadingModeContext`: `explorer`/`scholar`/`researcher`) vs `StoryShell.tsx` (`?mode=quick|standard|deep`: `Quick Brief`/`Standard`/`Deep Research`) across `/story/[slug]` and `/series/*` chapters, documenting whether they govern distinct dimensions or redundant UX and recommending options (including dark-theme token contrast). **No UI consolidation occurs until the product owner makes an explicit decision.**
  - *Dependencies:* None (read-only investigation; any resulting implementation becomes a separate follow-up task).
  - *Risk & verification:* Low risk (documentation/decision output only). Verify caller trace across `components/rxs/` and `components/knowledge-library/`. Rollback: N/A (investigation only).
- **`WSI-011` — Remove/replace placeholder Signal number on `/about/contact` (P1, `BACKLOG`)**
  - *Acceptance criteria:* No `+91-XXXXXXXXXX` placeholder appears in rendered UI; contact handles/channels are verified with owner.
  - *Dependencies:* Owner confirmation of official Signal/Twitter/email values.
  - *Risk & verification:* Low risk. Verify with `npm run check:type` and `/about/contact` render check. Rollback: revert `app/about/contact/page.tsx`.
- **`WSI-012` — Add dedicated Privacy and Terms pages and update `Footer.tsx` links (P1, `BACKLOG`)**
  - *Acceptance criteria:* Footer `Privacy` and `Terms` links resolve to dedicated, accessible pages (`/privacy`, `/terms`) instead of `/about`.
  - *Dependencies:* Owner-provided/approved legal policy copy (protected boundary).
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npm run build`, and HTTP `200` + heading checks on `/privacy` and `/terms`. Rollback: revert new routes and `Footer.tsx`.
- **`WSI-013` — Add explicit `<h1>` and logical, meaningful heading hierarchy to `/search` (P2, `BACKLOG`)**
  - *Acceptance criteria:* `/search` renders one visible, descriptive `<h1>` and a logical, meaningful heading outline (`<h2>` / `<h3>`) reflecting page landmarks and result sections so screen-reader navigation is coherent (without mechanically forcing artificial levels across independent regions).
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npx tsx tests/search.test.ts`, `npm run check:type`, and DOM outline check on `/search` and `/search?q=water`. Rollback: revert `app/search/page.tsx` / `SearchLayout.tsx`.
- **`WSI-014` — Fix footer `<h4>` heading semantics in `Footer.tsx` (P2, `BACKLOG`)**
  - *Acceptance criteria:* Footer section labels (`Explore`, `Institution`, `Legal & Contact`) use semantically sound markup (e.g., `<h2>` inside `<footer role="contentinfo">` or styled `<p>` paired with `<nav aria-label="...">`) so the footer outline is meaningful across pages with varying heading depths.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npm run test:a11y`, `npx tsx tests/homepage.test.ts`, and `npx playwright test tests/e2e/accessibility.spec.ts`. Rollback: revert `components/layout/Footer.tsx`.
- **`WSI-015` — Make `TopicHubs` CTA discoverable on touch and keyboard focus (P2, `BACKLOG`)**
  - *Acceptance criteria:* The `"Explore topic →"` cue in `TopicHubs.tsx` is visible/accessible on touch viewports and `:focus-visible` states without relying solely on pointer hover or obscuring the card link name.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npx tsx tests/homepage.test.ts`, `npx playwright test tests/e2e/homepage.spec.ts`, and `375x812` + `1440x900` browser inspection. Rollback: revert `components/home/TopicHubs.tsx`.
- **`WSI-016` — Add `Escape`-to-close and focus management to `Navigation` `MobileMenu` (P2, `BACKLOG`)**
  - *Acceptance criteria:* Pressing `Escape` closes the mobile drawer and restores focus to the toggle button; keyboard focus stays trapped inside the open drawer while visible.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npx playwright test tests/e2e/accessibility.spec.ts --project="Mobile Chrome"`, and `375x812` keyboard testing. Rollback: revert `components/navigation/Navigation.tsx`.
- **`WSI-017` — Remove redundant `HomepageLayout` horizontal padding wrapper (P2, `BACKLOG`)**
  - *Acceptance criteria:* Homepage section horizontal gutters align with `HeroSection` without double `max-w-7xl px-*` nesting, preserving vertical rhythm across mobile, tablet, and desktop widths.
  - *Dependencies:* None.
  - *Risk & verification:* Low–Medium risk (horizontal margin change across homepage sections). Verify with `npx tsx tests/homepage.test.ts`, `npx playwright test tests/e2e/homepage.spec.ts`, and before/after screenshots at `375`, `768`, `1440`. Rollback: revert `components/home/HomepageLayout.tsx`.
- **`WSI-018` — Align `DeepDivesGrid` surface/accent styling with `design-system/tokens.css` (P2, `BACKLOG`)**
  - *Acceptance criteria:* `DeepDivesGrid.tsx` uses `design-system/tokens.css` surface, border, and accent tokens consistent with adjacent homepage sections rather than hardcoded `bg-neutral-950`/`emerald-400` classes.
  - *Dependencies:* Coordinate with `WSI-017` if both touch `DeepDivesGrid` container classes.
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npm run test:a11y`, `npx tsx tests/homepage.test.ts`, and before/after browser checks. Rollback: revert `components/home/DeepDivesGrid.tsx`.
- **`WSI-019` — Migrate raw `<img>` in `DeepDivesGrid` to `next/image` (P2, `BACKLOG`)**
  - *Acceptance criteria:* `DeepDivesGrid.tsx:54` uses `next/image` with accurate `sizes` and `fill`/dimensions; all remote image hosts used by deep-dive stories are covered by `next.config.js` `images.remotePatterns`.
  - *Dependencies:* Verify image hostnames used by public deep-dive stories against `next.config.js`.
  - *Risk & verification:* Low–Medium risk (unconfigured remote host throws Next.js runtime error). Verify with `npm run check:type`, `npm run build`, `npx tsx tests/homepage.test.ts`, and live/local browser image load checks. Rollback: revert `DeepDivesGrid.tsx`.
- **`WSI-020` — Include `Governance` (or active story categories) in `StoriesArchive` filters (P2, `BACKLOG`)**
  - *Acceptance criteria:* All categories present on public stories (including `Governance`) can be filtered in `/stories` without unmatched category badges.
  - *Dependencies:* None.
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npm run check:lint`, and `/stories` filter interaction in browser. Rollback: revert `components/stories/StoriesArchive.tsx`.
- **`WSI-021` — Distinguish decorative (`alt=""`) vs informative entity images and replace generic alt strings (P2, `BACKLOG`)**
  - *Acceptance criteria:* Decorative entity images (such as the dimmed `opacity-20` background layer in `TerminalHeader.tsx:13`) render `alt=""` (and `aria-hidden="true"` where appropriate); informative entity images (portrait/logo slot in `TerminalHeader.tsx:27` and gallery items in `TerminalMedia.tsx:21`) emit descriptive entity/caption alt text instead of generic `"Hero Image"`, `"Social Image"`, or `"Gallery Image 1"` strings.
  - *Dependencies:* Trace `IntelligentImage.tsx` decorative-image support and entity media data source first.
  - *Risk & verification:* Low risk. Verify with `npm run check:type`, `npx tsx tests/entity-page.test.ts`, and `/entity/cag` DOM alt/aria inspection. Rollback: revert `IntelligentImage.tsx`, entity component, and media alt diffs.
- **`WSI-022` — Verify rendered RSS `<head>` output and remove manual link in `app/layout.tsx` only if redundant (P3, `BACKLOG`)**
  - *Acceptance criteria:* First inspect the actual rendered HTML `<head>` (from `next build` / `next start` or live HTML response) to confirm whether Next.js Metadata API (`app/layout.tsx:103-107`) emits `<link rel="alternate" type="application/rss+xml">` alongside the manual `<link>` (`app/layout.tsx:150-152`). Remove the manual `<link>` only if two redundant RSS `<link>` tags are confirmed in rendered HTML; ensure final `<head>` emits exactly one valid RSS `<link rel="alternate">`.
  - *Dependencies:* Rendered HTML check against built/live `<head>`.
  - *Risk & verification:* Low risk. Verify with `npx tsx tests/rss-integrity.test.ts`, `npm run build`, and rendered `<head>` inspection. Rollback: revert `app/layout.tsx`.

## Decision log

| Date | Decision | Reason |
|---|---|---|
| 2026-12-27 | Use the repository's existing Agent Skills and engineering rules. | Antigravity's current documentation directs new reusable prompt workflows to Agent Skills; the repository already has an established `.agents/skills/` system. |
| 2026-12-27 | Do not introduce a new Next.js app, replace package scripts, or create a Supabase project. | The existing production application and data integrations must be preserved. |
| 2026-12-27 | Begin with a read-only audit and one approved implementation task at a time. | This limits regressions and gives the owner an evidence-based review gate. |
| 2026-12-27 | Do not enable unattended autopilot. | The existing project has human approval boundaries; agent runtime and independent verification must be proven before autonomous multi-task execution. |
| 2026-12-27 | Complete `WSI-001` and reconcile into small, single-concern `BACKLOG` tasks (`WSI-002`–`WSI-022`) with explicit evidence labels, verified test/script references, and `WSI-010` framed as an investigation/decision task. | Keeps baseline findings distinct from approved work, separates data/content/product decisions from code fixes, preserves genuine zero metrics, and prevents unverified assumptions from triggering code changes. |
| 2026-12-27 | Approve `WSI-010` Option A: remove redundant `StoryProgress` control from `StoryShell` while preserving `StoryProgressBar`, `?mode=` story controls, and `Reading depth` chapter controls. | `StoryProgress` was inert on stories (no `ReadingModeProvider`) and duplicated the dark-theme `Reading depth` header control on chapters with jarring light-mode colors and duplicate ARIA labels. |

## Work log

### 2026-12-27 — `WSI-013` (`H-01`) Search heading hierarchy remediated (`H-02`–`H-06` remain open)

- Implemented **H-01** only (leaving `H-02`–`H-06` untouched and keeping `WSI-013` `IN_PROGRESS`):
  - Updated `layouts/SearchLayout.tsx`: added page-level `<h1 className="text-2xl sm:text-3xl font-bold text-text-primary tracking-tight break-words mb-4">` (`"Search"` when empty; `"Search results for “${query}”"` when queried) above `<SearchBar>`.
  - Updated `components/layout/Sidebar.tsx`: elevated section heading from `<h3>` to `<h2>` (`Filter by Type`).
  - Updated `app/search/page.tsx`: elevated top-level result section headings (`Entities`, `Topics`, `Intelligence & Coverage`, `Problems`, `Matching Collections`, `Matching Chapters`, `Knowledge Graph Suggestions`) from `<h3>` to `<h2>` and nested card titles (`Topics`, `Problems`, `Matching Collections`, `Matching Chapters`) from `<h4>` to `<h3>` (matching `EntityCard` and `StoryCard` `CompactStory`, which already use `<h3>`, so `StoryCard.tsx` did not need modification).
- Verification after final code edit:
  - `npm run check:type`, `npx eslint app/search/page.tsx layouts/SearchLayout.tsx components/layout/Sidebar.tsx`, `npm run check:lint`, `npx tsx tests/search.test.ts` (all search checks passed), `npm run test:a11y` (13/13), `npm run test` (all chained suites passed), and `npm run build` (`DATA_PROVIDER=memory`): all passed (exit code 0).
  - Browser verification (`next start -p 3028` at `375×812` & `1440×900`): `/search`, `/search?q=water`, and `/search?q=water&type=story` each returned `<h1>` count `1`, `h1 -> h2 -> h3` hierarchy inside `<main>` (no skipped levels before footer `h4` tracked under `WSI-014`), `0` overflowing elements, working search query submission + `?type=story` filtering, and zero console/page errors.

### 2026-12-27 — `WSI-013` Read-only heading hierarchy and semantic structure audit completed

- Executed read-only live DOM inspection (`next start -p 3027`, `1440×900` & representative `375×812`) across 16 scoped public and editorial routes (`/`, `/story/mgnrega-reform`, `?mode=quick`, `/entity/cag`, `/entities`, `/series`, `/series/economic-policy-2026`, `/series/.../chapter/mgnrega-reform`, `/search`, `/search?q=water`, `/topics`, `/topic/economy`, `/accessibility`, `/about`, `/stories`, `/subscribe`) and traced every issue to source components in [`docs/engineering/website-audits/WSI-013.md`](./website-audits/WSI-013.md). Zero source, style, or test files modified.
- Key verified findings (`H-01` through `H-06`, distinguishing real defects from valid `<details>` disclosure and hub outlines):
  - **Missing `<h1>` (`h1Count = 0`):** `/search` & `/search?q=water` (P1 — starts at `<h3>Filter by Type</h3>`, plus sibling `h3` `CompactStory` cards under `h3 Intelligence & Coverage`), and `/accessibility` (starts at `<h3>` telemetry header; `noindex`).
  - **Inverted / duplicate `"Knowledge Graph"` headings on `/topic/economy`:** `<h3>Knowledge Graph</h3>` (`app/topic/[slug]/page.tsx:377`) wraps `<GraphPreview>` rendering `<h2>Knowledge Graph282 nodes · 561 connections</h2>` (`h3 -> h2` jump + concatenated text).
  - **Style-chosen micro-headings & pre-`<h1>` rail:** `CoverageHeatmap.tsx` uses `<h4>` directly under `<h1>` on `/entity/cag`; desktop `StoryOrientationRail` (`<h4>On This Page</h4>`) precedes `<h1>` in `<main>` DOM on stories and chapters; `StoryOrientation.tsx` (`<h3>The Short Version</h3>`), Quick Brief (`h1 -> h3`), and `StoryShell` / `LearningFooter` mix `<h2>` and `<h3>` top-level sections.
  - **Global `Footer.tsx` `<h4>` skips:** Verified across all 16 routes (already tracked under `WSI-014`).
  - **Non-defect confirmed:** Collapsed `<details>` (`Evidence Ledger & Source Notes`) inner `<h4>`/`<h5>` headings are populated (not empty) and follow `h3 -> h4 -> h5` when opened; hub routes (`/`, `/entities`, `/topics`, `/series`, `/series/[slug]`, `/about`, `/stories`, `/subscribe`) and mobile `<dialog>` (`Context & Timeline`) maintain valid outlines.
- Recommended phased implementation sequence documented in [`WSI-013.md`](./website-audits/WSI-013.md); `WSI-013` stays `BACKLOG` pending owner approval.

### 2026-12-27 — `WSI-010` Option A implemented: redundant `StoryProgress` removed from `StoryShell`

- Implemented owner-approved **Option A** strictly within scope: removed the two `<StoryProgress />` mounts and unused `StoryProgress` import from `components/rxs/StoryShell.tsx` while preserving `<StoryProgressBar progress={readingProgress} />`, Control B (`nav[aria-label="Reading mode"]` `?mode=quick|standard|deep`), Control C (`nav[aria-label="Reading depth"]` `Explorer|Scholar|Researcher`), `ReadingModeContext`, `ReadingModeProvider`, and `reading-mode-policy.ts`.
- Added assertions to `tests/story-page.test.ts` verifying `<StoryProgressBar>` preservation, `<StoryProgress>` removal, and Control B/C preservation (`14 passed, 0 failed`).
- Verification after final code/test edit:
  - `npx tsx tests/story-page.test.ts` (14/14), `npx vitest run tests/chapter-rendering.test.ts` (11/11), `npm run check:type`, `npx eslint components/rxs/StoryShell.tsx`, `npm run check:lint`, `npm run test:a11y` (13/13), `npm run test` (all chained suites), `npm run build` (`DATA_PROVIDER=memory`), and `npx playwright test tests/e2e/story.spec.ts --project="Mobile Chrome" --project="chromium"` (8/8): all passed.
  - Browser verification (`next start -p 3026`) at `375×812` and `1440×900`: confirmed `0` instances of light-gray `ReadingModeToggle`, `StoryProgressBar` updating `aria-valuenow` on scroll, working Control B on `/story/mgnrega-reform` (`Quick Brief | Standard | Deep Research`), and single `[aria-label="Reading depth"]` Control C on `/series/economic-policy-2026/volume/structural-reforms/chapter/mgnrega-reform` (`10 -> 30 -> 60 min read`) with zero console/page errors.

### 2026-12-27 — `WSI-010` Read-only investigation of dual reading-mode controls completed (decision pending)

- Executed read-only source audit and live production-server (`next start -p 3025`) browser inspection across `/story/mgnrega-reform` and `/series/economic-policy-2026/volume/structural-reforms/chapter/mgnrega-reform` (`1440×900` and `375×812`); recorded full evidence and decision options in [`docs/engineering/website-audits/WSI-010.md`](./website-audits/WSI-010.md).
- Key findings:
  - **Control A (`StoryProgress` -> `ReadingModeToggle`):** `Explorer (5–10 min) | Scholar (20–30 min) | Researcher (2–4 hrs)` using light-mode styles (`bg-gray-100`, `bg-white`, `text-blue-700`) flush-left at `x=0` and wrapping onto two lines (`60px` tall) at `375px`. On `/story/[slug]`, `ReadingModeProvider` is not mounted, so `SetReadingDepthContext` defaults to `() => {}` and clicks on `Scholar`/`Researcher` do nothing (inert UI).
  - **Control B (`StoryShell.tsx:214-230` `?mode=` nav):** Dark-theme `Quick Brief | Standard | Deep Research` links driven by `?mode=` query param via `ClientStoryExperience` -> `applyReadingModePolicy` (`?mode=quick` transforms content into Q&A summary; `?mode=deep` sets `showResearchAppendix: true`, rendering identically to `standard` when `hasResearchAppendix` is already `true` and `<StoryResearchAppendix>` defaults collapsed).
  - **Control C (`StoryShell.tsx:594-615` Chapter Header nav):** Dark-theme `Explorer | Scholar | Researcher` buttons rendered on `/series/.../chapter/...` backed by the exact same `ReadingDepthContext` as Control A—creating duplicate functionality and duplicate `[aria-label="Reading depth"]` landmarks alongside Control A.
- Implementation remains `BACKLOG` (not implemented) pending explicit product-owner approval (Option A recommends removing `<StoryProgress />` from `StoryShell` while keeping `<StoryProgressBar />`, Control B on stories, and Control C on chapters).

### 2026-12-27 — `WSI-009` Mobile `"Context & Timeline"` pill overlap resolved

- Promoted `WSI-009` only (`BACKLOG` -> `IN_PROGRESS` -> `COMPLETED`) while keeping all other backlog items unchanged (`WSI-010` reading-mode controls left untouched) and preserving `WSI-005` through `WSI-008`.
- Root cause: `components/story/MobileStoryContext.tsx` mounted the `"Context & Timeline"` trigger inside `fixed bottom-6 left-1/2 -translate-x-1/2 z-[100]` at the bottom of `components/rxs/StoryShell.tsx`, floating permanently across active mobile prose, inline CTAs, and footer links.
- Changes implemented (limited strictly to the 4 approved files):
  - Updated `components/story/MobileStoryContext.tsx`: removed fixed viewport-floating positioning and replaced it with an in-flow `lg:hidden my-4` button (`type="button"`) showing item counts alongside `"Context & Timeline"`; added `aria-labelledby="mobile-context-dialog-title"`, `Tab`/`Shift+Tab` modal focus trapping, background body-scroll lock while open, `Escape`/close-button handling, and focus restoration to the trigger button while keeping empty-data `null` behavior.
  - Updated `components/rxs/StoryShell.tsx`: moved `<MobileStoryContext timeline={timeline} keyNumbers={orientation?.keyNumbers} />` from the bottom of `<article>` to directly below the mobile `"On This Page"` `<details>` TOC block.
  - Updated `tests/story-page.test.ts`: added empty-data, in-flow trigger rendering (`no fixed bottom-`), ARIA attribute, and single-mount `StoryShell` assertions.
- Verification after final code/test edit:
  - `npx tsx tests/story-page.test.ts` (10 passed, 0 failed), `npm run check:type`, `npx eslint components/story/MobileStoryContext.tsx components/rxs/StoryShell.tsx`, `npm run check:lint` (0 errors), `npm run test:a11y` (13 passed, 0 failed), `npm run test` (all chained suites passed), `npm run build` (`DATA_PROVIDER=memory`), and `npx playwright test tests/e2e/story.spec.ts --project="Mobile Chrome" --project="chromium"` (8 passed).
  - Browser verification (`next start -p 3024` on `/story/mgnrega-reform`): before fix (`375x812`), the `180x62` fixed pill intersected story `<p>` prose at `scrollDeltaY=2000` and occluded footer links; after fix across `320x800`, `375x812`, `390x844`, and `430x932`, **0 overlaps** occurred across paragraphs, headings, inline CTAs/links, related topics/entities links, and footer links at initial, middle, and footer scroll positions, with dialog focus entry, `Escape`/close-button focus return, and `1440x900` desktop hiding (`lg:hidden`) all verified.

### 2026-12-27 — `WSI-008` Entity data integrity and statistics fixed

- Promoted `WSI-008` only (`BACKLOG` -> `IN_PROGRESS` -> `COMPLETED`) while keeping all other backlog items unchanged and preserving `WSI-005`, `WSI-006`, and `WSI-007` (`components/entity/TerminalHeader.tsx` responsive `<h1>`/header changes preserved).
- Root causes traced and fixed:
  - `LegacyEntityAdapter.adapt` copied `legacyEntity.statistics` and `StatisticsBuilder.build` concatenated `[...(base.statistics || []), ...statistics]`, duplicating every statistic card and injecting mock `+5%` / `stable` / `+12%` / `+2%` trends and synthetic `Stories`/`Evidence Score` fallback items when empty. `LegacyEntityAdapter` now initializes `statistics: []` and `StatisticsBuilder` deduplicates, omits synthetic fallback metrics/trends, preserves genuine `'0'` values, and tags `null`/`undefined`/empty values as `status: 'unavailable'`.
  - `SignalBuilder.build` previously attached `{ velocity, coverageTrend, evidenceGrowth, lastUpdated }` using arbitrary math (`storyCount * 2`) and mismatched property names, causing `(entity as any).signals` in `features/entity/view-model.ts` to shadow `authenticLastMentioned` and yield `undefined` for `lastMentioned`, `mentionVelocity`, and `rank` (rendering `Recently`, `+ mentions`, and `#` in `TerminalSignals.tsx`). When missing, `view-model.ts` fell back to fabricated `Math.min(stories.length * 2, 100)` and `rank: 1`. Aligned `SignalBuilder` and `view-model.ts` on `EntitySignals`, preserving real public story `lastMentioned` and genuine `0` counts while keeping uncomputed metrics `null`/`'uncomputed'` and rendering explicit `Not computed` / `Unavailable` labels in `TerminalSignals.tsx` (and legacy `EntitySignals.tsx` / `StatisticsPanel.tsx`).
  - Removed hardcoded `'▃▄▅▇█'` sparklines from `TerminalStats.tsx`, removed hardcoded `2023`–`2026` mock bars from `CoverageHeatmap.tsx` (rendering `Coverage distribution not computed` when `years` are omitted), and removed `|| 85` / `|| 0` / `?? 0` coercions on `evidenceScore` in `lib/bootstrap.ts`, `services/entities/legacy-adapter.ts`, and `services/repositories/supabase/entity.ts` (plus `types/canonical.ts`, `services/entities/builders/relationship.ts`, and `features/editorial/view-model.ts`).
  - Resolved remaining uncomputed-confidence display defect: updated `EntityTerminalViewModel.health.confidence` and `EntityCopilotContext.health.confidence` (`types/canonical.ts`) to `number | null`, kept `health.confidence: null` in `features/entity/view-model.ts` when `confidenceStatus === 'uncomputed'`, and added `formatConfidenceDisplay` in `components/entity/TerminalHeader.tsx` (with `aria-label`) so measured `95%`/`0%` remain intact while uncomputed/unavailable/invalid values render `Not computed` or `Unavailable`.
- Verification after final code/test edit:
  - `npx tsx tests/entity-page.test.ts`: passed (43 passed, 0 failed — covering CAG deduplication, all 7 entity stat/signal data states, and all 5 confidence states: `95%`, measured `0%`, `null`+`uncomputed`, `null`+`unavailable`, and invalid values).
  - `npx tsx tests/dead-routes.test.ts` (27 passed, 0 failed), `npm run check:type`, `npx eslint components/entity/TerminalHeader.tsx features/entity/view-model.ts types/canonical.ts`, `npm run check:lint` (0 errors), `npm run test:a11y` (13/13), `npm run test` (all chained suites passed), and `npm run build` (`DATA_PROVIDER=memory`): all passed (exit code 0).
  - Production server (`next start -p 3022`) DOM inspection: `/entity/cag` (`1440x900` and `375x812`) confirmed `Confidence: 95%` (`aria-label="Confidence: 95 percent"`), deduplicated 2-item `Statistics & Trends`, `Coverage distribution not computed`, `Latest Mention: 166 days ago`, `Not computed` signals, `mainCount=1`, and clean `<h1>` wrapping at `375x812`; `/entity/adb` (`1440x900`) confirmed `Confidence: Not computed` (`aria-label="Confidence: Not computed"`) replacing the previous `0%` display.

### 2026-12-27 — `WSI-006` Editorial layout and entity landmark ownership resolved

- Promoted `WSI-006` only (`BACKLOG` -> `IN_PROGRESS` -> `COMPLETED`) while keeping `WSI-005`, `WSI-007`, and `RootMainBoundary.tsx` intact.
- Updated `packages/editorial/src/layout/EditorialLayout.tsx` (added opt-in `ownMain = false` so callers wrapped by root `<main id="main-content">` or `Up403Layout`'s `<main id="up403-main">` receive a `<div>` instead of a nested `<main id="main-content">`).
- Updated `packages/editorial/src/header/EditorialHeader.tsx` (added `standalone = false` so in-page subheaders render `<div ... z-[40]>` instead of a duplicate `<header role="banner">` and omit duplicate `<SkipLink />` while preserving `<Breadcrumb />` and the `Search / Actions ⌘K` `CommandPalette`).
- Removed redundant `role="main"` from `components/entity/EntityTerminal.tsx:114`.
- Verification run after final edit:
  - `npm run check:type`, `npx eslint components/entity/EntityTerminal.tsx`, `npm run check:lint`, `npm run test:a11y`, `npx tsx tests/entity-page.test.ts`, `npx tsx tests/story-page.test.ts`, `npx tsx tests/dead-routes.test.ts`, `npm run test`, and `npm run build`: all passed (exit code 0).
  - Production server (`next start -p 3020`) DOM verification: `/entity/cag`, `/entity/un`, `/up403/up-ac-001`, `/up403`, `/`, `/story/mgnrega-reform`, `/accessibility`, and `/reset-password` all returned HTTP 200 with `mainCount=1`, `roleMainCount=0`, `nestedMainCount=0`, `bannerCount=1`, `#main-content=1`, `a[href="#main-content"]=1`, working skip-link focus, working breadcrumbs + CommandPalette on `/entity/cag` and `/up403/up-ac-001`, and `0px` `<h1>` clipping on `/entity/cag` (`375x812`).

### 2026-12-27 — `WSI-005` Final acceptance & root/internal landmark reconciliation (`CONDITIONALLY ACCEPTED`)

- Resolved the global root `<main>` vs standalone/internal route conflict by introducing `components/layout/RootMainBoundary.tsx` and wiring it into `app/layout.tsx:182` (keeping `app/layout.tsx` a Server Component and preserving all 1,145 static/SSG routes without moving directories).
- `RootMainBoundary` renders `<main id="main-content" tabIndex={-1}>` on public routes, omits `<main>` and `#main-content` on routes that own `<main id="main-content">` (`/editor/*`, `/editorial`, `/operations`, `/explorer`, `/workspace`), and omits `<main>` while keeping `#main-content` as a focusable skip-link wrapper on standalone routes owning their own `<main>` without that ID (`/up403/*`, `/cms/*`, `/intel/*`, `/newsroom/*`, `/preview/*`, `/editorial/knowledge`, `/dashboard`, `/reader`, `/accessibility`, `/performance`, `/membership/licenses`, `/reset-password`).
- Verification after final edit:
  - `npm run check:type`: passed (0 errors).
  - `npx eslint components/layout/RootMainBoundary.tsx app/layout.tsx`: passed (0 errors, 0 warnings); `npm run check:lint`: passed (0 errors, 513 pre-existing warnings).
  - `npm run test:a11y`: passed (13/13); `npm run test`: passed.
  - `npm run build`: passed (exit code 0, 1,145 static pages).
  - Production server (`next start -p 3019`) DOM + skip-link focus checks (`1440x900`): all 12 inspected public routes (`/`, `/stories`, `/story/mgnrega-reform`, `/topics`, `/topic/economy`, `/search`, `/about`, `/fix`, `/series`, `/trackers`, `/transparency/corrections`, `/not-found-wsi-005`), `/up403`, `/up403/map`, `/accessibility`, `/reset-password`, and `/membership/licenses` rendered `mainCount=1`, `nestedMainCount=0`, and working `#main-content` (plus `#up403-main` on `/up403`) skip-link focus; `/entity/cag` (`375x812`) confirmed `WSI-007` intact with 0 px `<h1>` clipping.
- Remaining documented limitations (`CONDITIONALLY ACCEPTED`):
  - Middleware-matched routes (`middleware.ts` `config.matcher`, including `/reader`, `/cms`, `/intel`, `/editor`, `/editorial`, `/newsroom`, `/operations`, `/explorer`, `/workspace`, `/dashboard`, `/performance`, `/compare`) fail closed with HTTP 500 under local `next start` without Redis/Supabase rate-limiting env (`[FATAL_SECURITY_CONFIG]`), so their post-edit runtime DOM was not rendered locally.
  - `/entity/[slug]` and `/up403/[slug]` still contain nested `<main>`/`role="main"` from `EditorialLayout` (`packages/editorial/`) and `EntityTerminal`, intentionally deferred to `WSI-006`.
  - Pre-existing internal double `<main>` inside `CMSLayout` (`CMSShell`, `/cms/datasets/*`) and `IntelLayout` (`/intel/demand`) remains untouched as internal-only scope.

### 2026-12-27 — `WSI-005` Public main landmark contract enforced

- Promoted `WSI-005` only (`BACKLOG` -> `IN_PROGRESS` -> `COMPLETED`) while keeping `WSI-006` and all other remaining tasks in `BACKLOG` and preserving `WSI-007` (`components/entity/TerminalHeader.tsx`).
- Established `app/layout.tsx:182` (`<main id="main-content" tabIndex={-1} className="flex-1 pt-16 lg:pt-[72px] focus:outline-none">`) as the canonical root `<main>` landmark and skip-link target.
- Replaced nested `<main>` / `role="main"` / duplicate `id="main-content"` wrappers across public routes (`app/not-found.tsx`, `app/about/page.tsx`, `app/stories/page.tsx`, `app/topics/page.tsx`, `app/investigations/page.tsx`, `app/fix/page.tsx`, `app/compare/page.tsx`, `app/transparency/corrections/page.tsx`, `app/dataset/[slug]/page.tsx`, `app/datasets/page.tsx`, `app/datasets/[slug]/page.tsx`, `app/timeline/page.tsx`, `app/founding-edition/chapter-1/page.tsx`, `app/founding-edition/[slug]/page.tsx`, `app/evidence/[id]/page.tsx`, `app/trackers/page.tsx`, `app/trackers/mgnrega/page.tsx`, `app/trackers/pmfby/page.tsx`, `app/trackers/semiconductor/page.tsx`, `app/trackers/upi/page.tsx`), public reader/series views (`components/rxs/StoryShell.tsx`, `components/knowledge-library/CollectionLanding.tsx`, `KnowledgeLibraryIndex.tsx`, `VolumePage.tsx`, `components/public/ReferenceStoryView.tsx`), and `layouts/*` (`EntityLayout.tsx`, `FixLayout.tsx`, `SearchLayout.tsx`, `StoryLayout.tsx`, `TopicLayout.tsx`).
- Preserved standalone/internal/sub-product routes (`/cms`, `/intel`, `/up403`, `/editor`, `/editorial`, `/newsroom`, `/operations`, `/explorer`, `/workspace`, `/dashboard`, `/reader`, `/accessibility`, `/performance`, `/preview`, `/membership/licenses`, `/reset-password`, `/problems`, `/evolution`, `/precedents`, `/tracking`) and `WSI-006` (`packages/editorial/`, `EntityTerminal.tsx`) untouched.
- Verification run after final edit:
  - `npm run check:type`: passed (0 errors).
  - `npm run check:lint`: passed (0 errors, 513 pre-existing warnings).
  - `npm run test:a11y`: passed (13/13).
  - `npm run test`: passed (all chained suites passed).
  - `npm run build` (`DATA_PROVIDER=memory` + CI loopback Supabase placeholders): passed (exit code 0, 1,145 static pages).
  - Browser DOM check on `http://localhost:3018` (`1440x900`): all 12 inspected public routes (`/`, `/stories`, `/story/mgnrega-reform`, `/topics`, `/topic/economy`, `/search`, `/about`, `/fix`, `/series`, `/trackers`, `/transparency/corrections`, `/not-found-wsi-005`) rendered `mainCount=1`, `roleMainCount=0`, `nestedMainCount=0`, `mainContentIdCount=1`, `a[href="#main-content"]=1` (visible on Tab focus); `/up403` rendered intact (`mainCount=2` due to untouched standalone `Up403Layout`).

### 2026-12-27 — `WSI-007` Mobile `<h1>` clipping fixed in `TerminalHeader.tsx`

- Promoted `WSI-007` only (`BACKLOG` -> `READY` -> `IN_PROGRESS` -> `COMPLETED`) per explicit owner approval; left all other tasks in `BACKLOG`.
- Updated `components/entity/TerminalHeader.tsx` (+4/-4 lines): stacked logo/text column below `sm` (`flex-col sm:flex-row sm:items-start gap-4 sm:gap-6 min-w-0 flex-1`), added `min-w-0 flex-1` to the title column, adjusted responsive `<h1>` scale/wrapping (`text-2xl sm:text-4xl lg:text-5xl leading-tight break-words`), and added `break-words` to aliases.
- Verification run in `C:\newsjack-content\thebreakdown-website-improvement` after final edit:
  - `npm run check:type`: passed (0 errors).
  - `npm run check:lint`: passed (0 errors, 513 pre-existing warnings; `npx eslint components/entity/TerminalHeader.tsx`: 0 errors, 3 pre-existing warnings).
  - `npx tsx tests/entity-page.test.ts`: passed (6 passed, 0 failed).
  - Browser check on `http://localhost:3017/entity/cag` across `320x800`, `375x812`, `390x844`, `430x932`, and `1440x900`: `<h1>` fits inside its container with 0 px clipping on all 5 widths (`scrollDeltaX = 0` at `375`, `390`, `430`, `1440`; remaining `45px` `scrollDeltaX` at `320x800` is from `EditorialHeader`'s `"Search / Actions ⌘K"` button in `packages/editorial/src/header/EditorialHeader.tsx`, tracked separately under `WSI-006`).
- Local preview screenshots (`final_step_10.png` before, `final_step_12.png` after) remain session-local artifacts outside git.

### 2026-12-27 — `WSI-001` Review and refinement of reconciled tracker backlog

- Separated `WSI-005` (app-level `<main id="main-content">` contract) and `WSI-006` (`EditorialLayout` / `EntityTerminal`), defining `WSI-006` -> `WSI-005` dependency.
- Clarified `WSI-008` so genuine `0` counts are preserved while unavailable metrics and hardcoded `'▃▄▅▇█'` sparklines are distinguished.
- Redesigned `WSI-010` as a read-only investigation and product-decision task prior to any reading-mode consolidation.
- Updated `WSI-013` to require logical, meaningful heading hierarchy rather than mechanical level prohibitions, split footer headings (`WSI-014`) from `TopicHubs` (`WSI-015`), split homepage spacing (`WSI-017`) / design tokens (`WSI-018`) / `next/image` (`WSI-019`), and refined `WSI-021` to handle decorative (`alt=""`) vs informative images appropriately.
- Required rendered `<head>` verification before modifying RSS declarations in `WSI-022`, documented the non-portable local artifact limitation for `final_step_28.png`, and verified all referenced test files and npm scripts in `package.json` and `tests/`.
- Kept all 21 follow-up tasks (`WSI-002`–`WSI-022`) in `BACKLOG` with zero application, dependency, migration, or configuration edits.

### 2026-12-27 — `WSI-001` Read-only website and UI/UX audit completed

- Audited `https://thebreakdown.in` across `320`, `375`, `390`, `430`, `768`, `1024`, `1280`, `1440`, and `1920` viewport widths and representative routes (`/`, `/stories`, `/story/accountability-in-india`, `/topics`, `/topic/economy`, `/entities`, `/entity/cag`, `/search`, `/about`, `/about/contact`, `/newsletter`, `/subscribe`, and a 404 path).
- Cross-verified live observations against source files in `C:\newsjack-content\thebreakdown-website-improvement` (`feat/antigravity-website-improvement-skill-20261227`).
- Recorded 10 evidence-backed findings (`AUD-001` through `AUD-010`) in `docs/engineering/website-audits/WSI-001.md`.
- No application source, tests, dependencies, migrations, CMS data, environment settings, or production content were changed.

### 2026-12-27 — Agent configuration prepared

- Added a project-local Antigravity website-improvement skill on a feature branch.
- Added this tracker and registered the skill in the project skill catalog.
- No application source, tests, dependencies, migrations, CMS data,
  environment settings, hosting configuration, or production content changed.
- The initial website audit has not yet been executed.
