import type { NextRequest } from 'next/server';
import { db, ok, notFound, serverError } from '@/lib/api-v2';
import { invalidateTaxonomyCacheBestEffort } from '@/lib/cache/revalidation';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { TOPIC_COLUMNS } from '@/services/repositories/supabase/topic';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const { data, error } = await db().from('topics').select(TOPIC_COLUMNS).eq('slug', slug).single();
    if (error) throw error;
    if (!data) return notFound('Topic');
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
    const { data, error } = await db().from('topics').update(body as import('@/supabase/schema').Database['public']['Tables']['topics']['Update']).eq('slug', slug).select().single();
    if (error) throw error;
    if (!data) return notFound('Topic');
    await invalidateTaxonomyCacheBestEffort('topics', [slug, data.slug], 'v2 topic update');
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
    const { error } = await db().from('topics').delete().eq('slug', slug);
    if (error) throw error;
    await invalidateTaxonomyCacheBestEffort('topics', slug, 'v2 topic deletion');
    return new Response(null, { status: 204 });
  } catch (e) { return serverError(e); }
}
