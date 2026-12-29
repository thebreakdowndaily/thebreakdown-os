# Cloudflare Edge, DNS & Network Security Integration

**Last Revalidated:** 2026-12-29  
**Origin:** Vercel (`thebreakdown-os.vercel.app`)  
**Nameservers Observed (`Resolve-DnsName`):** `ishaan.ns.cloudflare.com`, `jewel.ns.cloudflare.com`

## 1. Externally Verified DNS & Edge Behavior (`thebreakdown.in`)

| Check | Command / Target | Observed Evidence | Status |
|---|---|---|---|
| DNS `A` Records | `Resolve-DnsName thebreakdown.in -Type A` | `172.67.164.229`, `104.21.57.160` (Cloudflare Anycast proxy IPs) | `VERIFIED` |
| DNS `AAAA` Records | `Resolve-DnsName thebreakdown.in -Type AAAA` | `2606:4700:3030::6815:39a0`, `2606:4700:3035::ac43:a4e5` | `VERIFIED` |
| HTTP -> HTTPS Redirect | `curl.exe -sSI http://thebreakdown.in/` | `HTTP/1.1 301 Moved Permanently` -> `Location: https://thebreakdown.in/` | `VERIFIED` |
| `www` Canonicalization | `curl.exe -sSI https://www.thebreakdown.in/` | `HTTP/1.1 307 Temporary Redirect` -> `location: https://thebreakdown.in/` | `VERIFIED` |
| Dynamic & Authenticated Cache Isolation | `curl.exe -sSI https://thebreakdown.in/api/health`, `/admin`, `/cms` | `cf-cache-status: DYNAMIC`, `Server: cloudflare`, `x-frame-options: DENY`, `x-content-type-options: nosniff`, `strict-transport-security: max-age=2592000`, full CSP header | `VERIFIED` |
| Protected API Auth Edge Gate | `curl.exe -sSI https://thebreakdown.in/api/v2/radar/poll`, `/api/editorial/publish-due` | `HTTP/1.1 401 Unauthorized`, `cf-cache-status: DYNAMIC` | `VERIFIED` |
| Production Redirect Cache Header Gap | `curl.exe -sSI https://thebreakdown.in/admin`, `/cms` | Unauthenticated `307` -> `/login?redirect=...` currently returns `Cache-Control: public, max-age=0, must-revalidate` at Prod `3d92c345` (fixed to `private, no-store` in PR #217) | `FAILED` on current Prod (`3d92c345`), remediated in PR #217 |

## 2. Blocked Cloudflare Dashboard / Control-Plane Verifications

Running `wrangler whoami` failed with: `Not logged in. Your auth token has expired`, and `CLOUDFLARE_API_TOKEN` is unset locally. The following checks remain **`BLOCKED`** until an operator runs `wrangler login` or provides a read-only zone token (Zone Read / SSL Read / Firewall Read / Cache Rules Read / Workers Read):

1. **SSL/TLS Mode:** Confirm `Full (strict)` with authenticated origin pull / Vercel certificate validation (cannot verify via HTTP headers alone).
2. **WAF & Custom Security Rules:** Verify managed rulesets, rate-limiting rules, bot protection, and custom firewall blocks.
3. **Cache Rules & Bypass:** Confirm explicit Cloudflare cache rules match Next.js dynamic `/api/*` and authenticated paths (`/admin`, `/cms`, `/editor`, `/newsroom`).
4. **Workers & Routes:** Inspect `thebreakdown-scheduled-publish` Worker deployment, route bindings, and Cloudflare Cron execution history (`workers/scheduled-publish/`).
5. **Origin Protection:** Confirm origin cannot bypass Cloudflare security policy unexpectedly.
