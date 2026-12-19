import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);

    const pageRaw = searchParams.get('page');
    const pageSizeRaw = searchParams.get('pageSize');
    const parsedPage = pageRaw ? parseInt(pageRaw, 10) : 1;
    const parsedPageSize = pageSizeRaw ? parseInt(pageSizeRaw, 10) : 10;
    const page = Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1);
    const pageSize = Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 10), 100);
    const orderRaw = searchParams.get('order');
    const sortOrder: 'asc' | 'desc' = orderRaw === 'desc' ? 'desc' : 'asc';
    const sort = searchParams.get('sort');
    const search = searchParams.get('search')?.toLowerCase();

    const services = bootstrapServices();
    let data = await services.entities.getEntitiesByType('organization');

    if (search) {
      data = data.filter(o => o.name.toLowerCase().includes(search) || (o.description && o.description.toLowerCase().includes(search)));
    }

    if (sort) {
      data = [...data].sort((a: any, b: any) => {
        const valA = a[sort];
        const valB = b[sort];
        if (valA < valB) return sortOrder === 'asc' ? -1 : 1;
        if (valA > valB) return sortOrder === 'asc' ? 1 : -1;
        return 0;
      });
    }

    const total = data.length;
    const totalPages = Math.ceil(total / pageSize) || 1;
    const start = (page - 1) * pageSize;
    const paginatedData = data.slice(start, start + pageSize);

    const response = NextResponse.json({
      data: paginatedData,
      meta: {
        total,
        page,
        pageSize,
        totalPages,
      },
    });
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !search });
  } catch (e) {
    return serverError(e);
  }
}
