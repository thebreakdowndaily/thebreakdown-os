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

    const parseStrictPositiveInt = (raw: string | null, name: string): { ok: true; value: number | undefined } | { ok: false; error: string } => {
      if (raw === null) return { ok: true, value: undefined };
      const trimmed = raw.trim();
      if (!/^[1-9]\d*$/.test(trimmed)) {
        return { ok: false, error: `Invalid pagination parameter '${name}': expected a positive safe integer.` };
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        return { ok: false, error: `Invalid pagination parameter '${name}': expected a positive safe integer.` };
      }
      return { ok: true, value: parsed };
    };

    const pageParsed = parseStrictPositiveInt(pageRaw, 'page');
    if (!pageParsed.ok) {
      return NextResponse.json(
        { error: pageParsed.error, code: 'INVALID_PAGINATION_PARAMETER' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    const pageSizeParsed = parseStrictPositiveInt(pageSizeRaw, 'pageSize');
    if (!pageSizeParsed.ok) {
      return NextResponse.json(
        { error: pageSizeParsed.error, code: 'INVALID_PAGINATION_PARAMETER' },
        { status: 400, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const params = {
      page: pageParsed.value,
      pageSize: pageSizeParsed.value,
      sortBy: searchParams.get('sort') || undefined,
      sortOrder,
      search: searchParams.get('search') || undefined,
    };

    const services = bootstrapServices({ publicOnly: true });
    const result = await services.stories.getPublicStorySummaries(params);
    const response = NextResponse.json(result);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !params.search });
  } catch (e) {
    return serverError(e);
  }
}
