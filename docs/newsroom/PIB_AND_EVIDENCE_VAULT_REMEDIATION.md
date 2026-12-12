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
2. **Truthful PIB Evidence Vault Wiring (`lib/intelligence/pib-adapter.ts` & `app/api/v2/newsroom/observations/pull/route.ts`):**
   - Added `evidenceVault?: EvidenceVaultService` to `PibAdapterOptions`.
   - `fetchPibFeedWithBytes()` captures the actual upstream RSS response bytes (`Buffer`), `rawSha256`, and `Content-Type` MIME type.
   - `pullPibObservations()` archives the actual fetched RSS response bytes via `opts.evidenceVault.archiveArtifact()` (never a synthetic summary), preserving `feedUrl`, `ingestionTimestamp`, `mimeType`, and `sourceId: 'pib'`, and linking `obs.archiveId` and `obs.archivalState = 'staged'` (or `'archive_failed'` + incrementing `result.archiveFailures` on error).
   - `app/api/v2/newsroom/observations/pull/route.ts` passes `getEvidenceVaultService()` and awaits `newsroomIntelligenceCore.persistAsync()` (including on `PibFeedError` so newly registered fetch-failed gaps are persisted).
3. **Deterministic PIB Gap Recovery (`recoverPibCoverageGaps` in `lib/intelligence/pib-adapter.ts` & `route.ts`):**
   - Invoked automatically by the authenticated `GET`/`POST /api/v2/newsroom/observations/pull` route whenever open PIB gaps exist.
   - Prevents duplicate open `gap-source-pib-fetch-failed-*` and `gap-source-pib-rotation-*` records.
   - Marks `gap-source-pib-fetch-failed-*` as `resolved` **only** when the recovery pull succeeds with `fetched > 0` and `errors.length === 0` (empty feeds keep the gap `open` with an explicit reason in `unresolvedReasons`).
   - Marks `gap-source-pib-rotation-*` as `resolved` **only** when `evaluateRotationGapCoverage()` confirms the missing interval is adequately spanned by observations (single-item or clustered partial backfills remain `open` with `unresolvedReasons`).
   - Distinguishes permanent HTTP errors (`403`, `404`, etc. — fail fast, no retry) from transient errors (`408`, `429`, `500`, `502`, `503`, `504`, respecting valid `Retry-After` headers).
4. **Verification Gate Preserved:**
   - `NewsroomIntelligenceCore.executeActionAsync()` (`VERIFY`) continues to throw `VerificationPreconditionError` if any observation in the cluster lacks a valid `archiveId` or has `archivalState === 'archive_failed'`.
