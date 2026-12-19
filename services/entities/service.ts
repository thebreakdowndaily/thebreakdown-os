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

/**
 * Fetches all entities via deterministic bounded pages so callers that require
 * the full entity graph/index do not silently truncate at the default page size.
 */
export async function fetchAllEntitiesPaginated(
  service: Pick<EntityService, 'getEntities'>,
  options?: { pageSize?: number; maxPages?: number },
): Promise<EntityBase[]> {
  const pageSize = Math.min(Math.max(1, Math.trunc(options?.pageSize ?? 100)), 100);
  const maxPages = Math.min(Math.max(1, Math.trunc(options?.maxPages ?? 20)), 100);
  const collected: EntityBase[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const res = await service.getEntities({ page, pageSize });
    const rows = res.data || [];
    collected.push(...rows);
    const total = res.meta?.total ?? collected.length;
    if (rows.length === 0 || rows.length < pageSize || collected.length >= total) {
      break;
    }
  }

  return collected;
}
