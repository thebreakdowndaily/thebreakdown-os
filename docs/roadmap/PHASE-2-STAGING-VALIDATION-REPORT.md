---
title: The Breakdown — Phase 2 Staging Validation & Integration Report
date: 2026-12-30
source_branch: feature/ce-live-001-acceptance (ebec5249)
target_base: origin/main (3d92c345e1aa26fa056bfb9e96c8a37a976425c4)
integration_branch: fix/phase1-platform-stabilization-20261230
worktree_path: C:\newsjack-content\thebreakdown-os-phase2
status: IMPLEMENTED, TESTED & BUILT LOCALLY — PREVIEW DEPLOY BLOCKED BY INVALID VERCEL_TOKEN
---

# Phase 2 Staging Validation Report

> **Honest Status Boundary:**
> - **Implemented & Locally Tested:** YES (`npm ci`, `check:type`, `eslint`, `test:security`, `test:seo-integrity`, `next build` all passed).
> - **Vercel Preview Deployed:** **NO — BLOCKED at Gate 5** (`VERCEL_TOKEN` environment variable is invalid).
> - **Production Deployed / Verified:** **NO** (not authorized).

---

## 1. Source & Destination Commits

| Role | Branch / Ref | Commit | Notes |
| :--- | :--- | :--- | :--- |
| **Remote Base (`origin/main`)** | `origin/main` | `3d92c345e1aa26fa056bfb9e96c8a37a976425c4` | Confirmed unchanged via `git fetch origin main` |
| **Original Dev Branch** | `feature/ce-live-001-acceptance` | `ebec5249c9880acbfd011af74c53e4de3284f0d9` | Preserved untouched (+ Gate 0 backup intact) |
| **Merge Base** | — | `885c9ad49e32dcb83a25139ff6224aa9d4bf9b1c` | `origin/main` is 35 commits ahead; original branch is 9 commits ahead |
| **Integration Worktree** | `fix/phase1-platform-stabilization-20261230` | Off `3d92c345` | Isolated clean `git worktree` at `C:\newsjack-content\thebreakdown-os-phase2` |

### Nine Unique Commits on Original Branch (All Excluded)
All 9 commits (`ebec5249`..`3460d6e4`) belong to the research-engine Pass-4 / Holdout-v8/v9/v10 acceptance track or Issue #90 staging containment and were **intentionally excluded** from this stabilization branch.

---

## 2. Selective Transfer Manifest

### Included Application Changes (`9 files changed, +75 / -53`)
| File | Action | Rationale |
| :--- | :--- | :--- |
| `components/home/MissionBar.tsx` | Modified | Fixed `"No editorial courage."` → `"No false confidence."` |
| `components/story/blocks/KeyNumbersBlock.tsx` | Modified | Added `Array.isArray(items)` + null/undefined item filtering before rendering `item.value` |
| `components/home/DeepDivesGrid.tsx` | Modified | Prevented emitting empty `<img>` or placeholder SVGs via `hasApprovedImage` check |
| `components/monetization/AdSlot.tsx` | Modified | Return `null` when `NEXT_PUBLIC_ADSENSE_CLIENT` is unset (removed stub `"Sponsor Ad Slot"` box) |
| `lib/comprehension/next-best-understanding.ts` | Modified | Replaced exposed debug template string (`primary entity [none]`) with clean reader copy |
| `app/news-sitemap.xml/route.ts` | Modified | Switched to async `@/services/bootstrap` (0-arg signature matching `origin/main`), preserved `origin/main`'s `getPublicStorySummaries` egress optimization, added `try/catch` returning HTTP `503` on upstream error |
| `lib/newsletter/provider.ts` | Modified | Require both `BEEHIIV_API_KEY` and `BEEHIIV_PUB_ID` in `getNewsletterProvider()` |
| `next.config.js` | Modified | Added `https://analytics.google.com`, `https://*.google-analytics.com`, and `https://*.analytics.google.com` to `connect-src` |
| `CHANGELOG.md` | Modified | Recorded Phase 2 selective integration entry |

### Included Documentation (9 Files)
- `docs/audits/THEBREAKDOWN_PLATFORM_BASELINE.md`
- `docs/audits/THEBREAKDOWN_SWOT.md`
- `docs/newsroom/STORY_AGENT_CAPABILITY_MATRIX.md`
- `docs/roadmap/90_DAY_IMPLEMENTATION_ROADMAP.md`
- `docs/roadmap/PHASE-1-EXECUTION-REPORT.md`
- `docs/architecture/STORY_CONTEXT_CONTRACT.md`
- `docs/architecture/STORY_EVENT_ARCHITECTURE.md`
- `docs/architecture/STORY_INTELLIGENCE_ARCHITECTURE.md`
- `docs/security/AGENT_INTEGRATION_SECURITY_REVIEW.md`

### Intentionally Excluded
- `services/newsroom/agents/registry.ts` & `services/newsroom/skills/registry.ts`: **Not present on `origin/main`** (untracked in original dirty working tree; preserved in Gate 0 backup for separate PR).
- All 9 research-engine Pass-4 / Holdout commits and remaining 1,100+ dirty working-tree entries.

---

## 3. P0 Defect Closure Matrix

| ID | Original Live Defect | Root Cause | Fix Location | Local Status | Live/Preview Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **P0-01** | Hero lead story client crash (`Cannot read properties of undefined (reading 'value')`) | Unguarded `items.map` in `KeyNumbersBlock.tsx` | `components/story/blocks/KeyNumbersBlock.tsx` | **FIXED & BUILT** | Pending Preview deploy |
| **P0-02** | 4 Investigation cards emit `<img src="">` | Always rendered `<img>` when `item.heroImage` truthy even if resolver returned empty/placeholder | `components/home/DeepDivesGrid.tsx` | **FIXED & BUILT** | Pending Preview deploy |
| **P0-03** | Exposed debug string (`primary entity [none]`), stub ad slot, `"No editorial courage."` typo | Unprovisioned ad fallback & dev rationale template in `origin/main` | `AdSlot.tsx`, `next-best-understanding.ts`, `MissionBar.tsx` | **FIXED & BUILT** | Pending Preview deploy |
| **P0-04** | `/news-sitemap.xml` empty/broken | Imported sync `@/lib/bootstrap` without `try/catch` | `app/news-sitemap.xml/route.ts` | **FIXED & BUILT** | Pending Preview deploy |
| **P0-05** | GA4 CSP violations (`connect-src`) | Missing `analytics.google.com` & `*.google-analytics.com` in `connect-src` | `next.config.js` | **FIXED & BUILT** | Pending Preview deploy |
| **P0-06** | Newsletter provider missing `BEEHIIV_PUB_ID` guard | `getNewsletterProvider()` checked only `BEEHIIV_API_KEY` | `lib/newsletter/provider.ts` | **FIXED & BUILT** | Pending Preview deploy |

*Open items requiring follow-up PRs:* `/topic/sports` 404 prefetch, `"6 source s"` pluralization spacing, `/search` `GENERAL` label + duplicate `× ×` clear button + nested `<main>`, white Reading Mode bar clash & mobile FAB overlap, `script-src` `'unsafe-inline' 'unsafe-eval'` CSP nonce migration, and `services/newsroom/` migration PR from Gate 0 backup.

---

## 4. Engineering Validation Results

| Check | Command | Result |
| :--- | :--- | :--- |
| **Clean Dependency Install** | `npm ci` | **PASS** — `1,069` packages (`22s`) |
| **TypeScript Check** | `npm run check:type` (`tsc --noEmit`) | **PASS** — exit `0`, `0` errors (caught & fixed `bootstrapServices()` 0-arg signature mismatch on `origin/main`) |
| **ESLint (Modified Files)** | `npx eslint <7 modified source/config files>` | **PASS** — exit `0`, `0` errors (`5` pre-existing warnings) |
| **Security & Migration Suite** | `npm run test:security` | **PASS** — exit `0` (`37/37` migrations, `45/45` API security, `78/78` RLS/SEC-003/004/006) |
| **SEO / Sitemap / RSS Integrity** | `npm run test:seo-integrity` | **PASS** — exit `0` (`37` sitemap/robots + `21` freshness + `40` RSS = `98/98`) |
| **Homepage, Story & SEO Tests** | `npx tsx tests/homepage.test.ts; tests/story-page.test.ts; tests/seo.test.ts` | **PASS** — `11/11` homepage + `7/7` story-page + `6/6` SEO (`24/24`) |
| **Production Build** | `npm run build` (`next build`) | **PASS** — exit `0`, `1,145/1,145` static pages generated (`1m 43s`) |

**Bundle Size Note (from `next build`):**
- `/topic/[slug]` First Load JS: `668 kB`
- `/story/[slug]` First Load JS: `498 kB`
- Shared baseline First Load JS: `206 kB`

---

## 5. Gate 5 Blocker — Vercel Preview Deployment

- `vercel` CLI `54.20.1` is installed.
- `vercel.json` is present (`ignoreCommand: node scripts/vercel-ignore-build.js` — note our branch modifies production files under `app/`, `components/`, `lib/`, and `next.config.js`, so preview builds will proceed automatically).
- **Exact Blocker:** Running `vercel whoami` returned:
  `Error: The token provided via VERCEL_TOKEN environment variable is not valid. Please provide a valid token.`
- **Action Taken:** Stopped without attempting credential workarounds or copying production secrets. Once a valid Preview/Staging `VERCEL_TOKEN` (or GitHub push triggering Vercel Preview) is provided, deploy `fix/phase1-platform-stabilization-20261230` to Preview and complete Gate 6 desktop/mobile browser verification & before/after screenshots.
