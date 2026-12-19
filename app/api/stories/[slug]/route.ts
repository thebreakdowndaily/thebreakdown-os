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
    const story = await services.stories.getPublicStoryBySlug(slug);

    if (!story) {
      return NextResponse.json({ error: `Story not found: ${slug}`, status: 404 }, { status: 404 });
    }

    const response = NextResponse.json(story);
    return applyPublicApiCacheHeaders(request, response);
  } catch (e) {
    return serverError(e);
  }
}
