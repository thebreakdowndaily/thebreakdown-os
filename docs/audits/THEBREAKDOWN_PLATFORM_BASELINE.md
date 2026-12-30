---
title: The Breakdown — Platform Forensic Baseline (Phase 0)
date: 2026-12-30
branch: feature/ce-live-001-acceptance
head_commit: ebec5249
scope: Repository codebase, CI/CD, Supabase migrations, Newsroom Agent Ecosystem, and live https://thebreakdown.in
status: PHASE 0 BASELINE COMPLETE — NO APPLICATION CODE MODIFIED
---

# The Breakdown (`thebreakdown.in`) — Forensic Platform Baseline

> **Evidence Rule:** Every statement below distinguishes **directly verified** state (repository files, git state, live Chromium browser verification on `https://thebreakdown.in`) from **prior archived evidence** ([`docs/WEBSITE_AUDIT.md`](../WEBSITE_AUDIT.md), 2026-12-26) and **unverified/proposed** items. No production credentials, infrastructure, or publication authority were modified.

---

## 1. Repository & Deployment State

| Dimension | Verified State | Evidence |
| :--- | :--- | :--- |
| **Root & Branch** | `C:/newsjack-content/thebreakdown-os` on `feature/ce-live-001-acceptance` | `git rev-parse --show-toplevel`, `git branch --show-current` |
| **HEAD Commit** | `ebec5249` (`chore(release-candidate): [RC-002] include pdf-parser BT/ET boundary fix & benchmark matching helper required by Level 2`) | `git log -10 --oneline` |
| **Working Tree Dirty State** | **1,111 entries:** `741` untracked (`??`), `232` modified (`M`), `138` deleted (`D`) | `git status --short` |
| **Route Group Refactor** | The `138` `D app/...` deletions reflect routes moved into Next.js route groups `app/(public)/` and `app/(newsroom)/` (e.g., `app/(public)/page.tsx`, `app/(public)/story/[slug]/page.tsx`, `app/(newsroom)/cms/`, `app/(newsroom)/newsroom/`) | `Get-ChildItem -Path app -Filter page.tsx -Recurse` |
| **Framework & Runtime** | Next.js `^15.5.29`, React `^19.2.7`, TypeScript `^5.5.0`, Tailwind CSS `^3.4.0`, Supabase SSR/JS, `@sentry/nextjs ^10.78.0`, `@google/genai ^3.0.0`, `@tavily/core ^1.0.0`, `pg ^8.22.0`, `sharp ^0.35.6`, `zod ^4.6.7` | [`package.json`](../../package.json) |
| **Node Engine Mismatch** | `package.json` declares `"node": ">=24.0.0"`, while `AGENTS.md` (reviewed 2026-10-15) and prior audit docs still state `>=22.0.0` / Node 22 in GitHub Actions | [`package.json`](../../package.json), [`AGENTS.md`](../../AGENTS.md) |
| **Live vs. Repo Divergence** | `https://thebreakdown.in` runs an **older build** than the checked-out working tree (e.g., live `/stories` lacks `GOVERNANCE` filter pill; live footer `Privacy`/`Terms` link to `/about`; live articles display `Explorer / Scholar / Researcher` alongside `Quick Brief / Standard / Deep Research`) | Live browser audit (2026-12-30) vs. checked-out source |
| **Auth-Gated Newsroom** | Live `https://thebreakdown.in/cms` and `/newsroom` both redirect cleanly to `/login?redirect=%2F...` (HTTP 200) | Live browser audit (2026-12-30) |

---

## 2. Website & Product Audit (`https://thebreakdown.in`)

### 2.1 Live Verification Matrix (2026-12-30)

| Page / Route | HTTP | Status | Verified Observations |
| :--- | ---: | :--- | :--- |
| `/` (Desktop `1440×900` & Mobile `375×812`) | `200` | **Degraded (P0/P1)** | Zero mobile horizontal overflow. Hero uses `/images/placeholders/policy-placeholder.svg` with internal warning alt text. All 4 Investigation `<img>` elements have `src=""` and `alt=""`. Hero CTAs clip near bottom of `1440×900` fold. Copy typo under `"Our Standard"`: `"No editorial courage."` Footer `Privacy`/`Terms` both link to `/about`. Mobile header buttons (`36×28`, `36×36`) < `44×44px` touch target; `Escape` does not close mobile menu. |
| `/story/madhya-pradesh-jal-jeevan-mission-tap-water-gap` | `200` | **CRITICAL CRASH (P0)** | Renders Next.js error boundary (`"Something went wrong"`) on both hero click and reload. Console error: `TypeError: Cannot read properties of undefined (reading 'value')` in `_next/static/chunks/3628-aa25200959bb9a1d.js:18`. |
| `/story/bcci-domestic-mandate-ranji-economics` | `200` | **Degraded (P0/P1)** | Full content, 6 inline citations `[1]`–`[6]`, expandable Evidence Ledger, and `?mode=quick` work. Issues: white light-mode Reading Mode pill bar (`Explorer / Scholar / Researcher`) clashes on dark page & truncates to `E / S / R` on mobile; duplicate depth switcher with `Quick Brief / Standard / Deep Research`; floating green `"Context & Timeline"` FAB overlaps byline/cards on mobile `375×812`; exposed debug string `"primary entity [none], policy category [governance]"`; visible `"Sponsor Ad Slot - leaderboard"` box; `"6 source s · 6 documented claim s"` spacing bug; `"Next Best Understanding"` prefetches `/topic/sports` -> **HTTP 404**; inline citation markers are `<div>`/`<span>` instead of semantic `<button>`; nested `<main>` landmarks. No reader-facing AI chat/summary widget exists. |
| `/topics` | `200` | **Degraded (P2)** | Displays raw route paths (e.g., `/topic/agriculture`). Economy card shows `11 STORIES` vs `10` on `/topic/economy`. |
| `/topic/economy` | `200` | **Degraded (P1)** | Visible `"POSITION:"` breadcrumb prefix; `Topic Statistics` shows `10 STORIES`, `0 CLAIMS`, `0 ORGS`, `0 COUNTRIES`; `Knowledge Graph (282 nodes · 561 connections)` renders an empty black box; blank thumbnail boxes. |
| `/stories` | `200` | **Degraded (P1)** | Lists 45 stories; missing `Governance` filter pill on live despite top stories tagged `governance`; nested `<main>`; blank thumbnails. |
| `/search?q=India` | `200` | **Degraded (P1)** | Returns 14 stories, 1 collection, 1 chapter with type filters. Issues: duplicate clear buttons (`× ×`), all story cards mislabeled `GENERAL`, double `<title>` suffix (`Search: India — The Breakdown — The Breakdown`), visible `"POSITION:"` breadcrumb prefix, nested `<main>`. |
| `/newsletter` & `/subscribe` | `200` | **Functional UI / Unverified Delivery** | `/newsletter` lacks an inline `<form>` (adds click hop to `/subscribe`). Server code ([`lib/newsletter/provider.ts`](../../lib/newsletter/provider.ts)) properly uses fail-closed `StubProvider` returning `503 unavailable` unless `BEEHIIV_API_KEY` + `BEEHIIV_PUB_ID` are set. Consent ledger, preference management, unsubscribe, and double-opt-in confirmation webhook are **not yet implemented**. |
| `/cms`, `/newsroom` | `307 → 200` | **Auth-Protected** | Both redirect to `/login?redirect=%2Fcms` and `/login?redirect=%2Fnewsroom`. |

### 2.2 Site-Wide Console & Security Header Observations
- **CSP vs. GA4 (P0/P1):** Every page on `https://thebreakdown.in` logs CSP blocks on `connect-src` (`analytics.google.com`, `www.google.com`, `stats.g.doubleclick.net`) and `img-src` (`www.google.co.in/ads/ga-audiences`). Note: the checked-out [`next.config.js`](../../next.config.js) already adds `analytics.google.com` and `*.analytics.google.com` to `connect-src`, but retains `'unsafe-inline' 'unsafe-eval'` in `script-src`.
- **Archived Screenshots:**
  - Existing baseline archive (33 PNGs, 2026-12-26): [`docs/baseline-screenshots/`](../baseline-screenshots/) (covers homepage desktop/mobile, story crash & working story, topic, search, about, contact, newsletter, stories, 404, local dev 500).
  - Fresh 2026-12-30 host-verified browser audit screenshot: archived externally during the local browser-verification session (not committed to the repository; live verification evidence recorded in [`PHASE-2-STAGING-VALIDATION-REPORT.md`](../roadmap/PHASE-2-STAGING-VALIDATION-REPORT.md) and [`PHASE-3-UX-REMEDIATION-REPORT.md`](../roadmap/PHASE-3-UX-REMEDIATION-REPORT.md)).

---

## 3. Canonical Story, Editorial & Newsroom Infrastructure

### 3.1 What Already Exists (Do Not Rebuild)
- **Canonical Story Model:** [`types/canonical.ts`](../../types/canonical.ts) defines `Story`, `StoryBlock`, `Claim`, `Source`, `FreshnessMetadata`, `RightOfReplyRecord`, `EditorialQualityReport`, `answerSummary`, and `StoryMetadata`.
- **Editorial Authority & Constitution:** [`docs/editorial/editorial-constitution.md`](../editorial/editorial-constitution.md) (`Version 1.1 — Evidence Standard (Locked)`), [`lib/editorial/publication-gate.ts`](../../lib/editorial/publication-gate.ts), [`lib/editorial/gold-standard-review.ts`](../../lib/editorial/gold-standard-review.ts), [`lib/editorial/audit-store.ts`](../../lib/editorial/audit-store.ts), [`lib/editorial/authority-model.ts`](../../lib/editorial/authority-model.ts).
- **Atomic & Fenced Publication Pipeline:** Migrations `035`–`054` in [`supabase/migrations/`](../../supabase/migrations/) enforce atomic publication, embargo integrity, retraction procedure (`040`), broker RLS closure (`047`), unified newsroom workflow schema (`049`), authorization v4 context closure (`051`), and private role lookup security definer closure (`054`).
- **24-State Durable Workflow Engine:** [`services/newsroom/workflow/end-to-end.ts`](../../services/newsroom/workflow/end-to-end.ts) + [`lib/contracts/index.ts`](../../lib/contracts/index.ts) implement durable `newsroom.workflow_jobs` with `FOR UPDATE SKIP LOCKED` leasing, idempotency keys, retries, dead-lettering, and Ed25519 release-broker authorization.
- **Internal 5-Tab Story Intelligence Workspace API:** [`app/api/v2/newsroom/stories/[id]/workspace/route.ts`](../../app/api/v2/newsroom/stories/[id]/workspace/route.ts) already aggregates story versions, claim audits, workflow steps/transitions, archived snapshots, contradictions, mutations, escalations, quality report, publication gate blockers, and corrections — gated by `guardIntelModule('newsroom')`.
- **23 Registered Newsroom Agents & 24 Skills:** [`services/newsroom/agents/registry.ts`](../../services/newsroom/agents/registry.ts) registers 10 legacy + 13 specialized v2 agents with Zod I/O schemas, `NewsroomPermissionGuard`, `NewsroomSupervisor`, and `AgentExecutionMonitor`. (See [`STORY_AGENT_CAPABILITY_MATRIX.md`](../newsroom/STORY_AGENT_CAPABILITY_MATRIX.md) for the verified **skill-ID drift** and integration gaps.)
- **Story Page Safeguards:** [`app/(public)/story/[slug]/page.tsx`](../../app/(public)/story/[slug]/page.tsx) enforces `isCanonicalStoryPublic`, `RetractionTombstone`, `hasRenderableNarrativeContent`, `listPublishedCorrections`, `createStoryJsonLd`, and `resolveNextBestUnderstanding`.

### 3.2 Key Architectural Gaps Identified
1. **No Unified Permission-Aware `CanonicalStoryContext` DTO:** Internal newsroom (`workspace/route.ts`), workflow (`end-to-end.ts`), public story rendering (`presentation-model.ts`), and reader AI (`app/api/ai/copilot/route.ts`) assemble story context separately.
2. **Unsecured / Entity-Only Reader AI Copilot:** [`app/api/ai/copilot/route.ts`](../../app/api/ai/copilot/route.ts) only supports `skill === 'entity'`, trusts client-supplied `context` directly from the request body, and has no story-grounded **"Ask The Breakdown"** endpoint, citation verification, or prompt-injection isolation.
3. **Dual Event Systems:** [`lib/events/event-bus.ts`](../../lib/events/event-bus.ts) is an in-memory pub/sub bus (`MAX_HISTORY = 500`, no persistence/DLQ/retries) separate from the durable Postgres `newsroom.workflow_jobs` queue.
4. **Dual Bootstrap Entry Points:** Both `services/bootstrap.ts` (async, Supabase-aware) and `lib/bootstrap.ts` (sync, static memory store) coexist, causing silent divergence (e.g., `/news-sitemap.xml`).
5. **Agent/Skill Registry Drift:** `services/newsroom/agents/registry.ts` and `services/newsroom/skills/registry.ts` disagree on `SK-15`–`SK-24` assignments, and `.agents/AGENTS.md` omits all 13 specialized v2 agents.
6. **Three Conflicting Design Palettes:** Earth/Ochre (`#0E0D0B` / `#C9A84C` / Playfair), terminal dark emerald (`#0A0A0A` / `emerald-400`), and legacy gray/amber (`#151515` / `amber-400`) coexist instead of one cohesive brand token system (target reference: `#000000` / `#1A1A1A` / `#FFD900`).
7. **Incomplete Author & Newsletter Systems:** `/authors` redirects to `/about/team` (no rich individual `Person`/`ProfilePage` author pages); newsletter lacks consent/preferences/unsubscribe/double-opt-in webhook; `getNewsletterProvider()` checks `BEEHIIV_API_KEY` without checking `BEEHIIV_PUB_ID`.
8. **CI/CD & Schema Hygiene:** `.github/workflows/ci.yml` and `.github/workflows/production-deploy.yml` overlap on lint/type/security/migration/build gates; root `migrations/` (D1/SQLite) coexists with `supabase/migrations/` (Postgres); `adr/` and `docs/adr/` both exist with colliding IDs; `next.config.js` still allows `'unsafe-inline' 'unsafe-eval'` in `script-src`.

---

## 4. Technical Stack & Infrastructure Inventory

- **Presentation / App Layer:** Next.js 15.5.29 App Router with route groups `app/(public)/` and `app/(newsroom)/`, plus API routes under `app/api/`, `app/api/v1/`, `app/api/v2/`, and `app/api/up403/v1/`.
- **Data Layer:** Supabase / PostgreSQL (54 migrations `001`–`054`, RLS authoritative).
- **Deployment & Edge:** Vercel + Cloudflare DNS/CDN/security ([`reconcile-cloudflare.yml`](../../.github/workflows/reconcile-cloudflare.yml)).
- **Observability:** `@sentry/nextjs` configured in `next.config.js` + structured correlation-ID logging in `lib/infrastructure/logger.ts`.
- **Search:** Scored in-memory index rebuilt from `bootstrapServices` (`app/api/search/route.ts` with rate limiting and pagination, though `SearchLayout.tsx` hardcodes `totalPages={1}`).
- **CI Workflows (5):** `audit-framework.yml`, `ci.yml`, `production-deploy.yml`, `reconcile-cloudflare.yml`, `security-scans.yml` (OSV + Gitleaks).
