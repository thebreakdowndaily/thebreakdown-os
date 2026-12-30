/**
 * Production & Staging Edge Deployment Health Verification Script
 *
 * Governing Document: AGENTS.md (Operating Doctrine - Platform Beta)
 * Purpose:
 *  - Verifies live deployment health over HTTP/HTTPS.
 *  - Distinguishes liveness and readiness from edge SSO interception.
 *  - Enforces mandatory commit-SHA parity against the expected release revision.
 *  - Strictly classifies Vercel SSO redirects as PROTECTED_BUT_UNVERIFIED.
 *  - Fails closed with non-zero exit code if health verification fails.
 */

export interface HealthResponse {
  status: string;
  check?: string;
  timestamp: string;
  commitSha?: string;
  version?: string;
  subsystems?: Record<string, string>;
  persistenceDiagnostics?: {
    category: string;
    upstreamStatus?: number;
    upstreamContentType?: string;
    upstreamErrorCode?: string;
  };
  uptimeSeconds?: number;
}

export type DeploymentHealthState =
  | 'HEALTHY'
  | 'DEGRADED'
  | 'UNHEALTHY'
  | 'NOT_READY'
  | 'MISMATCHED_REVISION'
  | 'MISSING_REVISION'
  | 'PROTECTED_BUT_UNVERIFIED'
  | 'ERROR';

export interface VerificationOptions {
  baseUrl?: string;
  expectedCommit?: string;
  maxAttempts?: number;
  intervalMs?: number;
  timeoutMs?: number;
  checkCommitParity?: boolean;
  bypassToken?: string;
  monitoringSecret?: string;
}

export function parseArgs(args: string[]): VerificationOptions {
  const options: VerificationOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--url' && args[i + 1]) {
      options.baseUrl = args[++i];
    } else if (arg === '--commit' && args[i + 1]) {
      options.expectedCommit = args[++i];
      // Supplying --commit enables exact deployment-revision verification
      options.checkCommitParity = true;
    } else if (arg === '--attempts' && args[i + 1]) {
      options.maxAttempts = parseInt(args[++i], 10);
    } else if (arg === '--interval' && args[i + 1]) {
      options.intervalMs = parseInt(args[++i], 10) * 1000;
    } else if (arg === '--bypass-token' && args[i + 1]) {
      options.bypassToken = args[++i];
    } else if (arg === '--monitoring-secret' && args[i + 1]) {
      options.monitoringSecret = args[++i];
    } else if (arg === '--strict-commit') {
      options.checkCommitParity = true;
    }
  }
  return options;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const SAFE_DIAG_TOKEN_RE = /^[A-Z0-9_.:-]{1,64}$/i;
const ALLOWED_CONTENT_TYPES = new Set([
  'application/json',
  'application/openapi+json',
  'application/problem+json',
  'application/xml',
  'application/octet-stream',
  'application/javascript',
  'text/plain',
  'text/html',
  'text/xml',
  'text/javascript',
]);

function sanitizeContentType(raw: string | null): string {
  if (!raw) return 'none';
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase();
  if (!mediaType || mediaType.length > 64) return 'other';
  return ALLOWED_CONTENT_TYPES.has(mediaType) ? mediaType : 'other';
}

function sanitizeDiagToken(raw: unknown, maxLen = 64): string | undefined {
  if (typeof raw !== 'string' || !raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return SAFE_DIAG_TOKEN_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeHttpStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined;
  if (raw < 100 || raw > 599) return undefined;
  return raw;
}

function sanitizeSubsystems(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const safe: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const safeKey = sanitizeDiagToken(k, 48);
    const safeVal = sanitizeDiagToken(v, 32);
    if (safeKey && safeVal) {
      safe[safeKey] = safeVal;
    }
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function formatSafeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const safePath = parsed.pathname.replace(/[\r\n\t]/g, '').replace(/\/+$/, '');
    return `${parsed.origin}${safePath}`.substring(0, 128);
  } catch {
    return '[invalid-url]';
  }
}

function classifyNetworkError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'timeout';
    const code = (err as { cause?: { code?: unknown }; code?: unknown }).code ??
      (err as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === 'string') {
      if (code === 'ECONNREFUSED') return 'connection_refused';
      if (code === 'ECONNRESET') return 'connection_reset';
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns_error';
      if (code.startsWith('ERR_TLS') || code.includes('CERT')) return 'tls_error';
      if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
    }
  }
  return 'network_error';
}

function summarizeNonOkHeaders(res: Response): string {
  const parts: string[] = [`content-type=${sanitizeContentType(res.headers.get('content-type'))}`];
  const vercelId = sanitizeDiagToken(res.headers.get('x-vercel-id'), 48);
  const cfRay = sanitizeDiagToken(res.headers.get('cf-ray'), 32);
  if (vercelId) parts.push(`x-vercel-id=${vercelId}`);
  if (cfRay) parts.push(`cf-ray=${cfRay}`);
  return parts.join(', ');
}

export async function verifyDeployment(opts: VerificationOptions = {}): Promise<{
  success: boolean;
  state: DeploymentHealthState;
  health: HealthResponse;
  homepageStatus: number;
  newsroomRedirectStatus: number;
  hstsPresent: boolean;
}> {
  const baseUrl = (opts.baseUrl || process.env.DEPLOYMENT_URL || 'https://thebreakdown.in').replace(/\/+$/, '');
  const expectedCommit = opts.expectedCommit || process.env.EXPECTED_COMMIT_SHA || process.env.GITHUB_SHA;
  // If expectedCommit is supplied via opts or env, checkCommitParity is enabled
  const checkCommitParity = opts.checkCommitParity ?? Boolean(expectedCommit);
  const maxAttempts = opts.maxAttempts || 30;
  const intervalMs = opts.intervalMs || 10000;
  const timeoutMs = opts.timeoutMs || 15000;
  const bypassToken = opts.bypassToken || process.env.VERCEL_PROTECTION_BYPASS || process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  const monitoringSecret = opts.monitoringSecret || process.env.HEALTH_CHECK_SECRET;

  const safeBaseUrl = formatSafeUrl(baseUrl);
  console.log('═══════════════════════════════════════════════════════════');
  console.log('EDGE DEPLOYMENT HEALTH VERIFICATION');
  console.log(`Target URL:      ${safeBaseUrl}`);
  console.log(`Expected Commit: ${expectedCommit ? sanitizeDiagToken(expectedCommit.substring(0, 7), 7) || 'invalid' : 'any'}`);
  console.log(`Commit Parity:   ${checkCommitParity ? 'MANDATORY' : 'OPTIONAL'}`);
  console.log(`Max Retries:     ${maxAttempts} (Interval: ${intervalMs / 1000}s)`);
  console.log(`Bypass Token:    ${bypassToken ? 'Configured (redacted)' : 'None'}`);
  console.log(`Monitor Secret:  ${monitoringSecret ? 'Configured (redacted)' : 'None'}`);
  console.log('═══════════════════════════════════════════════════════════\n');

  const requestHeaders: Record<string, string> = {
    'User-Agent': 'TheBreakdown-DeploymentHealthVerifier/1.0',
    'Accept': 'application/json',
  };
  if (bypassToken) {
    requestHeaders['x-vercel-protection-bypass'] = bypassToken;
  }
  if (monitoringSecret) {
    requestHeaders['x-monitoring-secret'] = monitoringSecret;
  }

  let currentState: DeploymentHealthState = 'NOT_READY';
  let lastErrorDetail = '';
  let healthyData: HealthResponse | null = null;

  // 1. Polling /api/health
  console.log(`[1/3] Probing health endpoint: ${safeBaseUrl}/api/health`);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: requestHeaders,
        redirect: 'manual',
      });

      const locationHeader = res.headers.get('location') || '';

      // Check for Vercel SSO / Edge protection interception
      const isSsoRedirect =
        (res.status === 302 || res.status === 307) &&
        (locationHeader.includes('vercel.com/sso') || locationHeader.includes('sso-api'));

      if (isSsoRedirect) {
        currentState = 'PROTECTED_BUT_UNVERIFIED';
        const headerSummary = summarizeNonOkHeaders(res);
        lastErrorDetail =
          'Vercel SSO intercept (302 -> SSO). Application health and commit SHA cannot be verified without a valid Vercel protection-bypass token.';
        console.log(
          `[Attempt ${attempt}/${maxAttempts}] State: PROTECTED_BUT_UNVERIFIED (HTTP ${res.status}; ${headerSummary}).`,
        );

        if (attempt < maxAttempts) {
          await delay(intervalMs);
        }
        continue;
      }

      if (res.status === 200) {
        const rawText = await res.text();
        let data: HealthResponse;
        try {
          data = JSON.parse(rawText) as HealthResponse;
        } catch {
          currentState = 'NOT_READY';
          lastErrorDetail = `Malformed non-JSON response from /api/health (HTTP ${res.status}; ${summarizeNonOkHeaders(res)})`;
          console.log(`[Attempt ${attempt}/${maxAttempts}] State: NOT_READY (${lastErrorDetail}). Retrying...`);
          if (attempt < maxAttempts) await delay(intervalMs);
          continue;
        }

        if (data.status !== 'healthy' && data.status !== 'live') {
          currentState = 'DEGRADED';
          const safeStatus = sanitizeDiagToken(data.status, 32) || 'unknown';
          lastErrorDetail = `Health check reported '${safeStatus}'`;
          console.log(`[Attempt ${attempt}/${maxAttempts}] State: DEGRADED (${lastErrorDetail}). Retrying...`);
          if (attempt < maxAttempts) await delay(intervalMs);
          continue;
        }

        // Commit SHA Parity Enforcement
        if (checkCommitParity && expectedCommit) {
          const deployedSha = (typeof data.commitSha === 'string' ? data.commitSha : '').trim();
          if (!deployedSha || deployedSha === 'unspecified' || deployedSha === 'unknown') {
            currentState = 'MISSING_REVISION';
            const safeShaLabel = sanitizeDiagToken(deployedSha, 16) || 'empty';
            lastErrorDetail = `Deployed application returned missing or undefined commitSha (got: '${safeShaLabel}')`;
            console.log(`[Attempt ${attempt}/${maxAttempts}] State: MISSING_REVISION (${lastErrorDetail}). Retrying...`);
            if (attempt < maxAttempts) await delay(intervalMs);
            continue;
          }

          const trimmedExpected = expectedCommit.trim();
          const isFullExpectedSha = /^[0-9a-fA-F]{40}$/.test(trimmedExpected);
          const isFullDeployedSha = /^[0-9a-fA-F]{40}$/.test(deployedSha);

          if (isFullExpectedSha) {
            // Strict Full Commit SHA Verification: Deployed revision MUST also be full 40-char SHA
            if (!isFullDeployedSha) {
              currentState = 'MISSING_REVISION';
              const safeDeployed = sanitizeDiagToken(deployedSha, 40) || 'malformed';
              lastErrorDetail = `Expected full 40-character commit SHA (${trimmedExpected}), but deployed application reported malformed or abbreviated SHA: '${safeDeployed}'`;
              console.log(`[Attempt ${attempt}/${maxAttempts}] State: MISSING_REVISION (${lastErrorDetail}). Retrying...`);
              if (attempt < maxAttempts) await delay(intervalMs);
              continue;
            }

            if (deployedSha.toLowerCase() !== trimmedExpected.toLowerCase()) {
              currentState = 'MISMATCHED_REVISION';
              lastErrorDetail = `Full commit SHA mismatch: expected ${trimmedExpected}, but edge reported ${deployedSha}`;
              console.log(`[Attempt ${attempt}/${maxAttempts}] State: MISMATCHED_REVISION (${lastErrorDetail}). Still deploying...`);
              if (attempt < maxAttempts) await delay(intervalMs);
              continue;
            }
          } else {
            // Abbreviated SHA support only for explicit display or non-strict diagnostic use
            const shortExpected = sanitizeDiagToken(trimmedExpected.substring(0, 7).toLowerCase(), 7) || 'invalid';
            const shortDeployed = sanitizeDiagToken(deployedSha.substring(0, 7).toLowerCase(), 7) || 'invalid';

            if (!deployedSha.toLowerCase().startsWith(trimmedExpected.toLowerCase()) && shortDeployed !== shortExpected) {
              currentState = 'MISMATCHED_REVISION';
              lastErrorDetail = `Expected revision ${shortExpected}, but edge reported revision ${shortDeployed}`;
              console.log(`[Attempt ${attempt}/${maxAttempts}] State: MISMATCHED_REVISION (${lastErrorDetail}). Still deploying...`);
              if (attempt < maxAttempts) await delay(intervalMs);
              continue;
            }
          }
        }

        // Verified real application response
        currentState = 'HEALTHY';
        healthyData = data;
        const safeSubsystems = sanitizeSubsystems(data.subsystems);
        console.log(`✓ Real application health verified 200 OK (Attempt ${attempt}/${maxAttempts})`);
        console.log(`  - Status:     ${sanitizeDiagToken(data.status, 32) || 'unknown'}`);
        console.log(`  - Check Type: ${sanitizeDiagToken(data.check, 32) || 'readiness'}`);
        console.log(`  - Commit SHA: ${sanitizeDiagToken(data.commitSha, 40) || 'unspecified'}`);
        if (safeSubsystems) {
          console.log(`  - Subsystems: ${JSON.stringify(safeSubsystems)}`);
        }
        break;
      } else {
        currentState = 'NOT_READY';
        const headerSummary = summarizeNonOkHeaders(res);
        let detailSuffix = headerSummary;
        const ct = sanitizeContentType(res.headers.get('content-type'));
        if (ct.includes('json')) {
          try {
            const errJson = (await res.json()) as Partial<HealthResponse>;
            const diagParts: string[] = [];
            if (typeof errJson.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(errJson.commitSha)) {
              diagParts.push(`commit=${errJson.commitSha.substring(0, 7)}`);
            }
            const safePersistence = sanitizeDiagToken(errJson.subsystems?.persistence);
            if (safePersistence) {
              diagParts.push(`persistence=${safePersistence}`);
            }
            const safeCategory = sanitizeDiagToken(errJson.persistenceDiagnostics?.category);
            if (safeCategory) {
              diagParts.push(`diag=${safeCategory}`);
            }
            const safeUpstreamStatus = sanitizeHttpStatus(errJson.persistenceDiagnostics?.upstreamStatus);
            if (safeUpstreamStatus !== undefined) {
              diagParts.push(`upstream=${safeUpstreamStatus}`);
            }
            const safeErrorCode = sanitizeDiagToken(errJson.persistenceDiagnostics?.upstreamErrorCode);
            if (safeErrorCode) {
              diagParts.push(`sb_code=${safeErrorCode}`);
            }
            if (diagParts.length > 0) {
              detailSuffix = `${diagParts.join(', ')}; ${headerSummary}`;
            }
          } catch {
            // ignore malformed JSON body on error responses
          }
        }
        lastErrorDetail = `Health endpoint returned HTTP ${res.status} (${detailSuffix})`;
        console.log(`[Attempt ${attempt}/${maxAttempts}] State: NOT_READY (${lastErrorDetail}). Retrying...`);
      }
    } catch (err: unknown) {
      currentState = 'ERROR';
      lastErrorDetail = `Request failed (${classifyNetworkError(err)})`;
      console.log(`[Attempt ${attempt}/${maxAttempts}] State: ERROR (${lastErrorDetail}). Retrying...`);
    }

    if (attempt < maxAttempts) {
      await delay(intervalMs);
    }
  }

  if (currentState === 'PROTECTED_BUT_UNVERIFIED') {
    throw new Error(
      `Application-verification gate failed: Deployment is protected by Vercel SSO (PROTECTED_BUT_UNVERIFIED). Cannot verify real application health or commit SHA without an approved protection-bypass credential.`,
    );
  }

  if (currentState === 'MISMATCHED_REVISION') {
    throw new Error(
      `Deployment verification failed: Commit SHA mismatch after ${maxAttempts} attempts (${lastErrorDetail}).`,
    );
  }

  if (currentState === 'MISSING_REVISION') {
    throw new Error(
      `Strict release verification failed: Deployed application returned missing commit SHA (${lastErrorDetail}).`,
    );
  }

  if (!healthyData || currentState !== 'HEALTHY') {
    throw new Error(`Deployment health verification failed after ${maxAttempts} attempts: ${lastErrorDetail}`);
  }

  // 2. Verify Canonical Homepage & Security Headers
  console.log(`\n[2/3] Probing canonical homepage: ${safeBaseUrl}/`);
  const homeRes = await fetch(`${baseUrl}/`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: requestHeaders,
    redirect: 'manual',
  });

  if (homeRes.status !== 200) {
    throw new Error(`Homepage check failed: expected HTTP 200, got ${homeRes.status}`);
  }
  const hstsHeader = homeRes.headers.get('strict-transport-security') || '';
  const hstsPresent = hstsHeader.includes('max-age');
  console.log(`✓ Homepage edge reachability confirmed: HTTP 200 (HSTS: ${hstsPresent ? 'Present' : 'Not Present'})`);

  // 3. Verify Edge Middleware Security Gate (/newsroom redirect)
  console.log(`\n[3/3] Probing protected route: ${safeBaseUrl}/newsroom`);
  const newsroomRes = await fetch(`${baseUrl}/newsroom`, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: requestHeaders,
    redirect: 'manual',
  });
  const redirectLoc = newsroomRes.headers.get('location') || '';
  const safeRedirectLoc = redirectLoc ? formatSafeUrl(redirectLoc) : 'none';
  const isRedirect = newsroomRes.status === 307 || newsroomRes.status === 308 || newsroomRes.status === 302;
  const redirectsToLogin = redirectLoc.includes('/login');

  if (!isRedirect || !redirectsToLogin) {
    throw new Error(
      `Protected route verification failed: expected redirect to /login, got HTTP ${newsroomRes.status} Location: '${safeRedirectLoc}'`,
    );
  }
  console.log(`✓ Protected route correctly enforced: HTTP ${newsroomRes.status} -> ${safeRedirectLoc}`);

  console.log('\n═══════════════════════════════════════════════════════════');
  console.log('✅ ALL DEPLOYMENT HEALTH CHECKS PASSED');
  console.log('═══════════════════════════════════════════════════════════\n');

  return {
    success: true,
    state: currentState,
    health: healthyData,
    homepageStatus: homeRes.status,
    newsroomRedirectStatus: newsroomRes.status,
    hstsPresent,
  };
}

const isDirectCliExecution =
  (typeof require !== 'undefined' && require.main === module) ||
  (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('verify-deployment-health.ts'));

if (isDirectCliExecution) {
  const cliOptions = parseArgs(process.argv.slice(2));
  verifyDeployment(cliOptions).catch((err) => {
    console.error('\n❌ Deployment verification failed:', err.message);
    process.exit(1);
  });
}
