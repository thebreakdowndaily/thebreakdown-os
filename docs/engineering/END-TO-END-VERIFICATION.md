# End-to-End & Performance Verification Report

**Date:** 2026-12-29  
**Targets:** Live Production (`https://thebreakdown.in`, commit `3d92c345`) and Recovery Build (`security/master-recovery-20261229` via `next start -p 3100`)

---

## 1. Live Production Baseline vs Recovery Branch Performance (Playwright CWV Traces)

### Root Cause of Story CLS `0.65–0.93` and Delayed LCP (`3.1–4.0s`)
- **Attribution Trace (`profile_cwv_trace.mjs` against `https://thebreakdown.in/story/mgnrega-reform`):**
  - Initial SSR painted ONLY the site Header + `<FOOTER>` (`tag: FOOTER`, `y=64px` on mobile, `y=379px` on desktop) because [`app/story/[slug]/page.tsx`](../../app/story/[slug]/page.tsx) wrapped [`ClientStoryExperience`](../../components/rxs/ClientStoryExperience.tsx) in `<Suspense fallback={null}>` while calling `useSearchParams()` at the top level.
  - At `~3108ms` (desktop) / `3554ms` (mobile), client hydration replaced the `0px` placeholder with the full article, pushing `<FOOTER>` off-screen (`CLS = 0.5801` desktop / `0.9242` mobile) and delaying LCP to `3124ms`–`3568ms`.
  - Additionally, [`components/rxs/StoryShell.tsx`](../../components/rxs/StoryShell.tsx) emitted nested `<main id="main-content">` inside `RootLayout`'s `<main id="main-content">`.
- **Root-Cause Remediation (`security/master-recovery-20261229`):**
  - Refactored `ClientStoryExperience` to default synchronously to `'standard'` mode during SSR and isolate `useSearchParams()` inside a child `<Suspense fallback={null}><ReadingModeParamSync /></Suspense>`, removing the outer Suspense wrapper in `app/story/[slug]/page.tsx`.
  - Replaced nested `<main id="main-content">` inside `StoryShell.tsx` with `<div>` so `RootLayout` provides the single `<main id="main-content">` landmark.

### Before (Live `https://thebreakdown.in`) vs After (Local `next build` + `next start -p 3100`)

| Route | Viewport | Live `https://thebreakdown.in` | Recovered Local `next start` | Result |
| :--- | :---: | :---: | :---: | :---: |
| `/story/mgnrega-reform` | Desktop | `TTFB 233ms, FCP 1956ms, LCP 3124ms, CLS 0.5801` (baseline `4032ms / 0.6528`) | **`TTFB 35ms, FCP 256ms, LCP 256ms, CLS 0.0001`** | **PASS (`-99.98%` CLS)** |
| `/story/mgnrega-reform` | Mobile | `TTFB 252ms, FCP 1740ms, LCP 3568ms, CLS 0.9242` (baseline `3308ms / 0.9279`) | **`TTFB 5ms, FCP 196ms, LCP 196ms, CLS 0.0000`** | **PASS (`0` CLS)** |
| `/` (Homepage) | Desktop | Cold `FCP/LCP 6212ms` -> Warm `TTFB 641ms, FCP/LCP 1356ms, CLS 0.0011` | **`TTFB 22ms, FCP/LCP 188ms, CLS 0.0016`** | **PASS** (note: live origin TTFB/CSS cold cache dominates edge latency) |
| `/` (Homepage) | Mobile | `TTFB 489ms, FCP/LCP 2800ms, CLS 0.0228` (`Playfair` font swap) | **`TTFB 4ms, FCP/LCP 172ms, CLS 0.0000`** | **PASS** (`< 2.5s`, `< 0.1` CLS) |

---

## 2. Recovery Branch Automated Verification Suite (Latest Run After All Code Changes)

- **Supply-Chain Audit:** Root `npm audit --omit=dev` -> `0` vulns; Root `npm audit` -> `0` vulns; `audit/` `npm audit` -> `0` vulns.
- **TypeScript & ESLint:** `npm run check:type` -> `0` errors; `npm run check:lint` -> `0` errors (pre-existing warnings only).
- **Security Suite (`npm run test:security`):** PASS (`verify-migrations` `40/40`, `sec-003` `78/78`, `api-security`, `intel-auth`, `auth-regression`, `auth-redirect`, `rls`).
- **Database Migrations (`npm run test:migration` & `private-role-lookup-migration.test.ts`):** PASS (`40/40` files verified; `17/17` tests across Migrations `038`, `039`, `040`).
- **Vitest Security Tests (`staging-auth-consistency.test.ts` + `api-mutation-and-session-fail-closed.test.ts`):** PASS (`10/10` tests).
- **Institutional B2B & Cron Auth:** `institutional.test.ts` (`6/6`), `test-cron-auth-simulation.ts` (`3/3`).
- **Accessibility:** `npm run test:a11y` -> PASS; `npx playwright test tests/e2e/accessibility.spec.ts` -> **35 passed** across all 7 configured browser/device targets (`chromium`, `firefox`, `webkit`, `Mobile Chrome`, `Mobile Safari`, `Tablet Chrome`, `Tablet Safari`).
- **Production Build (`npm run build`):** PASS (`1134/1134` static/SSG pages).
