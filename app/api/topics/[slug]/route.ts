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
    const topic = await services.topics.getTopic(slug);

    if (!topic) {
      return NextResponse.json({ error: `Topic not found: ${slug}`, status: 404 }, { status: 404 });
    }

    const response = NextResponse.json(topic);
    return applyPublicApiCacheHeaders(request, response);
  } catch (e) {
    return serverError(e);
  }
}
