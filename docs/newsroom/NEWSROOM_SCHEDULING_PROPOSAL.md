# Newsroom Scheduling Proposal (Cadence Alignment)

**Status:** Proposal only — `vercel.json` and production Vercel cron settings were NOT modified.

## 1. Current State Observed

- `MP_RADAR_SOURCES` defines 17 sources with `pollIntervalMinutes` ranging from **15 to 180 minutes** (`SourceScheduler.getDueSources()` respects per-source intervals and exponential backoff).
- Production `public.radar_pipeline_runs` recorded only **5 runs in the last 7 days**, consistent with once-daily Vercel Hobby cron invocation.
- Once-daily polling causes rolling RSS feed windows (such as PIB's rolling feed) to rotate past unobserved items, creating `gap-source-pib-rotation-*` coverage gaps.

## 2. Recommended Cadence Options

1. **Vercel Pro / Schedules (if upgraded):**
   - `/api/v2/radar/poll`: every **15 minutes** (`*/15 * * * *`). `SourceScheduler` ensures only due sources (15–180m) are actually polled per invocation.
   - `/api/v2/newsroom/observations/pull`: every **30 minutes** (`*/30 * * * *`) to prevent PIB RSS rolling-window rotation gaps.
2. **Vercel Hobby (current plan constraint — max 1x/day per cron job):**
   - Keep `vercel.json` daily cron as baseline safety net, and run an external authenticated scheduler (e.g., GitHub Actions `schedule` or Cloud Scheduler invoking `POST /api/v2/radar/poll` and `POST /api/v2/newsroom/observations/pull` with `Authorization: Bearer $CRON_SECRET`) every 15–30 minutes if sub-daily cadence is required without upgrading Vercel.

## 3. Pre-Activation Prerequisites

- Editorial approval (`APPROVED` status + `approvedBy`/`approvedAt`) for each intended `MP_RADAR_SOURCES` feed before enabling higher-frequency polling.
- Repair or retire broken/404/403/unreachable MP Radar URLs (`radar-naidunia-rss`, `radar-bhaskar-mp-rss`, `radar-pib-national`, `radar-ani-mp-wire`, and the 4 transport-failing endpoints).
