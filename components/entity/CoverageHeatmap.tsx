import React from 'react';

export interface CoverageYearMetric {
  year: number;
  count: number | null;
}

export default function CoverageHeatmap({ years }: { years?: CoverageYearMetric[] | null }) {
  return (
    <div className="font-mono text-xs text-neutral-400 p-3 bg-neutral-900 rounded-lg border border-neutral-800">
      <h4 className="uppercase tracking-widest text-neutral-500 mb-2">Coverage Heatmap</h4>
      {!years ? (
        <p className="text-[11px] text-neutral-400">Coverage distribution not computed</p>
      ) : years.length === 0 ? (
        <p className="text-[11px] text-neutral-400">Coverage history unavailable</p>
      ) : (
        <div className="flex flex-col gap-1">
          {years.map((row) => {
            if (typeof row.count !== 'number' || !Number.isFinite(row.count)) {
              return (
                <div key={row.year} className="flex items-center gap-2">
                  <span className="text-neutral-500 w-10">{row.year}</span>
                  <span className="text-neutral-400">Unavailable</span>
                </div>
              );
            }
            const barLength = Math.min(Math.max(Math.trunc(row.count), 0), 12);
            return (
              <div key={row.year} className="flex items-center gap-2">
                <span className="text-neutral-500 w-10">{row.year}</span>
                {barLength > 0 && <span className="text-amber-500/80">{'█'.repeat(barLength)}</span>}
                <span className="text-neutral-300">{row.count}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
