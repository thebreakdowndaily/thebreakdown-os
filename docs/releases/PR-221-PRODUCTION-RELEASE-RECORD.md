---
title: PR #221 — Production Release Record & Solo-Maintainer Governance Exception
date: 2026-12-30
pr_number: 221
pr_url: https://github.com/thebreakdowndaily/thebreakdown-os/pull/221
pr_head_sha: f0caa4a2f1f147909e8b618c4031d2bf89f0ab94
merge_commit_sha: 94dfa123337bbd0fc473698ff171f6d6dbb24ef2
merged_by: thebreakdowndaily
merged_at: 2026-12-30T08:06:42Z
production_url: https://thebreakdown.in
governance_exception: SOLO_MAINTAINER_REVIEW_EXCEPTION
status: PRODUCTION DEPLOYED — PARTIAL PASS (2 REMAINING DEFECTS IDENTIFIED)
---

# PR #221 — Production Release Record

## 1. Solo-Maintainer Governance Exception

- **Required Policy:** `main` branch protection requires `required_approving_review_count: 1` independent approving review.
- **Exception Recorded:** PR #221 was merged by solo maintainer `thebreakdowndaily` (`2026-12-30T08:06:42Z`) with `reviews: []` (`qodo-code-review` paused due to `qodo:billing-blocked`).
- **Compensating Controls Verified Before & After Merge:**
  - Both AI review findings (P1 doc accuracy on excluded `services/newsroom/` registry files; P2 `AdSlot` `ad_slot_rendered` impression guard + regression test) were fixed and pushed on `f0caa4a2f1f147909e8b618c4031d2bf89f0ab94`.
  - Zero changes to `supabase/migrations`, `middleware`, `.env`, `release-broker`, `authority-model`, `publication-gate`, or `.github/workflows/`.
  - All automated checks (`POP-1.0`, `Continuous Integration & Release Gates`, `Audit Framework`, `Gitleaks`, `OSV`) passed on both the PR head and merge commit `94dfa123337bbd0fc473698ff171f6d6dbb24ef2`.

## 2. Post-Merge Workflows & Production Deployment (`94dfa123337bbd0fc473698ff171f6d6dbb24ef2`)

| Check / Deployment | Status |
| :--- | :--- |
| `1. Validate & Test (CI)` (POP-1.0) | **`success`** |
| `Continuous Integration & Release Gates` | **`success`** |
| `3. Verify Production Edge Health & Canary Gate` | **`success`** |
| `verify` (Audit Framework) | **`success`** |
| `Gitleaks` | **`success`** |
| `OSV` dependency scan | **`success`** |
| `Vercel` Production Deployment (`8953468508`) | **`success`** |
| `GET https://thebreakdown.in/api/health` | **`HTTP 200`**, `status: "healthy"`, `commitSha: "94dfa123337bbd0fc473698ff171f6d6dbb24ef2"` |

## 3. Live Production Critical Routes (`https://thebreakdown.in`)

| Route / Check | HTTP | Status | Evidence |
| :--- | ---: | :--- | :--- |
| `/api/health` | `200` | **PASS** | `{"status":"healthy","check":"readiness","commitSha":"94dfa123337bbd0fc473698ff171f6d6dbb24ef2"}` |
| `/sitemap.xml` | `200` | **PASS** | `application/xml`, `23,965` bytes |
| `/news-sitemap.xml` | `200` | **PASS** | `application/xml; charset=utf-8`, `178` bytes (valid XML, `0` stories in 48h window) |
| `/rss` | `200` | **PASS** | `application/rss+xml; charset=utf-8`, `34,753` bytes |
| `/` (Desktop `1440×900` & Mobile `375×812`) | `200` | **PASS** *(2 GA4 Signals CSP logs)* | `mainCount: 1`, `0` React `#418`, `0` Investigation `<img>`s, `"No false confidence."`, `Escape` closes mobile drawer, `0` mobile overflow |
| `/story/bcci-domestic-mandate-ranji-economics` | `200` | **PASS** | `mainCount: 1`, NO `"primary entity [none]"`, NO `"Sponsor Ad Slot"`, dark Reading Mode pills (`Explorer / Scholar / Researcher`), `0` console errors |
| `/search?q=India` | `200` | **PASS** | `mainCount: 1`, real categories (`0` `GENERAL`), single `<title>`, `1` clear button |
| `/newsletter` & `/subscribe` | `200` | **PASS** *(gtag conversion CSP log on `/subscribe`)* | `mainCount: 1`, clean UI |
| `/non-existent-prod-verify-404` | `404` | **PASS** | `mainCount: 1`, single `"Page Not Found — The Breakdown"` `<title>` |
| `/cms` → `/login?redirect=%2Fcms` | `200` | **PASS** | Clean auth redirect |
| `/story/madhya-pradesh-jal-jeevan-mission-tap-water-gap` (Hero CTA) | `200` | **FAIL (P0 OPEN at PR #221 — subsequently resolved)** | Still threw `TypeError: Cannot read properties of undefined (reading 'value')` immediately after PR #221 *(historical status: subsequently resolved by PR #222, merged as `3e1f5fec0215b3d9460f6787c35f581d41990fc9`, and verified in production on December 30, 2026)* |

> **Historical status:** The P0 defect was open immediately following PR #221. It was subsequently resolved by PR #222, merged as `3e1f5fec0215b3d9460f6787c35f581d41990fc9`, and verified in production on December 30, 2026. See [`PR-222-PRODUCTION-RELEASE-RECORD.md`](./PR-222-PRODUCTION-RELEASE-RECORD.md).

## 4. Follow-Up Hotfix Required (Next PR)
1. **P0:** Fetch/inspect the exact `madhya-pradesh-jal-jeevan-mission-tap-water-gap` payload in production and fix the actual unguarded `.value` read (not `KeyNumbersBlock.tsx`).
2. **P1:** Set `allow_google_signals: false, allow_ad_personalization_signals: false` in `app/layout.tsx` `gtag('config', ...)` to stop `doubleclick.net` / `ads/ga-audiences` / `measurement/conversion` CSP errors without weakening CSP.
