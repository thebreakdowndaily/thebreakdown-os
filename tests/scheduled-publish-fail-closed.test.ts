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

  it('keeps SUPABASE_SERVICE_ROLE_KEY and CRON_SECRET out of wrangler.toml [vars]', () => {
    const toml = fs.readFileSync(path.resolve(process.cwd(), 'workers/scheduled-publish/wrangler.toml'), 'utf8');
    expect(toml).not.toContain('SUPABASE_SERVICE_ROLE_KEY');
    expect(toml).not.toMatch(/^\s*CRON_SECRET\s*=/m);
  });
});
