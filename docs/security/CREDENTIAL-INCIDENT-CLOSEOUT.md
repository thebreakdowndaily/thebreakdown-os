# Credential Incident & Gitleaks Remediation Closeout

**Date:** 2026-12-29  
**Workflow Reference:** GitHub Actions `Security Scans` Run `52300030172` (scheduled `--log-opts="--all"` on `main`, commit `3d92c345`)  
**Scope:** Complete classification of all 224 SARIF findings, fixture remediation, credential rotation/revocation matrix, and repository visibility recommendation.

> **Security Notice:** No raw credential values are printed in this document.

---

## 1. Summary of 224 Findings (`results.sarif`)

| Classification | Count | Unique Fingerprints | Allowlisted in `.gitleaksignore`? | Disposition |
| :--- | ---: | ---: | :---: | :--- |
| Historical `service_role` JWTs (`swektehukscmsgxdzymw`) | 5 | 5 | **NO** | Project `swektehukscmsgxdzymw` confirmed `INACTIVE`; removed/redacted in `HEAD` |
| Historical Vercel Protection Bypass Secret | 1 | 1 | **NO** | Removed in `HEAD`; **confirmed rotated** via live Vercel project API (`zjma...3cF2` active, old secret absent) |
| Historical Supabase `anon` JWTs | 8 | 8 | **NO** | `swektehukscmsgxdzymw` & `lvfovvidtowadmnggzzf` are `INACTIVE`; `mskyhaunnlwtwvsqcmav` (`supabase/client.ts:30`) is a public client `anon` key removed from `HEAD` |
| Verified False Positives — OpenNext / Next.js Bundles (`a43139fd`) | 125 | 66 | Yes | Verified `0` JWTs, `0` GCP keys, `0` Stripe keys in commit `a43139fd` blobs |
| Verified False Positives — Editorial JSON `deduplicationKey` (`96cc9c66`) | 54 | 54 | Yes | Content deduplication identifiers (`dedup-*`) |
| Verified False Positives — Domain Identifiers, CSV Prose, Placeholder | 12 | 12 | Yes | `columnKey`, `rowKey`, `FOLLOW_KEY`, UI/export field keys, `YOUR_ANON_KEY` curl example |
| Verified False Positives — Synthetic Test Fixtures | 19 | 11 | Yes | Synthetic test patterns (`AIzaSyA1B2...`, `tb_live_invalid_bogus_key_12345`, `sig=mock_secret_signature`, dummy test secrets) |
| **Total** | **224** | **157** (143 allowlisted + 14 excluded) | **143 allowlisted** | **14 genuine historical tokens remain unsuppressed** |

Every `.gitleaksignore` entry uses exact `<commit-sha>:<path>:<rule-id>:<line-number>` fingerprinting (zero wildcards, zero path globs, zero genuine secrets suppressed).

---

## 2. Credential-by-Credential Rotation & Revocation Matrix

| Credential | Exposure Commit & File | Service / Project | Rotation / Revocation Status | Owner & Closure Evidence |
| :--- | :--- | :--- | :--- | :--- |
| Supabase `service_role` JWT (`ref: swektehukscmsgxdzymw`, `iat: 1784474784`) | `96cc9c66` (`batch1-data-access.html:37`), `51d4d20a` (`diag-rls.js:6`, `diag-rls2.js:6`, `diag-rls4.js:6`, `diag-rls10.js:6`) | Supabase `thebreakdown/ 403` (`swektehukscmsgxdzymw`) | **`INACTIVE` / Invalidated** (project paused/inactive; delete from Supabase org to purge permanently) | `supabase/list_projects` (`status: "INACTIVE"`); `batch1-data-access.html` redacted on `HEAD`; `diag-rls*.js` deleted. Permanent project deletion remains Supabase Org Owner action. |
| Supabase `anon` JWT (`ref: swektehukscmsgxdzymw`, `iat: 1784474784`) | `51d4d20a` (`diag-rls*.js:5`) | Supabase `swektehukscmsgxdzymw` | **`INACTIVE`**; deleted from `HEAD` | `supabase/list_projects` (`INACTIVE`); files absent in `HEAD` |
| Supabase `anon` JWT (`ref: lvfovvidtowadmnggzzf`, `iat: 1781953041`) | `7f9aab99` (`dist-static/_next/static/chunks/*.js:1`) | Supabase `the-breakdown-fact-check` (`lvfovvidtowadmnggzzf`) | **`INACTIVE`**; deleted from `HEAD` | `supabase/list_projects` (`INACTIVE`); `dist-static/` absent on `HEAD` |
| Supabase `anon` JWT (`ref: mskyhaunnlwtwvsqcmav`, `iat: 1790857415`) | `00d15a52` (`supabase/client.ts:30`) | Supabase `thebreakdown-production` (`mskyhaunnlwtwvsqcmav`) | **`ACTIVE_HEALTHY` (public client key, non-privileged)**; removed from `HEAD` | Public client `anon` key designed for browser bundles; governed by RLS. Prefer migrating frontend to publishable key + rotating legacy JWT if desired (Supabase Owner). |
| Vercel Protection Bypass Secret (32-char string) | `cb98a013` (`tests/e2e/newsroom-staging-verification.spec.ts:11`) | Vercel Deployment Protection (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`) | **Confirmed ROTATED / Revoked** (`HEAD` reads `process.env.VERCEL_PROTECTION_BYPASS_SECRET`) | Live Vercel API `GET /v9/projects/thebreakdown-os` returns exactly one active `automation-bypass` key (`prefix: zjma...3cF2`, `createdAt: 1791696442514`); old `cb98a013` secret is absent. |

---

## 3. Active Source Remediation & Local Scanner Verification

- Replaced static test-secret literals with runtime `crypto.randomBytes(16).toString('hex')` in:
  - [`tests/notifications/internal-receiver-route.test.ts`](../../tests/notifications/internal-receiver-route.test.ts)
  - [`tests/notifications/stage-b-transport-verification.test.ts`](../../tests/notifications/stage-b-transport-verification.test.ts)
  - [`services/radar/__tests__/poll-route.test.ts`](../../services/radar/__tests__/poll-route.test.ts)
  - [`scripts/test-cron-auth-simulation.ts`](../../scripts/test-cron-auth-simulation.ts)
- Executed pinned Gitleaks `v8.30.1` (`gitleaks.exe`, SHA-256 verified against upstream release checksums) against recovery branch commits & modified source files (`0` genuine leaks found in working changes).

---

## 4. Repository Visibility & Scheduled History Scan Strategy

- **Current State:** `thebreakdowndaily/thebreakdown-os` is **`PUBLIC`**. PR-scoped Gitleaks scans pass once `.gitleaksignore` is merged, while weekly `--log-opts="--all"` will still alert on the 14 intentionally unsuppressed historical commits.
- **Recommendation (Requires Owner Authorization — NOT executed autonomously):**
  1. Confirm permanent deletion of `INACTIVE` Supabase projects `swektehukscmsgxdzymw` and `lvfovvidtowadmnggzzf` if historical backups are no longer needed.
  2. Evaluate switching repository visibility from `PUBLIC` to `PRIVATE` (unless public source code is an explicit transparency policy requirement; assess collaborator access, GitHub Actions minute quotas, and external fork impact first).
  3. Approve either a coordinated `git filter-repo` history rewrite (re-basing open PRs) **or** a documented security exception on `--all` after confirming `swektehukscmsgxdzymw`/`lvfovvidtowadmnggzzf` permanence and `zjma...3cF2` bypass key rotation.
