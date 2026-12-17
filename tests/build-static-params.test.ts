import { afterEach, describe, expect, it, vi } from 'vitest';
import { classifyBuildStaticParamsError, safeBuildStaticParams } from '../lib/isr/static-params';

describe('safeBuildStaticParams & classifyBuildStaticParamsError', () => {
  const origProvider = process.env.DATA_PROVIDER;

  afterEach(() => {
    if (origProvider === undefined) delete process.env.DATA_PROVIDER;
    else process.env.DATA_PROVIDER = origProvider;
    vi.restoreAllMocks();
  });

  it('1. returns loader slugs when Supabase query succeeds', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const result = await safeBuildStaticParams('/entity/[slug]', async () => [{ slug: 'rbi' }]);
    expect(result).toEqual([{ slug: 'rbi' }]);
  });

  it('2. returns [] with sanitized warning on HTTP 402 quota restriction (gateway JSON & status shapes)', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Shape A: PostgREST/Kong parsed JSON body thrown by repository (`if (error) throw error`)
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw {
          code: 'exceed_egress_quota',
          message:
            'Service for this project is restricted due to the following violations: exceed_egress_quota. Bearer secret-token-should-never-appear',
        };
      }),
    ).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('[build] Skipping generateStaticParams pre-warm for /entity/[slug]: http_402_quota_restricted');
    expect(warnSpy.mock.calls[0]?.[0]).not.toContain('secret-token');

    // Shape B: Error with explicit HTTP status 402
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw Object.assign(new Error('Payment Required'), { status: 402 });
      }),
    ).resolves.toEqual([]);
  });

  it('3. returns [] on HTTP 429 rate limiting', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      safeBuildStaticParams('/story/[slug]', async () => {
        throw { status: 429, code: 'over_request_rate_limit', message: 'Too many requests' };
      }),
    ).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('[build] Skipping generateStaticParams pre-warm for /story/[slug]: http_429_rate_limited');
  });

  it('4. returns [] on HTTP 503 upstream failure', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      safeBuildStaticParams('/fix/[slug]', async () => {
        throw { status: 503, message: 'Service Unavailable' };
      }),
    ).resolves.toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith('[build] Skipping generateStaticParams pre-warm for /fix/[slug]: http_503_upstream_error');

    await expect(
      safeBuildStaticParams('/fix/[slug]', async () => {
        throw { message: 'Service Unavailable' };
      }),
    ).resolves.toEqual([]);
  });

  it('5. returns [] on recognized network connection failures (fetch cause & postgrest-js FetchError)', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // Node undici fetch TypeError with ECONNRESET cause
    await expect(
      safeBuildStaticParams('/investigation/[slug]', async () => {
        const netErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        throw new TypeError('fetch failed', { cause: netErr });
      }),
    ).resolves.toEqual([]);

    // @supabase/postgrest-js wrapped fetch failure object
    await expect(
      safeBuildStaticParams('/story/[slug]', async () => {
        throw {
          message: 'TypeError: fetch failed',
          details: 'TypeError: fetch failed\n    at node:internal/deps/undici',
          hint: '',
          code: '',
        };
      }),
    ).resolves.toEqual([]);

    // ETIMEDOUT
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }),
    ).resolves.toEqual([]);

    expect(warnSpy).toHaveBeenCalled();
  });

  it('6. rethrows HTTP 401/403 authentication and authorization failures', async () => {
    process.env.DATA_PROVIDER = 'supabase';

    const err401 = { status: 401, code: 'PGRST301', message: 'JWT expired' };
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw err401;
      }),
    ).rejects.toBe(err401);

    const err403 = Object.assign(new Error('permission denied for table entities'), {
      status: 403,
      code: '42501',
    });
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw err403;
      }),
    ).rejects.toBe(err403);
  });

  it('7. rethrows missing relation/table errors (Postgres 42P01 & PostgREST PGRST205)', async () => {
    process.env.DATA_PROVIDER = 'supabase';

    const pgMissingTable = {
      code: '42P01',
      details: null,
      hint: null,
      message: 'relation "public.entities" does not exist',
    };
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw pgMissingTable;
      }),
    ).rejects.toBe(pgMissingTable);

    const pgrstSchemaCache = {
      code: 'PGRST205',
      details: null,
      hint: "Perhaps you meant the table 'public.stories'",
      message: "Could not find the table 'public.story_missing' in the schema cache",
    };
    await expect(
      safeBuildStaticParams('/story/[slug]', async () => {
        throw pgrstSchemaCache;
      }),
    ).rejects.toBe(pgrstSchemaCache);
  });

  it('8. rethrows invalid query / HTTP 400 / missing column errors', async () => {
    process.env.DATA_PROVIDER = 'supabase';

    const badColumn = {
      code: '42703',
      status: 400,
      message: 'column stories.publish_at does not exist',
    };
    await expect(
      safeBuildStaticParams('/story/[slug]', async () => {
        throw badColumn;
      }),
    ).rejects.toBe(badColumn);

    const pgrstParse = {
      code: 'PGRST100',
      status: 400,
      message: 'failed to parse select parameter',
    };
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw pgrstParse;
      }),
    ).rejects.toBe(pgrstParse);
  });

  it('9. rethrows unexpected programming and unrecognized application errors', async () => {
    process.env.DATA_PROVIDER = 'supabase';

    const typeBug = new TypeError("Cannot read properties of undefined (reading 'map')");
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw typeBug;
      }),
    ).rejects.toBe(typeBug);

    const unexpected = new Error('Unexpected malformed JSON payload invariant');
    await expect(
      safeBuildStaticParams('/fix/[slug]', async () => {
        throw unexpected;
      }),
    ).rejects.toBe(unexpected);

    expect(classifyBuildStaticParamsError({ foo: 'bar' }).transient).toBe(false);
  });

  it('10. continues to propagate all errors when DATA_PROVIDER is memory', async () => {
    process.env.DATA_PROVIDER = 'memory';
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw Object.assign(new Error('exceed_egress_quota'), { status: 402, code: 'exceed_egress_quota' });
      }),
    ).rejects.toThrow('exceed_egress_quota');
  });

  it('11. fails closed on bare HTTP 500 application/SQL internal errors while allowing 502/504 gateway fallbacks', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const app500 = { status: 500, message: 'Internal Server Error' };
    expect(classifyBuildStaticParamsError(app500)).toEqual({
      transient: false,
      reason: 'http_500_internal_error',
    });
    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw app500;
      }),
    ).rejects.toBe(app500);

    await expect(
      safeBuildStaticParams('/entity/[slug]', async () => {
        throw { status: 502, message: 'Bad Gateway' };
      }),
    ).resolves.toEqual([]);
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw { status: 504, message: 'Gateway Timeout' };
      }),
    ).resolves.toEqual([]);
  });
});
