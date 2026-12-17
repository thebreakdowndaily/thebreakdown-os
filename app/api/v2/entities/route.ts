import type { NextRequest } from 'next/server';
import { db, list, created, serverError } from '@/lib/api-v2';
import { ENTITY_SUMMARY_COLUMNS } from '@/services/repositories/supabase/entity';
import { invalidateTaxonomyCacheBestEffort } from '@/lib/cache/revalidation';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(Math.max(1, parseInt(searchParams.get('pageSize') || '20', 10) || 20), 100);
    const search = searchParams.get('search') || '';
    const type = searchParams.get('type') || '';

    const { data, count } = await withSupabaseBreaker(async () => {
      let query = db().from('entities').select(ENTITY_SUMMARY_COLUMNS, { count: 'exact' });
      if (search) query = query.or(`name.ilike.%${search}%,description.ilike.%${search}%`);
      if (type) query = query.eq('type', type);

      const res = await query
        .order('name')
        .range((page - 1) * pageSize, page * pageSize - 1);

      if (res.error) throw res.error;
      return res;
    });

    const response = list(data || [], count || 0, page, pageSize);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !search });
  } catch (e) { return serverError(e); }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const body = await request.json();
    const { data, error } = await db().from('entities').insert(body as import('@/supabase/schema').Database['public']['Tables']['entities']['Insert']).select().single();
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('entities', (data as { slug?: string } | null)?.slug, 'v2 entity creation');
    return created(data);
  } catch (e) { return serverError(e); }
}
