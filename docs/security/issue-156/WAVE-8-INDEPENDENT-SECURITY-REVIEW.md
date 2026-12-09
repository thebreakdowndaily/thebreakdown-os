# Wave 8 — Independent Security Review, Remediation & Integration Readiness (Issue #156)

**Candidate Baseline Reviewed:** `fix/issue-156-dns-rebinding-protection` @ `b20bb8635c9cd04bc213c66e5e7215591372bc40` (parent: Wave 6 `3af0940d1372940a05033d4aaff51359f28ae84e`)  
**Wave 8 Branch & Worktree:** `fix/issue-156-wave8-security-review` (`C:/newsjack-content/tbos-issue-156-wave8-sec`)  
**Intended Integration Target:** `origin/main` (`ce7f004157a356229fd458cbbb9ae175efafc688`)  

---

## 1. Executive Verdict

**Verdict:** **PASS (for local code, connection-pinning, SSRF/DNS-rebinding defenses, and clean fast-forward merge readiness against `origin/main`)**; **CONDITIONAL / STAGING-BLOCKED for live deployment** until live remote Supabase PostgREST/Storage, live external HTTPS/DNS smoke checks, staging migration `036`–`038` application, cron scheduling, and external human security sign-off are executed.

Wave 8 independently audited the Wave 7 DNS-rebinding and SSRF TOCTOU implementation in [pipeline.ts](../../../services/intelligence/research/pipeline.ts), identified and fixed **one P0 production fallback risk** and **two P2 hardening gaps**, added **73 new table-driven and socket/TLS assertions** covering all **20 required scenarios** in [wave8-ssrf-security.test.ts](../../../tests/research/wave8-ssrf-security.test.ts), and re-verified all security, migration, typecheck, lint, unit/integration, and production build gates.

---

## 2. Threat Model

- **Attacker Capabilities:** Can supply or influence URLs discovered via RSS feeds/source adapters, control an authoritative DNS server (short-TTL A/AAAA records, CNAME chains, mixed public/private answer sets, IPv4-mapped IPv6, NAT64, IPv4 integer/hex/octal obfuscation, trailing dots), emit HTTP `3xx` redirects to internal targets, or serve oversized (`> 5 MB`) or slow-drip responses.
- **Protected Assets:** Cloud instance metadata (`169.254.169.254`, `metadata.google.internal`), loopback services (`127.0.0.0/8`, `::1`), RFC 1918/4193 internal networks, link-local / CGNAT ranges, and worker availability (bounded memory & request deadlines).
- **Trust Boundary:** Every outbound fetch executed by research adapters passes through `adapterContext().fetcher` → `safeOutboundFetch()`.

---

## 3. Initial Repository State & Integration Verification

- **Worktree Inventory:** Verified 50 worktrees; preserved dirty CE acceptance worktree `C:/newsjack-content/thebreakdown-os` (`feature/ce-live-001-acceptance` @ `ebec5249`) and all earlier Wave 1–7 remediation worktrees untouched.
- **Ancestry:** `git rev-parse HEAD^` on Wave 7 (`b20bb863`) confirmed parent `3af0940d1372940a05033d4aaff51359f28ae84e` (Wave 6).
- **Merge-Base & Conflict Check:** `git merge-base HEAD origin/main` = `ce7f004157a356229fd458cbbb9ae175efafc688` (identical to `origin/main`, fast-forward clean). Non-mutating `git merge-tree --write-tree origin/main HEAD` exited `0` (`ef53dd7cf657b310b17d634a4f4a0827edbd9f1e`), confirming **zero merge conflicts** across all changed files.

---

## 4. Wave 7 Implementation Review & Confirmed Defects Fixed in Wave 8

| Severity | Finding | Root Cause in Wave 7 (`b20bb863`) | Wave 8 Remediation |
| :--- | :--- | :--- | :--- |
| **P0** | Production `globalThis.fetch` fallback bypass risk | `safeOutboundFetch()` allowed fallback whenever `globalThis.fetch !== NATIVE_GLOBAL_FETCH` (`pipeline.ts:539`). Any production APM/OpenTelemetry/Sentry/polyfill wrapper around `globalThis.fetch` would silently downgrade production requests to unpinned `fetch()`. | Gated mock-fetch shim strictly on `process.env.NODE_ENV === 'test' && (Boolean(process.env.VITEST) || Boolean(process.env.JEST_WORKER_ID))`. Production (`NODE_ENV=production`) always executes `resolveAndPinOutboundHost()` + `pinnedNodeHttpFetch()`. |
| **P2** | IANA Special-Purpose Registry & trailing-dot gaps | `isProhibitedIpv4()` omitted `192.88.99.0/24` (deprecated 6to4 relay anycast); `isProhibitedIpv6()` omitted `64:ff9b:1::/48` (local NAT64), `2001::/32` (Teredo), `2001:2::/48` (Benchmarking), `2001:10::/28` & `2001:20::/28` (ORCHID/v2), `2002::/16` (6to4), `fec0::/10` (deprecated site-local); `assertSafeOutboundUrl()` did not strip trailing `.` (`http://localhost./`). | Added all missing IANA special-purpose IPv4/IPv6 ranges and normalized trailing dots in `assertSafeOutboundUrl()`. |
| **P2** | Socket idle vs total-request deadline timeout | `client.request({ timeout })` only triggers on socket inactivity; a slow-drip response sending 1 byte per interval could bypass timeout. | Added an explicit total-request deadline `setTimeout` inside `pinnedNodeHttpFetch()` cleared on response settlement/completion. |

---

## 5. Technical Analysis

### A. DNS Resolution & Connection Pinning
- `resolveAndPinOutboundHost()` resolves all A/AAAA records (`{ all: true, verbatim: true }`), fails closed on resolver errors or empty answer sets, and rejects the entire answer set if **any** record is prohibited (blocking mixed public+private answers and CNAMEs pointing to internal targets).
- `createPinnedLookup()` returns the already-validated records directly, implements Node 24's `{ all: true }` and scalar callback contracts, and rejects unexpected hostnames (`Pinned lookup host mismatch`).
- `pinnedNodeHttpFetch()` sets `agent: false` (eliminating socket pooling/keep-alive reuse across hops or requests), preserves `Host: <host>` and `servername: <bareHost>` for TLS SNI and X.509 certificate hostname verification, enforces 5 MB byte limits on both `Content-Length` and incoming stream chunks, and enforces a total deadline timeout.
- Every `3xx` redirect hop re-runs `assertSafeOutboundUrl()` and `resolveAndPinOutboundHost()` independently up to `MAX_OUTBOUND_REDIRECTS = 3`.

### B. IPv4 / IPv6 Address Classification & Exclusions
- Covered special-purpose IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4`, `240.0.0.0/4`.
- Covered special-purpose IPv6: `::/128`, `::1/128`, `::ffff:0:0/96` (validated via embedded IPv4), `::/96`, `64:ff9b::/96`, `64:ff9b:1::/48`, `100::/64`, `2001::/32`, `2001:2::/48`, `2001:10::/28`, `2001:20::/28`, `2001:db8::/32`, `2002::/16`, `fc00::/7`, `fe80::/10`, `fec0::/10`, `ff00::/8`.
- **Intentional Exclusion Rationale:** `::ffff:93.184.216.34` (IPv4-mapped public IPv4) is permitted when its embedded IPv4 is globally reachable (`::ffff:0:0/96` checked against `isProhibitedIpv4()`), whereas any embedded non-public IPv4 (including `127.0.0.1`, `169.254.169.254`, RFC 1918) is rejected. Unrecognized or malformed IP strings fail closed (`true`).

---

## 6. Remaining Blockers & Production-Readiness Assessment

- **Local Code Readiness:** Complete; no unpinned production fetch path remains in research outbound fetching (`services/intelligence/research/`).
- **Remaining Staging/Production Blockers (Non-SSRF / External):**
  1. Live internet DNS/HTTPS smoke check in staging (offline sandbox verified local TCP/TLS SNI/X.509 servers and injected DNS resolvers).
  2. Staging migration `036` collision resolution and sequential application of `036`–`038`.
  3. Live Supabase PostgREST, GoTrue JWT, and `EvidenceVaultService` Storage verification with staging credentials.
  4. Cron scheduler configuration for `/api/v2/newsroom/autopilot/outbox/recover` + `CRON_SECRET`.
  5. External human security sign-off.
