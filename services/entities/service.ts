import type { Entity, EntityKind, APIListParams, APIResponse, EntityBase } from '@/types/canonical';
import type { EntityService } from '../interfaces/entity';
import type { RawEntityRepository } from '../interfaces/entity';
import { KnowledgeEntityPipeline } from './pipeline';

export class KnowledgeEntityService implements EntityService {
  constructor(
    private repository: RawEntityRepository,
    private pipeline: KnowledgeEntityPipeline
  ) {}

  async getEntities(params?: APIListParams): Promise<APIResponse<EntityBase[]>> {
    const res = await this.repository.getEntities(params);
    return {
      data: res.data.map(e => this.pipeline.execute(e)),
      meta: res.meta
    };
  }

  async getEntity(id: string): Promise<EntityBase | undefined> {
    const raw = await this.repository.getEntity(id);
    return raw ? this.pipeline.execute(raw) : undefined;
  }

  async getEntityBySlug(slug: string): Promise<EntityBase | undefined> {
    const raw = await this.repository.getEntityBySlug(slug);
    return raw ? this.pipeline.execute(raw) : undefined;
  }

  async getEntitiesByType(type: EntityKind): Promise<EntityBase[]> {
    const raw = await this.repository.getEntitiesByType(type);
    return raw.map(e => this.pipeline.execute(e));
  }

  async getEntitySlugsByType(type: EntityKind): Promise<string[]> {
    return await this.repository.getEntitySlugsByType(type);
  }

  async saveEntity(entity: Entity): Promise<Entity> {
    return await this.repository.save(entity);
  }

  async deleteEntity(id: string): Promise<void> {
    await this.repository.delete(id);
  }

  async count(): Promise<number> {
    return await this.repository.count();
  }
}

export class EntityPaginationIncompleteError extends Error {
  readonly code = 'ENTITY_PAGINATION_INCOMPLETE';
  readonly collected: number;
  readonly reportedTotal?: number;
  readonly maxPages: number;
  readonly pageSize: number;

  constructor(
    message: string,
    details: { collected: number; reportedTotal?: number; maxPages: number; pageSize: number },
  ) {
    super(message);
    this.name = 'EntityPaginationIncompleteError';
    this.collected = details.collected;
    this.reportedTotal = details.reportedTotal;
    this.maxPages = details.maxPages;
    this.pageSize = details.pageSize;
  }
}

/**
 * Fetches all entities via deterministic bounded pages so callers that require
 * the full entity graph/index never silently truncate at a page boundary.
 * Fails closed with EntityPaginationIncompleteError if completeness cannot be proven.
 */
export async function fetchAllEntitiesPaginated(
  service: Pick<EntityService, 'getEntities'>,
  options?: { pageSize?: number; maxPages?: number },
): Promise<EntityBase[]> {
  const pageSize = Math.min(Math.max(1, Math.trunc(options?.pageSize ?? 100)), 100);
  const maxPages = Math.min(Math.max(1, Math.trunc(options?.maxPages ?? 20)), 100);
  const collected: EntityBase[] = [];
  let expectedTotal: number | undefined;

  for (let page = 1; page <= maxPages; page++) {
    const res = await service.getEntities({ page, pageSize });
    const rows = res.data || [];
    const rawTotal = res.meta?.total;

    if (rawTotal !== undefined) {
      if (typeof rawTotal !== 'number' || !Number.isInteger(rawTotal) || rawTotal < 0) {
        throw new EntityPaginationIncompleteError(
          `Entity pagination received invalid total metadata at page ${page}: ${String(rawTotal)}.`,
          { collected: collected.length + rows.length, maxPages, pageSize },
        );
      }

      if (expectedTotal === undefined) {
        expectedTotal = rawTotal;
      } else if (rawTotal !== expectedTotal) {
        throw new EntityPaginationIncompleteError(
          `Entity pagination total changed across pages at page ${page}: expected ${expectedTotal}, received ${rawTotal}.`,
          { collected: collected.length + rows.length, reportedTotal: rawTotal, maxPages, pageSize },
        );
      }
    }

    collected.push(...rows);

    if (rows.length > 0 && expectedTotal === 0) {
      throw new EntityPaginationIncompleteError(
        `Entity pagination metadata inconsistency at page ${page}: received ${rows.length} rows with total=0.`,
        { collected: collected.length, reportedTotal: 0, maxPages, pageSize },
      );
    }

    if (expectedTotal !== undefined && collected.length > expectedTotal) {
      throw new EntityPaginationIncompleteError(
        `Entity pagination metadata inconsistency at page ${page}: collected ${collected.length} rows, exceeding reported total ${expectedTotal}.`,
        { collected: collected.length, reportedTotal: expectedTotal, maxPages, pageSize },
      );
    }

    if (rows.length === 0 || rows.length < pageSize) {
      if (expectedTotal !== undefined && collected.length !== expectedTotal) {
        throw new EntityPaginationIncompleteError(
          `Entity pagination ended prematurely at page ${page}: collected ${collected.length} of ${expectedTotal} reported entities.`,
          { collected: collected.length, reportedTotal: expectedTotal, maxPages, pageSize },
        );
      }
      return collected;
    }

    if (expectedTotal !== undefined && collected.length === expectedTotal) {
      return collected;
    }

    if (page === maxPages) {
      if (expectedTotal === undefined) {
        throw new EntityPaginationIncompleteError(
          `Entity pagination reached maxPages=${maxPages} (pageSize=${pageSize}) with a full final page and no reliable total metadata; completeness cannot be verified.`,
          { collected: collected.length, maxPages, pageSize },
        );
      }
      throw new EntityPaginationIncompleteError(
        `Entity pagination exceeded maxPages=${maxPages} (pageSize=${pageSize}): collected ${collected.length} of ${expectedTotal} reported entities.`,
        { collected: collected.length, reportedTotal: expectedTotal, maxPages, pageSize },
      );
    }
  }

  return collected;
}
