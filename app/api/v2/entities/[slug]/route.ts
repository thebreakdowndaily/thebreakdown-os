import type { NextRequest } from 'next/server';
import { db, ok, notFound, serverError } from '@/lib/api-v2';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { ENTITY_DETAIL_COLUMNS } from '@/services/repositories/supabase/entity';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const { data, error } = await db().from('entities').select(ENTITY_DETAIL_COLUMNS).eq('slug', slug).single();
    if (error) throw error;
    if (!data) return notFound('Entity');
    return applyPublicApiCacheHeaders(request, ok(data));
  } catch (e) { return serverError(e); }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const body = await request.json();
    const { data, error } = await db().from('entities').update(body as import('@/supabase/schema').Database['public']['Tables']['entities']['Update']).eq('slug', slug).select().single();
    if (error) throw error;
    if (!data) return notFound('Entity');
    return ok(data);
  } catch (e) { return serverError(e); }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.delete', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const { error } = await db().from('entities').delete().eq('slug', slug);
    if (error) throw error;
    return new Response(null, { status: 204 });
  } catch (e) { return serverError(e); }
}
