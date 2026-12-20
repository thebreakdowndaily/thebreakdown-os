# Application Security & Performance Review (2026-12-17)

---

## 1. Security Assessment (`2026-12-17`)

### Local Static & Isolated PostgreSQL Security Verification
- `npm run test:security` (**PASSED**, `2026-12-17`):
  - `verify-migrations.ts`: `39/39` files passed (`001`–`037` sequential + `20261216161710` & `20261216161804` ordered timestamps, destructive DDL checks, RLS required on all new tables).
  - `auth-regression.test.ts`: `30/30` passed (no `user_metadata` role spoofing, suspended user isolation, backdoor API key rejection).
  - `auth-redirect.test.ts`: `9/9` passed (open-redirect hardening).
  - `rls.test.ts`: `75/75` passed (service-role client/browser boundary, RLS policy simulation).
  - `api-security.test.ts`: `45/45` passed (`live remote DB verification` skipped locally because remote credentials are not loaded in process).
  - `intel-auth.test.ts`: `1222/1222` passed.
  - `sec-003-rpc-authorization.test.ts`: `78/78` passed (RPC revoke, role helper `SECURITY INVOKER` conversion, immutable `search_path`).
- `npm run test:migration`: `117/117` embedded PostgreSQL enforcement assertions passed (`lease_token` missing/mismatched/expired rejection, GSR anti-self-approval constraint + RLS + append-only events).
- **Secret Logging & Build Error Classification:**
  - `lib/isr/static-params.ts` sanitizes build warnings strictly to `[build] Skipping generateStaticParams pre-warm for <route>: <classified_reason>` and never logs tokens, headers, URLs, or raw error messages.
  - `scripts/verify-deployment-health.ts` & `scripts/verify-staging-corrections-smoke.ts` log only `configured` / `not configured` (zero partial prefixes).
- **Outbox Fail-Closed Parity:**
  - `canMutateClaimedOutboxEntry()` across `InMemoryTopicAutopilotStore` & `FileTopicAutopilotStore`, local non-empty `leaseToken` guard on `SupabaseTopicAutopilotStore`, and caller rejection propagation in `dispatchDurableOutboxEffects()` & `recoverPendingAutopilotOutbox()`.

### Live Supabase Security Advisors (`get_advisors(security)` on `2026-12-17T06:16Z`)

| Project | Finding | Level | Assessment / Required Action |
|---|---|---|---|
| **Prod & Staging** | `auth_leaked_password_protection` (HaveIBeenPwned check disabled) | `WARN` | **Still disabled on both projects.** Requires Owner enablement in Supabase Dashboard -> Authentication -> Attack Protection / Password Settings. |
| **Prod (`mskyhaunnlwtwvsqcmav`)** | `authenticated_security_definer_function_executable`: `public.current_app_role()` | `WARN` | Intentional: invoked by `authenticated` RLS policies after `anon`/`PUBLIC` revoke (`034`). |
| **Staging (`lvfovvidtowadmnggzzf`)** | `authenticated_security_definer_function_executable`: `public.current_app_role()`, `newsroom.is_active_editor_in_chief(uuid)`, `newsroom.append_evidence_checkpoint(...)` | `WARN` | Intentional authenticated/editorial workflows; no `PUBLIC`/`anon` grants. |
| **Staging (`lvfovvidtowadmnggzzf`)** | `rls_enabled_no_policy` (15 legacy/audit/identity tables) | `INFO` | Wait: `identity.{follows,reader_profiles,reading_history}` lack self-owned policies in Staging's drifted schema vs Production (`035`); `audit.published_story_snapshots` & legacy tables fail closed (deny-all for non-`service_role`). Reconcile if reader identity flows are tested on Staging. |

---

## 2. Performance Assessment (`2026-12-17`)

### Database Egress & ISR State
- **`STORY_SUMMARY_COLUMNS` projection & ISR `3600`:** Merged in PR #193 and active on Preview `dpl_5Y67eSGLx6Mp3Bs3459wpa5hxs7E`, **not yet live on `https://thebreakdown.in`** because `dpl_5D1N6KrMzVrCUgt3zkK54mZiNrhx` failed.
- **Public ISR Routes Verified:** `app/page.tsx`, `app/stories/page.tsx`, `app/story/[slug]/page.tsx`, `app/topic/[slug]/page.tsx`, `app/topics/page.tsx`, `app/timeline/page.tsx`, `app/entities/page.tsx`, `app/series/*/page.tsx`, `app/transparency/corrections/page.tsx`, `/api/feed`, `/feed.xml`, `/rss` all use `3600`s revalidation / cache headers + on-demand invalidation.
- **Build-Time Transient Resilience:** `country/[slug]` and `organization/[slug]` are `force-dynamic`, and `safeBuildStaticParams` gracefully falls back to on-demand ISR on HTTP `402`/`429`/`5xx`/network failures only.
- **Rate Limiting RPC (`increment_rate_limit`):** `58` requests / 24h in Production from Vercel Edge Functions — bounded overhead, negligible compared to `1,901` unprojected `/rest/v1/stories` calls.

### Live Supabase Performance Advisors (`get_advisors(performance)` on `2026-12-17T06:16Z`)
- `unindexed_foreign_keys` (`INFO`): `67` findings in Production, `85` in Staging (non-blocking at current DB sizes of `23 MB` / `27 MB`; safe candidate for post-release index tuning).
- `auth_rls_initplan` (`WARN`): `172` findings in Production, `183` in Staging (policies calling `auth.uid()`/`current_setting()` directly instead of `(select auth.uid())`). Non-blocking at current row counts (`60`–`344` stories); backlog item to wrap predicates in `(select ...)` in a dedicated future migration.
