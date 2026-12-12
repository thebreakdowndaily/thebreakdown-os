/**
 * ─── Explicit Production Wiring: Newsroom Intelligence → Research Bridge ─────
 *
 * Connects NewsroomIntelligenceCore's signal emission hook (`setResearchBridge`)
 * to `createNewsroomResearchBridge()` so P0/P1/keyword-matched signals flow
 * deterministically into ResearchIntelligenceCore without requiring LLM keys.
 *
 * Safe & idempotent: calling `ensureNewsroomResearchBridgeInitialized()`
 * multiple times preserves an already-registered bridge (including test doubles).
 */

import {
  newsroomIntelligenceCore,
  NewsroomIntelligenceCore,
} from './index';
import { ResearchIntelligenceCore } from '@/services/intelligence/research/core';
import { createNewsroomResearchBridge } from '@/services/intelligence/research/newsroom-bridge';
import {
  ResearchSourceRegistry,
  researchSourceRegistry,
} from '@/services/intelligence/research/source-registry';

export interface ResearchBridgeInitOptions {
  core?: NewsroomIntelligenceCore;
  researchCore?: ResearchIntelligenceCore;
  registry?: ResearchSourceRegistry;
  createdBy?: string;
  force?: boolean;
}

export interface ResearchBridgeInitResult {
  initialized: boolean;
  alreadyWired: boolean;
  eligibleSourcesCount: number;
}

export function ensureNewsroomResearchBridgeInitialized(
  options: ResearchBridgeInitOptions = {}
): ResearchBridgeInitResult {
  const core = options.core ?? newsroomIntelligenceCore;
  const registry = options.registry ?? researchSourceRegistry;
  const eligibleSourcesCount = registry.getEligible().length;

  if (!options.force && core.getResearchBridge() !== null) {
    return {
      initialized: true,
      alreadyWired: true,
      eligibleSourcesCount,
    };
  }

  const handler = createNewsroomResearchBridge({
    core: options.researchCore,
    registry,
    createdBy: options.createdBy ?? 'newsroom-production-bridge',
  });
  core.setResearchBridge(handler);

  return {
    initialized: true,
    alreadyWired: false,
    eligibleSourcesCount,
  };
}
