import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const services = bootstrapServices();
    const fix = (await services.fixes.getFixBySlug(slug)) || (await services.fixes.getFix(slug));

    if (!fix) {
      return NextResponse.json({ error: `Fix not found: ${slug}`, status: 404 }, { status: 404 });
    }

    const response = NextResponse.json(fix);
    return applyPublicApiCacheHeaders(request, response);
  } catch (e) {
    return serverError(e);
  }
}
