# Dependency & Supply-Chain Remediation Report

**Date:** 2026-12-29  
**Baseline (`origin/main` `3d92c345`):**
- Root `package.json`: `9` vulnerabilities (`7` production: `1` high `postcss`, `6` moderate `next`/`@sentry/nextjs`/`glob`/`minimatch`; `2` dev: `vitest`/`@vitest/mocker`).
- `audit/package-lock.json`: `8` vulnerabilities (`2` critical `cross-spawn`/`handlebars`, `4` high `brace-expansion`/`browserslist`/`fast-uri`/`js-yaml`, `2` moderate `baseline-browser-mapping`/`semver`), driving open GitHub `osv-scanner` Code Scanning alerts.

---

## 1. Remediations Applied

### Root Workspace (`package.json` & `package-lock.json`)
Preserved Next.js `^15.5.31` and `@sentry/nextjs` `^10.78.1` (no forced major framework upgrades) and applied compatible pinned versions/overrides:
- `"postcss": "8.5.35"` in `devDependencies` + `"overrides": { "postcss": "$postcss" }` -> overrides `next@15.5.31`'s nested `postcss@8.4.31` without triggering `npm EOVERRIDE` (resolves `GHSA-qx2v-qp2m-jg93`, `GHSA-6g55-p6wh-862q`, `GHSA-fxqj-rqcc-2cmp`, `GHSA-r28c-9q8g-f849`).
- `"overrides": { "glob": "14.0.9", "minimatch": "11.0.30" }` -> overrides `@sentry/bundler-plugins`'s `glob@13.x` / `minimatch@10.x` (resolves `GHSA-qxr8-q827-836c`, `GHSA-g3hv-75wg-m249`, `GHSA-c859-jr93-m5j4`).
- `"vitest": "4.1.12"` (patch bump from `4.1.10`) -> resolves `@vitest/mocker` / `vitest` advisories (`GHSA-82fw-gwwq-j7x9`, `GHSA-qxg6-89mg-rqv8`).

### Audit Subpackage (`audit/package-lock.json`)
- Executed `npm audit fix` in `audit/` (non-breaking lockfile refresh).

---

## 2. Verification Results

| Check | Outcome | Evidence |
| :--- | :---: | :--- |
| Root `npm audit --omit=dev` | **PASS (`0` vulns)** | `0` critical, `0` high, `0` moderate, `0` low (`251` prod deps) |
| Root `npm audit` | **PASS (`0` vulns)** | `0` critical, `0` high, `0` moderate, `0` low (`1,188` total deps) |
| `audit/` `npm audit` | **PASS (`0` vulns)** | `0` critical, `0` high, `0` moderate, `0` low (`286` deps) |
| `audit/` `tsc --noEmit` & `jest tests/loader.test.ts` | **PASS** | `4/4` tests passed |
| Root `check:type`, `check:lint`, `next build` | **PASS** | `0` TS errors, `0` ESLint errors, `1134/1134` static/SSG pages built cleanly |

---

## 3. Open PR Compatibility Assessment (PR #212, #213, #214)
- **PR #213 (`chore(deps): bump npm-minor-and-patch` — DO NOT MERGE AS-IS):** Mixed breaking/skewed upgrades (`three` `0.169` → `0.188`, `eslint-config-next`/`@next/bundle-analyzer` `16.5.3` mismatch against `next@15.5.31`) and bumped `@axe-core/playwright` (`4.12.1` → `4.14.1`), failing CI on 10 WCAG 2.5.3 `label-content-name-mismatch` checks. Our independent PR fixes all 6 WCAG 2.5.3 components + resolves all 17 vulnerabilities cleanly without Next/Sentry major drift.
- **PR #214 (`fix(auth): enforce canonical workspace authorization`):** Cherry-picked cleanly (`810ce696`) and extended to close `/operations`, `/performance`, `/radar`, `/preview/story/*`, `/newsroom`, `getSession()`/`getCurrentPrincipal()` fail-closed DB lookups, and 24 unguarded v1/v2 API mutations.
- **PR #212 (`fix(website): WSI-005 to WSI-010 and search H1 remediation`):** Modifies 62 files including `components/rxs/StoryShell.tsx` and `app/layout.tsx`. Must rebase carefully after our `StoryShell.tsx` (`<main>` uniqueness) and accessibility/performance PRs merge so nested `<main>` / `ClientStoryExperience` fixes are preserved.
