import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const pageRaw = searchParams.get('page');
  const pageSizeRaw = searchParams.get('pageSize');
  const orderRaw = searchParams.get('order');
  const sortOrder: 'asc' | 'desc' | undefined = orderRaw === 'asc' || orderRaw === 'desc' ? orderRaw : undefined;

  const parsePositiveInt = (raw: string | null): number | undefined => {
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };

  const params = {
    page: parsePositiveInt(pageRaw),
    pageSize: parsePositiveInt(pageSizeRaw),
    sortBy: searchParams.get('sort') || undefined,
    sortOrder,
    search: searchParams.get('search') || undefined,
  };

  const services = bootstrapServices({ publicOnly: true });
  const result = await services.stories.getPublicStorySummaries(params);
  return NextResponse.json(result, {
    headers: {
      'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=3600',
    },
  });
}
