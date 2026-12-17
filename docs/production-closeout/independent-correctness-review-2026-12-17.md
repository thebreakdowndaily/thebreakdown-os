# Independent Technical Correctness Review (Phase 1)

**Date:** 2026-12-17  
**Branch:** `fix/production-closeout-20261216`  
**Reviewed Against:** Free-tier correctness audit (`2ef8dc8b32e38c6584d68f289e8547b95aeeceb2`) + live closeout hardening  
**Policy Constraint:** Supabase Free plan only (`tier_free`); zero paid Redis/Upstash additions.

---

## Summary of Findings & Remediations

| Area | Prior Claim / Hypothesis | Independent Audit Result | Severity | Action Taken | Status |
|---|---|---|---|---|---|
| 1A. `DbCircuitBreaker` | "Single half-open probe + progressive cooldown + billing reset" | Coordination is **per-process / per-isolate only**; `recordSuccess()` / `recordFailure()` lacked epoch fencing against stale concurrent responses; `parseResetTimestamp()` accepted loose strings (`Date.parse`) without strict ISO validation | **Medium** | Added monotonic `epoch` (`beginAttempt()`), strict ISO `STRICT_ISO_DATETIME_RE` reset parsing, `Math.max(0, ...)` non-negative cooldown guard, and explicit distribution scope docs in `lib/resilience/db-circuit-breaker.ts` | **Fixed & Verified** |
| 1B. HTTP 5xx & Build Fallback | "HTTP 5xx is transient infrastructure failure" | Treating bare HTTP `500` as transient risks masking application bugs, constraint violations, or corrupt query handling during SSG build (`safeBuildStaticParams()`) | **Medium** | Restricted gateway `5xx` fallback strictly to `502, 503, 504, 520, 521, 522, 523, 524`; bare HTTP `500` (`http_500_internal_error`) now **fails closed** and rethrows during `next build` | **Fixed & Verified** |
| 1C. Outbox Fencing | "SQL, InMemory, and File stores enforce identical fencing" | Confirmed: `SupabaseTopicAutopilotStore`, `InMemoryTopicAutopilotStore`, and `FileTopicAutopilotStore` all enforce non-empty matching `lease_token`, `claim_generation`, `attempts`, active `claimed` status, and non-expired lease; rejected stale effects return `false` | **Low** | Re-verified code + regression tests (`tests/topic-autopilot.test.ts` + PG migration tests) | **Verified** |
| 1D. Public API Cache Isolation | "14 public routes apply cache isolation + error handling" | **Live Prod `/api/stories` returned HTTP `500` on pre-PR-#193 code**; `lib/api-v2/index.ts` `serverError()` omitted explicit `Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key`; legacy `/api/*`, `/api/search`, `/api/v1/*`, `/api/v2/timelines*`, `/api/v2/{topics,fixes,entities}/[slug]` lacked uniform `serverError()`/cache isolation; 7 minor `[slug]`/`[id]` legacy/`v1` routes remain uncached | **High** | Hardened `serverError()` with `PRIVATE_NO_STORE_HEADER` + auth `Vary`; wrapped 21 public GET routes with `try/catch -> serverError()` + bounded limits + `applyPublicApiCacheHeaders()` (`v2` + `v1` lists/stories + legacy lists/`[slug]`); inventoried remaining 7 uncached routes honestly | **Fixed & Verified** |
| 1E. Password Policy Claims | "HIBP breached-password check not claimed unless live" | Confirmed: `lib/security/password-policy.ts` documents `LOCAL_PASSWORD_POLICY_VERSION = '2026-12-16-local-v1'` without claiming live HIBP API coverage; Supabase Auth `auth_leaked_password_protection` remains `WARN` (Free plan dashboard control) | **Low** | Verified `lib/security/password-policy.ts` and `tests/security/` assertions | **Verified** |

---

## 1A. Database Circuit Breaker (`lib/resilience/db-circuit-breaker.ts`)

### Verified Invariants
1. **HTTP 402 zero retries:** `recordFailure()` classifies `402` / `exceed_egress_quota` as `quota_exceeded` and opens the circuit immediately (`maxRetries` for `402` is `0`; callers do not retry).
2. **Progressive capped cooldown:** Cooldown doubles per consecutive quota failure (`60_000 ms`, `120_000 ms`, ..., capped at `maxCooldownMs` `3_600_000 ms`), with multiplicative `Math.max(0, 1 + jitter)` clamped non-negative (`> 0`).
3. **Billing-cycle reset clamping (`parseResetTimestamp`):** Validates `SUPABASE_QUOTA_RESET_AT` against `STRICT_ISO_DATETIME_RE` (`/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/`), rejects non-finite or non-future timestamps, and caps `Math.min(msUntilReset, maxQuotaResetWindowMs)` so malformed values cannot unlock early or lock indefinitely.
4. **Epoch fencing against concurrent stale responses:** `beginAttempt()` snapshots the monotonic `epoch` counter. `recordSuccess(expectedEpoch)` ignores stale successes if `expectedEpoch !== this.epoch` (meaning the circuit opened or rotated since the request started), preventing concurrent in-flight successes from erroneously closing an opened circuit.
5. **Half-open concurrency & failure transition:** Only one probe acquires `halfOpenProbeInFlight = true` per breaker instance; probe failure resets `halfOpenProbeInFlight = false` and opens the circuit with stepped backoff.

### Distributed Coordination Scope (Honest Limits)
| Scope | Guarantee | Mechanism |
|---|---|---|
| **Per-process** | Strict single-probe + epoch serialization | Module-level `DbCircuitBreaker` singleton state (`halfOpenProbeInFlight`, `epoch`) |
| **Per-isolate** | Strict within one Node/Edge worker isolate | Same isolate V8 heap |
| **Cross-isolate (Vercel Serverless)** | **NOT coordinated globally** (bounded per-isolate probing only) | Cold starts or parallel serverless functions create independent module instances; avoiding Redis preserves Free/no-new-cost constraint |
| **Cross-region** | **NOT coordinated globally** | Each Vercel region maintains independent isolate state |

**Operational Assessment:** Bounded per-isolate probing + progressive cooldown (60s → 60m) + 1h ISR / CDN `s-maxage=3600` keeps Supabase Free-tier wake-up probes minimal without introducing paid distributed state (Redis/Upstash).

---

## 1B. HTTP 5xx Classification & Build Fallback (`lib/isr/static-params.ts`, `lib/resilience/db-circuit-breaker.ts`)

### Classification Policy (`classifySupabaseError`)
- **Permitted transient fallback conditions (only when `DATA_PROVIDER === 'supabase'`):**
  - HTTP `402` (`exceed_egress_quota` / `quota_exceeded`) -> `transient: true`
  - HTTP `429` (`rate_limited`) -> `transient: true`
  - Upstream/gateway HTTP `502`, `503`, `504`, `520`, `521`, `522`, `523`, `524` (`http_5xx_gateway_transient`) -> `transient: true`
  - Network socket/fetch failures (`ECONNRESET`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, `fetch failed`, timeout/abort) -> `transient: true`
- **Strict Fail-Closed conditions (rethrown in `safeBuildStaticParams()`, never suppressed):**
  - **Bare HTTP `500`** (`http_500_internal_error`) -> **fails closed** (`transient: false`) so application or DB internal errors break `next build` visibly rather than producing empty SSG sets.
  - HTTP `400`, PostgREST `PGRST*` schema/query errors, PostgreSQL `42P01`/`42703` missing table/column errors -> fails closed.
  - HTTP `401`/`403` authentication/RLS errors -> fails closed.
  - Generic application `TypeError` / `ReferenceError` / unknown errors -> fails closed.
  - Non-Supabase (`DATA_PROVIDER=memory`) errors -> always propagate.

### Regression Evidence (`tests/build-static-params.test.ts` + `tests/free-tier-resilience.test.ts`)
- Tested HTTP `402`, `429`, `502`, `503`, `504`, `ECONNRESET` fallback to `[]`.
- Tested HTTP `500`, `400`, `401`, `403`, `42P01`, `42703`, generic `Error`, and `memory` provider propagation.
- Verified sanitized logging emits only `{ route, reason, classification }` with zero URLs, keys, SQL strings, or tokens.

---

## 1C. Outbox Fencing Correctness (`services/editorial/topic-autopilot.ts` & SQL RPCs)

Verified identical fail-closed semantics across `SupabaseTopicAutopilotStore` (calls `newsroom.fn_autopilot_complete_outbox_effect` / `fn_autopilot_fail_outbox_effect` passing `p_lease_token`, `p_expected_attempts`, `p_expected_generation`), `InMemoryTopicAutopilotStore`, and `FileTopicAutopilotStore`:
- Missing, empty, null, or mismatched `leaseToken` rejects mutation (`false`), leaving row state untouched.
- Stored entries missing `leaseToken` reject fenced operations (`false`).
- Mismatched `expectedAttempts`, `expectedGeneration`, expired `lease_expires_at`, or non-`claimed` status reject mutation (`false`).
- Verified SQL callers in `dispatchDurableOutboxEffects()` and `recoverPendingAutopilotOutbox()` pass `{ leaseToken, expectedAttempts, expectedGeneration }` and treat `false` return as fenced contention (not counted as success).

---

## 1D. Public API Cache Isolation & Complete Route Inventory

### Exact Code Fixes Applied
1. `lib/api-v2/index.ts` (`serverError`): On `QuotaRestrictedError` / `CircuitBreakerOpenError`, returns `503`; on other unhandled exceptions, returns `500`. Both error paths explicitly set `Cache-Control: private, no-cache, no-store, must-revalidate` (`PRIVATE_NO_STORE_HEADER`) and `Vary: Cookie, Authorization, x-api-key`.
2. Wrapped 21 additional public GET handlers in `try { ... } catch (error) { return serverError(error); }`, bounded pagination (`<= 100` for lists, `<= 50` for `/api/search`), and applied `applyPublicApiCacheHeaders()`:
   - Legacy lists/detail (`12` files): `app/api/{stories,topics,fixes,entities,timelines,countries,organizations,search}/route.ts`, `app/api/{stories,topics,fixes,entities}/[slug]/route.ts`.
   - `v1` lists + stories (`6` files): `app/api/v1/{stories,topics,fixes,entities,timelines}/route.ts`, `app/api/v1/stories/[slug]/route.ts`.
   - `v2` lists + detail (`5` files): `app/api/v2/timelines/route.ts`, `app/api/v2/{topics,fixes,entities,timelines}/[slug]/route.ts`.

### Complete Public/Private Cache Route Audit (`122` `app/api/**/route.ts` files)
- **29 public content/search/feed routes with verified CDN/private isolation:**
  - 28 JSON routes using `applyPublicApiCacheHeaders()` (`allowPublic: !hasSearchOrStatusFilter` -> anonymous GET gets `public, s-maxage=3600` [or `300` on search], `stale-while-revalidate`, `Vary: Accept-Encoding`; requests with `Authorization`, `x-api-key`, or auth session cookies get `Cache-Control: private, no-cache, no-store, must-revalidate` + `Vary: Cookie, Authorization, x-api-key`; filtered searches get `private, no-cache, no-store, must-revalidate`).
  - 1 RSS route (`app/api/feed/route.ts`): public `max-age=3600, s-maxage=3600, stale-while-revalidate=86400`.
- **7 low-traffic legacy/`v1` single-item GET routes left uncached (`no explicit s-maxage`):**
  - `app/api/countries/[slug]/route.ts`, `app/api/organizations/[slug]/route.ts`, `app/api/timelines/[id]/route.ts`
  - `app/api/v1/topics/[slug]/route.ts`, `app/api/v1/fixes/[slug]/route.ts`, `app/api/v1/entities/[slug]/route.ts`, `app/api/v1/timelines/[id]/route.ts`
  - **Impact:** Zero shared-cache leak risk (no `public, s-maxage` headers); recommended P3 follow-up to wrap with `serverError()` + `applyPublicApiCacheHeaders()` for uniform `503` degradation if Supabase is throttled.
- **Private/Auth/Editorial/Admin API routes:**
  - Protected in `middleware.ts` (`Cache-Control: private, no-store, max-age=0`, `Vary: Cookie, Authorization, x-api-key`) and/or route headers (`/api/health` -> `no-store, max-age=0`; `/api/auth/[...all]` -> `private, no-store, max-age=0`; `/api/graph/evidence` & `/api/v2/explorer` -> `PRIVATE_NO_STORE_HEADER` + `Vary: Cookie, Authorization, x-api-key`).

### Live Preview Verification (`dpl_AnfAxAS2aAd2dvz2Kr5C81zHEuhz`, prior commit `2ef8dc8b`)
- `GET /api/stories` (anonymous via `vercel curl`): `200`, `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`, `Vary: Accept-Encoding`.
- `GET /api/stories` (`-H "Authorization: Bearer test"`): `200`, `Cache-Control: private, no-cache, no-store, must-revalidate`, `Vary: Cookie, Authorization, x-api-key`, `X-Vercel-Cache: BYPASS`.

---

## 1E. Password Policy Verification (`lib/security/password-policy.ts`)

- Verified `validateLocalPasswordStrength()` explicitly represents local policy (`LOCAL_PASSWORD_POLICY_VERSION = '2026-12-16-local-v1'`) checking length (`>= 12`), character classes, email similarity, and common-password denylist.
- Neither application code nor documentation claims live HaveIBeenPwned (HIBP) k-anonymity integration. Supabase Auth's native `auth_leaked_password_protection` remains `WARN` on both Free-tier projects (requires owner Dashboard toggle or plan verification if feature-gated on Free).
