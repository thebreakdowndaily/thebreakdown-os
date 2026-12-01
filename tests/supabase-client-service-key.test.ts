import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getServiceClient, setServiceClient } from '../supabase/client';

const ENV_KEYS = [
  'NODE_ENV',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const;

type EnvSnapshot = Partial<Record<(typeof ENV_KEYS)[number], string>>;

let previousEnv: EnvSnapshot = {};

function restoreEnv(snapshot: EnvSnapshot) {
  for (const key of ENV_KEYS) {
    const value = snapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('Supabase service client configuration', () => {
  beforeEach(() => {
    previousEnv = Object.fromEntries(
      ENV_KEYS.map((key) => [key, process.env[key]])
    ) as EnvSnapshot;

    setServiceClient(null);
    process.env.NODE_ENV = 'test';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'test-anon-key-long-enough-for-config-validation';
    delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  afterEach(() => {
    setServiceClient(null);
    restoreEnv(previousEnv);
  });

  it.each([undefined, '', '   '])(
    'fails closed when SUPABASE_SERVICE_ROLE_KEY is %s',
    (key) => {
      if (key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = key;

      expect(() => getServiceClient()).toThrow(
        'SUPABASE_SERVICE_ROLE_KEY is required for privileged server-side database operations.'
      );
    }
  );

  it('constructs a service client when the key is configured', () => {
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';

    expect(getServiceClient()).toBeDefined();
  });
});
