import { EntityBase, Entity, StatItem, MetricStatus } from '@/types/canonical';
import { EntityBuilder } from '../pipeline';

function normalizeStatItem(stat: StatItem): StatItem | null {
  const label = typeof stat?.label === 'string' ? stat.label.trim() : '';
  if (!label) return null;

  const explicitStatus: MetricStatus | undefined =
    stat.status === 'measured' || stat.status === 'unavailable' || stat.status === 'uncomputed'
      ? stat.status
      : undefined;

  const rawValue: unknown = stat.value;
  const trimmed = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  const isInvalidToken =
    trimmed === null ||
    trimmed === undefined ||
    trimmed === '' ||
    trimmed === 'null' ||
    trimmed === 'undefined' ||
    trimmed === 'NaN' ||
    (typeof trimmed === 'number' && !Number.isFinite(trimmed));

  if (isInvalidToken) {
    return {
      label,
      value: null,
      status: explicitStatus === 'uncomputed' ? 'uncomputed' : 'unavailable',
      ...(stat.trend ? { trend: stat.trend } : {}),
      ...(stat.change ? { change: stat.change } : {}),
    };
  }

  return {
    label,
    value: typeof trimmed === 'number' ? String(trimmed) : String(trimmed),
    status: explicitStatus ?? 'measured',
    ...(stat.trend ? { trend: stat.trend } : {}),
    ...(stat.change ? { change: stat.change } : {}),
  };
}

/**
 * StatisticsBuilder
 *
 * Normalizes and deduplicates entity statistics without synthesizing mock values or trends.
 */
export class StatisticsBuilder implements EntityBuilder {
  build(base: EntityBase, rawContext: Entity): EntityBase {
    const combined = [...(base.statistics || []), ...(rawContext.statistics || [])];
    const seen = new Set<string>();
    const statistics: StatItem[] = [];

    for (const rawStat of combined) {
      const normalized = normalizeStatItem(rawStat);
      if (!normalized) continue;
      const dedupeKey = `${normalized.label.toLowerCase()}::${normalized.value ?? normalized.status ?? 'unavailable'}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      statistics.push(normalized);
    }

    return {
      ...base,
      statistics,
    };
  }
}
