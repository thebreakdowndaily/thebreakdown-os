import type { NextRequest } from 'next/server';
import { db, list, created, serverError } from '@/lib/api-v2';
import { requireApiPermission } from '@/features/auth/require-role';
import { createServiceClient, type TypedDatabase } from '@/supabase/client';

const CLAIM_STATUSES = ['verified', 'strong', 'moderate', 'unverified', 'disputed'] as const;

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
    const status = searchParams.get('status') || '';

    if (status && !CLAIM_STATUSES.includes(status as (typeof CLAIM_STATUSES)[number])) {
      return Response.json({ error: 'Invalid claim status filter' }, { status: 400 });
    }

    // Claims are intentionally public-readable through the editorial schema's RLS policy.
    // Select only presentation fields; keep source_text out of this public API response.
    let query = db()
      .schema('editorial')
      .from('claims')
      .select(
        'id,claim,data,status,confidence,explanation,counter_arguments,created_at,updated_at,version',
        { count: 'exact' }
      );

    if (status) query = query.eq('status', status as (typeof CLAIM_STATUSES)[number]);

    const { data, count, error } = await query
      .order('confidence', { ascending: false })
      .range((page - 1) * pageSize, page * pageSize - 1);

    if (error) throw error;
    return list(data || [], count || 0, page, pageSize);
  } catch (e) {
    return serverError(e);
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiPermission('intel.verification', request);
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

    const claim = boundedString(rawBody.claim, 20_000);
    if (!claim) {
      return Response.json({ error: 'A claim between 1 and 20,000 characters is required' }, { status: 400 });
    }

    const data = typeof rawBody.data === 'string' ? rawBody.data.slice(0, 20_000) : '';
    const sourceText = typeof rawBody.source_text === 'string' ? rawBody.source_text.slice(0, 20_000) : '';
    const explanation = typeof rawBody.explanation === 'string' ? rawBody.explanation.slice(0, 20_000) : '';
    const counterArguments = Array.isArray(rawBody.counter_arguments)
      ? rawBody.counter_arguments
          .filter((item): item is string => typeof item === 'string')
          .slice(0, 50)
          .map((item) => item.slice(0, 2_000))
      : [];

    // Never accept caller-supplied verification state, confidence, identity,
    // version, or timestamps when creating a claim.
    const insertPayload = {
      claim,
      data,
      source_text: sourceText,
      explanation,
      counter_arguments: counterArguments,
      status: 'unverified',
      confidence: 0,
      version: 1,
    } satisfies TypedDatabase['editorial']['Tables']['claims']['Insert'];

    // This server-only service client is reached only after the application
    // permission guard. The RLS policy intentionally grants writes to service_role.
    const { data: inserted, error } = await createServiceClient()
      .schema('editorial')
      .from('claims')
      .insert(insertPayload)
      .select('id,claim,data,status,confidence,explanation,counter_arguments,created_at,updated_at,version')
      .single();

    if (error) throw error;
    return created(inserted);
  } catch (e) {
    return serverError(e);
  }
}
