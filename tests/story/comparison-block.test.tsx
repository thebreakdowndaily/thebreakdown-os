import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ComparisonBlock from '@/components/story/blocks/ComparisonBlock';
import type { ComparisonData } from '@/components/story/blocks/types';

describe('ComparisonBlock (WEB-001)', () => {
  it('renders before/after comparison shape unchanged', () => {
    const html = renderToStaticMarkup(
      <ComparisonBlock
        metric="Match Fee Change"
        before={{ label: '2019 Rate', value: '₹4 lakh' }}
        after={{ label: '2026 Rate', value: '₹11.2 lakh' }}
        description="Updated domestic fee structure."
      />,
    );

    expect(html).toContain('Match Fee Change');
    expect(html).toContain('₹4 lakh');
    expect(html).toContain('₹11.2 lakh');
    expect(html).toContain('Updated domestic fee structure.');
  });

  it('renders tabular title/headers/rows comparison shape from production stories without crashing', () => {
    const html = renderToStaticMarkup(
      <ComparisonBlock
        title="Implementation Reality: Single-Village vs Multi-Village Schemes"
        headers={[
          'Scheme Type',
          'Total Sanctioned Schemes',
          'Completion Rate (Late 2024)',
          'Primary Execution Bottleneck',
        ]}
        rows={[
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
        ]}
      />,
    );

    expect(html).toContain('Implementation Reality: Single-Village vs Multi-Village Schemes');
    expect(html).toContain('Total Sanctioned Schemes');
    expect(html).toContain('Single Village Schemes (SVS)');
    expect(html).toContain('58%');
    expect(html).toContain('Multi-Village Schemes (MVS)');
    expect(html).toContain('27%');
  });

  it('returns empty markup safely for empty or partial legacy payloads', () => {
    expect(renderToStaticMarkup(<ComparisonBlock />)).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock metric="Incomplete" before={{ label: 'Only before', value: '10' }} />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          metric="Malformed legacy"
          before={null as unknown as ComparisonData['before']}
          after={{ label: 'After', value: '20' }}
        />,
      ),
    ).toBe('');
  });

  it('returns empty markup safely for malformed tabular payloads', () => {
    // Null row inside rows array
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Null Row"
          rows={[null as unknown as { label: string; values: string[] }]}
        />,
      ),
    ).toBe('');

    // Missing or non-string row label
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Bad Label"
          rows={[{ label: 123 as unknown as string, values: ['50%'] }]}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock title="Empty Label" rows={[{ label: '   ', values: ['50%'] }]} />,
      ),
    ).toBe('');

    // Non-array values field
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Bad Values"
          rows={[{ label: 'Row A', values: 'not-an-array' as unknown as string[] }]}
        />,
      ),
    ).toBe('');

    // Invalid cell values (object, null, boolean, NaN)
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Invalid Cell"
          headers={['Type', 'Metric']}
          rows={[{ label: 'Row A', values: [{ bad: true } as unknown as string] }]}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Null Cell"
          headers={['Type', 'Metric']}
          rows={[{ label: 'Row A', values: [null as unknown as string] }]}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="NaN Cell"
          headers={['Type', 'Metric']}
          rows={[{ label: 'Row A', values: [Number.NaN as unknown as string] }]}
        />,
      ),
    ).toBe('');

    // Inconsistent row lengths vs headers and between rows
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Header Mismatch"
          headers={['Type', 'Col 1', 'Col 2']}
          rows={[{ label: 'Row A', values: ['Only 1 value'] }]}
        />,
      ),
    ).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock
          title="Row Length Mismatch"
          rows={[
            { label: 'Row A', values: ['1', '2'] },
            { label: 'Row B', values: ['1'] },
          ]}
        />,
      ),
    ).toBe('');

    // Empty rows
    expect(
      renderToStaticMarkup(<ComparisonBlock title="Empty Rows" headers={['Type', 'Val']} rows={[]} />),
    ).toBe('');
  });
});
