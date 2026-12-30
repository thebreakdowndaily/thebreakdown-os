# GitHub & CI/CD Integration

**Last Revalidated:** 2026-12-29  
**Repository:** `thebreakdowndaily/thebreakdown-os` (Visibility: `PUBLIC`)  
**Default Branch:** `main` (`3d92c345e1aa26fa056bfb9e96c8a37a976425c4`)

## 1. Branch Protection & Release Gates

Live API inspection (`gh api repos/thebreakdowndaily/thebreakdown-os/branches/main/protection`) confirms:
- `strict: true` (branch must be up to date with `main` before merging)
- `required_approving_review_count: 1` with `dismiss_stale_reviews: true`
- `enforce_admins: false`, `allow_force_pushes: false`, `allow_deletions: false`
- Five required status checks:
  1. `Continuous Integration & Release Gates` (`.github/workflows/ci.yml`)
  2. `1. Validate & Test (CI)` (`.github/workflows/production-deploy.yml`)
  3. `Gitleaks — scan changed commits and periodically audit history` (`.github/workflows/security-scans.yml`)
  4. `OSV — block newly introduced dependency vulnerabilities / osv-scan` (`.github/workflows/security-scans.yml`)
  5. `verify` (`.github/workflows/audit-framework.yml`)

## 2. GitHub Secrets Configured (Names Only)

Inspected via `gh secret list`:
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`
- `VERCEL_PROTECTION_BYPASS`

## 3. Active Pull Requests & Workflow Hardening Status

| PR | Branch | Head SHA | CI Status (5 Required Checks) | Disposition |
|---|---|---|---|---|
| **#215** | `security/pr1-gitleaks-credentials-20261229` | `de0a386a` | 5/5 PASS | Draft — Gitleaks allowlist (`143` exact fingerprints) & dynamic test secrets |
| **#216** | `security/pr2-dependency-remediation-20261229` | `9f5716a4` | 5/5 PASS | Draft — Root & `audit/` CVE remediation (`postcss`, `glob`, `minimatch`, `vitest`) |
| **#217** | `security/pr3-auth-and-api-rbac-20261229` | `5b5d9cc4` | 5/5 PASS | Draft — Workspace/session fail-closed & v1/v2 API RBAC (supersedes #214) |
| **#218** | `security/pr4-supabase-migrations-038-040-20261229` | `e731e24c` | 5/5 PASS | Draft — Supabase private role lookup & RLS hardening (`038`–`040`) |
| **#219** | `security/pr5-story-cwv-a11y-health-20261229` | `6ac5bc65` | 5/5 PASS | Draft — Story SSR CLS elimination, WCAG 2.5.3 labels, `dsqlehdkyzfscrhfzfjv` health ref |
| **PR-6 (Local)** | `security/pr6-ci-workflow-hardening-20261229` | `a78e100f` | Local only | **BLOCKED on push:** active `gh` OAuth scopes (`gist, read:org, repo`) lack `workflow` |
| **#212** | `feat/antigravity-website-improvement-skill-20261227` | `8e445cbc` | Legacy PR | Rebase after #219 |
| **#213** | `dependabot/npm_and_yarn/npm-minor-and-patch-514cdc802a` | `f2246de3` | Legacy PR | **Close / supersede** after #216 (10 desktop/mobile a11y failures) |
| **#214** | `fix/auth-consistency-mainline-20261228` | `810ce696` | Legacy PR | **Close / supersede** after #217 |

## 4. Workflow Security Audit

| Workflow | Trigger | Permissions | Third-Party Action Pinning | Notes |
|---|---|---|---|---|
| `security-scans.yml` | PR, `main` push, weekly cron `17 4 * * 1`, `workflow_dispatch` | Top-level `contents: read`; OSV `security-events: write` | `osv-scanner-action` `@b1d267ae` (`v2.7.0`), `actions/checkout` `@3d3c42e5` (`v7.0.1`), checksum-verified Gitleaks `v8.30.1` | PR scan checks `PR_BASE..PR_HEAD`; weekly `--all` hits 14 intentionally unsuppressed historical commits |
| `ci.yml` (`PR-6`) | PR, push (ignores `dependabot/**`) | `contents: read` | `checkout@11bd7190`, `setup-node@49933ea5`, `upload-artifact@043fb46d` | Cosmetic note: line 77 comment says `# v7.0.1` on `v4.4.3` SHA |
| `audit-framework.yml` (`PR-6`) | `main` push/PR | `contents: read` | `checkout@11bd7190`, `setup-node@49933ea5`, `upload-artifact@043fb46d` | Fixed `# v4.4.3` comment |
| `production-deploy.yml` (`PR-6`) | Push/PR to `main`, `staging` | `contents: read` (on PR-6) | `checkout@11bd7190`, `setup-node@49933ea5` | Fallback `STAGING_SUPABASE_URL` updated to `dsqlehdkyzfscrhfzfjv`; **`refs/heads/main` triggers live Prod verification** |
| `reconcile-cloudflare.yml` (`PR-6`) | `workflow_dispatch` | `contents: read` (on PR-6) | `checkout@11bd7190`, `setup-node@49933ea5` | Safe `dry_run: true` default; mutations require `environment: production-operations` |
