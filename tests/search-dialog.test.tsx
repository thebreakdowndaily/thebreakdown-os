import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import UnifiedSearchDialog from '@/components/search/UnifiedSearchDialog';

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
  });
});
