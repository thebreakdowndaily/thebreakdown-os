import { NextRequest, NextResponse } from 'next/server';
import { getServices } from '@/services/registry';
import type { Series } from '@/types/canonical';
import { requireApiPermission } from '@/features/auth/require-role';
import { serverError } from '@/lib/api-v2';

export async function GET(_request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const services = getServices();
    const slug = (await params).slug;
    const dataset = await services.datasets.getDatasetBySlug(slug);
    if (!dataset) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    const history = await services.datasets.getHistory(slug);
    return NextResponse.json({ data: history, total: history.length });
  } catch (e) {
    return serverError(e);
  }
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ slug: string }> }) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const services = getServices();
    const slug = (await params).slug;
    const body = await request.json().catch(() => ({}));
    const { notes, version: versionStr, series } = body as { notes?: string; version?: string; series?: Series[] };
    const version = await services.datasets.createVersion(slug, {
      id: '',
      version: versionStr || '',
      notes: notes || '',
      publishedAt: new Date().toISOString(),
      series: series || [],
      metadata: {},
    });
    if (!version) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    return NextResponse.json({ data: version }, { status: 201 });
  } catch (e) {
    return serverError(e);
  }
}
