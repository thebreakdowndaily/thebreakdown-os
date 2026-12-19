import type { ComparisonData, ComparisonTableRow } from './types';

function isValidEndpoint(
  value: unknown,
): value is { label: string; value: string | number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const hasValidLabel = typeof candidate.label === 'string' && candidate.label.trim().length > 0;
  const hasValidValue =
    typeof candidate.value === 'string' ||
    (typeof candidate.value === 'number' && Number.isFinite(candidate.value));
  return hasValidLabel && hasValidValue;
}

function isValidCellValue(value: unknown): value is string | number {
  return (
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function validateTableData(
  headers: unknown,
  rows: unknown,
): { headers: string[]; rows: ComparisonTableRow[] } | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  let normalizedHeaders: string[] = [];
  if (typeof headers !== 'undefined') {
    if (!Array.isArray(headers) || !headers.every((h) => typeof h === 'string')) {
      return null;
    }
    normalizedHeaders = headers;
  }

  const normalizedRows: ComparisonTableRow[] = [];
  let expectedValuesLen: number | null =
    normalizedHeaders.length > 0 ? normalizedHeaders.length - 1 : null;

  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const candidate = row as Record<string, unknown>;
    if (typeof candidate.label !== 'string' || candidate.label.trim().length === 0) {
      return null;
    }
    if (!Array.isArray(candidate.values)) return null;
    if (!candidate.values.every(isValidCellValue)) return null;

    if (expectedValuesLen === null) {
      if (candidate.values.length === 0) return null;
      expectedValuesLen = candidate.values.length;
    } else if (candidate.values.length !== expectedValuesLen) {
      return null;
    }

    normalizedRows.push({
      label: candidate.label,
      values: candidate.values.map((cell) => String(cell)),
    });
  }

  return { headers: normalizedHeaders, rows: normalizedRows };
}

export default function ComparisonBlock({
  metric,
  before,
  after,
  title,
  headers,
  rows,
  description,
}: ComparisonData) {
  const rawHeading = typeof metric === 'string' && metric.trim().length > 0 ? metric : title;
  const heading = typeof rawHeading === 'string' && rawHeading.trim().length > 0 ? rawHeading : undefined;
  const safeDescription =
    typeof description === 'string' && description.trim().length > 0 ? description : undefined;

  if (isValidEndpoint(before) && isValidEndpoint(after)) {
    return (
      <section id="comparison" aria-label="Comparison" className="py-8 sm:py-10">
        {heading && (
          <h2 className="text-lg sm:text-xl font-bold text-[#F5F5F5] mb-5">{heading}</h2>
        )}
        <div className="rounded-2xl bg-[#151515] border border-[#2A2A2A] p-6 sm:p-8">
          <div className="grid sm:grid-cols-2 gap-6 sm:gap-10 items-center">
            <div className="text-center">
              <div className="text-xs font-semibold uppercase tracking-wider text-[#EF4444] mb-2">Before</div>
              <div className="text-3xl sm:text-4xl font-bold text-[#F5F5F5] tabular-nums">{String(before.value)}</div>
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
              <div className="text-3xl sm:text-4xl font-bold text-[#22C55E] tabular-nums">{String(after.value)}</div>
              <div className="text-sm text-[#A1A1AA] mt-1">{after.label}</div>
            </div>
          </div>
          {safeDescription && (
            <p className="text-sm text-[#A1A1AA] text-center mt-6 pt-6 border-t border-[#2A2A2A]">{safeDescription}</p>
          )}
        </div>
      </section>
    );
  }

  const table = validateTableData(headers, rows);
  if (table) {
    return (
      <section id="comparison" aria-label="Comparison" className="py-8 sm:py-10">
        {heading && (
          <h2 className="text-lg sm:text-xl font-bold text-[#F5F5F5] mb-5">{heading}</h2>
        )}
        <div className="rounded-2xl bg-[#151515] border border-[#2A2A2A] overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              {table.headers.length > 0 && (
                <thead className="bg-[#1E1E1E] border-b border-[#2A2A2A]">
                  <tr>
                    {table.headers.map((header, i) => (
                      <th
                        key={i}
                        scope="col"
                        className="px-4 py-3 text-xs font-semibold uppercase tracking-wider text-[#A1A1AA]"
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody className="divide-y divide-[#2A2A2A]">
                {table.rows.map((row, i) => (
                  <tr key={i} className="align-top">
                    <th scope="row" className="px-4 py-3 font-semibold text-[#F5F5F5] whitespace-nowrap sm:whitespace-normal">
                      {row.label}
                    </th>
                    {row.values.map((value, j) => (
                      <td key={j} className="px-4 py-3 text-[#D4D4D8] tabular-nums">
                        {value}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {safeDescription && (
            <p className="text-sm text-[#A1A1AA] px-6 py-4 border-t border-[#2A2A2A]">{safeDescription}</p>
          )}
        </div>
      </section>
    );
  }

  return null;
}
