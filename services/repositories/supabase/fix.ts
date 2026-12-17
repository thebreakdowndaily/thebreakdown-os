import type { Fix, ExistingSolution, GlobalExample, FixAction, FixMetric, APIListParams, APIResponse } from '@/types/canonical';
import { getSupabaseClient } from '@/supabase/client';
import type { TypedDatabase } from '@/supabase/client';
import type { FixService } from '../../interfaces/fix';
import {
  PUBLIC_CACHE_TAGS,
  PUBLIC_CACHE_TTL_SECONDS,
  invalidateTaxonomyCacheBestEffort,
  withPublicCache,
} from '@/lib/cache/revalidation';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

export const FIX_COLUMNS =
  'id, slug, title, problem, root_causes, existing_solutions, global_examples, recommended_actions, citizen_actions, government_actions, metrics, category, tags, status, created_at, updated_at';

type FixRow = TypedDatabase['public']['Tables']['fixes']['Row'];
type FixInsert = TypedDatabase['public']['Tables']['fixes']['Insert'];

function sb() { return getSupabaseClient().from('fixes'); }

export class SupabaseFixRepository implements FixService {
  async getFixes(params?: APIListParams): Promise<APIResponse<Fix[]>> {
    const page = Math.max(1, params?.page ?? 1);
    const pageSize = Math.min(Math.max(1, params?.pageSize ?? 50), 100);
    const run = async (): Promise<APIResponse<Fix[]>> => withSupabaseBreaker(async () => {
      let query = sb().select(FIX_COLUMNS, { count: 'exact' });
      if (params?.search) query = query.or(`title.ilike.%${params.search}%,problem.ilike.%${params.search}%`);
      query = query.range((page - 1) * pageSize, page * pageSize - 1);
      query = query.order('created_at', { ascending: false });
      const { data, count, error } = await query;
      if (error) throw error;
      return { data: (data || []).map(rowToFix), meta: { total: count || 0, page, pageSize } };
    });
    if (params?.search) return run();
    return withPublicCache(
      run,
      ['supabase-fixes-list', String(page), String(pageSize)],
      [PUBLIC_CACHE_TAGS.FIXES],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getFix(id: string) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await sb().select(FIX_COLUMNS).eq('id', id).single();
        if (error && error.code !== 'PGRST116' && error.code !== '22P02') throw error;
        return data ? rowToFix(data) : undefined;
      }),
      ['supabase-fix-id', id],
      [PUBLIC_CACHE_TAGS.FIXES, `fix:${id}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async getFixBySlug(slug: string) {
    return withPublicCache(
      async () => withSupabaseBreaker(async () => {
        const { data, error } = await sb().select(FIX_COLUMNS).eq('slug', slug).single();
        if (error && error.code !== 'PGRST116') throw error;
        return data ? rowToFix(data) : undefined;
      }),
      ['supabase-fix-slug', slug],
      [PUBLIC_CACHE_TAGS.FIXES, `fix:${slug}`],
      PUBLIC_CACHE_TTL_SECONDS,
    );
  }

  async saveFix(fix: Fix) {
    const id = fix.id || crypto.randomUUID();
    const { data: existing, error: lookupError } = await sb().select('slug').eq('id', id).maybeSingle();
    if (lookupError) throw lookupError;

    const { data, error } = await sb().upsert(rowFromFix(fix, id)).select('id,slug').single();
    if (error) throw error;
    if (!data) throw new Error('Fix upsert completed without returning a row');

    const affectedSlugs = [existing?.slug, data.slug || fix.slug]
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    await invalidateTaxonomyCacheBestEffort('fixes', affectedSlugs, 'fix upsert');
    return { ...fix, id, slug: data.slug || fix.slug };
  }

  async deleteFix(id: string) {
    const { data: existing, error: lookupError } = await sb().select('slug').eq('id', id).maybeSingle();
    if (lookupError) throw lookupError;

    const { error } = await sb().delete().eq('id', id);
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('fixes', existing?.slug || undefined, 'fix deletion');
  }

  async count() {
    return withSupabaseBreaker(async () => {
      const { count, error } = await sb().select('id', { count: 'exact', head: true });
      if (error) throw error;
      return count || 0;
    });
  }
}

function parseAction(item: any): FixAction {
  let val = item;
  if (typeof val === 'string') {
    try {
      val = JSON.parse(val);
    } catch {
      return { title: val, description: '', priority: 'medium', timeframe: 'medium-term', actors: [] };
    }
  }
  if (typeof val === 'object' && val !== null) {
    if (typeof val.title === 'object' && val.title !== null) {
      return parseAction(val.title);
    }
    return {
      title: typeof val.title === 'string' ? val.title : String(val.name || ''),
      description: typeof val.description === 'string' ? val.description : '',
      priority: val.priority || 'medium',
      timeframe: val.timeframe || 'medium-term',
      actors: Array.isArray(val.actors) ? val.actors : [],
    };
  }
  return { title: String(val || ''), description: '', priority: 'medium', timeframe: 'medium-term', actors: [] };
}

function rowToFix(row: FixRow): Fix {
  return {
    id: row.id,
    slug: row.slug || '',
    storySlug: row.slug || '',
    headline: row.title || '',
    summary: '',
    heroImage: undefined,
    publishedAt: row.created_at || '',
    updatedAt: row.updated_at || '',
    readingTime: 5,
    author: { name: 'The Breakdown', role: 'Editorial Team' },
    evidenceScore: 80,
    tags: row.tags || [],
    problem: { title: 'Problem', content: row.problem || '' },
    whoIsAffected: { title: 'Who is Affected', content: '' },
    rootCauses: { title: 'Root Causes', content: (row.root_causes || []).join(', ') },
    evidence: { title: 'Evidence', content: '' },
    stakeholders: [],
    existingSolutions: (row.existing_solutions?.map(s => typeof s === 'string' ? JSON.parse(s) : s) as ExistingSolution[]) || [],
    globalExamples: (row.global_examples?.map(g => typeof g === 'string' ? JSON.parse(g) : g) as GlobalExample[]) || [],
    recommendedActions: (row.recommended_actions?.map(parseAction) as FixAction[]) || [],
    citizenActions: (row.citizen_actions?.map(parseAction) as FixAction[]) || [],
    governmentActions: (row.government_actions?.map(parseAction) as FixAction[]) || [],
    metricsToTrack: (row.metrics as FixMetric[]) || [],
    relatedStories: [],
    relatedEntities: [],
    sources: [],
  };
}

function rowFromFix(f: Fix, id: string): FixInsert {
  return {
    id,
    slug: f.slug,
    title: f.headline,
    problem: f.problem.content,
    root_causes: [f.rootCauses.content],
    existing_solutions: f.existingSolutions.map(s => JSON.stringify(s)),
    global_examples: f.globalExamples.map(g => JSON.stringify(g)),
    recommended_actions: f.recommendedActions.map(r => JSON.stringify(r)),
    citizen_actions: f.citizenActions.map(c => JSON.stringify(c)),
    government_actions: f.governmentActions.map(g => JSON.stringify(g)),
    metrics: f.metricsToTrack,
    status: 'draft',
    updated_at: new Date().toISOString(),
  };
}
