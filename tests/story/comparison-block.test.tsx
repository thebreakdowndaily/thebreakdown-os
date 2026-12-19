import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ComparisonBlock from '@/components/story/blocks/ComparisonBlock';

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

  it('returns empty markup safely for empty or partial malformed payloads', () => {
    expect(renderToStaticMarkup(<ComparisonBlock />)).toBe('');
    expect(
      renderToStaticMarkup(
        <ComparisonBlock metric="Incomplete" before={{ label: 'Only before', value: '10' }} />,
      ),
    ).toBe('');
  });
});
