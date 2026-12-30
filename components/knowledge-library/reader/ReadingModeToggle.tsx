'use client';

import { useReadingDepth, useSetReadingDepth } from './ReadingModeContext';
import type { ReadingDepth } from '@/types/canonical';

const modes: { key: ReadingDepth; label: string; time: string }[] = [
  { key: 'explorer', label: 'Explorer', time: '5–10 min' },
  { key: 'scholar', label: 'Scholar', time: '20–30 min' },
  { key: 'researcher', label: 'Researcher', time: '2–4 hrs' },
];

export function ReadingModeToggle() {
  const depth = useReadingDepth();
  const setDepth = useSetReadingDepth();

  return (
    <fieldset
      role="radiogroup"
      aria-label="Reading depth"
      className="flex flex-wrap gap-1 bg-neutral-900 border border-neutral-800 rounded-lg p-1"
    >
      {modes.map((m) => (
        <label
          key={m.key}
          aria-label={`${m.label} (${m.time})`}
          className={`inline-flex items-center justify-center min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-md text-xs sm:text-sm font-medium cursor-pointer transition-colors whitespace-nowrap ${
            depth === m.key
              ? 'bg-neutral-800 text-amber-300 border border-amber-400/40 shadow-sm'
              : 'text-neutral-300 hover:text-white border border-transparent'
          }`}
        >
          <input
            type="radio"
            name="reading-depth"
            value={m.key}
            checked={depth === m.key}
            onChange={() => setDepth(m.key)}
            className="sr-only"
          />
          <span>{m.label}</span>
          <span className="ml-1.5 text-[11px] sm:text-xs text-neutral-400">{m.time}</span>
        </label>
      ))}
    </fieldset>
  );
}
