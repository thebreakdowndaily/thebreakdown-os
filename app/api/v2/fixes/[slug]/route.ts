import type { NextRequest } from 'next/server';
import { db, ok, notFound, serverError } from '@/lib/api-v2';

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const { data, error } = await db().from('fixes').select('*').eq('slug', slug).single();
    if (error) throw error;
    if (!data) return notFound('Fix');
    return ok(data);
  } catch (e) { return serverError(e); }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const body = await request.json();
    const { data, error } = await db().from('fixes').update(body as import('@/supabase/schema').Database['public']['Tables']['fixes']['Update']).eq('slug', slug).select().single();
    if (error) throw error;
    if (!data) return notFound('Fix');
    const { invalidateTaxonomyCache } = await import('@/lib/cache/revalidation');
    await invalidateTaxonomyCache('fixes', slug);
    return ok(data);
  } catch (e) { return serverError(e); }
}

export async function DELETE(
  _request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const { error } = await db().from('fixes').delete().eq('slug', slug);
    if (error) throw error;
    const { invalidateTaxonomyCache } = await import('@/lib/cache/revalidation');
    await invalidateTaxonomyCache('fixes', slug);
    return new Response(null, { status: 204 });
  } catch (e) { return serverError(e); }
}
