import type { NextRequest } from 'next/server';
import { db, list, created, serverError } from '@/lib/api-v2';
import { requireApiPermission } from '@/features/auth/require-role';
import { createServiceClient, type TypedDatabase } from '@/supabase/client';

const SOURCE_TIERS = ['t1', 't2', 't3', 't4', 't5'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= maxLength ? normalized : null;
}

function paginationValue(value: string | null, fallback: number, maximum: number): number {
  const parsed = Number.parseInt(value || '', 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(maximum, Math.max(1, parsed));
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const page = paginationValue(searchParams.get('page'), 1, 1_000_000);
    const pageSize = paginationValue(searchParams.get('pageSize'), 20, 100);
    const tier = searchParams.get('tier') || '';

    if (tier && !SOURCE_TIERS.includes(tier as (typeof SOURCE_TIERS)[number])) {
      return Response.json({ error: 'Invalid source tier filter' }, { status: 400 });
    }

    // Source records are intentionally public-readable through the editorial RLS policy.
    // Do not return internal metadata or archive implementation details from this API.
    let query = db()
      .schema('editorial')
      .from('sources')
      .select(
        'id,title,url,type,tier,description,publisher,published_at,accessed_at,trust_score,created_at,updated_at',
        { count: 'exact' }
      );

    if (tier) query = query.eq('tier', tier as (typeof SOURCE_TIERS)[number]);

    const { data, count, error } = await query
      .order('title')
      .range((page - 1) * pageSize, page * pageSize - 1);

    if (error) throw error;
    return list(data || [], count || 0, page, pageSize);
  } catch (e) {
    return serverError(e);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('citation.create', request);
    if ('response' in auth) return auth.response;

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json({ error: 'Request body must be valid JSON' }, { status: 400 });
    }

    if (!isRecord(rawBody)) {
      return Response.json({ error: 'Request body must be a JSON object' }, { status: 400 });
    }

    const title = boundedString(rawBody.title, 500);
    const sourceUrl = boundedString(rawBody.url, 2_048);
    if (!title || !sourceUrl) {
      return Response.json({ error: 'A title and URL are required' }, { status: 400 });
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(sourceUrl);
    } catch {
      return Response.json({ error: 'Source URL must be a valid absolute URL' }, { status: 400 });
    }

    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return Response.json({ error: 'Source URL must use HTTPS or HTTP' }, { status: 400 });
    }

    const requestedTier = rawBody.tier;
    const tier = typeof requestedTier === 'string' &&
      SOURCE_TIERS.includes(requestedTier as (typeof SOURCE_TIERS)[number])
      ? (requestedTier as (typeof SOURCE_TIERS)[number])
      : 't3';

    const publishedAt = typeof rawBody.published_at === 'string' &&
      Number.isFinite(Date.parse(rawBody.published_at))
      ? new Date(rawBody.published_at).toISOString()
      : null;

    const insertPayload = {
      title,
      url: parsedUrl.toString(),
      tier,
      publisher: typeof rawBody.publisher === 'string' ? rawBody.publisher.slice(0, 300) : '',
      description: typeof rawBody.description === 'string' ? rawBody.description.slice(0, 4_000) : '',
      published_at: publishedAt,
      accessed_at: new Date().toISOString(),
    } satisfies TypedDatabase['editorial']['Tables']['sources']['Insert'];

    // This server-only service client is reached only after citation.create authorization.
    const { data, error } = await createServiceClient()
      .schema('editorial')
      .from('sources')
      .insert(insertPayload)
      .select('id,title,url,type,tier,description,publisher,published_at,accessed_at,trust_score,created_at,updated_at')
      .single();

    if (error) throw error;
    return created(data);
  } catch (e) {
    return serverError(e);
  }
}
