# Authentication, Authorization & RLS Enforcement Flow

**Last Revalidated:** 2026-12-29

## 1. End-to-End Request Authorization Path

1. **Middleware Gate (`middleware.ts`):**
   - Protected App Router paths (`/editorial`, `/research`, `/admin`, `/workspace`, `/cms`, `/dashboard`, `/graph`, `/explorer`, `/operations`, `/performance`, `/settings`, `/editor`, `/newsroom`, `/radar`, `/preview`, `/intel`) validate the Supabase JWT via `supabase.auth.getClaims()`.
   - Missing/invalid claims redirect to `/login?redirect=<pathname>` (internal relative path only).
   - Queries `public.user_roles` (`role, status`) for `claims.sub`: fails closed (`503`) on DB lookup error, fails closed (`403`) on non-`active` status, and evaluates canonical `workspaceSurfaceFromPath` / `intelModuleFromPath` policy.
   - Emits `Cache-Control: private, no-store, max-age=0` and `X-Robots-Tag: noindex, nofollow`. *(Note: live Production at `3d92c345` lacks PR #217 and still emits `Cache-Control: public` on `307` redirects until PR #217 is deployed.)*
2. **Server Components & Server Actions (`features/auth/principal.ts`, `workspace-server.tsx`, `app/cms/actions.ts`):**
   - `getCurrentPrincipal()` verifies user identity via `supabase.auth.getUser()`, queries `public.user_roles`, fails closed (`role: 'guest', status: 'suspended'`) if DB lookup errors, checks `user.banned_until` and `dbRole.status === 'active'`, and enforces canonical `can(principal, permission)` / `authorizeWorkspace(surface, path)`.
3. **API Gateway & Endpoints (`app/api/v1/*`, `app/api/v2/*`, `app/api/auth/keys/*`, `app/api/v2/radar/poll`):**
   - Middleware enforces `x-api-key` validation (`validateApiKeyAsync`) for non-public API routes.
   - Mutation handlers enforce `requireApiPermission(...)` (PR #217 + `/api/v2/radar/poll` `intel.newsroom` fix), preventing `reader` API keys from mutating resources or triggering Radar polls (`403`).
4. **PostgreSQL Row-Level Security (`038`–`040`, pending Staging/Prod DB Owner Approval):**
   - `private.current_app_role()` and `private.has_active_research_role(TEXT[])` execute inside non-exposed `private` schema, fail closed when `auth.uid()` is NULL or `public.user_roles.status <> 'active'` or demoted to `guest`, overriding stale unexpired JWT claims.

## 2. Canonical Role Access Matrix (`features/auth/policy.ts` & `workspace-auth.ts`)

| Canonical Role / State | Protected Workspaces (`/cms`, `/editor`, `/newsroom`, `/radar`, `/preview`) | `/admin` Workspace | `story.create` / `update` / `publish` | API Keys (`api_key.*`) & Role Admin | Internal `newsroom.*` / `radar_*` RLS (`038`–`040`) | Live Staging DB Verification |
|---|---|---|---|---|---|---|
| **Anonymous (`null`)** | Redirect `/login` (`307`) | Redirect `/login` (`307`) | Denied (`401`) | Denied (`401`) | Denied | `UNTESTED` live Preview (`BLOCKED`) |
| **Guest / `reader` API Key** | Denied (`403`) | Denied (`403`) | Denied (`403`) | Denied (`403`) | Denied (`0` rows) | Local mocked `VERIFIED`; live DB `BLOCKED` |
| **`fact_checker`** | `newsroom` (`intel.verification`) | Denied (`403`) | Denied | Denied | `reviewer` subset | Local mocked `VERIFIED`; live DB `BLOCKED` |
| **`researcher` / `analyst`** | Assigned `intel` & workspace | Denied (`403`) | Denied (`create`/`publish`) | Denied | `researcher` read/draft | Local mocked `VERIFIED`; live DB `BLOCKED` |
| **`reporter`** | CMS & editorial workspaces | Denied (`403`) | `create`, `update` (no `publish`) | Denied | `researcher` subset | Local mocked `VERIFIED`; live DB `BLOCKED` |
| **`editor`** | Full CMS / Editor / Newsroom | Denied (`403`) | `create`, `update`, `publish` | Denied | `editor`, `reviewer`, `researcher` | Local `17/17` `embedded-postgres`; live DB `BLOCKED` |
| **`managing_editor` / `owner`** | Full workspaces | **Allowed** | Full story lifecycle + `delete` | Full `api_key.*` + `user.role.*` | Full internal `administrator` | Local `17/17` `embedded-postgres`; live DB `BLOCKED` |
| **`suspended` / `revoked` (with stale JWT)** | Denied (`403`) | Denied (`403`) | Denied (`403`) | Denied (`403`) | Denied (`FALSE`) | Local `VERIFIED`; live DB `BLOCKED` |

## 3. Immediate Revocation & Open Gaps

- **Mandatory revocation method:** `UPDATE public.user_roles SET status = 'revoked'` (or `'suspended'`). Hard `DELETE` removes the DB row and falls back to JWT `app_metadata` until token expiry.
- **Open application gaps outside PR #217:**
  1. [app/api/institution/licenses/route.ts](../../app/api/institution/licenses/route.ts) still authorizes via spoofable `tb_supporter=true; tb_plan_type=institutional` cookies without `getCurrentPrincipal()`.
  2. `POST /api/analytics` is excluded from `PUBLIC_API_PATHS` in `middleware.ts`, blocking cookie-only browser telemetry unless `x-api-key` is sent; `GET`/`DELETE` still match legacy `'admin'` role mapping.
