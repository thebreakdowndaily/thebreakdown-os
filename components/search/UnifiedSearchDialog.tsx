'use client';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import FilterTabs from './FilterTabs';
import SearchGroup from './SearchGroup';
import SearchEmpty from './SearchEmpty';
import { addRecentSearch } from '@/lib/search/recentSearches';
import type { SearchResultData } from './SearchResultItem';

interface UnifiedSearchDialogProps {
  open: boolean;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function UnifiedSearchDialog({ open, onClose }: UnifiedSearchDialogProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<SearchResultData[]>([]);
  const [filter, setFilter] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [idle, setIdle] = useState(true);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // Reset state, lock scroll, capture/restore focus when open changes
  useEffect(() => {
    if (!open) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (abortRef.current) abortRef.current.abort();
      document.body.style.overflow = '';
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
        previousFocusRef.current = null;
      }
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';

    setQuery('');
    setResults([]);
    setFilter('');
    setSelectedIndex(-1);
    setError(null);
    setLoading(false);
    setIdle(true);

    const focusTimer = setTimeout(() => inputRef.current?.focus(), 20);
    return () => {
      clearTimeout(focusTimer);
      document.body.style.overflow = '';
    };
  }, [open]);

  // Fetch search results with debounce and request cancellation
  useEffect(() => {
    if (!open || !query.trim()) {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (abortRef.current) abortRef.current.abort();
      setResults([]);
      setError(null);
      setLoading(false);
      setIdle(true);
      return;
    }

    setIdle(false);
    setLoading(true);
    setError(null);

    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (abortRef.current) abortRef.current.abort();

    const controller = new AbortController();
    abortRef.current = controller;

    debounceRef.current = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query.trim(), limit: '20' });
        if (filter) params.set('type', filter);
        const res = await fetch(`/api/search?${params}`, { signal: controller.signal });

        if (!res.ok) {
          setResults([]);
          if (res.status === 429) {
            setError('Too many search requests. Please wait a moment and try again.');
          } else if (res.status === 402 || res.status === 503 || res.status >= 500) {
            setError('Search is temporarily unavailable. Please try again shortly.');
          } else {
            setError('Could not complete your search. Please try again.');
          }
          setSelectedIndex(-1);
          return;
        }

        const data = (await res.json()) as {
          results?: Array<{
            id: string;
            type: string;
            title: string;
            description?: string;
            url: string;
            score?: number;
            category?: string;
            date?: string;
          }>;
        };

        const mapped: SearchResultData[] = (data.results || []).map((r) => ({
          id: r.id,
          type: r.type,
          title: r.title,
          description: r.description ?? '',
          url: r.url,
          score: r.score ?? 0,
          category: r.category,
          metadata: {
            evidenceScore: r.score ?? 0,
            updatedAt: r.date,
            category: r.category,
          },
        }));
        setResults(mapped);
        setSelectedIndex(-1);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setResults([]);
        setError('Could not reach search. Please check your connection and try again.');
        setSelectedIndex(-1);
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, 200);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      controller.abort();
    };
  }, [query, filter, open]);

  // Group results by type
  const groups = useMemo(() => {
    const grouped: { label: string; key: string; results: SearchResultData[] }[] = [];
    const seen = new Set<string>();

    const typeOrder = ['story', 'entity', 'topic', 'organization', 'country', 'timeline', 'fix', 'problem', 'dataset'];
    const typeLabels: Record<string, string> = {
      story: 'Stories',
      entity: 'Entities',
      topic: 'Topics',
      organization: 'Organizations',
      country: 'Countries',
      timeline: 'Timeline',
      fix: 'The Fix',
      problem: 'Problems',
      dataset: 'Datasets',
    };

    for (const type of typeOrder) {
      const items = results.filter((r) => {
        const key = `${r.type}:${r.id}`;
        if (seen.has(key)) return false;
        if (r.type === type) {
          seen.add(key);
          return true;
        }
        return false;
      });
      if (items.length > 0) {
        grouped.push({ label: typeLabels[type] || type, key: type, results: items });
      }
    }
    return grouped;
  }, [results]);

  const groupOffsets = useMemo(() => {
    let offset = 0;
    return groups.map((g) => {
      const start = offset;
      offset += g.results.length;
      return start;
    });
  }, [groups]);

  const totalResults = useMemo(() => groups.reduce((s, g) => s + g.results.length, 0), [groups]);

  // Keyboard navigation + focus trap
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }

      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;

        if (e.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }

      if (e.key === 'ArrowDown') {
        if (totalResults === 0) return;
        e.preventDefault();
        setSelectedIndex((prev) => (prev < totalResults - 1 ? prev + 1 : 0));
        return;
      }
      if (e.key === 'ArrowUp') {
        if (totalResults === 0) return;
        e.preventDefault();
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : totalResults - 1));
        return;
      }
      if (e.key === 'Enter' && selectedIndex >= 0) {
        e.preventDefault();
        let idx = 0;
        for (const g of groups) {
          if (idx + g.results.length > selectedIndex) {
            const result = g.results[selectedIndex - idx];
            if (result) {
              addRecentSearch(query);
              window.location.href = result.url;
            }
            return;
          }
          idx += g.results.length;
        }
      }
    },
    [selectedIndex, totalResults, groups, query, onClose],
  );

  useEffect(() => {
    if (selectedIndex >= 0 && listRef.current) {
      const items = listRef.current.querySelectorAll('[role="option"]');
      if (items[selectedIndex]) {
        items[selectedIndex].scrollIntoView({ block: 'nearest' });
      }
    }
  }, [selectedIndex]);

  const handleSearch = useCallback((q: string) => {
    setQuery(q);
  }, []);

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-[100] flex items-start justify-center pt-[8vh] sm:pt-[10vh] px-3 sm:px-4"
          role="dialog"
          aria-modal="true"
          aria-label="Search"
          onKeyDown={handleKeyDown}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className="fixed inset-0 bg-black/60 backdrop-blur-sm"
            onClick={onClose}
            aria-hidden="true"
          />
          <motion.div
            ref={dialogRef}
            initial={{ opacity: 0, scale: 0.96, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 10 }}
            transition={{ type: 'spring', damping: 25, stiffness: 300 }}
            className="relative w-full max-w-2xl bg-surface-primary/95 backdrop-blur-xl border border-brand-400/20 rounded-2xl shadow-[0_0_40px_-15px_rgba(212,168,67,0.15)] overflow-hidden max-h-[82vh] flex flex-col"
          >
            {/* Search Input */}
            <div className="shrink-0 flex items-center gap-2 sm:gap-3 px-4 py-3.5 sm:py-4 border-b border-border bg-transparent">
              <svg className="w-5 h-5 text-brand-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search stories, topics, entities..."
                className="flex-1 min-w-0 bg-transparent text-base sm:text-lg text-text-primary placeholder-text-muted/50 outline-none font-serif tracking-wide"
                aria-label="Search input"
              />
              {loading && (
                <svg
                  className="w-5 h-5 text-brand-400 animate-spin shrink-0"
                  fill="none"
                  viewBox="0 0 24 24"
                  aria-label="Loading search results"
                >
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
              )}
              <kbd className="hidden sm:inline-flex items-center px-2 py-1 text-[9px] font-bold text-text-muted bg-surface-tertiary rounded-sm border border-border shrink-0 font-mono tracking-widest uppercase">
                ESC
              </kbd>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close search"
                className="p-1.5 rounded text-text-muted hover:text-text-primary hover:bg-surface-secondary transition-colors shrink-0"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Filter Tabs */}
            <div className="shrink-0 bg-surface-secondary/50 overflow-x-auto">
              <FilterTabs active={filter} onChange={setFilter} />
            </div>

            {/* Results / Loading / Error / Empty */}
            <div
              ref={listRef}
              className="flex-1 overflow-y-auto bg-transparent scrollbar-thin scrollbar-thumb-border scrollbar-track-transparent"
              role="listbox"
              aria-label="Search results"
            >
              {error ? (
                <div
                  role="alert"
                  className="px-6 py-8 text-center text-sm text-text-secondary"
                >
                  <p className="font-medium text-text-primary mb-1">Search unavailable</p>
                  <p className="text-text-muted">{error}</p>
                </div>
              ) : idle ? (
                <div className="py-2">
                  <SearchEmpty query={query} onSearch={handleSearch} />
                </div>
              ) : loading && totalResults === 0 ? (
                <div className="px-6 py-8 text-center text-sm text-text-muted">
                  Searching…
                </div>
              ) : totalResults > 0 ? (
                <div className="py-2 px-2">
                  {groups.map((group, gi) => {
                    const offset = groupOffsets[gi];
                    return (
                      <SearchGroup
                        key={group.key}
                        label={group.label}
                        results={group.results}
                        selectedIndex={selectedIndex}
                        globalOffset={offset}
                        onSelect={setSelectedIndex}
                      />
                    );
                  })}
                </div>
              ) : (
                <div className="py-2">
                  <SearchEmpty query={query} onSearch={handleSearch} />
                </div>
              )}
            </div>

            {/* Footer hints */}
            <div className="shrink-0 flex items-center gap-4 sm:gap-6 px-4 sm:px-5 py-3 border-t border-border bg-surface-secondary/30">
              <span className="text-[9px] text-text-muted flex items-center gap-2 font-bold uppercase tracking-widest">
                <kbd className="px-1.5 py-0.5 bg-surface-tertiary rounded-sm border border-border font-mono tracking-normal text-text-secondary">↑↓</kbd> Navigate
              </span>
              <span className="text-[9px] text-text-muted flex items-center gap-2 font-bold uppercase tracking-widest">
                <kbd className="px-1.5 py-0.5 bg-surface-tertiary rounded-sm border border-border font-mono tracking-normal text-text-secondary">⏎</kbd> Open
              </span>
              <span className="sm:hidden ml-auto text-[9px] text-text-muted font-bold uppercase tracking-widest">
                Tap × to close
              </span>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
