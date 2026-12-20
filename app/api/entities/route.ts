import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const pageRaw = searchParams.get('page');
    const pageSizeRaw = searchParams.get('pageSize');
    const orderRaw = searchParams.get('order');
    const sortOrder: 'asc' | 'desc' | undefined = orderRaw === 'asc' || orderRaw === 'desc' ? orderRaw : undefined;
    const parsedPage = pageRaw ? parseInt(pageRaw, 10) : 1;
    const parsedPageSize = pageSizeRaw ? parseInt(pageSizeRaw, 10) : 50;

    const params = {
      page: Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1),
      pageSize: Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 50), 100),
      sortBy: searchParams.get('sort') || undefined,
      sortOrder,
      search: searchParams.get('search') || undefined,
    };

    const services = bootstrapServices();
    const typeFilter = searchParams.get('type');
    if (typeFilter) {
      const data = await services.entities.getEntitiesByType(typeFilter as any);
      const filtered = params.search
        ? data.filter(
            (e) =>
              e.name.toLowerCase().includes(params.search!.toLowerCase()) ||
              e.description.toLowerCase().includes(params.search!.toLowerCase()),
          )
        : data;
      const typeResponse = NextResponse.json({
        data: filtered,
        meta: { total: filtered.length, page: 1, pageSize: filtered.length, totalPages: 1 },
      });
      return applyPublicApiCacheHeaders(request, typeResponse, { allowPublic: !params.search });
    }

    const result = await services.entities.getEntities(params);
    const response = NextResponse.json(result);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !params.search });
  } catch (e) {
    return serverError(e);
  }
}
