import type { Entity, EntityKind, APIListParams, APIResponse } from '@/types/canonical';
import type { RawEntityRepository } from '../../interfaces/entity';

export class MemoryEntityRepository implements RawEntityRepository {
  private entities: Map<string, Entity>;

  constructor(entities: Entity[] = []) {
    this.entities = new Map(entities.map(e => [e.id, e]));
  }

  async getEntities(params?: APIListParams): Promise<APIResponse<Entity[]>> {
    let list = Array.from(this.entities.values()).sort((a, b) => {
      const byName = a.name.localeCompare(b.name);
      return byName !== 0 ? byName : a.id.localeCompare(b.id);
    });
    if (params?.search) {
      const q = params.search.toLowerCase();
      list = list.filter(e => e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q));
    }
    const total = list.length;
    const rawPage = params?.page;
    const rawPageSize = params?.pageSize;
    const page = typeof rawPage === 'number' && Number.isFinite(rawPage) ? Math.max(1, Math.trunc(rawPage)) : 1;
    const requested = typeof rawPageSize === 'number' && Number.isFinite(rawPageSize) ? Math.trunc(rawPageSize) : 50;
    const pageSize = Math.min(Math.max(1, requested), 100);
    const start = (page - 1) * pageSize;
    list = list.slice(start, start + pageSize);
    return { data: list, meta: { total, page, pageSize } };
  }

  async getEntity(id: string) {
    return this.entities.get(id);
  }

  async getEntityBySlug(slug: string) {
    return Array.from(this.entities.values()).find(e => e.slug === slug);
  }

  async getEntitiesByType(type: EntityKind) {
    return Array.from(this.entities.values())
      .filter(e => e.type === type)
      .sort((a, b) => {
        const byName = a.name.localeCompare(b.name);
        return byName !== 0 ? byName : a.id.localeCompare(b.id);
      });
  }

  async getEntitySlugsByType(type: EntityKind): Promise<string[]> {
    return Array.from(this.entities.values())
      .filter(e => e.type === type && typeof e.slug === 'string' && e.slug.length > 0)
      .map(e => e.slug)
      .sort((a, b) => a.localeCompare(b));
  }

  async save(entity: Entity) {
    this.entities.set(entity.id, { ...entity, updatedAt: new Date().toISOString() });
    return this.entities.get(entity.id)!;
  }

  async delete(id: string) {
    this.entities.delete(id);
  }

  async count() {
    return this.entities.size;
  }
}
