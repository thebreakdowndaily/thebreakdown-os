# MP Radar Source Approval Matrix & Governance Audit

**Scope:** All 17 entries in `MP_RADAR_SOURCES` (`data/radar/sources-mp.ts`)  
**Current State:** **17/17 `PROPOSED`** (0 approved, 0 active). None were auto-approved.

## 1. Fail-Closed Approval Gate Verification

- `RadarPipeline.poll()` (`services/radar/pipeline.ts`) defaults `allowUnapprovedSources = false` and filters enabled sources to `approvalStatus === 'APPROVED' || approvalStatus === 'ACTIVE'`.
- `PROPOSED` sources cannot become active without an explicit code/registry change setting `approvalStatus` to `'APPROVED'` or `'ACTIVE'` (with `approvedBy` and `approvedAt` metadata per editorial sign-off).
- When 0 sources are approved, `RadarPipeline.poll()` returns `status: 'blocked'` with `operationalBlocker: 'ZERO_ELIGIBLE_SOURCES: ...'` and `POST /api/v2/radar/poll` returns HTTP `503`.

## 2. Source-by-Source Approval Matrix

| Source ID | Type | Collector | Probe Evidence | Reliability | Legal / Terms Considerations | Recommended Decision |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `radar-mpinfo-html` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Public govt portal (`mpinfo.org`); verify `robots.txt` / crawl rate | **APPROVE** (after editorial sign-off) |
| `radar-rewa-nic` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal (`rewa.nic.in`) | **APPROVE** (after editorial sign-off) |
| `radar-rewa-police` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district police page | **APPROVE** (after editorial sign-off) |
| `radar-indore-admin` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal | **APPROVE** (after editorial sign-off) |
| `radar-jabalpur-admin` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal | **APPROVE** (after editorial sign-off) |
| `radar-gwalior-admin` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal | **APPROVE** (after editorial sign-off) |
| `radar-sagar-admin` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal | **APPROVE** (after editorial sign-off) |
| `radar-satna-admin` | `GOVERNMENT` (`PRIMARY`) | `html` | HTTP `200`, `artifacts=1` | High | Official NIC district portal | **APPROVE** (after editorial sign-off) |
| `radar-pib-national` | `GOVERNMENT` (`PRIMARY`) | `rss` | HTTP `403` on bare `/RssMain.aspx` | Medium | Official PIB; bare URL returns 403 (`pib-adapter.ts` uses `?ModId=6&Lang=1&Regid=3`) | **HOLD — FIX URL & RE-PROBE** |
| `radar-mp-gazette-pdf` | `GOVERNMENT` (`PRIMARY`) | `pdf` | Transport `fetch failed` | Low (unverified) | Official central press; verify static `gazette.pdf` URL & TLS | **HOLD — VERIFY REACHABILITY** |
| `radar-mp-police-hq` | `GOVERNMENT` (`PRIMARY`) | `html` | Transport `fetch failed` | Low (unverified) | Official state police; verify DNS/TLS from Vercel egress | **HOLD — VERIFY REACHABILITY** |
| `radar-indore-police` | `GOVERNMENT` (`PRIMARY`) | `html` | Transport `fetch failed` | Low (unverified) | Official police portal; verify DNS/TLS from Vercel egress | **HOLD — VERIFY REACHABILITY** |
| `radar-mphc-principal-pdf` | `COURTS` (`JUDICIAL`) | `pdf` | Transport `fetch failed` | Low (unverified) | Official High Court orders; verify `latest.pdf` URL & TLS | **HOLD — VERIFY REACHABILITY** |
| `radar-pti-mp-wire` | `NEWS` (`wire:pti`) | `rss` | HTTP `200`, `artifacts=0` | Low | Commercial wire agency; requires PTI syndication license & XML parser fix | **HOLD — LICENSE & PARSER CHECK** |
| `radar-ani-mp-wire` | `NEWS` (`wire:ani`) | `rss` | HTTP `403` | Low | Commercial wire agency; WAF-blocked & requires ANI license | **DEFER / REJECT** |
| `radar-naidunia-rss` | `NEWS` (`GENERAL_MEDIA`) | `rss` | HTTP `404` | Dead | Commercial outlet; dead RSS endpoint | **REJECT / RETIRE** |
| `radar-bhaskar-mp-rss` | `NEWS` (`GENERAL_MEDIA`) | `rss` | HTTP `500` | Broken | Commercial outlet; failing upstream RSS | **REJECT / RETIRE** |
