import { EntityBase, Entity, EntitySignals } from '@/types/canonical';
import { EntityBuilder } from '../pipeline';

function isValidTrend(value: unknown): value is EntitySignals['coverageTrend'] {
  return value === 'up' || value === 'down' || value === 'flat' || value === 'unavailable' || value === 'uncomputed';
}

/**
 * SignalBuilder
 *
 * Preserves authentic supplied signals without fabricating mention velocity, rank, or trends.
 */
export class SignalBuilder implements EntityBuilder {
  build(base: EntityBase, rawContext: Entity): EntityBase {
    const rawSignals = (rawContext as { signals?: Partial<EntitySignals> }).signals;

    const signals: EntitySignals = {
      lastMentioned:
        typeof rawSignals?.lastMentioned === 'string' && rawSignals.lastMentioned.trim().length > 0
          ? rawSignals.lastMentioned
          : null,
      mentionVelocity:
        typeof rawSignals?.mentionVelocity === 'number' && Number.isFinite(rawSignals.mentionVelocity)
          ? rawSignals.mentionVelocity
          : null,
      coverageTrend: isValidTrend(rawSignals?.coverageTrend) ? rawSignals?.coverageTrend : 'uncomputed',
      rank:
        typeof rawSignals?.rank === 'number' && Number.isFinite(rawSignals.rank)
          ? rawSignals.rank
          : null,
    };

    return {
      ...base,
      signals,
    } as EntityBase & { signals: EntitySignals };
  }
}
