import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const pageRaw = searchParams.get('page');
  const pageSizeRaw = searchParams.get('pageSize');
  const orderRaw = searchParams.get('order');
  const sortOrder: 'asc' | 'desc' | undefined = orderRaw === 'asc' || orderRaw === 'desc' ? orderRaw : undefined;
  const parsedPage = pageRaw ? parseInt(pageRaw, 10) : 1;
  const parsedPageSize = pageSizeRaw ? parseInt(pageSizeRaw, 10) : 20;

  const params = {
    page: Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1),
    pageSize: Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 20), 100),
    sortBy: searchParams.get('sort') || undefined,
    sortOrder,
    search: searchParams.get('search') || undefined,
  };

  const services = bootstrapServices({ publicOnly: true });
  const result = await services.stories.getPublicStorySummaries(params);
  const response = NextResponse.json(result);
  if (!params.search) {
    response.headers.set('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  }
  return response;
}
