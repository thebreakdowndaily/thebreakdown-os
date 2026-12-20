import { createHash, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

/**
 * ─── Operational Health Check Engine ─────────────────────────────────────────
 *
 * Governing Document: AGENTS.md (Operating Doctrine - Platform Beta)
 *
 * Check Semantics:
 *  1. Liveness (?type=liveness):
 *     - Verifies that the application process is alive and responding.
 *     - Succeeds independently of database or external service availability.
 *  2. Readiness (?type=readiness, default):
 *     - Verifies that the process is responding AND required persistence
 *       dependencies can perform bounded read-only verification.
 *     - Fails closed (503 Service Unavailable, status: 'unhealthy') if persistence
 *       configuration is missing, invalid, or inaccessible.
 *     - Production readiness uses ONLY production configuration.
 *     - Staging readiness uses ONLY staging configuration.
 *     - Cross-environment database connections are strictly rejected.
 *     - Never writes synthetic newsroom or editorial data.
 *     - Requires valid HTTP 200 service-contract response from Supabase REST root (never 404).
 *
 * Subsystems Reporting:
 *  - Distinguishes: verified, degraded, unavailable, not_configured, not_checked.
 *  - Unverified subsystems are reported as 'not_checked', never claimed as 'operational'.
 *
 * Security & Disclosure:
 *  - Public response is minimal (status, check type, commitSha, timestamp).
 *  - Detailed subsystem diagnostics require authorization via x-monitoring-secret,
 *    CRON_SECRET, or SUPABASE_SERVICE_ROLE_KEY (or local test runner).
 */

export type SubsystemHealthState =
  | 'verified'
  | 'degraded'
  | 'unavailable'
  | 'not_configured'
  | 'not_checked';

export interface SubsystemStatus {
  domainRegistry: SubsystemHealthState;
  projectionEngine: SubsystemHealthState;
  editorialState: SubsystemHealthState;
  researchPlatform: SubsystemHealthState;
  persistence: SubsystemHealthState;
}

export type PersistenceDiagnosticCategory =
  | 'ok'
  | 'config_missing'
  | 'cross_env_blocked'
  | 'unexpected_status'
  | 'unexpected_content_type'
  | 'timeout'
  | 'network';

export type PersistenceProbeTarget = 'openapi_root' | 'public_table_read';

export type SupabaseKeyFamily =
  | 'legacy_service_jwt'
  | 'legacy_anon_jwt'
  | 'legacy_jwt'
  | 'sb_secret'
  | 'sb_publishable'
  | 'unknown';

export interface PersistenceProbeResult {
  state: SubsystemHealthState;
  category: PersistenceDiagnosticCategory;
  probeTarget?: PersistenceProbeTarget;
  upstreamStatus?: number;
  upstreamContentType?: string;
  upstreamErrorCode?: string;
}

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/i;
const PUBLIC_READINESS_TABLE_PATH = '/rest/v1/stories?select=slug&limit=1';

/**
 * Classifies a Supabase API key by prefix and (for legacy JWTs only) the
 * payload `role` claim without validating signatures or logging key material.
 */
export function classifySupabaseKeyFamily(key: string): SupabaseKeyFamily {
  const trimmed = key.trim();
  if (trimmed.startsWith('sb_secret_')) return 'sb_secret';
  if (trimmed.startsWith('sb_publishable_')) return 'sb_publishable';
  const parts = trimmed.split('.');
  if (trimmed.startsWith('eyJ') && parts.length === 3) {
    try {
      const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
      const payload = JSON.parse(payloadJson) as { role?: unknown };
      if (payload.role === 'service_role') return 'legacy_service_jwt';
      if (payload.role === 'anon') return 'legacy_anon_jwt';
    } catch {
      // Unparseable payload falls through to generic legacy_jwt.
    }
    return 'legacy_jwt';
  }
  return 'unknown';
}

export function buildSupabaseProbeRequest(
  baseUrl: string,
  key: string,
): { url: string; headers: Record<string, string>; probeTarget: PersistenceProbeTarget } {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const keyFamily = classifySupabaseKeyFamily(key);

  if (keyFamily === 'sb_secret') {
    return {
      url: `${cleanBase}/rest/v1/`,
      headers: {
        apikey: key,
        Accept: 'application/openapi+json, application/json',
      },
      probeTarget: 'openapi_root',
    };
  }

  if (keyFamily === 'sb_publishable') {
    return {
      url: `${cleanBase}${PUBLIC_READINESS_TABLE_PATH}`,
      headers: {
        apikey: key,
        Accept: 'application/json',
      },
      probeTarget: 'public_table_read',
    };
  }

  if (keyFamily === 'legacy_anon_jwt') {
    return {
      url: `${cleanBase}${PUBLIC_READINESS_TABLE_PATH}`,
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      probeTarget: 'public_table_read',
    };
  }

  return {
    url: `${cleanBase}/rest/v1/`,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Accept: 'application/openapi+json, application/json',
    },
    probeTarget: 'openapi_root',
  };
}

function sanitizeContentType(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase();
  if (!mediaType || mediaType.length > 80) return undefined;
  return mediaType;
}

function sanitizeErrorCode(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return SAFE_ERROR_CODE_RE.test(trimmed) ? trimmed : undefined;
}

const KNOWN_PROD_SUPABASE_REF = 'mskyhaunnlwtwvsqcmav';
const KNOWN_STAGING_SUPABASE_REF = 'lvfovvidtowadmnggzzf';

export function isProdSupabaseHost(url?: string): boolean {
  if (!url) return false;
  return url.includes(KNOWN_PROD_SUPABASE_REF) || url.includes(`db.${KNOWN_PROD_SUPABASE_REF}.supabase.co`);
}

export function isStagingSupabaseHost(url?: string): boolean {
  if (!url) return false;
  return url.includes(KNOWN_STAGING_SUPABASE_REF) || url.includes('staging') || url.includes(`db.${KNOWN_STAGING_SUPABASE_REF}.supabase.co`);
}

export function isProductionHost(host?: string): boolean {
  if (!host) return false;
  return host.includes('thebreakdown.in') || host.includes('thebreakdown.org');
}

export function isStagingHost(host?: string): boolean {
  if (!host) return false;
  return host.includes('thebreakdown-os-staging') || host.includes('staging');
}

export type TargetEnvironment = 'production' | 'staging' | 'development' | 'test';

export function resolveEnvironment(req?: Request): TargetEnvironment {
  // 1. Trusted platform deployment configuration ALWAYS takes absolute precedence.
  // External callers must never be able to manipulate environment routing via headers.
  if (process.env.VERCEL_ENV === 'production' || process.env.APP_ENV === 'production') {
    return 'production';
  }
  if (process.env.VERCEL_ENV === 'preview' || process.env.APP_ENV === 'staging') {
    return 'staging';
  }

  // 2. Explicit target environment variables (e.g. CI / build scripts)
  if (process.env.TARGET_ENV === 'production' || process.env.TEST_TARGET_ENV === 'production') {
    return 'production';
  }
  if (process.env.TARGET_ENV === 'staging' || process.env.TEST_TARGET_ENV === 'staging') {
    return 'staging';
  }

  // 3. For local development or unit test requests without platform env vars,
  // inspect ONLY the validated canonical request URL hostname (never untrusted x-forwarded-host).
  if (req) {
    try {
      const url = new URL(req.url);
      const host = url.hostname.toLowerCase();
      if (isStagingHost(host)) return 'staging';
      if (isProductionHost(host)) return 'production';
    } catch {
      // ignore invalid URL
    }
  }

  if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
    return 'test';
  }
  return (process.env.NODE_ENV as TargetEnvironment) || 'development';
}

export async function probePersistenceDiagnostics(req?: Request): Promise<PersistenceProbeResult> {
  const env = resolveEnvironment(req);
  let sbUrl = '';
  let sbKey = '';

  if (env === 'production') {
    // Production readiness must use only production configuration.
    // Cross-environment fallbacks to staging variables are strictly prohibited.
    sbUrl = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    sbKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      '';

    if (!sbUrl || !sbKey || sbUrl === 'https://dummy.supabase.co') {
      return { state: 'not_configured', category: 'config_missing' };
    }

    // A staging database cannot satisfy production readiness
    if (isStagingSupabaseHost(sbUrl)) {
      return { state: 'degraded', category: 'cross_env_blocked' };
    }
  } else if (env === 'staging') {
    // Staging readiness must use only staging configuration.
    // Cross-environment fallbacks to production variables are strictly prohibited.
    sbUrl =
      process.env.STAGING_SUPABASE_URL ||
      (process.env.VERCEL_ENV === 'preview' ? process.env.NEXT_PUBLIC_SUPABASE_URL : '') ||
      '';
    sbKey =
      process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY ||
      (process.env.VERCEL_ENV === 'preview'
        ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
        : '') ||
      '';

    if (!sbUrl || !sbKey || sbUrl === 'https://dummy.supabase.co') {
      return { state: 'not_configured', category: 'config_missing' };
    }

    // A production database cannot satisfy staging readiness
    if (isProdSupabaseHost(sbUrl)) {
      return { state: 'degraded', category: 'cross_env_blocked' };
    }
  } else {
    // Test or local development
    sbUrl =
      process.env.SUPABASE_URL ||
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      process.env.STAGING_SUPABASE_URL ||
      '';
    sbKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY ||
      '';

    if (!sbUrl || !sbKey || sbUrl === 'https://dummy.supabase.co') {
      return { state: 'not_configured', category: 'config_missing' };
    }
  }

  const probe = buildSupabaseProbeRequest(sbUrl, sbKey);
  try {
    const res = await fetch(probe.url, {
      method: 'GET',
      headers: probe.headers,
      signal: AbortSignal.timeout(3000),
    });

    const upstreamContentType = sanitizeContentType(res.headers.get('content-type'));
    const upstreamErrorCode = sanitizeErrorCode(res.headers.get('sb-error-code'));

    // Accept only responses that establish the expected dependency health under the actual configured service contract.
    // HTTP 404 does NOT establish dependency health.
    if (res.status === 200) {
      if (upstreamContentType && (upstreamContentType.includes('json') || upstreamContentType.includes('openapi'))) {
        return {
          state: 'verified',
          category: 'ok',
          probeTarget: probe.probeTarget,
          upstreamStatus: 200,
          upstreamContentType,
        };
      }
      return {
        state: 'degraded',
        category: 'unexpected_content_type',
        probeTarget: probe.probeTarget,
        upstreamStatus: 200,
        ...(upstreamContentType ? { upstreamContentType } : {}),
        ...(upstreamErrorCode ? { upstreamErrorCode } : {}),
      };
    }

    return {
      state: 'degraded',
      category: 'unexpected_status',
      probeTarget: probe.probeTarget,
      upstreamStatus: res.status,
      ...(upstreamContentType ? { upstreamContentType } : {}),
      ...(upstreamErrorCode ? { upstreamErrorCode } : {}),
    };
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      state: 'unavailable',
      category: isTimeout ? 'timeout' : 'network',
      probeTarget: probe.probeTarget,
    };
  }
}

export async function probePersistenceReadiness(req?: Request): Promise<SubsystemHealthState> {
  const result = await probePersistenceDiagnostics(req);
  return result.state;
}

function timingSafeSecretEquals(candidate: string, secret: string): boolean {
  if (!candidate || !secret) return false;
  const candidateDigest = createHash('sha256').update(candidate).digest();
  const secretDigest = createHash('sha256').update(secret).digest();
  return timingSafeEqual(candidateDigest, secretDigest);
}

export function isAuthorizedMonitoring(req?: Request | NextRequest): boolean {
  if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
    return true;
  }
  if (!req) return false;

  const authHeader = req.headers.get('authorization') || '';
  const monitorHeader = req.headers.get('x-monitoring-secret') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : '';

  const validSecrets = [
    process.env.HEALTH_CHECK_SECRET,
    process.env.CRON_SECRET,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY,
  ].filter((s): s is string => Boolean(s));

  if (validSecrets.length === 0) return false;

  let matched = false;
  for (const secret of validSecrets) {
    if (timingSafeSecretEquals(monitorHeader, secret)) matched = true;
    if (timingSafeSecretEquals(token, secret)) matched = true;
  }
  return matched;
}

export async function handleHealthCheck(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const checkType = url.searchParams.get('type') || 'readiness';

  const commitSha =
    process.env.VERCEL_GIT_COMMIT_SHA ||
    process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ||
    'local';

  // 1. Liveness Check: process responsiveness independent of database
  if (checkType === 'liveness') {
    const livenessData: Record<string, unknown> = {
      status: 'live',
      check: 'liveness',
      commitSha,
      timestamp: new Date().toISOString(),
    };

    if (isAuthorizedMonitoring(request)) {
      livenessData.uptimeSeconds = Math.floor(process.uptime());
    }

    return NextResponse.json(livenessData, {
      status: 200,
      headers: {
        'Cache-Control': 'no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  // 2. Readiness Check: process responsiveness + verified persistence dependency
  const persistenceResult = await probePersistenceDiagnostics(request);
  const persistenceStatus = persistenceResult.state;
  // Readiness fails closed: MUST be 'verified' to return healthy 200.
  const isHealthy = persistenceStatus === 'verified';

  const baseResponse: Record<string, unknown> = {
    status: isHealthy ? 'healthy' : 'unhealthy',
    check: 'readiness',
    commitSha,
    timestamp: new Date().toISOString(),
  };

  // Detailed diagnostics for authorized monitoring / tests
  if (isAuthorizedMonitoring(request)) {
    const subsystems: SubsystemStatus = {
      domainRegistry: 'not_checked',
      projectionEngine: 'not_checked',
      editorialState: 'not_checked',
      researchPlatform: 'not_checked',
      persistence: persistenceStatus,
    };

    baseResponse.environment = resolveEnvironment(request);
    baseResponse.subsystems = subsystems;
    baseResponse.persistenceDiagnostics = {
      category: persistenceResult.category,
      ...(persistenceResult.probeTarget
        ? { probeTarget: persistenceResult.probeTarget }
        : {}),
      ...(persistenceResult.upstreamStatus !== undefined
        ? { upstreamStatus: persistenceResult.upstreamStatus }
        : {}),
      ...(persistenceResult.upstreamContentType
        ? { upstreamContentType: persistenceResult.upstreamContentType }
        : {}),
      ...(persistenceResult.upstreamErrorCode
        ? { upstreamErrorCode: persistenceResult.upstreamErrorCode }
        : {}),
    };
    baseResponse.uptimeSeconds = Math.floor(process.uptime());
    baseResponse.version = '1.0.0-beta';
  }

  return NextResponse.json(baseResponse, {
    status: isHealthy ? 200 : 503,
    headers: {
      'Cache-Control': 'no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
