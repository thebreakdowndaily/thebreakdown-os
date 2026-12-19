import { NextRequest, NextResponse } from 'next/server';
import { getServices } from '@/services/registry';
import type { Dataset, APIResponse } from '@/types/canonical';
import { requireApiPermission } from '@/features/auth/require-role';
import { serverError } from '@/lib/api-v2';

export async function GET(_request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const services = getServices();
    const slug = (await params).slug;
    const dataset = await services.datasets.getDatasetBySlug(slug);
    if (!dataset) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const res: APIResponse<Dataset> = { data: dataset };
    return NextResponse.json(res);
  } catch (e) {
    return serverError(e);
  }
}

export async function PUT(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const services = getServices();
    const slug = (await params).slug;
    const existing = await services.datasets.getDatasetBySlug(slug);
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = (await request.json()) as Partial<Dataset>;
    const updated = await services.datasets.updateDataset(existing.id, body);
    const res: APIResponse<Dataset> = { data: updated };
    return NextResponse.json(res);
  } catch (e) {
    return serverError(e);
  }
}

export async function DELETE(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const auth = await requireApiPermission('story.delete', request);
    if ('response' in auth) return auth.response;
    const services = getServices();
    const slug = (await params).slug;
    const existing = await services.datasets.getDatasetBySlug(slug);
    if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    await services.datasets.deleteDataset(existing.id);
    return NextResponse.json({ success: true });
  } catch (e) {
    return serverError(e);
  }
}
