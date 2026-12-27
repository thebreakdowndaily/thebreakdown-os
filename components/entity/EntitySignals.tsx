import React from 'react';
import { EntitySignals as EntitySignalsType } from '@/types/canonical';
import { formatSignalLastMentioned, formatMentionVelocity, formatEntityRank } from './TerminalSignals';

export default function EntitySignals({ signals }: { signals: EntitySignalsType }) {
  const renderTrend = (trend?: EntitySignalsType['coverageTrend']) => {
    if (trend === 'up') return <>Coverage <span className="text-emerald-500">↑</span></>;
    if (trend === 'down') return <>Coverage <span className="text-red-500">↓</span></>;
    if (trend === 'flat') return <>Coverage <span className="text-neutral-500">→</span></>;
    if (trend === 'unavailable') return <span className="text-neutral-400">Unavailable</span>;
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
          <span className="text-sm text-white font-medium">{lastMentionedDisplay}</span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Trending</span>
          <span className="text-sm text-amber-400 font-medium">{velocityDisplay.text}</span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Coverage Change</span>
          <span className="text-sm text-white font-medium flex items-center gap-1">
            {renderTrend(signals.coverageTrend)}
          </span>
        </div>
        <div className="flex flex-col">
          <span className="text-xs text-neutral-400 mb-1">Entity Rank</span>
          <span className="text-sm text-white font-medium">{rankDisplay.text}</span>
        </div>
      </div>
    </div>
  );
}
