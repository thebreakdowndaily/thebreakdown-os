# Phase 4 — Free-Tier Resilience, Graceful Degradation & Security Hygiene

**Goal:** Guarantee graceful degradation on public surfaces when Supabase Free quotas trigger (`402`) or transient outages occur (`5xx`/timeouts), while keeping editorial/auth/publication controls strictly **fail-closed**.

---

## 1. Error Classification, Circuit Breaker & Full-Jitter Backoff (`lib/resilience/db-circuit-breaker.ts`)

| Error Category | Examples | Retry Policy | Circuit Breaker Action | Public Cache Fallback |
|---|---|---|---|---|
| **Quota Restricted** | HTTP `402`, `exceed_egress_quota`, `quota_restricted` | **0 retries** (immediate stop) | Opens immediately for `60s` (`quotaCooldownMs`) | Serve warm LKG if public cache entry exists (`<= 24h` old); else fail with `503` |
| **Upstream Rate Limit / Transient** | HTTP `429`, `500–504`, `ECONNRESET`, `ETIMEDOUT`, PG `53300`/`57P01–03` | Bounded Full Jitter (max `3` attempts in API helpers, `2` in CF worker) | Opens after `3` failures (`15s`–`120s` exponential cooldown) | Serve warm LKG for public data; else `503` |
| **Permanent Client / Auth / SQL / Code Bug** | HTTP `400`, `401`, `403`, PG `42P01`, `PGRST*`, `SyntaxError`, `ReferenceError` | **0 retries** | Never trips availability breaker | **Never** serves stale fallback — always rethrows |

---

## 2. Circuit-Protected Rate Limiter (`features/rate-limiting/limiter.ts`, `stores/postgres-store.ts`)

- `PostgresRateLimitStore.increment` now preserves raw Supabase error metadata (`{ cause: error }`) and guards `!data || data.length === 0`.
- `DistributedRateLimiter` attaches a dedicated `DbCircuitBreaker` (`quotaCooldownMs: 60_000`, `transientCooldownMs: 15_000`, `transientFailureThreshold: 2`):
  - When HTTP `402` or Postgres unavailability trips the breaker, subsequent requests **bypass `rpc/increment_rate_limit`** for 60 seconds and route immediately to `MemoryRateLimitStore`.
  - **Fail-Closed Preserved for Sensitive Tiers:** `public_api` degrades gracefully (`failClosed: false`) while `auth`, `ai`, `mutation`, `export`, `search`, `standard_api`, `intelligence`, and `checkout` remain `failClosed: true` whenever no healthy store can evaluate the limit.

---

## 3. Bounded Last-Known-Good Public Fallback (`lib/cache/revalidation.ts`)

- `withPublicCache()` maintains a bounded (`200` max entries, LRU eviction, `24h` max age) in-memory map `lastKnownGoodPublicCache` strictly for public, unauthenticated read queries (`topics`, `fixes`, `entities`, `timelines`, public summaries).
- **Private Data Isolation:** `/cms`, `/newsroom`, `/intel`, `/api/v2/explorer`, `/api/graph/evidence`, and auth routes never invoke `withPublicCache`.
- **Freshness & Integrity:** Healthy reads always return live/Data-Cache values and update LKG; `invalidatePublicStoryCaches()` and `invalidateTaxonomyCache()` synchronously evict matching tags from LKG. Permanent errors (`401`/`403`/schema bugs) never fall back to LKG.

---

## 4. Sanitized API Error Contract (`lib/api-v2/index.ts`)

- `serverError(error)` now maps classified quota (`402`) and transient (`5xx`/network) failures cleanly to **HTTP `503`** with `Retry-After: 60` and structured error codes (`http_402_quota_restricted`, etc.) — stopping downstream retries without exposing raw SQL/PostgREST internals (`details: msg` removed from JSON error bodies).

---

## 5. Free-Tier Password Hygiene Mitigation (`lib/security/password-policy.ts`, `app/api/v1/auth/register/route.ts`)

- Confirmed via official Supabase documentation that **Supabase Auth HaveIBeenPwned Leaked Password Protection is a Pro-plan-only feature** and cannot be toggled on Free projects `mskyhaunnlwtwvsqcmav` or `lvfovvidtowadmnggzzf`.
- Added zero-cost local validation before `supabase.auth.signUp`: enforces `10–128` characters, blocks top common compromised passwords, rejects single-character repeats, and rejects passwords containing the user's email local-part.
- *Residual Limitation:* Full HaveIBeenPwned database checks against arbitrary leaked credentials require either Supabase Pro or an outbound k-anonymity HIBP API integration (not added by default to keep registration fast and offline-deterministic).
