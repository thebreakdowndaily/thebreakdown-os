import React from 'react';
import { EntitySignals } from '@/types/canonical';
import { formatEntityRank, formatMentionVelocity } from './TerminalSignals';

export default function StatisticsPanel({ signals }: { signals?: EntitySignals }) {
  const velocity = formatMentionVelocity(signals?.mentionVelocity);
  const rank = formatEntityRank(signals?.rank);
  const trendLabel =
    signals?.coverageTrend === 'up' || signals?.coverageTrend === 'down' || signals?.coverageTrend === 'flat'
      ? signals.coverageTrend
      : signals?.coverageTrend === 'unavailable'
        ? 'Unavailable'
        : 'Not computed';

  const metrics = [
    { label: 'Coverage Trend', value: trendLabel },
    { label: 'Mention Velocity', value: velocity.text },
    { label: 'Entity Rank', value: rank.text },
  ];

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-6 flex flex-col gap-6">
      <h2 className="text-sm font-bold uppercase tracking-widest text-neutral-500 border-b border-neutral-800 pb-2">
        Statistics & Trends
      </h2>
      
      <div className="grid grid-cols-2 gap-4">
        {metrics.map((metric, i) => (
          <div key={i} className="flex flex-col border border-neutral-800/50 rounded-lg p-3 bg-[#0c0c0c]">
            <span className="text-[10px] uppercase text-neutral-500 tracking-wider mb-1">{metric.label}</span>
            <span className="text-sm font-mono text-neutral-300">{metric.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
