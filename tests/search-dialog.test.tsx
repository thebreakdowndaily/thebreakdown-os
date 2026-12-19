import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import UnifiedSearchDialog from '@/components/search/UnifiedSearchDialog';
import SearchResultItem from '@/components/search/SearchResultItem';

describe('UnifiedSearchDialog (WEB-004)', () => {
  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(<UnifiedSearchDialog open={false} onClose={() => {}} />);
    expect(html).toBe('');
  });

  it('renders full dialog shell with input, filter tabs, close button, and hints without LazyMotion provider', () => {
    // Regression guard: previously used `m.div` from framer-motion without a mounted
    // <LazyMotion> ancestor, producing an empty <div role="dialog"> shell in production.
    const html = renderToStaticMarkup(<UnifiedSearchDialog open={true} onClose={() => {}} />);

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Search"');
    expect(html).toContain('aria-label="Search input"');
    expect(html).toContain('aria-label="Close search"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('All');
    expect(html).toContain('Stories');
    expect(html).toContain('Entities');
    expect(html).toContain('Topics');
    expect(html).toContain('Navigate');
    expect(html).toContain('Open');
    // Ensure input, filter tabs, and footer cannot vertically collapse inside flex-col dialog
    expect(html).toContain('shrink-0 bg-surface-secondary/50 overflow-x-auto');
  });

  it('renders dataset label and omits literal 0 when evidenceScore is 0', () => {
    const html = renderToStaticMarkup(
      <SearchResultItem
        result={{
          id: 'ds-gdp-growth',
          type: 'dataset',
          title: 'India GDP Growth Rate',
          description: 'Quarterly GDP series',
          url: '/datasets/gdp-growth',
          score: 0,
          metadata: { evidenceScore: 0 },
        }}
        selected={false}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('Dataset');
    expect(html).toContain('India GDP Growth Rate');
    expect(html).not.toContain('0%');
    expect(html).not.toMatch(/<\/div>0<\/a>/);
  });
});
