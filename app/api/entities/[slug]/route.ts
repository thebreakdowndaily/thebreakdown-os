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
    const entity = await services.entities.getEntity(slug);

    if (!entity) {
      return NextResponse.json({ error: `Entity not found: ${slug}`, status: 404 }, { status: 404 });
    }

    const response = NextResponse.json(entity);
    return applyPublicApiCacheHeaders(request, response);
  } catch (e) {
    return serverError(e);
  }
}
