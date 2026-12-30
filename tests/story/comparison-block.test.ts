import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ComparisonBlock from '../../components/story/blocks/ComparisonBlock';
import type { ComparisonData } from '../../components/story/blocks/types';

function assert(condition: boolean, message: string) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  PASS: ${message}`);
}

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    passed++;
  } catch (err) {
    console.error(`  FAIL: ${name}`, err);
    failed++;
  }
}

// 1. Exact failing payload from production /story/madhya-pradesh-jal-jeevan-mission-tap-water-gap (blk-mp-40)
test('renders tabular comparison block from live Jal Jeevan Mission payload without crashing', () => {
  const jjmBlockData: ComparisonData = {
    title: 'Implementation Reality: Single-Village vs Multi-Village Schemes',
    headers: [
      'Scheme Type',
      'Total Sanctioned Schemes',
      'Completion Rate (Late 2024)',
      'Primary Execution Bottleneck',
    ],
    rows: [
      {
        label: 'Single Village Schemes (SVS)',
        values: [
          'Over 30,000',
          '58%',
          'Rapid groundwater table depletion; lack of hydrogeological surveys',
        ],
      },
      {
        label: 'Multi-Village Schemes (MVS)',
        values: [
          'Over 120 Cluster Packages',
          '27%',
          'Contractor abandonment, intake well construction lags, forest clearances',
        ],
      },
    ],
  };

  const html = renderToStaticMarkup(React.createElement(ComparisonBlock, jjmBlockData));
  assert(html.includes('<table'), 'renders semantic table element');
  assert(html.includes('Implementation Reality: Single-Village vs Multi-Village Schemes'), 'renders title');
  assert(html.includes('Scheme Type'), 'renders header');
  assert(html.includes('Single Village Schemes (SVS)'), 'renders SVS row');
  assert(html.includes('58%'), 'renders SVS completion value');
  assert(html.includes('Multi-Village Schemes (MVS)'), 'renders MVS row');
  assert(html.includes('27%'), 'renders MVS completion value');
});

// 2. Classic before/after comparison shape continues to work
test('renders before/after comparison block unchanged', () => {
  const beforeAfterData: ComparisonData = {
    metric: 'Functional Tap Connections',
    before: { label: '2019 Baseline', value: '13.5%' },
    after: { label: '2024 Reported', value: '77.2%' },
    description: 'Reported coverage vs baseline.',
  };

  const html = renderToStaticMarkup(React.createElement(ComparisonBlock, beforeAfterData));
  assert(html.includes('Functional Tap Connections'), 'renders metric heading');
  assert(html.includes('13.5%'), 'renders before value');
  assert(html.includes('77.2%'), 'renders after value');
  assert(html.includes('Reported coverage vs baseline.'), 'renders description');
});

// 3. Malformed payload does not throw TypeError
test('returns empty markup safely for malformed comparison payload', () => {
  const html = renderToStaticMarkup(
    React.createElement(ComparisonBlock, {} as unknown as ComparisonData)
  );
  assert(html === '', 'returns null/empty markup instead of throwing');
});

console.log(`\nComparisonBlock Regression Tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
