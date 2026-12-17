import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { serverError } from '@/lib/api-v2';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  try {
    const { slug } = await context.params;
    const services = bootstrapServices();
    const country = await services.entities.getEntityBySlug(slug);

    if (!country || country.type !== 'country') {
      return NextResponse.json({ error: `Country not found: ${slug}`, status: 404 }, { status: 404 });
    }

    return applyPublicApiCacheHeaders(request, NextResponse.json(country));
  } catch (e) {
    return serverError(e);
  }
}
