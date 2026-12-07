import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { publishDueStories } from '@/services/editorial/schedule-cf';
import worker from '@/workers/scheduled-publish/index';

describe('Issue #91: Scheduled publishing fail-closed & canonical contract', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('fails closed when CRON_SECRET is missing', async () => {
    const res = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: '' });
    expect(res).toHaveLength(1);
    expect(res[0].passed).toBe(false);
    expect(res[0].checks[0].name).toBe('canonical_cron_secret');
  });

  it('fails closed when APP_URL is missing or non-HTTPS', async () => {
    const missing = await publishDueStories({ APP_URL: '', CRON_SECRET: 'secret' });
    expect(missing[0].passed).toBe(false);
    expect(missing[0].checks[0].name).toBe('canonical_app_url');

    const insecure = await publishDueStories({ APP_URL: 'http://thebreakdown.in', CRON_SECRET: 'secret' });
    expect(insecure[0].passed).toBe(false);
    expect(insecure[0].checks[0].name).toBe('canonical_app_url');
  });

  it('fails closed on HTTP 500, network error, invalid JSON, and unexpected JSON shape', async () => {
    globalThis.fetch = async () => new Response('err', { status: 500 });
    const httpErr = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'secret' });
    expect(httpErr[0].passed).toBe(false);
    expect(httpErr[0].checks[0].name).toBe('canonical_dispatch_response');

    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const netErr = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'secret' });
    expect(netErr[0].passed).toBe(false);
    expect(netErr[0].checks[0].name).toBe('canonical_dispatch_reachability');

    globalThis.fetch = async () => new Response('not-json', { status: 200 });
    const badJson = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'secret' });
    expect(badJson[0].passed).toBe(false);
    expect(badJson[0].checks[0].name).toBe('canonical_dispatch_response');

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
    const badShape = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'secret' });
    expect(badShape[0].passed).toBe(false);
    expect(badShape[0].checks[0].name).toBe('canonical_dispatch_response');
  });

  it('handles canonical /api/editorial/publish-due summary shape without throwing in worker.scheduled()', async () => {
    globalThis.fetch = async (input) => {
      expect(String(input)).toBe('https://thebreakdown.in/api/editorial/publish-due');
      return new Response(
        JSON.stringify({
          ok: true,
          results: [
            { storyId: 'story-1', passed: true, checksCount: 14, failedChecks: [] },
            { storyId: 'story-2', passed: false, checksCount: 14, failedChecks: ['editorial_review'] },
          ],
        }),
        { status: 200 },
      );
    };

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await worker.scheduled(
      { cron: '0 * * * *', scheduledTime: Date.now() },
      { APP_URL: 'https://thebreakdown.in/extra-path', CRON_SECRET: 'secret' },
      { waitUntil: () => {}, passThroughOnException: () => {} },
    );

    expect(errSpy).not.toHaveBeenCalled();
    const completeCall = logSpy.mock.calls.find(([msg]) => String(msg).includes('editorial.publish_due.complete'));
    expect(completeCall).toBeDefined();
    const payload = JSON.parse(String(completeCall![0]));
    expect(payload.published).toBe(1);
    expect(payload.blocked).toBe(1);
    expect(payload.details[1].failedChecks).toEqual(['editorial_review']);
  });

  it('keeps SUPABASE_SERVICE_ROLE_KEY and CRON_SECRET out of wrangler.toml [vars] and has no DB fallback', () => {
    const toml = fs.readFileSync(path.resolve(process.cwd(), 'workers/scheduled-publish/wrangler.toml'), 'utf8');
    expect(toml).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
    expect(toml).not.toMatch(/^\s*CRON_SECRET\s*=/m);

    const workerSrc = fs.readFileSync(path.resolve(process.cwd(), 'workers/scheduled-publish/index.ts'), 'utf8');
    expect(workerSrc).not.toContain('SUPABASE_SERVICE_ROLE_KEY');

    const scheduleCfSrc = fs.readFileSync(path.resolve(process.cwd(), 'services/editorial/schedule-cf.ts'), 'utf8');
    expect(scheduleCfSrc).not.toMatch(/\bfn_publish_story_with_audit\s*\(/);
    expect(scheduleCfSrc).not.toMatch(/\bfn_claim_due_schedule_entry\s*\(/);
  });

  it('fails closed on malformed checks, malformed failedChecks, invalid checksCount, and inconsistent payloads', async () => {
    const badPayloads = [
      { results: [{ storyId: 's1', passed: false, checks: 'not-an-array' }] },
      { results: [{ storyId: 's1', passed: false, checks: [{ name: '', passed: false }] }] },
      { results: [{ storyId: 's1', passed: false, failedChecks: 'not-an-array' }] },
      { results: [{ storyId: 's1', passed: false, failedChecks: [123] }] },
      { results: [{ storyId: 's1', passed: true, checksCount: -1, failedChecks: [] }] },
      { results: [{ storyId: 's1', passed: true, checksCount: 1, failedChecks: ['editorial_review'] }] },
      { results: [{ storyId: 's1', passed: false, checksCount: 1, failedChecks: [] }] },
    ];

    for (const payload of badPayloads) {
      globalThis.fetch = async () => new Response(JSON.stringify(payload), { status: 200 });
      const res = await publishDueStories({ APP_URL: 'https://thebreakdown.in', CRON_SECRET: 'secret' });
      expect(res).toHaveLength(1);
      expect(res[0].passed).toBe(false);
      expect(res[0].checks[0].name).toBe('canonical_dispatch_response');
    }
  });

  it('matches canonical /api/editorial/publish-due GET authorization contract (500/401/200)', async () => {
    const { NextRequest } = await import('next/server');
    const scheduleMod = await import('@/services/editorial/schedule');
    vi.spyOn(scheduleMod, 'validateAndPublishDueStories').mockResolvedValue([]);

    const { GET } = await import('@/app/api/editorial/publish-due/route');
    const prevSecret = process.env.CRON_SECRET;

    try {
      delete process.env.CRON_SECRET;
      const res500 = await GET(new NextRequest('https://thebreakdown.in/api/editorial/publish-due'));
      expect(res500.status).toBe(500);

      process.env.CRON_SECRET = 'test';
      const res401 = await GET(
        new NextRequest('https://thebreakdown.in/api/editorial/publish-due', {
          headers: { Authorization: 'Bearer wrong-secret' },
        }),
      );
      expect(res401.status).toBe(401);

      globalThis.fetch = async (input, init) => {
        const req = new NextRequest(String(input), { headers: init?.headers });
        return GET(req);
      };
      const workerRes = await publishDueStories({
        APP_URL: 'https://thebreakdown.in',
        CRON_SECRET: 'test',
      });
      expect(workerRes).toEqual([]);
    } finally {
      if (prevSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevSecret;
    }
  });
});
