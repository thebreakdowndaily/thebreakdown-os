import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decodeJwtProjectRef,
  extractSupabaseProjectRef,
  hasServerSupabaseConfig,
  resolveServerSupabaseConfig,
  setServiceClient,
} from '@/supabase/client';
import { DistributedRateLimiter } from '@/features/rate-limiting/limiter';

function makeSyntheticProjectToken(ref: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ ref, role: 'service_role' })).toString('base64url');
  return `${header}.${payload}.synthetic_test_signature_only`;
}

const ENV_KEYS = [
  'VERCEL_ENV',
  'APP_ENV',
  'TARGET_ENV',
  'NODE_ENV',
  'STAGING_SUPABASE_URL',
  'STAGING_SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'NEXT_PHASE',
] as const;

describe('Server Supabase Credential & Cross-Environment Resolution', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    setServiceClient(null);
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    setServiceClient(null);
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedEnv[k];
      }
    }
    vi.unstubAllGlobals();
  });

  it('extracts project refs from standard and db Supabase URLs cleanly', () => {
    expect(extractSupabaseProjectRef('https://lvfovvidtowadmnggzzf.supabase.co')).toBe('lvfovvidtowadmnggzzf');
    expect(extractSupabaseProjectRef('https://db.mskyhaunnlwtwvsqcmav.supabase.co')).toBe('mskyhaunnlwtwvsqcmav');
    expect(extractSupabaseProjectRef('http://localhost:54321')).toBeNull();
  });

  it('decodes project ref from synthetic 3-part tokens safely', () => {
    const token = makeSyntheticProjectToken('lvfovvidtowadmnggzzf');
    expect(decodeJwtProjectRef(token)).toBe('lvfovvidtowadmnggzzf');
    expect(decodeJwtProjectRef('not-a-jwt')).toBeNull();
  });

  it('prefers STAGING_SUPABASE_URL and STAGING_SUPABASE_SERVICE_ROLE_KEY in Vercel Preview even when SUPABASE_SERVICE_ROLE_KEY is mismatched', () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.NODE_ENV = 'production';
    process.env.STAGING_SUPABASE_URL = 'https://lvfovvidtowadmnggzzf.supabase.co';
    process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('lvfovvidtowadmnggzzf');
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://lvfovvidtowadmnggzzf.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('mskyhaunnlwtwvsqcmav');

    const cfg = resolveServerSupabaseConfig();
    expect(cfg.environment).toBe('staging');
    expect(cfg.url).toBe('https://lvfovvidtowadmnggzzf.supabase.co');
    expect(cfg.serviceRoleKey).toBe(process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY);
    expect(cfg.projectRef).toBe('lvfovvidtowadmnggzzf');
    expect(cfg.isMockFallback).toBe(false);
    expect(hasServerSupabaseConfig()).toBe(true);
  });

  it('fails closed without exposing tokens when Preview has mismatched project ref and no valid staging key', () => {
    const mismatchedKey = makeSyntheticProjectToken('otherprojectref123456');
    process.env.VERCEL_ENV = 'preview';
    process.env.NODE_ENV = 'production';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://lvfovvidtowadmnggzzf.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = mismatchedKey;

    let thrownMessage = '';
    try {
      resolveServerSupabaseConfig();
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }

    expect(thrownMessage).toContain('mismatch');
    expect(thrownMessage).toContain('lvfovvidtowadmnggzzf');
    expect(thrownMessage).not.toContain('synthetic_test_signature_only');
    expect(thrownMessage).not.toContain(mismatchedKey);
    expect(hasServerSupabaseConfig()).toBe(false);
  });

  it('rejects production Supabase URL or key in Preview / Staging runtime', () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.STAGING_SUPABASE_URL = 'https://mskyhaunnlwtwvsqcmav.supabase.co';
    process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('mskyhaunnlwtwvsqcmav');

    expect(() => resolveServerSupabaseConfig()).toThrow(/Cross-environment configuration error/);
  });

  it('uses strict production credentials in VERCEL_ENV=production and ignores staging overrides', () => {
    process.env.VERCEL_ENV = 'production';
    process.env.NODE_ENV = 'production';
    process.env.STAGING_SUPABASE_URL = 'https://lvfovvidtowadmnggzzf.supabase.co';
    process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('lvfovvidtowadmnggzzf');
    process.env.SUPABASE_URL = 'https://mskyhaunnlwtwvsqcmav.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('mskyhaunnlwtwvsqcmav');

    const cfg = resolveServerSupabaseConfig();
    expect(cfg.environment).toBe('production');
    expect(cfg.url).toBe('https://mskyhaunnlwtwvsqcmav.supabase.co');
    expect(cfg.serviceRoleKey).toBe(process.env.SUPABASE_SERVICE_ROLE_KEY);
    expect(cfg.projectRef).toBe('mskyhaunnlwtwvsqcmav');
    expect(cfg.isMockFallback).toBe(false);
  });

  it('rejects staging credentials inside VERCEL_ENV=production runtime', () => {
    process.env.VERCEL_ENV = 'production';
    process.env.NODE_ENV = 'production';
    process.env.SUPABASE_URL = 'https://mskyhaunnlwtwvsqcmav.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('lvfovvidtowadmnggzzf');

    expect(() => resolveServerSupabaseConfig()).toThrow(/Cross-environment configuration error/);
  });

  it('configures DistributedRateLimiter with postgres store in Vercel Preview using STAGING_SUPABASE_*', () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.NODE_ENV = 'production';
    process.env.STAGING_SUPABASE_URL = 'https://lvfovvidtowadmnggzzf.supabase.co';
    process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY = makeSyntheticProjectToken('lvfovvidtowadmnggzzf');

    const limiter = new DistributedRateLimiter();
    expect(limiter.getStoreName()).toBe('postgres');
  });

  it('forbids resolveServerSupabaseConfig() execution in browser environments', () => {
    vi.stubGlobal('window', {});
    expect(() => resolveServerSupabaseConfig()).toThrow(/forbidden in client\/browser/i);
  });
});
