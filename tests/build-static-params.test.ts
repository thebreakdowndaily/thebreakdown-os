import { afterEach, describe, expect, it, vi } from 'vitest';
import { safeBuildStaticParams } from '../lib/isr/static-params';

describe('safeBuildStaticParams', () => {
  const origProvider = process.env.DATA_PROVIDER;

  afterEach(() => {
    if (origProvider === undefined) delete process.env.DATA_PROVIDER;
    else process.env.DATA_PROVIDER = origProvider;
    vi.restoreAllMocks();
  });

  it('returns loader slugs when loader succeeds', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const result = await safeBuildStaticParams('/entity/[slug]', async () => [{ slug: 'rbi' }]);
    expect(result).toEqual([{ slug: 'rbi' }]);
  });

  it('returns [] with build warning when DATA_PROVIDER=supabase and Supabase throws 402 quota error', async () => {
    process.env.DATA_PROVIDER = 'supabase';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await safeBuildStaticParams('/entity/[slug]', async () => {
      throw new Error('exceed_egress_quota');
    });
    expect(result).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('/entity/[slug]'));
  });

  it('propagates errors when DATA_PROVIDER is not supabase', async () => {
    process.env.DATA_PROVIDER = 'memory';
    await expect(
      safeBuildStaticParams('/topic/[slug]', async () => {
        throw new Error('unexpected memory seed error');
      }),
    ).rejects.toThrow('unexpected memory seed error');
  });
});
