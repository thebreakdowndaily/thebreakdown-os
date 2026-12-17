/**
 * Editorial Calendar — Publishing Cron Job
 *
 * Governing document: AGENTS.md (Editorial Calendar + Autonomous Weekly Publishing)
 *
 * Triggered hourly by the deployment platform's cron mechanism.
 * Validates due stories and publishes them if they pass the gate.
 * Every gate check is logged. Every failure is blocked.
 *
 * SECURITY: CRON_SECRET must be set. The endpoint is fully protected
 * by a shared secret. Without the correct Bearer token, all requests
 * are rejected with 401.
 *
 * RUNTIME NOTE: This Next.js endpoint runs on the application's production host.
 * The optional Cloudflare Cron Worker dispatches here; this endpoint remains the
 * sole authority for publication. Use the separate read-only preflight route for
 * connectivity checks. Never call this live endpoint as a health probe.
 */

import { NextRequest, NextResponse } from 'next/server';
import { validateAndPublishDueStories } from '@/services/editorial/schedule';
import { classifySupabaseError } from '@/lib/resilience/db-circuit-breaker';
import { PRIVATE_NO_STORE_HEADER } from '@/lib/infrastructure/cache-policy';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: NextRequest) {
  // MANDATORY: CRON_SECRET must be set in the environment.
  // If not set, the endpoint is fully locked down — no requests accepted.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error('[Editorial Cron] CRON_SECRET not configured — rejecting all requests');
    return NextResponse.json(
      { error: 'Server misconfiguration: CRON_SECRET not set' },
      { status: 500 },
    );
  }

  // Verify this is a legitimate cron request via Bearer token
  const authHeader = request.headers.get('authorization');
  if (authHeader !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const results = await validateAndPublishDueStories();

    const gatePassed = results.filter(r => r.passed).length;
    const blocked = results.filter(r => !r.passed).length;

    return NextResponse.json({
      ok: true,
      mode: 'live',
      dryRun: false,
      timestamp: new Date().toISOString(),
      totalChecked: results.length,
      gatePassed,
      blocked,
      results: results.map(r => ({
        storyId: r.storyId,
        passed: r.passed,
        checksCount: r.checks.length,
        failedChecks: r.checks.filter(c => !c.passed).map(c => c.name),
      })),
    });
  } catch (error) {
    const classification = classifySupabaseError(error);
    console.error('[Editorial Cron] Error:', classification.reason, error);
    if (classification.quotaRestricted) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Database quota temporarily restricted',
          code: classification.reason,
          timestamp: new Date().toISOString(),
        },
        {
          status: 402,
          headers: {
            'Retry-After': '60',
            'Cache-Control': PRIVATE_NO_STORE_HEADER,
          },
        },
      );
    }
    if (classification.transient) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Upstream data service temporarily unavailable',
          code: classification.reason,
          timestamp: new Date().toISOString(),
        },
        {
          status: 503,
          headers: {
            'Retry-After': '60',
            'Cache-Control': PRIVATE_NO_STORE_HEADER,
          },
        },
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      },
      { status: 500 },
    );
  }
}
