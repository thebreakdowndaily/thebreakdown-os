---
title: The Breakdown — 90-Day Platform Transformation Roadmap (Phase 0 Baseline)
date: 2026-12-30
status: PROPOSED — AWAITING PHASE 0 APPROVAL BEFORE IMPLEMENTATION
---

# 90-Day Implementation Roadmap

> **Gating Rule:** This roadmap is a prioritized engineering plan based on Phase 0 forensic evidence. Do **not** begin code implementation until the user approves the Phase 0 baseline, architectural reconciliation decisions, and PR batching strategy.

---

## Days 1–15: Stabilization, Trust Fixes & Working-Tree Hygiene

**Goal:** Eliminate P0 live defects, reconcile git drift, and lock down clean CI/CD baselines.

1. **Reconcile Dirty Working Tree:** Group the `1,111` pending git status entries on `feature/ce-live-001-acceptance` into reviewable, clean commits/branches (preserving all user changes).
2. **Fix P0 Lead Story Client Crash (`W-01`):** Add null/shape guards in `KeyNumbersBlock` / block renderers + `BlockErrorBoundary`, plus regression test for `madhya-pradesh-jal-jeevan-mission-tap-water-gap`.
3. **Fix P0 Media, Debug Text & Ad-Slot Placeholders (`W-03`):**
   - Never emit `src=""` on `<img>` cards (`DeepDivesGrid`, `TopicPage`, `StoriesArchive`).
   - Remove `"primary entity [none]..."` debug text in `lib/comprehension/next-best-understanding.ts`.
   - Hide/remove stub `AdSlot` placeholder when unprovisioned (align with `/about` editorial policy).
   - Fix `"6 source s"` spacing and `"No editorial courage."` copy typo.
4. **Fix P0/P1 Analytics & Crawlability (`W-04`):**
   - Release updated `next.config.js` CSP (`connect-src` for GA4) and plan nonce-based `script-src`.
   - Fix `/news-sitemap.xml` async `bootstrapServices` bug (`lib/bootstrap.ts` → `services/bootstrap.ts`).
   - Fix double `<title>` suffixes and missing `<link rel="canonical">` tags across public routes.
5. **Fix P1 Registry Drift:** Reconcile `SK-01`–`SK-24` IDs between `agents/registry.ts` and `skills/registry.ts` and add an automated registry invariant test.
6. **Exit Criteria:** 0 P0 crashes on live; 0 CSP console errors; clean `check:type`, `check:lint`, `test:security`, `test:migration`.

---

## Days 16–30: Canonical Story Context & Event Foundation

**Goal:** Make the published story the single canonical intelligence object without creating duplicate systems.

1. **Authoritative `CanonicalStoryContext` Contract (`docs/architecture/STORY_CONTEXT_CONTRACT.md`):**
   - Extend `types/canonical.ts` with permission-scoped `PublicStoryContext` (strict allowlist for reader UI & public AI) and `InternalNewsroomStoryContext` (for authenticated agents/editors).
   - Guarantee confidential newsroom records, right-of-reply drafts, and internal escalations are structurally excluded from `PublicStoryContext`.
2. **Consolidate Data Bootstrap (`W-08`):** Migrate remaining routes off sync `lib/bootstrap.ts` to async `services/bootstrap.ts`.
3. **Event-Driven Lifecycle Integration (`docs/architecture/STORY_EVENT_ARCHITECTURE.md`):**
   - Bridge canonical story lifecycle events (`STORY_CREATED`, `STORY_SUBMITTED`, `STORY_REVIEWED`, `STORY_APPROVED`, `STORY_PUBLISHED`, `STORY_UPDATED`, `STORY_CORRECTED`, `STORY_RETRACTED`, `STORY_SOURCE_ADDED`, `STORY_EVIDENCE_UPDATED`, `STORY_CLAIM_DISPUTED`, `STORY_DEVELOPMENT_DETECTED`) onto the durable `newsroom.workflow_jobs` queue rather than relying on in-memory `EventBus`.
   - Enforce idempotency keys, correlation IDs, bounded retries, and dead-letter visibility.
4. **Exit Criteria:** Permission-boundary tests pass (zero internal field leakage to public context); event idempotency & retry tests pass.

---

## Days 31–45: Story Intelligence Layer & Verified Agent Integration

**Goal:** Connect all 23 registered agents to persisted, story-linked intelligence outputs.

1. **Persist Structured Intelligence Outputs:** Extend the existing 5-tab `/api/v2/newsroom/stories/[id]/workspace` backend to surface outputs across all 7 intelligence dimensions (Research, Evidence, Fact-Check, Investigative, Editorial, Distribution, Visual), each tied to `canonical_story_id`, `story_version`, `agentId`, `executionId`, and provenance.
2. **Truthful Agent Runtime Readiness:** Replace hardcoded `capabilityStatus: 'production_verified'` with telemetry-backed status (registered / adapter_wrapped / verified_live_run).
3. **Update `.agents/AGENTS.md`** to match all 23 registered agents.
4. **Exit Criteria:** End-to-end authorized runs verified with persisted DB records across research → evidence → fact-check → QA → visual → SEO/GEO; all forbidden operations still fail closed.

---

## Days 46–60: Reader Experience, Design System & Discovery

**Goal:** Transform `thebreakdown.in` into a cohesive, mobile-first explanatory journalism experience.

1. **Unified Design System (`#000000` / `#1A1A1A` / `#FFD900`):** Resolve the 3 conflicting palettes across `HeroSection`, `DeepDivesGrid`, `TopicPage`, `StoryShell`, `SearchPage`, and `Newsletter` using `design-system/tokens.css`.
2. **Article Page Overhaul:**
   - Unify the two Reading Mode switchers into a single dark-surface control (no `E/S/R` truncation).
   - Fix mobile floating FAB overlap, nested `<main>` landmarks, semantic `<button>` citation triggers, and inline mobile timeline access.
   - Ship grounded **30-Second Breakdown** (from verified `answerSummary` / key claims) and **Explain Like I'm 15** mode.
3. **Homepage & Navigation Polish:** Tighten hero fold spacing at `1440×900`, fix `44×44px` mobile touch targets, wire `Escape` to close mobile drawer, fix footer `Privacy`/`Terms` links, and deploy `GOVERNANCE` filter pill on `/stories`.
4. **Search, Topics & Authors:**
   - Include `category` in search index (stop labeling all results `GENERAL`), remove duplicate `× ×` clear buttons, wire real pagination in `SearchLayout.tsx`, fix `/topic/sports` 404 prefetch, fix `/topic/economy` zero stats & empty `GraphPreview`.
   - Ship real `/author/[slug]` pages with `Person`/`ProfilePage` JSON-LD (replacing institutional-only stubs where verified author data exists).
5. **Exit Criteria:** 0 axe-core critical/serious WCAG violations; verified desktop (`1440×900`, `1366×768`) & mobile (`375×812`, `390×844`) screenshots; Core Web Vitals baseline measured.

---

## Days 61–75: "Ask The Breakdown", Newsletter & Continuous Monitoring

**Goal:** Deliver safe AI-assisted learning and verified audience retention.

1. **Ask The Breakdown (Story-Grounded Conversational AI):**
   - Replace client-supplied `context` in `app/api/ai/copilot/route.ts` with server-side `PublicStoryContext` lookup.
   - Support Simple / Standard / Detailed / Expert modes; enforce untrusted-input boundaries, prompt-injection defenses, strict citation allowlisting, and explicit refusal when unsupported by published sources.
2. **Newsletter End-to-End:** Embed `<SubscribeForm />` directly on `/newsletter`, verify `BEEHIIV_PUB_ID` guard in `getNewsletterProvider()`, add consent record + double-opt-in confirmation webhook + preference/unsubscribe handling.
3. **Continuous Post-Publish Monitoring:** Schedule `MonitoringAgent` checks for source mutations, retractions, and correction triggers via durable jobs.
4. **Exit Criteria:** Adversarial AI prompt-injection/grounding suite passes; newsletter double-opt-in verified in staging (or explicitly kept in honest `unavailable` mode until provider secrets are provisioned).

---

## Days 76–90: Full Verification, Staging Gate & Production Readiness

**Goal:** Certify release readiness with real evidence — never assuming untested status.

1. Full security audit (`test:security`, `test:migration`, RLS checks, CSP nonce hardening, secret scan).
2. Full accessibility & mobile regression sweep across all 10 page archetypes.
3. Core Web Vitals benchmark (field + lab) and bundle audit (`ANALYZE=true npm run build` ensuring `three`/`globe.gl`/`d3` do not leak onto `/` or `/story/[slug]`).
4. Staging deployment, smoke tests, and E2E editorial publication drill preserving human EIC Ed25519 sign-off.
5. Produce final `PLATFORM_TEST_REPORT.md` and `PRODUCTION_READINESS_REPORT.md` with honest status labels (`IMPLEMENTED` / `TESTED` / `VERIFIED IN STAGING` / `PRODUCTION DEPLOYED` / `PRODUCTION VERIFIED`).
