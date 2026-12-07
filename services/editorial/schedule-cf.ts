/**
 * Editorial Schedule - Cloudflare Worker variant
 *
 * In accordance with Phase 4B-2G/2H Unified Publication Authority,
 * Cloudflare Worker cron dispatches exclusively to the central Next.js canonical publication API
 * which runs the authoritative Node.js EvidenceVaultService, cryptographic integrity verification,
 * and fenced atomic publication controls.
 *
 * Direct database RPC fallback (fn_publish_story_with_audit) and synchronous gate bypasses
 * are strictly removed: if canonical dispatch is unauthenticated, unavailable, or fails,
 * all stories remain unpublished and an auditable failure is emitted.
 */

import type { PublicationGateResult } from '@/types/editorial-calendar';

type PublicationCheck = PublicationGateResult['checks'][number];

export interface CfEnv {
  APP_URL?: string;
  CRON_SECRET?: string;
}

export interface CanonicalPublishResultSummary {
  storyId: string;
  passed: boolean;
  checksCount?: number;
  failedChecks?: string[];
  checks?: PublicationCheck[];
  scheduleId?: string;
  checkedAt?: string;
}

function buildFailClosedResult(
  name: string,
  reason: string,
  now: Date,
): PublicationGateResult {
  return {
    storyId: 'unknown',
    scheduleId: 'none',
    passed: false,
    checks: [{ name, passed: false, reason }],
    checkedAt: now.toISOString(),
    triggeredBy: 'cron',
  };
}

function normalizeDispatchResult(
  item: CanonicalPublishResultSummary,
  now: Date,
): PublicationGateResult {
  const checks: PublicationCheck[] = Array.isArray(item.checks)
    ? item.checks
    : Array.isArray(item.failedChecks)
      ? item.failedChecks.map((name) => ({
          name,
          passed: false,
          reason: `Canonical publication gate check failed: ${name}`,
        }))
      : [];

  return {
    storyId: item.storyId,
    scheduleId: typeof item.scheduleId === 'string' ? item.scheduleId : 'canonical',
    passed: item.passed,
    checks,
    checkedAt: typeof item.checkedAt === 'string' ? item.checkedAt : now.toISOString(),
    triggeredBy: 'cron',
  };
}

/**
 * Publish due stories - Cloudflare Worker entry point.
 *
 * Dispatches exclusively to the canonical Next.js publication API over HTTPS.
 * Fails closed on missing/invalid APP_URL, missing CRON_SECRET, network errors,
 * timeouts, non-2xx responses, or malformed JSON payloads.
 */
export async function publishDueStories(
  env: CfEnv,
  now: Date = new Date(),
): Promise<PublicationGateResult[]> {
  const appUrl = (env.APP_URL || '').trim();
  const cronSecret = env.CRON_SECRET;

  if (!cronSecret) {
    const reason = 'CRON_SECRET missing: canonical dispatch cannot be authenticated; publication halted';
    console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
    return [buildFailClosedResult('canonical_cron_secret', reason, now)];
  }

  let targetUrl: string;
  try {
    const parsed = new URL(appUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error(`APP_URL must use https: protocol (received ${parsed.protocol})`);
    }
    targetUrl = `${parsed.origin}/api/editorial/publish-due`;
  } catch (err) {
    const reason = appUrl
      ? `APP_URL invalid: ${err instanceof Error ? err.message : String(err)}; publication halted`
      : 'APP_URL missing: canonical publication endpoint cannot be resolved; publication halted';
    console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
    return [buildFailClosedResult('canonical_app_url', reason, now)];
  }

  try {
    const resp = await fetch(targetUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${cronSecret}`,
      },
      signal: AbortSignal.timeout(10000),
    });

    if (!resp.ok) {
      const reason = `Canonical cron dispatch returned HTTP ${resp.status}`;
      console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
      return [buildFailClosedResult('canonical_dispatch_response', reason, now)];
    }

    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      const reason = 'Canonical cron dispatch returned invalid JSON';
      console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
      return [buildFailClosedResult('canonical_dispatch_response', reason, now)];
    }

    if (
      !body ||
      typeof body !== 'object' ||
      !Array.isArray((body as { results?: unknown }).results)
    ) {
      const reason = 'Canonical cron dispatch returned unexpected response shape';
      console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
      return [buildFailClosedResult('canonical_dispatch_response', reason, now)];
    }

    const rawResults = (body as { results: unknown[] }).results;
    const normalized: PublicationGateResult[] = [];
    for (const item of rawResults) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof (item as { storyId?: unknown }).storyId !== 'string' ||
        typeof (item as { passed?: unknown }).passed !== 'boolean'
      ) {
        const reason = 'Canonical cron dispatch returned malformed result entry';
        console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
        return [buildFailClosedResult('canonical_dispatch_response', reason, now)];
      }
      normalized.push(normalizeDispatchResult(item as CanonicalPublishResultSummary, now));
    }

    return normalized;
  } catch (err: unknown) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const reason = isTimeout
      ? 'Canonical cron dispatch timed out (10s)'
      : `Canonical cron dispatch failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[Cloudflare Scheduler] Audit Failure: ${reason}`);
    return [buildFailClosedResult('canonical_dispatch_reachability', reason, now)];
  }
}
