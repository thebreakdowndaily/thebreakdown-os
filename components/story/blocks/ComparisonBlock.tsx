import React from 'react';
import type { ComparisonCellValue, ComparisonData, BeforeAfterComparisonData, TabularComparisonData } from './types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isRenderableCellValue(value: unknown): value is ComparisonCellValue {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

function isTabularComparison(props: unknown): props is TabularComparisonData {
  if (!isRecord(props)) return false;

  const { headers, rows } = props;
  if (!Array.isArray(headers) || headers.length < 2 || !headers.every(isNonEmptyString)) {
    return false;
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return false;
  }

  const expectedValueCount = headers.length - 1;

  return rows.every((row) => {
    if (!isRecord(row)) return false;
    if (!isNonEmptyString(row.label)) return false;
    if (!Array.isArray(row.values)) return false;
    if (row.values.length !== expectedValueCount) return false;
    return row.values.every(isRenderableCellValue);
  });
}

function isBeforeAfterComparison(props: unknown): props is BeforeAfterComparisonData {
  if (!isRecord(props)) return false;

  const { metric, before, after } = props;
  if (!isNonEmptyString(metric)) return false;
  if (!isRecord(before) || !isRecord(after)) return false;

  if (!isNonEmptyString(before.label) || !isRenderableCellValue(before.value)) {
    return false;
  }

  if (!isNonEmptyString(after.label) || !isRenderableCellValue(after.value)) {
    return false;
  }

  return true;
}

export default function ComparisonBlock(props: ComparisonData) {
  if (isTabularComparison(props)) {
    const { headers, rows } = props;
    const title = isNonEmptyString(props.title) ? props.title : undefined;
    const description = isNonEmptyString(props.description) ? props.description : undefined;

    return (
      <section id="comparison" aria-label={title || 'Comparison'} className="py-8 sm:py-10">
        {title && (
          <h2 className="text-lg sm:text-xl font-bold text-[#F5F5F5] mb-5">{title}</h2>
        )}
        <div className="rounded-2xl bg-[#151515] border border-[#2A2A2A] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr className="border-b border-[#2A2A2A] bg-[#1A1A1A]">
                  {headers.map((header, i) => (
                    <th
                      key={`${header}-${i}`}
                      scope="col"
                      className="px-4 py-3 text-xs font-semibold uppercase tracking-wider text-[#D4A843] whitespace-nowrap"
                    >
                      {header}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rowIdx) => (
                  <tr
                    key={`${row.label}-${rowIdx}`}
                    className="border-b border-[#2A2A2A] last:border-b-0 hover:bg-[#1E1E1E] transition-colors"
                  >
                    <th
                      scope="row"
                      className="px-4 py-3.5 font-semibold text-[#F5F5F5] align-top"
                    >
                      {row.label}
                    </th>
                    {row.values.map((val, colIdx) => (
                      <td
                        key={`${rowIdx}-${colIdx}`}
                        className="px-4 py-3.5 text-[#D4D4D8] align-top"
                      >
                        {val}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {description && (
            <p className="text-sm text-[#A1A1AA] px-4 py-3 border-t border-[#2A2A2A]">{description}</p>
          )}
        </div>
      </section>
    );
  }

  if (!isBeforeAfterComparison(props)) {
    return null;
  }

  const { metric, before, after } = props;
  const description = isNonEmptyString(props.description) ? props.description : undefined;

  return (
    <section id="comparison" aria-label="Comparison" className="py-8 sm:py-10">
      <h2 className="text-lg sm:text-xl font-bold text-[#F5F5F5] mb-5">{metric}</h2>
      <div className="rounded-2xl bg-[#151515] border border-[#2A2A2A] p-6 sm:p-8">
        <div className="grid sm:grid-cols-2 gap-6 sm:gap-10 items-center">
          <div className="text-center">
            <div className="text-xs font-semibold uppercase tracking-wider text-[#EF4444] mb-2">Before</div>
            <div className="text-3xl sm:text-4xl font-bold text-[#F5F5F5] tabular-nums">{before.value}</div>
            <div className="text-sm text-[#A1A1AA] mt-1">{before.label}</div>
          </div>
          <div className="relative text-center">
            <div className="absolute left-1/2 top-0 bottom-0 -translate-x-1/2 hidden sm:flex items-center justify-center" aria-hidden="true">
              <svg className="w-8 h-8 text-[#D4A843]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 8l4 4m0 0l-4 4m4-4H3" />
              </svg>
            </div>
            <div className="sm:hidden flex justify-center mb-3" aria-hidden="true">
              <svg className="w-6 h-6 text-[#D4A843] rotate-90" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 8l4 4m0 0l-4 4m4-4H3" />
              </svg>
            </div>
            <div className="text-xs font-semibold uppercase tracking-wider text-[#22C55E] mb-2">After</div>
            <div className="text-3xl sm:text-4xl font-bold text-[#22C55E] tabular-nums">{after.value}</div>
            <div className="text-sm text-[#A1A1AA] mt-1">{after.label}</div>
          </div>
        </div>
        {description && (
          <p className="text-sm text-[#A1A1AA] text-center mt-6 pt-6 border-t border-[#2A2A2A]">{description}</p>
        )}
      </div>
    </section>
  );
}
