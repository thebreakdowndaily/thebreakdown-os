# PIB Ingestion, Gap Recovery & Evidence Vault Remediation

**Branch:** `fix/newsroom-production-readiness`

## 1. Gaps Identified

- `app/api/v2/radar/poll/route.ts` constructed `new RadarPipeline(MP_RADAR_SOURCES)` without passing `evidenceVault`, leaving Radar observations without archived provenance (`archiveId`).
- `lib/intelligence/pib-adapter.ts` and `app/api/v2/newsroom/observations/pull/route.ts` did not archive ingested PIB releases into `EvidenceVaultService`, and lacked a deterministic gap-recovery routine for open PIB `source_gap` records.
- Production `newsroom.pipeline_metrics` row `9e5c464c-b17b-402a-96e0-2646c2410a00` recorded `5` open `gaps` and `latest_obs_ingested_at: null`.

## 2. Implemented Fixes

1. **Radar Poll Evidence Vault Wiring (`app/api/v2/radar/poll/route.ts` & `services/radar/pipeline.ts`):**
   - `app/api/v2/radar/poll/route.ts` now injects `getEvidenceVaultService()` into `RadarPipeline`.
   - `RadarPipeline` tracks `archiveFailures` in `RadarPipelineRunRecord` / `RadarPipelineMetrics` when archival throws (fail-safe: sets `archivalState = 'archive_failed'` without crashing the poll cycle, while blocking `VERIFY` via `VerificationPreconditionError`).
2. **PIB Evidence Vault Wiring (`lib/intelligence/pib-adapter.ts` & `app/api/v2/newsroom/observations/pull/route.ts`):**
   - Added `evidenceVault?: EvidenceVaultService` to `PibAdapterOptions`.
   - `pullPibObservations()` archives each newly ingested release via `opts.evidenceVault.archiveArtifact()`, attaching `obs.archiveId` and `obs.archivalState = 'staged'` (or `'archive_failed'` + incrementing `result.archiveFailures` on error).
   - `app/api/v2/newsroom/observations/pull/route.ts` now passes `getEvidenceVaultService()` and awaits `newsroomIntelligenceCore.persistAsync()` before returning.
3. **Deterministic PIB Gap Recovery (`recoverPibCoverageGaps` in `lib/intelligence/pib-adapter.ts`):**
   - Scans open `source_gap`s for `pib`.
   - Re-runs `pullPibObservations()` when `gap-source-pib-fetch-failed-*` gaps are open and marks them `status: 'resolved'` upon a successful pull.
   - Resolves `gap-source-pib-rotation-*` gaps only when observations covering the missing window exist in `NewsroomIntelligenceCore`; otherwise keeps them `open` for explicit backfill.
4. **Verification Gate Preserved:**
   - `NewsroomIntelligenceCore.executeActionAsync()` (`VERIFY`) continues to throw `VerificationPreconditionError` if any observation in the cluster lacks a valid `archiveId` or has `archivalState === 'archive_failed'`.
