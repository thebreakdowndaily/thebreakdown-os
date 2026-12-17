# Free-Tier Caching & Data Delivery Architecture

**Effective Baseline:** Branch `fix/production-closeout-20261216`  
**Caching Budget:** Zero paid Redis/Upstash required (`withPublicCache` + Next.js ISR + Cloudflare CDN headers + bounded 200-entry in-process LKG fallback)

---

## 1. End-to-End Request & Cache Flow

```
Reader Request (Public)
   │
   ▼
[Cloudflare CDN Edge]  ── HIT (`s-maxage=3600, stale-while-revalidate=86400`) ──▶ Instant Edge Response (0 Vercel invocations, 0 Supabase egress)
   │ MISS / Revalidate
   ▼
[Vercel Next.js Runtime / Middleware]
   ├── GET/HEAD /api/health ──────────────────────▶ Bypass rate-limit RPC ─▶ Supabase readiness probe
   ├── Public API GET (/api/stories, /topics, ...) ▶ DistributedRateLimiter (60s 402 breaker -> Memory fallback) ─▶ Data Cache
   └── App Router Pages (`revalidate = 3600`) ─────▶ React `cache(resolveStory)` (dedup metadata+page)
                                                        │
                                                        ▼
                                             [Next.js Data Cache (`withPublicCache`)]
                                               ├── HIT ──▶ Return cached summary/taxonomy (0 Supabase egress)
                                               └── MISS ─▶ [Supabase REST (`mskyhaunnlwtwvsqcmav`)]
                                                             ├── Narrow projection (`STORY_SUMMARY_COLUMNS`,
                                                             │   `STORY_TIMELINE_COLUMNS`, `ENTITY_SUMMARY_COLUMNS`)
                                                             ├── OK ──▶ Store in Next Data Cache + 200-entry LKG Map
                                                             └── 402/5xx ──▶ Serve LKG stale fallback if warm; else 503

Authenticated / Private Request (/cms, /newsroom, /intel, /api/v2/explorer, /api/graph/evidence)
   │
   ├── Cloudflare CDN / Next Public Cache ────────▶ BYPASSED (`private, no-store`, never enters `withPublicCache` or LKG)
   └── Direct Supabase / RLS-authenticated query  ▶ Authoritative DB only (bounded pagination `<= 100`)
```

---

## 2. Narrow Column Projections vs. Full Detail Contracts

| Contract | File | Projected Columns | Excluded Large JSONB Fields | Consumers |
|---|---|---|---|---|
| **Story Summary** | `services/repositories/supabase/story.ts` | `STORY_SUMMARY_COLUMNS` (21 scalar/tag/meta cols) | `blocks`, `claims`, `sources`, `timeline`, `faq`, `charts`, `gold_standard_audit` | Homepage, `/stories`, `/topic/[slug]`, `/cms`, `/cms/stories`, `/api/stories`, `/api/v1/stories`, `/api/v2/stories`, `generateStaticParams` |
| **Story Timeline Summary** | `services/repositories/supabase/story.ts` | `STORY_TIMELINE_COLUMNS` (`STORY_SUMMARY_COLUMNS, timeline`) | `blocks`, `claims`, `sources`, `faq`, `charts`, `gold_standard_audit` | `/timeline` (`app/timeline/page.tsx`) |
| **Story Full Detail** | `services/repositories/supabase/story.ts` | `select('*')` | None (complete article, evidence, charts, citations) | `/story/[slug]` (deduped via `cache(resolveStory)`), `/api/v2/stories/[slug]` |
| **Entity Summary** | `services/repositories/supabase/entity.ts` | `ENTITY_SUMMARY_COLUMNS` (14 scalar/relation cols) | `timeline`, `faq`, `statistics` | `/entities`, `/countries`, `/organizations`, `/api/entities`, `/api/v1/entities`, `/api/v2/entities` |
| **Entity Full Detail** | `services/repositories/supabase/entity.ts` | `select('*')` (single `id`/`slug` lookup via `withPublicCache`) | None | `/entity/[slug]` |

---

## 3. Multi-Layer Cache Policy & Deterministic Invalidation

| Surface | CDN Header (`Cache-Control`) | Next.js / Server TTL | Cache Tags Invalidated | Mutation Triggers |
|---|---|---|---|---|
| Public Pages (`/`, `/stories`, `/story/[slug]`, `/topics`, `/topic/[slug]`, `/timeline`) | ISR `s-maxage=3600` | `revalidate = 3600` | `stories`, `topics`, `entities`, `timelines` | `invalidatePublicStoryCaches` on publish, unpublish, correction, update |
| Public Collection APIs (`/api/stories`, `/api/topics`, `/api/fixes`, `/api/entities`, `/api/v1/*`, `/api/v2/stories`, `/api/v2/stories/[slug]`, `/api/v2/entities`, `/api/v2/topics`, `/api/v2/fixes`) | `public, s-maxage=3600, stale-while-revalidate=86400` (non-search GETs) | `3600s` (`withPublicCache` for topics/fixes/entities/timelines) | `stories`, `topics`, `fixes`, `entities`, `timelines` + per-slug tags | `invalidatePublicStoryCaches` / `invalidateTaxonomyCacheBestEffort` + synchronous LKG eviction |
| Public Search (`GET /api/v2/search`) | `public, s-maxage=300, stale-while-revalidate=3600` | Bounded `pageSize <= 50` | N/A | Short 5m TTL |
| Authenticated & Internal Routes (`/cms/*`, `/newsroom/*`, `/intel/*`, `/api/v2/explorer`, `/api/graph/evidence`, `/api/v1/auth/*`) | Never public (`private` / uncached) | `force-dynamic` (`0s`) | Never enters shared/LKG cache | Always authoritative |

---

## 4. Invalidation & Draft-Leak Prevention Guarantees

1. **Tag + Path + LKG Invalidation Together:** Every call to `invalidatePublicStoryCaches()` or `invalidateTaxonomyCache()` synchronously evicts matching entries in the in-process `lastKnownGoodPublicCache` before calling Next.js `revalidateTag()` and `revalidatePath()` (`/`, `/stories`, `/topics`, `/topic/<slug>`, `/story/<slug>`, `/entities`, `/entity/<slug>`, `/timeline`, `/sitemap.xml`, `/rss`, `/feed.xml`, `/api/stories`, `/api/v1/stories`, `/api/v2/stories`, `/api/v2/topics`, `/api/v2/fixes`, `/api/v2/entities`).
2. **Lookup & Cache Errors Never Silently Ignored:** UUID-to-slug resolution in `resolveTopicSlugs()` propagates Supabase query errors; real Next.js invalidation errors propagate except recognized unavailable-cache runtime errors in non-Next test/Worker scripts (`lib/cache/revalidation.ts`).
3. **Zero Draft Exposure:** Public story queries enforce `.eq('status', 'published').eq('is_test_artifact', false).lte('published_at', now)` both in repositories and `/api/v2/stories/[slug]`, and `StoryPage` re-checks `isCanonicalStoryPublic(canonicalStory)` before rendering.
