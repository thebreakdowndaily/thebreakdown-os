# RLS & Workspace Authorization Matrix

**Date:** 2026-12-29  
**Canonical Roles (`public.user_roles.role`):** `owner`, `managing_editor`, `editor`, `reporter`, `researcher`, `analyst`, `fact_checker`, `guest`  
**Invariants:** Non-canonical `'admin'` DB role prohibited. Suspended/revoked `user_roles.status <> 'active'` AND `user_roles` database lookup errors fail closed (`status = 'suspended'`, `role = 'guest'`, HTTP `403`/`503`) across middleware, `getCurrentPrincipal()`, `getSession()`, Server Components, Server Actions, and API routes.

---

## 1. Application & API Surface Authorization Matrix

| Surface / Route | Unauthenticated | `guest` / Revoked | `reporter` / `researcher` / `analyst` / `fact_checker` | `editor` | `managing_editor` / `owner` | Enforcement Layer |
| :--- | :---: | :---: | :---: | :---: | :---: | :--- |
| Public routes (`/`, `/story/*`, `/topic/*`, `/entity/*`, `/search`, `/trackers/*`) | Allow | Allow | Allow | Allow | Allow | Public ISR / SSR + fail-closed publication visibility checks |
| `/admin`, `/admin/*` | `307` → `/login` (`no-store`) | `403` | `403` | `403` | **Allow** | `middleware.ts` + `authorizeWorkspace('admin')` (`app/admin/page.tsx`) |
| `/cms`, `/cms/*`, `saveStoryAction` | `307` → `/login` | `403` | **Allow** (within `can()` permissions) | **Allow** | **Allow** | `middleware.ts` + `app/cms/layout.tsx` + page guards + `saveStoryAction` |
| `/editor`, `/editor/*`, `/editorial`, `/editorial/*` | `307` → `/login` | `403` | **Allow** | **Allow** | **Allow** | `middleware.ts` + layout/page/metadata guards (`authorizeWorkspace`) |
| `/operations`, `/performance`, `/radar`, `/preview/story/*`, `/newsroom` | `307` → `/login` | `403` | **Allow** (`newsroom` per `intel-auth` matrix) | **Allow** | **Allow** | `middleware.ts` (`workspaceSurfaceFromPath` + DB `user_roles`) + server guards (`authorizeWorkspace` / `guardIntelModule`) |
| `/intel`, `/intel/*`, `app/intel/*/actions.ts` | `307` → `/login` | `403` | Role-matrix (`roles.ts`) | Role-matrix | **Allow** | `middleware.ts` + `guardIntelModule()` + `getSession()` (checks `user_roles.status` & DB errors!) |
| `/api/v1/{stories,topics,entities,fixes,media,timelines,datasets}` (`POST/PUT/DELETE`), `/api/v1/editorial/evaluate`, `/api/intelligence/resolve-image`, `/api/v2/{topics,entities,fixes,timelines,graph/nodes}` | `401` | `403` (incl. `reader` API keys) | `POST/PUT` per `story.create`/`update` | `POST/PUT` + `publish` | `DELETE` (`story.delete`) + full | `middleware.ts` (`x-api-key`) + route `requireApiPermission(...)` |
| `/api/editorial/gsr/*`, `/api/v2/newsroom/*`, `/api/v2/research/*` | `401` | `403` | Per role (`reporter`+) | Full | Full | `getCurrentPrincipal()` / `guardIntelModule()` + fail-closed `getSession()` |
| `/api/v2/radar/poll`, `/api/v2/newsroom/observations/pull` | `401` | `401`/`403` | `CRON_SECRET` / `x-api-key` | `CRON_SECRET` | `CRON_SECRET` | `middleware.ts` + `isValidCronRequest()` |
| `/api/institution/licenses` (B2B demo stub) | `401` (middleware) | Cookie gate + `x-api-key` | Cookie gate | Cookie gate | Cookie gate | `middleware.ts` (`x-api-key`); legacy cookie check preserved for `institutional.test.ts` (tracked for Supabase session migration before B2B launch) |

---

## 2. Database RLS Matrix (Including Migrations `038`, `039`, `040`)

| Table / Function | `anon` | `authenticated` (`guest` / revoked / stale JWT) | `authenticated` (active staff) | `authenticated` (`editor`+) | `authenticated` (`owner`/`managing_editor`) | `service_role` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `private.current_app_role()` / `private.has_active_research_role()` (`038`/`040`) | Denied (`42501`) | `'guest'` / `FALSE` | Role / `TRUE` | Role / `TRUE` | `'owner'`/`'managing_editor'` / `TRUE` | Allowed |
| `public.current_app_role()` / `public.has_active_research_role()` (`038`/`040` `INVOKER`) | Denied (`42501`) | `'guest'` / `FALSE` | Role / `TRUE` | Role / `TRUE` | Role / `TRUE` | Allowed |
| `public.stories` | Published non-test `SELECT` | Published non-test `SELECT` | `SELECT`+`INSERT`+`UPDATE` | `SELECT`+`INSERT`+`UPDATE` | Full + `DELETE` (`is_admin()`) | Full (`BYPASSRLS`) |
| `public.user_roles` | Denied | Own row `SELECT` | Own row `SELECT` | Own row `SELECT` | Full (`is_admin()`) | Full |
| `public.geo_evidence_assessments` (after `039`) | Denied | **Denied** (`0` rows / RLS) | `SELECT` + `INSERT` | `SELECT` + `INSERT` + `UPDATE` | Full (`SELECT`/`INSERT`/`UPDATE`) | Full |
| `public.radar_*` (5 tables, after `039`) | Denied | **Denied** (`0` rows / RLS) | `ALL` (`is_staff()`) | `ALL` (`is_staff()`) | `ALL` (`is_staff()`) | Full |
| `newsroom.*` (18 tables) & `public.reader_corrections` / `research_*` / `workspace_*` (after `040`) | Denied (`TO authenticated`) | **Denied** (even with stale `app_metadata.research_role`!) | Role-scoped (`has_active_research_role`) | Editor/Reviewer scoped | Full staff (`administrator`) | Full |
| `audit.*`, `editorial.*`, `graph.*`, `search.*` | Denied | Denied | Denied | Denied | Denied | Internal only |
