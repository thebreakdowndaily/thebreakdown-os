import { NextRequest, NextResponse } from 'next/server';
import { SupabaseFixRepository } from '@/services/repositories/supabase/fix';
import type { Fix, APIResponse } from '@/types/canonical';
import { syncFix, deleteFix } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseFixRepository();

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const fix = await repo.getFixBySlug(slug);

    if (!fix) {
      return NextResponse.json({ error: `Fix not found: ${slug}` }, { status: 404 });
    }

    const res: APIResponse<Fix> = { data: fix };
    return applyPublicApiCacheHeaders(request, NextResponse.json(res));
  } catch (e) {
    return serverError(e);
  }
}

export async function PUT(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const existing = await repo.getFixBySlug(slug);

    if (!existing) {
      return NextResponse.json({ error: `Fix not found: ${slug}` }, { status: 404 });
    }

    const body = (await request.json()) as Partial<Fix>;
    const updated: Fix = { ...existing, ...body, slug: existing.slug, id: existing.id, updatedAt: new Date().toISOString() };
    const saved = await repo.saveFix(updated);
    syncFix(saved);
    const res: APIResponse<Fix> = { data: saved };
    return NextResponse.json(res);
  } catch (e) {
    return serverError(e);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const auth = await requireApiPermission('story.delete', request);
    if ('response' in auth) return auth.response;
    const { slug } = await context.params;
    const fix = await repo.getFixBySlug(slug);

    if (!fix) {
      return NextResponse.json({ error: `Fix not found: ${slug}` }, { status: 404 });
    }

    await repo.deleteFix(fix.id);
    deleteFix(slug);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return serverError(e);
  }
}
