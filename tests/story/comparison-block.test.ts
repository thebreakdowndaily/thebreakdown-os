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

function renderRaw(payload: unknown): string {
  return renderToStaticMarkup(
    React.createElement(ComparisonBlock, payload as unknown as ComparisonData)
  );
}

// 1. Exact production Jal Jeevan Mission tabular payload (blk-mp-40)
test('1. renders exact live Jal Jeevan Mission tabular payload without crashing', () => {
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

  const html = renderRaw(jjmBlockData);
  assert(html.includes('<table'), 'renders semantic table element');
  assert(html.includes('overflow-x-auto'), 'preserves horizontal scroll wrapper for mobile');
  assert(html.includes('scope="col"'), 'includes column header scope attributes');
  assert(html.includes('scope="row"'), 'includes row header scope attributes');
  assert(html.includes('Implementation Reality: Single-Village vs Multi-Village Schemes'), 'renders title');
  assert(html.includes('Scheme Type'), 'renders Scheme Type header');
  assert(html.includes('Total Sanctioned Schemes'), 'renders Total Sanctioned Schemes header');
  assert(html.includes('Completion Rate (Late 2024)'), 'renders Completion Rate header');
  assert(html.includes('Primary Execution Bottleneck'), 'renders Bottleneck header');
  assert(html.includes('Single Village Schemes (SVS)'), 'renders SVS row label');
  assert(html.includes('Over 30,000'), 'renders SVS sanctioned count');
  assert(html.includes('58%'), 'renders SVS completion value');
  assert(html.includes('Multi-Village Schemes (MVS)'), 'renders MVS row label');
  assert(html.includes('27%'), 'renders MVS completion value');
});

// 2. Valid traditional before/after payload
test('2. renders valid before/after comparison block unchanged', () => {
  const beforeAfterData: ComparisonData = {
    metric: 'Functional Tap Connections',
    before: { label: '2019 Baseline', value: '13.5%' },
    after: { label: '2024 Reported', value: '77.2%' },
    description: 'Reported coverage vs baseline.',
  };

  const html = renderRaw(beforeAfterData);
  assert(html.includes('Functional Tap Connections'), 'renders metric heading');
  assert(html.includes('Before'), 'renders Before label');
  assert(html.includes('13.5%'), 'renders before value');
  assert(html.includes('2019 Baseline'), 'renders before sub-label');
  assert(html.includes('After'), 'renders After label');
  assert(html.includes('77.2%'), 'renders after value');
  assert(html.includes('2024 Reported'), 'renders after sub-label');
  assert(html.includes('Reported coverage vs baseline.'), 'renders description');
});

// 3. Empty object
test('3. returns null for empty object', () => {
  assert(renderRaw({}) === '', 'empty object returns empty markup');
});

// 4. Null payload
test('4. returns null for null payload', () => {
  assert(renderRaw(null) === '', 'null payload returns empty markup');
});

// 5. rows: [null]
test('5. returns null for rows: [null]', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Rate'],
    rows: [null],
  });
  assert(html === '', 'rows: [null] fails safely without throwing');
});

// 6. Row without a label
test('6. returns null for row without a valid label', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Rate'],
    rows: [{ values: ['58%'] }],
  });
  assert(html === '', 'row missing label returns empty markup');
});

// 7. Row with missing values
test('7. returns null for row with missing values', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Rate'],
    rows: [{ label: 'SVS' }],
  });
  assert(html === '', 'row missing values returns empty markup');
});

// 8. Non-array values
test('8. returns null for non-array values', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Rate'],
    rows: [{ label: 'SVS', values: '58%' }],
  });
  assert(html === '', 'non-array values returns empty markup');
});

// 9. Invalid header entries
test('9. returns null for invalid header entries', () => {
  const html = renderRaw({
    headers: ['Scheme', 123, null],
    rows: [{ label: 'SVS', values: ['58%', 'Slow'] }],
  });
  assert(html === '', 'invalid header entries return empty markup');
});

// 10. Row with inconsistent number of cells
test('10. returns null for row with inconsistent cell count', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Sanctioned', 'Completion'],
    rows: [{ label: 'SVS', values: ['30,000'] }],
  });
  assert(html === '', 'inconsistent cell count returns empty markup');
});

// 11. Invalid cell values
test('11. returns null for non-renderable cell values', () => {
  const html = renderRaw({
    headers: ['Scheme', 'Details'],
    rows: [{ label: 'SVS', values: [{ nested: true }] }],
  });
  assert(html === '', 'object cell value returns empty markup');
});

// 12. Invalid optional title or description types
test('12. omits invalid optional title and description types while rendering valid data', () => {
  const html = renderRaw({
    title: { bad: true },
    description: 999,
    headers: ['Scheme', 'Rate'],
    rows: [{ label: 'SVS', values: ['58%'] }],
  });
  assert(html.includes('<table'), 'renders valid table despite invalid optional metadata');
  assert(html.includes('SVS') && html.includes('58%'), 'preserves valid row content');
  assert(!html.includes('[object Object]'), 'does not render object title');
  assert(!html.includes('<h2'), 'omits invalid title heading');
  assert(!html.includes('999'), 'omits invalid numeric description');
});

console.log(`\nComparisonBlock Regression Tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
