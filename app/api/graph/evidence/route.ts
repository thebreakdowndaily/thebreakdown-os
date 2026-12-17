import { NextResponse } from 'next/server';
import { bootstrapServices } from '@/lib/bootstrap';
import { buildEvidenceGraph, getClaimLineage } from '@/lib/graph/evidence-graph';
import { PRIVATE_NO_STORE_HEADER } from '@/lib/infrastructure/cache-policy';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const claimId = searchParams.get('claimId');

  const services = bootstrapServices();
  const { data: stories } = await services.stories.getStories({ pageSize: 100 });

  const graph = buildEvidenceGraph(stories);

  if (claimId) {
    const lineage = getClaimLineage(graph, claimId);
    return NextResponse.json(lineage, {
      headers: { 'Cache-Control': PRIVATE_NO_STORE_HEADER, Vary: 'Cookie, Authorization, x-api-key' },
    });
  }

  return NextResponse.json(graph, {
    headers: { 'Cache-Control': PRIVATE_NO_STORE_HEADER, Vary: 'Cookie, Authorization, x-api-key' },
  });
}
