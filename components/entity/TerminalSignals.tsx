import React from 'react';
import { EntityTerminalViewModel } from '@/types/canonical';

export function formatSignalLastMentioned(dateString?: string | null): string {
  if (!dateString || typeof dateString !== 'string' || dateString.trim().length === 0) {
    return 'Unavailable';
  }
  const date = new Date(dateString);
  const timestamp = date.getTime();
  if (Number.isNaN(timestamp)) {
    return 'Unavailable';
  }

  const diffInHours = Math.trunc((Date.now() - timestamp) / (1000 * 60 * 60));
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

  if (Math.abs(diffInHours) < 24) {
    return rtf.format(-diffInHours, 'hour');
  }

  const diffInDays = Math.trunc(diffInHours / 24);
  return rtf.format(-diffInDays, 'day');
}

export function formatMentionVelocity(velocity?: number | null): { text: string; isComputed: boolean } {
  if (typeof velocity !== 'number' || !Number.isFinite(velocity)) {
    return { text: 'Not computed', isComputed: false };
  }
  if (velocity === 0) {
    return { text: '0 mentions', isComputed: true };
  }
  const prefix = velocity > 0 ? '+' : '';
  return { text: `${prefix}${velocity} mentions`, isComputed: true };
}

export function formatEntityRank(rank?: number | null): { text: string; isComputed: boolean } {
  if (typeof rank !== 'number' || !Number.isFinite(rank)) {
    return { text: 'Not computed', isComputed: false };
  }
  return { text: `#${rank}`, isComputed: true };
}

export default function TerminalSignals({ viewModel }: { viewModel: EntityTerminalViewModel }) {
  const { signals } = viewModel;

  const renderCoverageTrend = (trend?: 'up' | 'down' | 'flat' | 'unavailable' | 'uncomputed') => {
    if (trend === 'up') {
      return (
        <>
          Coverage <span className="text-emerald-400 font-bold" aria-label="up">↑</span>
        </>
      );
    }
    if (trend === 'down') {
      return (
        <>
          Coverage <span className="text-red-400 font-bold" aria-label="down">↓</span>
        </>
      );
    }
    if (trend === 'flat') {
      return (
        <>
          Coverage <span className="text-neutral-500 font-bold" aria-label="flat">→</span>
        </>
      );
    }
    if (trend === 'unavailable') {
      return <span className="text-neutral-400">Unavailable</span>;
    }
    return <span className="text-neutral-400">Not computed</span>;
  };

  const velocityDisplay = formatMentionVelocity(signals.mentionVelocity);
  const rankDisplay = formatEntityRank(signals.rank);
  const lastMentionedDisplay = formatSignalLastMentioned(signals.lastMentioned);

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-4 flex flex-col gap-4">
      <h3 className="text-xs uppercase tracking-widest text-neutral-500 font-bold flex items-center gap-2">
        <span className="w-2 h-2 rounded-full bg-red-500"></span>
        Live Signals
      </h3>
      
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Latest Mention</span>
          <span className={`text-sm font-medium ${lastMentionedDisplay === 'Unavailable' ? 'text-neutral-400' : 'text-white'}`}>
            {lastMentionedDisplay}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Trending</span>
          <span className={`text-sm font-medium ${velocityDisplay.isComputed ? 'text-amber-400' : 'text-neutral-400'}`}>
            {velocityDisplay.text}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Coverage Change</span>
          <span className="text-sm text-white font-medium flex items-center gap-1">
            {renderCoverageTrend(signals.coverageTrend)}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Entity Rank</span>
          <span className={`text-sm font-medium ${rankDisplay.isComputed ? 'text-white' : 'text-neutral-400'}`}>
            {rankDisplay.text}
          </span>
        </div>
      </div>
    </div>
  );
}
