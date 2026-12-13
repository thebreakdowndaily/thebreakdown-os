import { NextRequest, NextResponse } from 'next/server';
import { newsroomIntelligenceCore } from '@/services/intelligence/newsroom';
import {
  PibFeedError,
  PIB_SOURCE_ID,
  pullPibObservations,
  recoverPibCoverageGaps,
  DEFAULT_PIB_FEED_URL,
  type PullPibResult,
  type RecoverPibGapsResult,
} from '@/lib/intelligence/pib-adapter';
import { getEvidenceVaultService } from '@/services/intelligence/evidence-vault.service';
import { ensureNewsroomResearchBridgeInitialized } from '@/services/intelligence/newsroom/research-wiring';
import { isValidCronRequest } from '@/lib/security/cron-auth';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * GET & POST /api/v2/newsroom/observations/pull
 *
 * Vercel Cron ingestion endpoint. Authenticated via CRON_SECRET matching
 * `Authorization: Bearer <CRON_SECRET>`.
 *
 * Governing documents:
 *   - NEWSROOM_INTELLIGENCE_OPERATING_STANDARD.md §21 (Persistence & Durability)
 *   - NEWSROOM_INTELLIGENCE_FINAL_OPERATIONALIZATION_REPORT.md §0 (LIVE
 *     PRODUCTION CONVERGENCE — production ingestion adapter)
 */
async function handlePull(req: NextRequest): Promise<NextResponse> {
  if (!isValidCronRequest(req)) {
    return NextResponse.json(
      { error: 'unauthorized', message: 'Invalid or missing cron credentials' },
      { status: 401 }
    );
  }

  try {
    await newsroomIntelligenceCore.ensureLoaded();
    ensureNewsroomResearchBridgeInitialized();
    const feedUrl = process.env.PIB_FEED_URL || DEFAULT_PIB_FEED_URL;
    const evidenceVault = getEvidenceVaultService();

    const openPibGaps = newsroomIntelligenceCore
      .getCoverageGaps()
      .filter((g) => g.status === 'open' && g.monitoredEntityOrTopic === PIB_SOURCE_ID);

    let result: PullPibResult;
    let gapRecovery: Omit<RecoverPibGapsResult, 'pullResult'> | undefined;

    if (openPibGaps.length > 0) {
      const recovery = await recoverPibCoverageGaps(newsroomIntelligenceCore, {
        feedUrl,
        evidenceVault,
      });
      gapRecovery = {
        checkedGaps: recovery.checkedGaps,
        resolvedGapIds: recovery.resolvedGapIds,
        remainingGapIds: recovery.remainingGapIds,
        unresolvedReasons: recovery.unresolvedReasons,
      };
      if (recovery.pullError) {
        await newsroomIntelligenceCore.persistAsync().catch((persistErr) => {
          console.error('[ObservationsPullRoute] Failed to persist coverage gap after recovery pullError:', persistErr);
        });
        return NextResponse.json(
          { error: recovery.pullError, gapRecovery },
          { status: 502 }
        );
      }
      result = recovery.pullResult ?? (await pullPibObservations(newsroomIntelligenceCore, {
        feedUrl,
        evidenceVault,
      }));
    } else {
      result = await pullPibObservations(newsroomIntelligenceCore, {
        feedUrl,
        evidenceVault,
      });
    }

    const researchHandoffs = await newsroomIntelligenceCore.flushResearchHandoffsAsync();
    await newsroomIntelligenceCore.persistAsync();
    return NextResponse.json({
      ...result,
      ...(gapRecovery ? { gapRecovery } : {}),
      researchHandoffs,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    if (err instanceof PibFeedError) {
      await newsroomIntelligenceCore.persistAsync().catch((persistErr) => {
        console.error('[ObservationsPullRoute] Failed to persist coverage gap after PibFeedError:', persistErr);
      });
      return NextResponse.json({ error: err.message }, { status: 502 });
    }
    throw err;
  }
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  return handlePull(req);
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  return handlePull(req);
}
