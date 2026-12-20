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
    const org = await services.entities.getEntityBySlug(slug);

    if (!org || org.type !== 'organization') {
      return NextResponse.json({ error: `Organization not found: ${slug}`, status: 404 }, { status: 404 });
    }

    return applyPublicApiCacheHeaders(request, NextResponse.json(org));
  } catch (e) {
    return serverError(e);
  }
}
