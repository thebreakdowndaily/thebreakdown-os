import React from 'react';
import { EntityTerminalViewModel, StatItem } from '@/types/canonical';

function formatStatValue(metric: StatItem): { text: string; isMuted: boolean } {
  const raw = metric.value;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';

  if (metric.status === 'uncomputed') {
    return { text: 'Not computed', isMuted: true };
  }

  if (
    metric.status === 'unavailable' ||
    raw === null ||
    raw === undefined ||
    trimmed === '' ||
    trimmed === 'null' ||
    trimmed === 'undefined'
  ) {
    return { text: 'Unavailable', isMuted: true };
  }

  return { text: trimmed, isMuted: false };
}

export default function TerminalStats({ viewModel }: { viewModel: EntityTerminalViewModel }) {
  const { statistics } = viewModel;

  return (
    <div className="bg-neutral-900 border border-neutral-800 rounded-xl p-6 flex flex-col gap-6">
      <h2 className="text-sm font-bold uppercase tracking-widest text-neutral-500 border-b border-neutral-800 pb-2">
        Statistics & Trends
      </h2>
      
      <div className="grid grid-cols-2 gap-4">
        {statistics && statistics.length > 0 ? (
          statistics.map((metric, i) => {
            const display = formatStatValue(metric);
            return (
              <div key={`${metric.label}-${i}`} className="flex flex-col border border-neutral-800/50 rounded-lg p-3 bg-[#0c0c0c]">
                <span className="text-[10px] uppercase text-neutral-500 tracking-wider mb-1">{metric.label}</span>
                <div className="flex items-end justify-between gap-2">
                  <span className={`text-sm font-mono ${display.isMuted ? 'text-neutral-400' : 'text-white'}`}>
                    {display.text}
                    {!display.isMuted && metric.trend ? (
                      <span className="text-emerald-400 ml-1.5">{metric.trend}</span>
                    ) : null}
                  </span>
                </div>
              </div>
            );
          })
        ) : (
          <div className="col-span-2 flex items-center justify-center p-4">
            <span className="text-xs font-mono text-neutral-500 uppercase">No Statistics Available</span>
          </div>
        )}
      </div>
    </div>
  );
}
