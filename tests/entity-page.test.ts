/**
 * THE BREAKDOWN — Entity Page & Data Integrity Tests
 *
 * Tests buildEntityPage(), buildEntityTerminalViewModel(), pipeline builders,
 * adapters, and entity components across all required data states.
 */

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { buildEntityPage, buildEntityTerminalViewModel } from '../features/entity/view-model';
import { apiEntityToCanonical, bootstrapServices } from '../lib/bootstrap';
import { KnowledgeEntityPipeline } from '../services/entities/pipeline';
import { KnowledgeEntityService } from '../services/entities/service';
import { StatisticsBuilder } from '../services/entities/builders/statistics';
import { SignalBuilder } from '../services/entities/builders/signals';
import { MemoryEntityRepository } from '../services/repositories/memory/entity';
import TerminalHeader, { formatConfidenceDisplay } from '../components/entity/TerminalHeader';
import TerminalStats from '../components/entity/TerminalStats';
import TerminalSignals from '../components/entity/TerminalSignals';
import CoverageHeatmap from '../components/entity/CoverageHeatmap';
import type { Entity, EntityTerminalViewModel } from '../types/canonical';

function makePipelineEntity(overrides: Partial<Entity> & { signals?: unknown } = {}): Entity {
  return {
    id: 'test-entity-id',
    slug: 'test-entity',
    type: 'organization',
    name: 'Test Entity',
    description: 'Verification entity',
    aliases: [],
    storyCount: 0,
    relatedEntityIds: [],
    relatedStoryIds: [],
    relatedTopicIds: [],
    statistics: [],
    timeline: [],
    faq: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeTerminalVm(overrides: Partial<EntityTerminalViewModel> = {}): EntityTerminalViewModel {
  return {
    id: 'test-id',
    slug: 'test-slug',
    name: 'Test Entity',
    type: 'organization',
    aliases: [],
    description: 'Test',
    media: [],
    documents: [],
    signals: {
      lastMentioned: null,
      mentionVelocity: null,
      coverageTrend: 'uncomputed',
      rank: null,
    },
    statistics: [],
    timeline: [],
    claims: [],
    relationships: [],
    evidenceScore: null,
    health: {
      confidence: null,
      confidenceStatus: 'uncomputed',
      evidenceCount: 0,
      sourceCount: 0,
      relationshipCount: 0,
      mediaCount: 0,
      claimCount: 0,
      coverageTrend: 'uncomputed',
    },
    seo: { title: 'Test', description: 'Test' },
    ...overrides,
  };
}

async function runTests() {
  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, name: string) {
    if (condition) {
      console.log(`  PASS: ${name}`);
      passed++;
    } else {
      console.error(`  FAIL: ${name}`);
      failed++;
    }
  }

  const services = bootstrapServices();
  const allEntities = await services.entities.getEntities({ pageSize: 1 });
  const testEntity = allEntities.data[0];

  if (!testEntity) {
    console.error('  FAIL: No entities found in data layer to test');
    process.exit(1);
  }
  
  // Test 1: buildEntityPage returns valid EntityPageData
  try {
    const page = await buildEntityPage(services, testEntity.slug);
    if (page) {
      assert(page.entity.type === testEntity.type, 'Entity type is correct');
      assert(page.entity.slug === testEntity.slug, 'Entity slug is correct');
      assert(Array.isArray(page.stories), 'Related stories is an array');
      assert(Array.isArray(page.relatedEntities), 'Related entities is an array');
    } else {
      console.error('  FAIL: Entity page not found');
      failed++;
    }
  } catch (e) {
    console.error('  FAIL: Entity page basic structure threw exception', e);
    failed++;
  }

  // Test 2: SEO properties
  try {
    const page = await buildEntityPage(services, testEntity.slug);
    if (page) {
      assert(typeof page.seo.title === 'string', 'SEO title is a string');
      assert(typeof page.seo.description === 'string', 'SEO description is a string');
    }
  } catch (e) {
    console.error('  FAIL: Entity SEO check threw exception', e);
    failed++;
  }

  // Test 3: CAG entity terminal view model avoids duplication and fabrication
  const cagVm = await buildEntityTerminalViewModel(services, 'cag');
  assert(cagVm !== null, 'CAG terminal view model resolves');
  if (cagVm) {
    assert(cagVm.statistics.length === 2, 'CAG statistics are deduplicated to 2 unique items');
    assert(cagVm.statistics.every((s) => !s.trend), 'CAG statistics do not inject mock +5%/stable trends');
    assert(cagVm.signals.lastMentioned === '2026-07-14T06:00:00Z', 'CAG signals use authentic latest public story mention date');
    assert(cagVm.signals.mentionVelocity === null, 'Uncomputed CAG mentionVelocity stays null');
    assert(cagVm.signals.rank === null, 'Uncomputed CAG rank stays null');
    assert(cagVm.signals.coverageTrend === 'uncomputed', 'Uncomputed CAG coverageTrend is marked uncomputed');
    assert(cagVm.evidenceScore === 95 && cagVm.health.confidence === 95, 'CAG genuine evidenceScore 95 is preserved');
  }

  // Test 4: Genuine zero values are preserved across adapter, pipeline, view-model, and components
  const zeroAdapted = apiEntityToCanonical({
    id: 'zero-1',
    slug: 'zero-1',
    name: 'Zero Entity',
    type: 'organization',
    description: 'Zero test',
    aliases: [],
    storyCount: 0,
    evidenceScore: 0,
    updatedAt: '2026-07-01T00:00:00Z',
    timeline: [],
    statistics: { 'Pending Audits': 0 },
    relatedStories: [],
    relatedEntities: [],
    faq: [],
  });
  assert(zeroAdapted.evidenceScore === 0, 'apiEntityToCanonical preserves genuine 0 evidenceScore (not 85)');
  assert(zeroAdapted.statistics[0]?.value === '0', 'apiEntityToCanonical preserves genuine 0 statistic');

  const pipeline = new KnowledgeEntityPipeline()
    .addBuilder(new SignalBuilder())
    .addBuilder(new StatisticsBuilder());
  const customServices = {
    ...services,
    entities: new KnowledgeEntityService(
      new MemoryEntityRepository([
        makePipelineEntity({
          slug: 'zero-entity',
          evidenceScore: 0,
          storyCount: 0,
          statistics: [
            { label: 'Pending Audits', value: '0' },
            { label: 'Pending Audits', value: '0' },
          ],
          signals: {
            lastMentioned: '2026-07-01T00:00:00Z',
            mentionVelocity: 0,
            coverageTrend: 'flat',
            rank: 0,
          },
        }),
      ]),
      pipeline
    ),
  };
  const zeroVm = await buildEntityTerminalViewModel(customServices, 'zero-entity');
  assert(zeroVm !== null, 'Genuine-zero pipeline entity resolves');
  if (zeroVm) {
    assert(zeroVm.evidenceScore === 0, 'ViewModel preserves genuine 0 evidenceScore');
    assert(zeroVm.health.confidence === 0 && zeroVm.health.confidenceStatus === 'measured', 'ViewModel preserves measured 0 confidence');
    assert(zeroVm.statistics.length === 1 && zeroVm.statistics[0].value === '0', 'Pipeline deduplicates and preserves genuine 0 stat');
    assert(zeroVm.signals.mentionVelocity === 0 && zeroVm.signals.rank === 0, 'Signals preserve genuine 0 velocity and rank');

    const statsZeroHtml = renderToStaticMarkup(React.createElement(TerminalStats, { viewModel: zeroVm }));
    assert(statsZeroHtml.includes('Pending Audits') && statsZeroHtml.includes('>0<'), 'TerminalStats renders genuine 0');

    const signalsZeroHtml = renderToStaticMarkup(React.createElement(TerminalSignals, { viewModel: zeroVm }));
    assert(signalsZeroHtml.includes('0 mentions') && signalsZeroHtml.includes('#0'), 'TerminalSignals renders genuine 0 velocity and rank');
  }
  const heatmapZeroHtml = renderToStaticMarkup(React.createElement(CoverageHeatmap, { years: [{ year: 2026, count: 0 }] }));
  assert(heatmapZeroHtml.includes('2026') && heatmapZeroHtml.includes('>0<') && !heatmapZeroHtml.includes('█'), 'CoverageHeatmap renders genuine 0 without fake bars');

  // Test 5: Missing values, null/undefined, unavailable, and uncomputed states
  const missingAdapted = apiEntityToCanonical({
    id: 'missing-1',
    slug: 'missing-1',
    name: 'Missing Entity',
    type: 'organization',
    description: 'Missing test',
    aliases: [],
    storyCount: 0,
    updatedAt: '2026-07-01T00:00:00Z',
    timeline: [],
    statistics: { MissingVal: undefined as unknown as string, NullVal: null as unknown as string },
    relatedStories: [],
    relatedEntities: [],
    faq: [],
  });
  assert(missingAdapted.evidenceScore === null, 'apiEntityToCanonical keeps missing evidenceScore as null instead of 85 or 0');
  assert(missingAdapted.statistics.every((s) => s.value === null && s.status === 'unavailable'), 'Null/undefined statistics map to unavailable');

  const uncomputedPipeline = pipeline.execute(makePipelineEntity({ statistics: [], evidenceScore: undefined }));
  assert(uncomputedPipeline.statistics.length === 0, 'StatisticsBuilder does not fabricate Stories/Evidence Score rows when empty');
  assert(uncomputedPipeline.evidenceScore === null, 'LegacyEntityAdapter does not coerce undefined evidenceScore to 0');

  const missingVm = makeTerminalVm({
    statistics: [
      { label: 'Missing Metric', value: null, status: 'unavailable' },
      { label: 'Pending Metric', value: null, status: 'uncomputed' },
    ],
    signals: {
      lastMentioned: 'not-a-valid-date',
      mentionVelocity: null,
      coverageTrend: 'unavailable',
      rank: null,
    },
  });
  const missingStatsHtml = renderToStaticMarkup(React.createElement(TerminalStats, { viewModel: missingVm }));
  assert(missingStatsHtml.includes('Unavailable') && missingStatsHtml.includes('Not computed'), 'TerminalStats distinguishes unavailable and uncomputed values');

  const emptyStatsHtml = renderToStaticMarkup(React.createElement(TerminalStats, { viewModel: makeTerminalVm({ statistics: [] }) }));
  assert(emptyStatsHtml.includes('No Statistics Available'), 'TerminalStats renders empty-state label when statistics missing');

  const missingSignalsHtml = renderToStaticMarkup(React.createElement(TerminalSignals, { viewModel: missingVm }));
  assert(
    missingSignalsHtml.includes('Unavailable') &&
      missingSignalsHtml.includes('Not computed') &&
      !missingSignalsHtml.includes('Recently') &&
      !missingSignalsHtml.includes('+ mentions') &&
      !missingSignalsHtml.includes('>#<'),
    'TerminalSignals shows Unavailable/Not computed rather than Recently/+ mentions/#'
  );

  // Test 6: Placeholder chart data is removed
  const heatmapDefaultHtml = renderToStaticMarkup(React.createElement(CoverageHeatmap));
  assert(
    heatmapDefaultHtml.includes('not computed') && !heatmapDefaultHtml.includes('2023') && !heatmapDefaultHtml.includes('███'),
    'Default CoverageHeatmap shows uncomputed state with no hardcoded 2023-2026 mock bars'
  );
  const heatmapUnavailableHtml = renderToStaticMarkup(
    React.createElement(CoverageHeatmap, { years: [{ year: 2025, count: null }] })
  );
  assert(heatmapUnavailableHtml.includes('2025') && heatmapUnavailableHtml.includes('Unavailable'), 'CoverageHeatmap marks null count as Unavailable');

  const validVm = makeTerminalVm({
    statistics: [{ label: 'Disbursed Funds', value: '₹120 crore', trend: '+4%', status: 'measured' }],
    signals: {
      lastMentioned: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      mentionVelocity: 14,
      coverageTrend: 'up',
      rank: 4,
    },
  });
  const validStatsHtml = renderToStaticMarkup(React.createElement(TerminalStats, { viewModel: validVm }));
  assert(
    validStatsHtml.includes('₹120 crore') && validStatsHtml.includes('+4%') && !validStatsHtml.includes('▃▄▅▇█'),
    'TerminalStats renders valid measurement + real trend without mock sparkline'
  );
  const validSignalsHtml = renderToStaticMarkup(React.createElement(TerminalSignals, { viewModel: validVm }));
  assert(
    validSignalsHtml.includes('+14 mentions') && validSignalsHtml.includes('#4') && validSignalsHtml.includes('↑') && !validSignalsHtml.includes('Unavailable'),
    'TerminalSignals renders valid measurements cleanly'
  );
  const validHeatmapHtml = renderToStaticMarkup(React.createElement(CoverageHeatmap, { years: [{ year: 2025, count: 4 }] }));
  assert(validHeatmapHtml.includes('2025') && validHeatmapHtml.includes('████') && validHeatmapHtml.includes('4'), 'CoverageHeatmap renders proportional bars for valid measurements');

  // Test 7: Confidence-state integrity across view model and TerminalHeader
  const adbVm = await buildEntityTerminalViewModel(services, 'adb');
  assert(adbVm !== null, 'ADB terminal view model resolves');
  if (adbVm) {
    assert(
      adbVm.evidenceScore === null && adbVm.health.confidence === null && adbVm.health.confidenceStatus === 'uncomputed',
      'ADB uncomputed confidence stays null with confidenceStatus uncomputed (never coerced to 0)'
    );
  }

  const conf95Vm = makeTerminalVm({
    evidenceScore: 95,
    health: { ...makeTerminalVm().health, confidence: 95, confidenceStatus: 'measured' },
  });
  const conf95Html = renderToStaticMarkup(React.createElement(TerminalHeader, { viewModel: conf95Vm }));
  assert(
    conf95Html.includes('>95%<') && conf95Html.includes('aria-label="Confidence: 95 percent"'),
    'TerminalHeader renders measured confidence 95%'
  );

  const conf0Vm = makeTerminalVm({
    evidenceScore: 0,
    health: { ...makeTerminalVm().health, confidence: 0, confidenceStatus: 'measured' },
  });
  const conf0Html = renderToStaticMarkup(React.createElement(TerminalHeader, { viewModel: conf0Vm }));
  assert(
    conf0Html.includes('>0%<') && conf0Html.includes('aria-label="Confidence: 0 percent"'),
    'TerminalHeader preserves genuine measured confidence 0%'
  );

  const confUncomputedVm = makeTerminalVm({
    evidenceScore: null,
    health: { ...makeTerminalVm().health, confidence: null, confidenceStatus: 'uncomputed' },
  });
  const confUncomputedHtml = renderToStaticMarkup(React.createElement(TerminalHeader, { viewModel: confUncomputedVm }));
  assert(
    confUncomputedHtml.includes('>Not computed<') &&
      confUncomputedHtml.includes('aria-label="Confidence: Not computed"') &&
      !confUncomputedHtml.includes('0%'),
    'TerminalHeader renders Not computed for null confidence with uncomputed status'
  );

  const confUnavailableVm = makeTerminalVm({
    evidenceScore: null,
    health: { ...makeTerminalVm().health, confidence: null, confidenceStatus: 'unavailable' },
  });
  const confUnavailableHtml = renderToStaticMarkup(React.createElement(TerminalHeader, { viewModel: confUnavailableVm }));
  assert(
    confUnavailableHtml.includes('>Unavailable<') &&
      confUnavailableHtml.includes('aria-label="Confidence: Unavailable"') &&
      !confUnavailableHtml.includes('0%'),
    'TerminalHeader renders Unavailable for null confidence with unavailable status'
  );

  const invalidCases: Array<[number | null, 'measured' | 'unavailable' | 'uncomputed' | undefined]> = [
    [Number.NaN, 'measured'],
    [Number.POSITIVE_INFINITY, 'measured'],
    [-5, 'measured'],
    [150, 'measured'],
    ['bad' as unknown as number, 'measured'],
    [null, 'measured'],
  ];
  const allInvalidUnavailable = invalidCases.every(([val, status]) => {
    const formatted = formatConfidenceDisplay(val, status);
    const html = renderToStaticMarkup(
      React.createElement(TerminalHeader, {
        viewModel: makeTerminalVm({ health: { ...makeTerminalVm().health, confidence: val, confidenceStatus: status } }),
      })
    );
    return formatted.text === 'Unavailable' && !formatted.isMeasured && html.includes('>Unavailable<') && html.includes('aria-label="Confidence: Unavailable"');
  });
  assert(allInvalidUnavailable, 'TerminalHeader and formatter render Unavailable for all invalid confidence values');

  console.log(`\nEntity Tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

runTests();
