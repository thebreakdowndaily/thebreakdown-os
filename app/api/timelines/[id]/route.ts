import { NextRequest, NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { serverError } from '@/lib/api-v2';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const services = bootstrapServices();
    const timeline = await services.timelines.getTimeline(id);

    if (!timeline) {
      return NextResponse.json({ error: `Timeline not found: ${id}`, status: 404 }, { status: 404 });
    }

    return applyPublicApiCacheHeaders(request, NextResponse.json(timeline));
  } catch (e) {
    return serverError(e);
  }
}
