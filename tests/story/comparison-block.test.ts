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

// 13. Valid tabular comparison with finite numeric cell values
test('13. renders tabular comparison with finite numeric cell values', () => {
  const numericTable: ComparisonData = {
    title: 'Scheme Completion Counts',
    headers: ['Scheme', 'Sanctioned', 'Completed'],
    rows: [
      { label: 'SVS', values: [30000, 17400] },
      { label: 'MVS', values: [120, 32] },
    ],
  };

  const html = renderRaw(numericTable);
  assert(html.includes('<table'), 'renders numeric table');
  assert(html.includes('30000') && html.includes('17400'), 'renders SVS numeric values');
  assert(html.includes('120') && html.includes('32'), 'renders MVS numeric values');
});

// 14. Valid before/after comparison with finite numeric values
test('14. renders before/after comparison with finite numeric values', () => {
  const numericBA: ComparisonData = {
    metric: 'Verified Villages',
    before: { label: '2019', value: 1200 },
    after: { label: '2024', value: 4500 },
  };

  const html = renderRaw(numericBA);
  assert(html.includes('Verified Villages'), 'renders metric');
  assert(html.includes('1200') && html.includes('4500'), 'renders numeric before/after values');
});

// 15. Mixed string and numeric table cells
test('15. renders mixed string and numeric table cells accurately', () => {
  const mixedTable: ComparisonData = {
    headers: ['Scheme', 'Count', 'Rate', 'Status'],
    rows: [
      { label: 'SVS', values: [30000, '58%', 'Partial'] },
    ],
  };

  const html = renderRaw(mixedTable);
  assert(html.includes('30000') && html.includes('58%') && html.includes('Partial'), 'renders mixed string and numeric cells');
});

// 16. Numeric zero
test('16. renders numeric zero without treating it as falsy/missing', () => {
  const zeroTable: ComparisonData = {
    headers: ['Metric', 'Value'],
    rows: [{ label: 'Pending Audit Items', values: [0] }],
  };
  const zeroBA: ComparisonData = {
    metric: 'Unresolved Defects',
    before: { label: 'Before', value: 5 },
    after: { label: 'After', value: 0 },
  };

  const tableHtml = renderRaw(zeroTable);
  const baHtml = renderRaw(zeroBA);
  assert(tableHtml.includes('>0<'), 'renders numeric 0 in tabular cell');
  assert(baHtml.includes('>0<'), 'renders numeric 0 in before/after block');
});

// 17. Negative finite numeric values
test('17. renders negative finite numeric values accurately', () => {
  const negTable: ComparisonData = {
    headers: ['Region', 'Delta'],
    rows: [{ label: 'Zone A', values: [-12.5] }],
  };
  const negBA: ComparisonData = {
    metric: 'Groundwater Change (m)',
    before: { label: '2019', value: -2.5 },
    after: { label: '2024', value: -8.1 },
  };

  assert(renderRaw(negTable).includes('-12.5'), 'renders negative tabular value');
  const baHtml = renderRaw(negBA);
  assert(baHtml.includes('-2.5') && baHtml.includes('-8.1'), 'renders negative before/after values');
});

// 18. Malformed before/after: before: null
test('18. returns null for before: null', () => {
  assert(
    renderRaw({ metric: 'M', before: null, after: { label: 'After', value: '10%' } }) === '',
    'before: null returns empty markup'
  );
});

// 19. Malformed before/after: after: null
test('19. returns null for after: null', () => {
  assert(
    renderRaw({ metric: 'M', before: { label: 'Before', value: '5%' }, after: null }) === '',
    'after: null returns empty markup'
  );
});

// 20. Malformed before/after: missing before.value
test('20. returns null for missing before.value', () => {
  assert(
    renderRaw({ metric: 'M', before: { label: 'Before' }, after: { label: 'After', value: '10%' } }) === '',
    'missing before.value returns empty markup'
  );
});

// 21. Malformed before/after: missing after.value
test('21. returns null for missing after.value', () => {
  assert(
    renderRaw({ metric: 'M', before: { label: 'Before', value: '5%' }, after: { label: 'After' } }) === '',
    'missing after.value returns empty markup'
  );
});

// 22. Malformed before/after: invalid before label
test('22. returns null for invalid before.label', () => {
  assert(
    renderRaw({ metric: 'M', before: { label: '', value: '5%' }, after: { label: 'After', value: '10%' } }) === '',
    'empty before.label returns empty markup'
  );
});

// 23. Malformed before/after: invalid after label
test('23. returns null for invalid after.label', () => {
  assert(
    renderRaw({ metric: 'M', before: { label: 'Before', value: '5%' }, after: { label: 42, value: '10%' } }) === '',
    'non-string after.label returns empty markup'
  );
});

// 24. Malformed before/after: invalid metric type
test('24. returns null for invalid metric type', () => {
  assert(
    renderRaw({ metric: 123, before: { label: 'Before', value: '5%' }, after: { label: 'After', value: '10%' } }) === '',
    'non-string metric returns empty markup'
  );
});

// 25. Malformed before/after: object or array used as value
test('25. returns null for object or array as before/after value', () => {
  const objHtml = renderRaw({
    metric: 'M',
    before: { label: 'Before', value: { raw: 5 } },
    after: { label: 'After', value: '10%' },
  });
  const arrHtml = renderRaw({
    metric: 'M',
    before: { label: 'Before', value: '5%' },
    after: { label: 'After', value: [10] },
  });
  assert(objHtml === '' && !objHtml.includes('[object Object]'), 'object value rejected without leak');
  assert(arrHtml === '', 'array value rejected');
});

// 26. Malformed NaN, Infinity, -Infinity
test('26. rejects NaN, Infinity, and -Infinity in both tabular and before/after payloads', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const tHtml = renderRaw({
      headers: ['Scheme', 'Rate'],
      rows: [{ label: 'SVS', values: [bad] }],
    });
    const baHtml = renderRaw({
      metric: 'M',
      before: { label: 'Before', value: bad },
      after: { label: 'After', value: 10 },
    });
    assert(tHtml === '' && !tHtml.includes('NaN') && !tHtml.includes('Infinity'), `tabular rejects ${String(bad)}`);
    assert(baHtml === '' && !baHtml.includes('NaN') && !baHtml.includes('Infinity'), `before/after rejects ${String(bad)}`);
  }
});

console.log(`\nComparisonBlock Regression Tests: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
