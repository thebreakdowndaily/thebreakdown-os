# System Integration Architecture — The Breakdown OS

**Last Revalidated:** 2026-12-29  
**Baseline:** `main` (`3d92c345`) + Recovery Integrations (`security/master-recovery-20261229`)

## 1. End-to-End Request & Execution Topology

```mermaid
flowchart LR
    Reader["Reader / Editor Browser"] -->|HTTPS DNS A/AAAA| CF["Cloudflare Proxy (ishaan.ns / jewel.ns)"]
    CF -->|Dynamic Origin Proxy| VEdge["Vercel Edge & Middleware (middleware.ts)"]
    VEdge -->|Public Pages & ISR| NextRSC["Next.js 15 App Router (SSR / Server Actions)"]
    VEdge -->|API Gateway x-api-key & Rate Limit| NextAPI["API v1 / v2 & Domain Route Handlers"]
    NextRSC -->|Session / Role Lookup| SBAuth["Supabase Auth + public.user_roles"]
    NextAPI -->|Service / User Queries| SBDB["Supabase PostgreSQL 17 (RLS + Private Role Helper)"]
    VEdge -->|PostgresRateLimitStore| SBDB
    NextAPI -->|Edge AI Copilot| Gemini["Google Gemini API"]
    NextAPI -->|Double Opt-In Newsletter| Beehiiv["Beehiiv v2 (NOT_CONFIGURED -> 503)"]
    VCCron["Vercel Crons (06:00 & 18:00 UTC)"] -->|Authorization: Bearer CRON_SECRET| NextAPI
    CFWorker["Cloudflare Scheduled Publish Worker (0 * * * *)"] -->|DRY_RUN=true -> /preflight| NextAPI
    NextAPI -->|PIB RSS / MP Radar Sources| GovFeeds["Government Primary Feeds (SSRF Guarded)"]
    Outbox["Radar Alert WebhookTransport"] -->|HMAC-SHA256 Signed JSON| WebhookDest["Configured Webhook URL (Prod only)"]
```

## 2. Environment Separation Invariant

| Environment | Hosting / Compute | Database & Auth Project | Protection / Secrets Boundary |
|---|---|---|---|
| **Local Development** | Local Node >=22 (`next dev`, `embedded-postgres` for migration tests) | `embedded-postgres` or local `.env.local` (isolated from `tbos-master-recovery-20261229`) | `.env*.local` gitignored; unit suites stub external network/providers |
| **Staging / Preview** | Vercel Preview (`prj_WcVDpSso6PPWWOPKwoBRC9lm0huO`, `VERCEL_ENV=preview`) | **Target:** `thebreakdown-staging` (`dsqlehdkyzfscrhfzfjv`, PG 17.12, `ap-south-1`). **Blocked:** Vercel Preview env vars still date from `2026-10-10`/`25` | `ssoProtection: all_except_custom_domains`; cross-env guard rejects `mskyhaunnlwtwvsqcmav` (`degraded`) |
| **Production** | `thebreakdown.in` (Cloudflare -> Vercel Production, `dpl_44B6QixZz7eVUeLAKLutvHYgLnzb`) | `thebreakdown-production` (`mskyhaunnlwtwvsqcmav`, PG 17.11, `ap-south-1`) | Strict separation enforced by `lib/health/checker.ts` & `lib/testing/environment-guard.ts`; requires explicit owner approval for any change |

## 3. Repository Dual-Migration-Chain Architecture

Per [Repository Boundaries and Change Map](../architecture/repository-boundaries-and-change-map.md):
- `supabase/migrations/` is the canonical Supabase PostgreSQL migration chain validated by `scripts/verify-migrations.ts` and CI.
- Root `migrations/` holds four D1/SQLite-oriented migrations for separate D1 experimentation and must never be merged into the Supabase chain.
