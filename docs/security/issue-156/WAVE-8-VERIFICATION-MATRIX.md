# Wave 8 — Security Verification Matrix (Issue #156)

| Scenario / Gate | Status | Evidence Source |
| :--- | :---: | :--- |
| 1. Public DNS answer followed by private DNS answer (`10.0.0.1`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 1) |
| 2. Mixed public and private A/AAAA records fail closed | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 2) |
| 3. CNAME resolving to prohibited address (`169.254.169.254`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 3) |
| 4. DNS resolution failure fails closed | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 4) |
| 5. Empty DNS response fails closed | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 5) |
| 6. IPv4-mapped IPv6 private address (`::ffff:192.168.0.1`, `::ffff:7f00:1`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 6 & IANA table) |
| 7. NAT64 address with prohibited IPv4 (`64:ff9b::127.0.0.1`, `64:ff9b:1::1`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 7 & IANA table) |
| 8. Redirect to localhost (`http://localhost./internal`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 8) |
| 9. Redirect to private IPv4 (`http://172.16.0.10/secret`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 9) |
| 10. Redirect to private IPv6 (`http://[fd00::1]/secret`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 10) |
| 11. Redirect DNS rebinding prevented per hop | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 11) |
| 12. Custom lookup hostname mismatch fails closed | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 12) |
| 13. Node.js 24 `{ all: true }` and scalar lookup contract | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 13) |
| 14. `Host` header preservation on live TCP socket | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 14) |
| 15. Controlled HTTPS server TLS SNI & X.509 cert hostname validation | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 15) |
| 16. Connection reuse prevention (`agent: false`, distinct client ports) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 16) |
| 17. Production `globalThis.fetch` fallback prevention (`NODE_ENV=production`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 17) |
| 18. Response-size limit (`Content-Length` + streaming chunks) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 18) |
| 19. Total-request deadline timeout (slow-drip server) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 19) |
| 20. Redirect-count enforcement (`<= 3`) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` (Scenario 20) |
| IANA IPv4/IPv6 table & URL obfuscation (53 cases + obfuscation) | **PASS** | `tests/research/wave8-ssrf-security.test.ts` |
| Research Core Jest (`tests/research/core.test.ts`) | **PASS** | Executed in Wave 8 against final code |
| Autopilot & Editorial Vitest (4 suites) | **PASS** | Executed in Wave 8 against final code |
| TypeScript (`npm run check:type`) & ESLint (`npm run check:lint`) | **PASS** | Executed in Wave 8 against final code |
| Security (`npm run test:security`) & Migration (`npm run test:migration`) | **PASS** | Executed in Wave 8 against final code |
| Production Next.js Build (`npm run build`) | **PASS** | Executed in Wave 8 against final code |
| Integration Readiness (`git merge-tree origin/main HEAD`) | **PASS** | Zero conflicts; clean fast-forward merge-base `ce7f0041` |
| Live Internet / Staging Supabase / Storage Runtime | **NOT TESTED** | Offline sandbox; requires staging credentials & external human sign-off |
