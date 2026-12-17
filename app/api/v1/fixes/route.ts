import { NextRequest, NextResponse } from 'next/server';
import { SupabaseFixRepository } from '@/services/repositories/supabase/fix';
import type { Fix, APIResponse, APIListParams } from '@/types/canonical';
import { syncFix } from '@/lib/data-sync';
import { requireApiPermission } from '@/features/auth/require-role';
import { applyPublicApiCacheHeaders } from '@/lib/infrastructure/cache-policy';
import { serverError } from '@/lib/api-v2';

const repo = new SupabaseFixRepository();

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const parsedPage = searchParams.get('page') ? parseInt(searchParams.get('page')!, 10) : 1;
    const parsedPageSize = searchParams.get('pageSize') ? parseInt(searchParams.get('pageSize')!, 10) : 50;
    const params: APIListParams = {
      page: Math.max(1, Number.isFinite(parsedPage) ? parsedPage : 1),
      pageSize: Math.min(Math.max(1, Number.isFinite(parsedPageSize) ? parsedPageSize : 50), 100),
      search: searchParams.get('search') || undefined,
    };

    const result = await repo.getFixes(params);
    const response = NextResponse.json(result);
    return applyPublicApiCacheHeaders(request, response, { allowPublic: !params.search });
  } catch (e) {
    return serverError(e);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('story.update', request);
    if ('response' in auth) return auth.response;
    const body = (await request.json()) as Partial<Fix>;

    const now = new Date().toISOString();
    const fix: Fix = {
      id: body.id || crypto.randomUUID(),
      slug: body.slug || '',
      storySlug: body.storySlug || body.slug || '',
      headline: body.headline || '',
      summary: body.summary || '',
      publishedAt: now,
      updatedAt: now,
      readingTime: body.readingTime || 5,
      author: body.author || { name: 'The Breakdown', role: 'Editorial Team' },
      evidenceScore: body.evidenceScore || 80,
      tags: body.tags || [],
      problem: body.problem || { title: 'Problem', content: '' },
      whoIsAffected: body.whoIsAffected || { title: 'Who is Affected', content: '' },
      rootCauses: body.rootCauses || { title: 'Root Causes', content: '' },
      evidence: body.evidence || { title: 'Evidence', content: '' },
      stakeholders: body.stakeholders || [],
      existingSolutions: body.existingSolutions || [],
      globalExamples: body.globalExamples || [],
      recommendedActions: body.recommendedActions || [],
      citizenActions: body.citizenActions || [],
      governmentActions: body.governmentActions || [],
      metricsToTrack: body.metricsToTrack || [],
      relatedStories: body.relatedStories || [],
      relatedEntities: body.relatedEntities || [],
      sources: body.sources || [],
    };

    const saved = await repo.saveFix(fix);
    syncFix(saved);
    const res: APIResponse<Fix> = { data: saved };
    return NextResponse.json(res, { status: 201 });
  } catch (e) {
    return serverError(e);
  }
}
