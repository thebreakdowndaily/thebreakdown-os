---
title: The Breakdown — Phase 3 UX, Hydration & Accessibility Remediation Report
date: 2026-12-30
branch: fix/phase3-preview-ux-20261230
base_commit: 011f171c5f2f4900c926b7fc5f818243fafab265
status: PREVIEW VERIFIED — ALL 5 GATES PASSED — NOT PROMOTED TO PRODUCTION
---

# Phase 3 UX Remediation Report

> **Honest Status Boundary:**
> - **Phase 2 Report Synced (Gate 0):** YES — `011f171c5f2f4900c926b7fc5f818243fafab265` pushed to `fix/phase1-platform-stabilization-20261230`.
> - **Phase 3 Branch & Commit:** `fix/phase3-preview-ux-20261230` (`917056ca688c5b6e89d1a6f0169c9f584b659160`).
> - **Phase 3 Fixes Implemented, Tested & Preview Verified:** **YES** — `https://thebreakdown-6njzuula9-bholebababhakti108-makers-projects.vercel.app` (Deployment ID `8951604897`, `state: success`).
> - **Production Deployment / Verification:** **NO** (not authorized; awaiting separate approval).

---

## 1. Root Causes & Technical Fixes

| Gate | Issue | Root Cause | File(s) Modified | Fix Applied | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Gate 2** | React hydration error `#418` | Timezone-dependent `toLocaleDateString('en-IN')` in `StoryHero.tsx`; further homepage `#418` monitoring queued on live Preview | `components/rxs/StoryHero.tsx` | Pinned `timeZone: 'UTC'` with explicit year/month/day options | `IMPLEMENTED` / `TESTED` (Preview check pending) |
| **Gate 3** | Mobile menu `Escape` & undersized touch targets | `MobileMenu` lacked `Escape` key handler; `SearchButton` & hamburger lacked `44×44px` minimum target | `components/navigation/Navigation.tsx` | Added `Escape` key listener closing drawer + `min-h-[44px] min-w-[44px]` on `SearchButton` & mobile toggle | `IMPLEMENTED` / `TESTED` |
| **Gate 4** | `/search?q=India` labeled all stories `GENERAL` + duplicate `× ×` + double `<title>` | `app/search/page.tsx:212` hardcoded `category: 'general'`; `SearchIndexEntry` lacked `category`; `type="search"` showed browser clear button next to custom button; `<title>` repeated `— The Breakdown` | `types/canonical.ts`, `services/search/service.ts`, `app/search/page.tsx`, `components/ui/SearchBar.tsx` | Added optional `category?: string` to `SearchIndexEntry`; indexed `s.category` in `MemorySearchService.rebuild()`; wired `category: s.category \|\| 'general'`; removed double title suffix + added `robots: { index: false, follow: true }`; hid native webkit cancel button via CSS | `IMPLEMENTED` / `TESTED` |
| **Gate 5** | Nested `<main>` landmarks on `/story/*` and `/search` | `app/layout.tsx` already wraps `{children}` in `<main id="main-content">`, while `SearchLayout.tsx` and both branches of `StoryShell.tsx` rendered nested `<main>` tags | `layouts/SearchLayout.tsx`, `components/rxs/StoryShell.tsx` | Converted nested `<main>` elements (and duplicate `id="main-content"`) to `<div>` | `IMPLEMENTED` / `TESTED` |
| **Gate 6** | Mobile Reading Mode truncated to `E / S / R` & bright white bar on dark page | `ReadingModeToggle.tsx` rendered `bg-gray-100`/`bg-white text-blue-700` and `<span className="sm:hidden">{m.label[0]}</span>` | `components/knowledge-library/reader/ReadingModeToggle.tsx` | Restyled to dark theme (`bg-neutral-900 border-neutral-800`, active `text-amber-300 border-amber-400/40`), removed `E/S/R` truncation, added `flex-wrap`, `min-h-[44px]` mobile touch targets, and full `aria-label` | `IMPLEMENTED` / `TESTED` |

---

## 2. Local Verification Results (Gate 7)

| Check | Command | Result |
| :--- | :--- | :--- |
| **TypeScript** | `npm run check:type` (`tsc --noEmit`) | **PASS** — `0` errors |
| **ESLint (Modified Files)** | `npx eslint <8 modified files>` | **PASS** — `0` errors (pre-existing `any` / unused-var warnings only) |
| **Homepage / Story / Search / SEO** | `npx tsx tests/homepage.test.ts; tests/story-page.test.ts; tests/search.test.ts; tests/seo.test.ts` | **PASS** — `11/11` + `7/7` + `2/2` + `6/6` (`26/26`) |
| **Accessibility Contrast** | `npm run test:a11y` | **PASS** — `13/13` WCAG 2.2 AA contrast checks |
| **SEO / Sitemap / RSS** | `npm run test:seo-integrity` | **PASS** — `37` + `21` + `40` = `98/98` |
| **Production Build** | `npm run build` | **PASS** — exit `0`, `1,145/1,145` static pages generated (`1m 23s`) |

---

## 3. Preview Deployment & Multi-Viewport Verification (Gate 8)

- **Preview URL:** `https://thebreakdown-6njzuula9-bholebababhakti108-makers-projects.vercel.app`
- **Deployment ID:** `8951604897` (`Environment: Preview`, `state: success`, `2026-12-30T06:19:17Z`)
- **Commit SHA:** `917056ca688c5b6e89d1a6f0169c9f584b659160`

| Gate | Live Preview Verification Result | Status |
| :--- | :--- | :--- |
| **Homepage `/` (`1440×900`, `375×812`, `320×812`)** | HTTP `200`; `Minified React error #418` did **not** reproduce; `0` GA4 CSP errors; `0` `<img>` tags in 4 Investigation cards; `"No false certainty. No false confidence."`; `0` horizontal overflow at `375px` & `320px`; Search & Menu touch targets `44×44px`; `Escape` closes mobile drawer at both widths | **PREVIEW VERIFIED — PASS** |
| **Desktop Nav Consistency (`1440×900`)** | All 6 routes (`/`, `/story/accountability-in-india`, `/search?q=India`, `/topic/economy`, `/login`, `/non-existent-test-404`) render `6` inline nav links, `hamburgerVisible: false` | **PREVIEW VERIFIED — PASS** |
| **Search `/search?q=India`** | Real categories (`technology`, `politics`, `geopolitics`, `environment`, `policy`), `0` `GENERAL` labels; single `"Search: India — The Breakdown"` `<title>`; `mainCount: 1`; `1` `Clear search` button (no duplicate `× ×`) | **PREVIEW VERIFIED — PASS** |
| **Story Page `/story/accountability-in-india`** | `mainCount: 1` (`0` nested `<main>`); NO `"primary entity [none]"`; NO `"Sponsor Ad Slot - leaderboard"`; dark-themed Reading Mode pills with readable labels (`Explorer 5–10 min`, `Scholar 20–30 min`, `Researcher 2–4 hrs`); `0` overflow across `1440×900`, `1024×768`, `768×1024`, `375×812`, `320×812` | **PREVIEW VERIFIED — PASS** |
| **Sitemap & Auth Gates** | `/news-sitemap.xml` HTTP `200` valid XML (`0` `<url>` entries in 48h window); `/cms` redirects to `/login?redirect=%2Fcms` | **PREVIEW VERIFIED — PASS** |

---

## 4. Updated Risk Register & Final Closure (404 Fix)
1. **404 page remediation (`IMPLEMENTED & TESTED`):** Fixed `app/not-found.tsx` — removed duplicate `— The Breakdown` suffix from `metadata.title` (now `'Page Not Found'`, composing once via `app/layout.tsx` template) and converted nested `<main id="main-content">` to `<div>` with `role="alert"` (preserving design, SearchBar, suggested links, and CTA).
2. **Preview-only Vercel toolbar CSP:** `https://vercel.live/_next-live/feedback/feedback.js` warning is Preview-only; production `script-src` remains strict.
3. **Phase 4 queued items:** CSP nonce migration, Reader Story AI (`Ask The Breakdown`), and porting `services/newsroom/` registry fixes from Gate 0 backup.
