import type { NextRequest } from 'next/server';
import { db, list, created, serverError } from '@/lib/api-v2';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { withSupabaseBreaker } from '@/lib/resilience/db-circuit-breaker';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);
    const pageSize = Math.min(Math.max(1, parseInt(searchParams.get('pageSize') || '20', 10) || 20), 100);
    const category = searchParams.get('category') || '';

    const { data, count } = await withSupabaseBreaker(async () => {
      let query = db().from('timelines').select('*', { count: 'exact' });
      if (category) query = query.eq('category', category);

      const res = await query
        .order('title')
        .range((page - 1) * pageSize, page * pageSize - 1);

      if (res.error) throw res.error;
      return res;
    });

    const response = list(data || [], count || 0, page, pageSize);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !category });
  } catch (e) { return serverError(e); }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const body = await request.json();
    const { data, error } = await db().from('timelines').insert(body as import('@/supabase/schema').Database['public']['Tables']['timelines']['Insert']).select().single();
    if (error) throw error;
    return created(data);
  } catch (e) { return serverError(e); }
}
