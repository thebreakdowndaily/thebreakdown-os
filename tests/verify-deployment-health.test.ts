import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseArgs, verifyDeployment } from '../scripts/verify-deployment-health';

describe('Deployment Health Verification & Parity Suite', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('correctly parses command-line arguments and automatically enables commit parity on --commit', () => {
    const opts = parseArgs([
      '--url', 'https://thebreakdown.in',
      '--commit', 'abcd1234567890',
      '--attempts', '5',
      '--interval', '2',
      '--bypass-token', 'test_secret_token_123',
    ]);

    expect(opts.baseUrl).toBe('https://thebreakdown.in');
    expect(opts.expectedCommit).toBe('abcd1234567890');
    expect(opts.checkCommitParity).toBe(true);
    expect(opts.maxAttempts).toBe(5);
    expect(opts.intervalMs).toBe(2000);
    expect(opts.bypassToken).toBe('test_secret_token_123');
  });

  it('succeeds when real application responds healthy with matching commit SHA', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          check: 'readiness',
          timestamp: '2026-10-10T12:00:00Z',
          version: '1.0.0-beta',
          commitSha: '610b48297bcdedbc6c0b2ea8e6ceff05005fd7a0',
          subsystems: {
            domainRegistry: 'operational',
            projectionEngine: 'operational',
            editorialState: 'operational',
            researchPlatform: 'operational',
            persistence: 'operational',
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.endsWith('/newsroom')) {
        return Promise.resolve(new Response(null, {
          status: 307,
          headers: { location: 'https://thebreakdown.in/login' },
        }));
      }
      return Promise.resolve(new Response('<html>Canonical The Breakdown</html>', {
        status: 200,
        headers: { 'strict-transport-security': 'max-age=63072000' },
      }));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await verifyDeployment({
      baseUrl: 'https://thebreakdown.in',
      expectedCommit: '610b482',
      maxAttempts: 1,
      intervalMs: 10,
    });

    expect(result.success).toBe(true);
    expect(result.state).toBe('HEALTHY');
    expect(result.health.commitSha).toBe('610b48297bcdedbc6c0b2ea8e6ceff05005fd7a0');
    expect(result.homepageStatus).toBe(200);
    expect(result.newsroomRedirectStatus).toBe(307);
    expect(result.hstsPresent).toBe(true);
  });

  it('strictly rejects Vercel SSO redirects and never synthesizes a healthy response (PROTECTED_BUT_UNVERIFIED)', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response('<html>SSO Login</html>', {
          status: 302,
          headers: {
            location: 'https://vercel.com/sso-api?url=https%3A%2F%2Fthebreakdown.in%2Fapi%2Fhealth',
            'x-vercel-id': 'iad1::edge-id-12345',
          },
        }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown-os-staging.vercel.app',
        expectedCommit: '610b482',
        maxAttempts: 2,
        intervalMs: 10,
      }),
    ).rejects.toThrow('PROTECTED_BUT_UNVERIFIED');
  });

  it('fails release verification when deployed commit SHA is mismatched after retries', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          commitSha: 'old_previous_commit_1111111',
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: 'new_target_commit_2222222',
        maxAttempts: 2,
        intervalMs: 10,
      }),
    ).rejects.toThrow('Commit SHA mismatch after 2 attempts');
  });

  it('fails release verification when deployed commit SHA is missing or unspecified', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          // commitSha omitted
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '610b482',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow('missing or undefined commitSha');
  });

  it('fails verification when response is malformed non-JSON', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response('Internal Webpack Crash <<malformed>>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '610b482',
        maxAttempts: 2,
        intervalMs: 10,
      }),
    ).rejects.toThrow('Malformed non-JSON response');
  });

  it('retries during deployment-not-yet-ready state and succeeds once new revision becomes live', async () => {
    let callCount = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        callCount++;
        if (callCount === 1) {
          // Attempt 1: serving previous revision while building
          return Promise.resolve(new Response(JSON.stringify({
            status: 'healthy',
            commitSha: 'old_sha_0000000',
          }), { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        // Attempt 2: new revision goes live
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          commitSha: '610b48297bcdedbc6c0b2ea8e6ceff05005fd7a0',
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.endsWith('/newsroom')) {
        return Promise.resolve(new Response(null, {
          status: 307,
          headers: { location: 'https://thebreakdown.in/login' },
        }));
      }
      return Promise.resolve(new Response('OK', {
        status: 200,
        headers: { 'strict-transport-security': 'max-age=63072000' },
      }));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await verifyDeployment({
      baseUrl: 'https://thebreakdown.in',
      expectedCommit: '610b482',
      maxAttempts: 3,
      intervalMs: 10,
    });

    expect(result.success).toBe(true);
    expect(callCount).toBe(2);
    expect(result.health.commitSha).toBe('610b48297bcdedbc6c0b2ea8e6ceff05005fd7a0');
  });

  it('succeeds when full 40-character matching SHA is supplied', async () => {
    const fullSha = 'c3ee9902948e35e14de06bfacab0039e3bcc48b8';
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          commitSha: fullSha,
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (url.endsWith('/newsroom')) {
        return Promise.resolve(new Response(null, {
          status: 307,
          headers: { location: 'https://thebreakdown.in/login' },
        }));
      }
      return Promise.resolve(new Response('OK', {
        status: 200,
        headers: { 'strict-transport-security': 'max-age=63072000' },
      }));
    });

    vi.stubGlobal('fetch', fetchMock);

    const result = await verifyDeployment({
      baseUrl: 'https://thebreakdown.in',
      expectedCommit: fullSha,
      maxAttempts: 1,
      intervalMs: 10,
    });

    expect(result.success).toBe(true);
    expect(result.health.commitSha).toBe(fullSha);
  });

  it('strictly fails verification when two different full SHAs share the first seven characters (prefix collision regression)', async () => {
    // Both share the exact 7-character prefix: 'c3ee990'
    const expectedSha = 'c3ee9902948e35e14de06bfacab0039e3bcc48b8';
    const deployedSha = 'c3ee990fffffffffffffffffffffffffffff48b8';

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          commitSha: deployedSha,
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: expectedSha,
        maxAttempts: 2,
        intervalMs: 10,
      }),
    ).rejects.toThrow('Commit SHA mismatch');
  });

  it('fails verification when deployed SHA is abbreviated while full 40-character SHA is expected', async () => {
    const fullExpectedSha = 'c3ee9902948e35e14de06bfacab0039e3bcc48b8';
    const abbreviatedSha = 'c3ee990'; // Only 7 chars returned by edge

    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'healthy',
          commitSha: abbreviatedSha,
        }), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: fullExpectedSha,
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow('malformed or abbreviated SHA');
  });

  it('redacts bypass tokens and surfaces sanitized persistence diagnostics on 503', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/health')) {
        return Promise.resolve(new Response(JSON.stringify({
          status: 'unhealthy',
          commitSha: '9a2e36ac3e600f575126ab781226911be91e3bed',
          subsystems: { persistence: 'degraded' },
          persistenceDiagnostics: {
            category: 'unexpected_status',
            upstreamStatus: 402,
            upstreamContentType: 'application/json',
            upstreamErrorCode: 'EXCEED_EGRESS_QUOTA',
          },
        }), {
          status: 503,
          headers: {
            'content-type': 'application/json',
            'x-vercel-id': 'sin1::iad1::test-id',
          },
        }));
      }
      return Promise.resolve(new Response('OK', { status: 200 }));
    });

    vi.stubGlobal('fetch', fetchMock);

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
        bypassToken: 'zjma_super_secret_token_3cF2',
        monitoringSecret: 'mon_secret_should_never_log',
      }),
    ).rejects.toThrow(/upstream=402.*sb_code=EXCEED_EGRESS_QUOTA/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).toContain('Configured (redacted)');
    expect(printed).not.toContain('zjma');
    expect(printed).not.toContain('3cF2');
    expect(printed).not.toContain('mon_secret_should_never_log');
    logSpy.mockRestore();
  });

  it('does not leak synthetic secrets from HTML error pages', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secret = 'HTML_SYNTHETIC_SECRET_999';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(`<html><body>Error leak=${secret}</body></html>`, {
        status: 503,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cf-ray': 'a6c5c8fcbc0140dd-SIN',
        },
      }),
    ));

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/content-type=text\/html.*cf-ray=a6c5c8fcbc0140dd-SIN/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).not.toContain(secret);
    logSpy.mockRestore();
  });

  it('does not leak synthetic credentials from malformed JSON on HTTP 200', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secret = 'BAD_JSON_API_KEY_777';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response(`{"apikey":"${secret}",broken`, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ));

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/Malformed non-JSON response from \/api\/health \(HTTP 200; content-type=application\/json\)/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).not.toContain(secret);
    logSpy.mockRestore();
  });

  it('sanitizes invalid or oversized Content-Type values to "other"', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const badMime = `application/${'x'.repeat(80)}`;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('error', {
        status: 502,
        headers: { 'content-type': badMime },
      }),
    ));

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/content-type=other/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).not.toContain(badMime);
    logSpy.mockRestore();
  });

  it('drops CR/LF and unsafe diagnostic header and JSON field values', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const rawHeaders = new Map<string, string>([
      ['content-type', 'application/json'],
      ['x-vercel-id', 'sin1::bad\r\ninjected'],
      ['cf-ray', 'invalid ray!'],
    ]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      status: 503,
      headers: { get: (name: string) => rawHeaders.get(name.toLowerCase()) ?? null },
      json: async () => ({
        status: 'unhealthy',
        subsystems: { persistence: 'bad\r\ninjected' },
        persistenceDiagnostics: {
          category: 'bad value with spaces',
          upstreamStatus: 99999,
          upstreamErrorCode: 'BAD_CODE;secret=123',
        },
      }),
    }));

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/Health endpoint returned HTTP 503 \(content-type=application\/json\)/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).not.toContain('injected');
    expect(printed).not.toContain('secret=123');
    expect(printed).not.toContain('99999');
    expect(printed).not.toContain('invalid ray!');
    logSpy.mockRestore();
  });

  it('classifies network exceptions without exposing sensitive exception messages', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secret = 'NET_ERR_TOKEN_555';
    const err = new Error(`fetch failed https://example.com?apikey=${secret}`);
    (err as { cause?: { code: string } }).cause = { code: 'ECONNREFUSED' };
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(err));

    await expect(
      verifyDeployment({
        baseUrl: 'https://thebreakdown.in',
        expectedCommit: '2bcbd88d890f4281cd525680a948726b795102df',
        maxAttempts: 1,
        intervalMs: 10,
      }),
    ).rejects.toThrow(/Request failed \(connection_refused\)/);

    const printed = logSpy.mock.calls.flat().join('\n');
    expect(printed).not.toContain(secret);
    expect(printed).not.toContain('apikey=');
    logSpy.mockRestore();
  });
});
