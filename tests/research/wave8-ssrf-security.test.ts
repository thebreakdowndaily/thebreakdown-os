/**
 * ─── Wave 8 — Independent Security Verification Suite (SSRF, DNS Rebinding & TLS) ───
 * Exercises all 20 required DNS-rebinding, socket-pinning, IANA IP classification,
 * production fetch-fallback prevention, HTTP Host/redirect, and real TLS SNI/cert
 * hostname verification scenarios against controlled resolvers and local servers.
 */

import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as https from 'node:https';
import {
  assertSafeOutboundUrl,
  isProhibitedIp,
  pinnedNodeHttpFetch,
  resolveAndPinOutboundHost,
  safeOutboundFetch,
} from '../../services/intelligence/research/pipeline';

// ── Minimal Pure-Node DER X.509 v3 Self-Signed Certificate Builder (for offline TLS SNI tests) ──

function derLen(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  if (len <= 0xff) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, len >> 8, len & 0xff]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(val: number | Buffer): Buffer {
  let buf = typeof val === 'number' ? Buffer.from([val]) : val;
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTag(0x02, buf);
}

function derBitString(buf: Buffer): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOid(bytes: number[]): Buffer {
  return derTag(0x06, Buffer.from(bytes));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, 'utf8'));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}000000Z`, 'ascii'));
}

function createSelfSignedCertForHost(dnsName: string): { keyPem: string; certPem: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;

  const sha256WithRsaAlg = derSeq(
    derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
    derTag(0x05, Buffer.alloc(0)),
  );
  const cnAttr = derSeq(derOid([0x55, 0x04, 0x03]), derUtf8(dnsName));
  const name = derSeq(derSet(cnAttr));
  const validity = derSeq(
    derUtcTime(new Date(Date.now() - 86_400_000)),
    derUtcTime(new Date(Date.now() + 30 * 86_400_000)),
  );

  // SubjectAltName extension (OID 2.5.29.17) with dNSName (context tag 0x82)
  const sanExt = derSeq(
    derOid([0x55, 0x1d, 0x11]),
    derTag(0x04, derSeq(derTag(0x82, Buffer.from(dnsName, 'ascii')))),
  );
  const extensions = derTag(0xa3, derSeq(sanExt));

  const tbsCert = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(crypto.randomBytes(8)),
    sha256WithRsaAlg,
    name, // issuer
    validity,
    name, // subject
    spkiDer,
    extensions,
  );

  const signer = crypto.createSign('SHA256');
  signer.update(tbsCert);
  const sig = signer.sign(privateKey);

  const certDer = derSeq(tbsCert, sha256WithRsaAlg, derBitString(sig));
  const b64 = certDer.toString('base64').match(/.{1,64}/g)!.join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  return { keyPem, certPem };
}

function makeLoopbackLookup(): NonNullable<http.RequestOptions['lookup']> {
  return ((_h, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'object' && opts !== null ? opts : {};
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: Array<{ address: string; family: 4 }>) => void)(null, [
        { address: '127.0.0.1', family: 4 },
      ]);
      return;
    }
    callback(null, '127.0.0.1', 4);
  }) as NonNullable<http.RequestOptions['lookup']>;
}

describe('Wave 8 — IANA Special-Purpose IPv4/IPv6 Classification Audit', () => {
  it.each<[string, boolean]>([
    // Globally reachable IPv4 & IPv6
    ['93.184.216.34', false],
    ['1.1.1.1', false],
    ['8.8.8.8', false],
    ['172.32.0.1', false],
    ['100.128.0.1', false],
    ['192.169.1.1', false],
    ['2606:4700:4700::1111', false],
    ['2001:4860:4860::8888', false],
    // Prohibited IPv4 special-purpose ranges
    ['0.0.0.0', true],
    ['0.10.20.30', true],
    ['10.0.0.1', true],
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    ['127.0.0.1', true],
    ['127.255.255.254', true],
    ['169.254.169.254', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.0.0.1', true],
    ['192.0.2.1', true],
    ['192.88.99.1', true], // Deprecated 6to4 relay anycast (RFC 7526)
    ['192.168.1.1', true],
    ['198.18.0.1', true],
    ['198.51.100.1', true],
    ['203.0.113.1', true],
    ['224.0.0.1', true],
    ['240.0.0.1', true],
    ['255.255.255.255', true],
    // Prohibited IPv6 special-purpose & transition ranges
    ['::', true],
    ['::1', true],
    ['0:0:0:0:0:0:0:1', true],
    ['fe80::1', true],
    ['febf::1', true],
    ['fec0::1', true], // Deprecated site-local
    ['fc00::1', true],
    ['fd12:3456::1', true],
    ['ff02::1', true],
    ['100::1', true], // Discard-Only
    ['2001::1', true], // Teredo
    ['2001:2::1', true], // Benchmarking
    ['2001:10::1', true], // ORCHID
    ['2001:20::1', true], // ORCHIDv2
    ['2001:db8::1', true], // Documentation
    ['2002:7f00:0001::1', true], // 6to4
    ['64:ff9b::127.0.0.1', true], // NAT64 Well-Known (prohibited v4)
    ['64:ff9b:1::1', true], // NAT64 Local-Use
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:93.184.216.34', false],
    // Malformed -> fail closed
    ['not-an-ip', true],
    ['256.1.1.1', true],
    ['::ffff::1', true],
  ])('classifies %s as prohibited=%s', (ip, expected) => {
    expect(isProhibitedIp(ip)).toBe(expected);
  });

  it('rejects trailing-dot, hex, integer, and octal obfuscated local host URLs', () => {
    expect(() => assertSafeOutboundUrl('http://localhost./secret')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://sub.localhost/secret')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://metadata.google.internal./')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://127.0.0.1./')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://0x7f000001/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://2130706433/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('http://0177.0.0.1/')).toThrow(/Unsafe outbound URL/);
    expect(() => assertSafeOutboundUrl('file:///etc/passwd')).toThrow(/Unsafe outbound URL/);
  });
});

describe('Wave 8 — 20 Independent SSRF, DNS-Rebinding, Pinning & HTTPS Scenarios', () => {
  it('1. Public DNS answer followed by private DNS answer', async () => {
    let calls = 0;
    const dnsLookup = async () => {
      calls++;
      return calls === 1
        ? [{ address: '93.184.216.34', family: 4 as const }]
        : [{ address: '10.0.0.1', family: 4 as const }];
    };
    const res = await safeOutboundFetch('https://rebind1.example.test/', {
      dnsLookup,
      transport: async (_u, pinned) => {
        expect(pinned).toEqual([{ address: '93.184.216.34', family: 4 }]);
        return { ok: true, status: 200, headers: {}, text: async () => 'ok' };
      },
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    await expect(safeOutboundFetch('https://rebind1.example.test/', { dnsLookup })).rejects.toThrow(
      /prohibited address 10\.0\.0\.1/,
    );
  });

  it('2. Mixed public and private A/AAAA records fail closed', async () => {
    await expect(
      resolveAndPinOutboundHost('mix4.example.test', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.1.2.3', family: 4 },
      ]),
    ).rejects.toThrow(/prohibited address 10\.1\.2\.3/);

    await expect(
      resolveAndPinOutboundHost('mix6.example.test', async () => [
        { address: '2606:4700:4700::1111', family: 6 },
        { address: 'fc00::1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address fc00::1/);
  });

  it('3. CNAME resolving to a prohibited address fails closed', async () => {
    let reachedTransport = false;
    await expect(
      safeOutboundFetch('https://cname-ssrf.example.test/', {
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        transport: async () => {
          reachedTransport = true;
          return { ok: true, status: 200, headers: {}, text: async () => '' };
        },
      }),
    ).rejects.toThrow(/prohibited address 169\.254\.169\.254/);
    expect(reachedTransport).toBe(false);
  });

  it('4. DNS resolution failure fails closed', async () => {
    await expect(
      safeOutboundFetch('https://nxdomain.example.test/', {
        dnsLookup: async () => {
          throw new Error('EAI_NONAME');
        },
      }),
    ).rejects.toThrow(/DNS resolution failed/);
  });

  it('5. Empty DNS response fails closed', async () => {
    await expect(
      safeOutboundFetch('https://empty-rrset.example.test/', {
        dnsLookup: async () => [],
      }),
    ).rejects.toThrow(/returned no addresses/);
  });

  it('6. IPv4-mapped IPv6 private address rejected', async () => {
    await expect(
      resolveAndPinOutboundHost('v4m.example.test', async () => [
        { address: '::ffff:192.168.0.1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address/);
  });

  it('7. NAT64 address containing a prohibited IPv4 destination rejected', async () => {
    await expect(
      resolveAndPinOutboundHost('nat64.example.test', async () => [
        { address: '64:ff9b::127.0.0.1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address/);
    await expect(
      resolveAndPinOutboundHost('nat64-local.example.test', async () => [
        { address: '64:ff9b:1::1', family: 6 },
      ]),
    ).rejects.toThrow(/prohibited address/);
  });

  it('8. Redirect to localhost blocked before connection', async () => {
    await expect(
      safeOutboundFetch('https://pub.example.test/start', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => ({
          ok: false,
          status: 302,
          headers: { location: 'http://localhost./internal' },
          text: async () => '',
        }),
      }),
    ).rejects.toThrow(/blocked host localhost/);
  });

  it('9. Redirect to private IPv4 blocked before connection', async () => {
    await expect(
      safeOutboundFetch('https://pub.example.test/start', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => ({
          ok: false,
          status: 302,
          headers: { location: 'http://172.16.0.10/secret' },
          text: async () => '',
        }),
      }),
    ).rejects.toThrow(/172\.16\.0\.10/);
  });

  it('10. Redirect to private IPv6 blocked before connection', async () => {
    await expect(
      safeOutboundFetch('https://pub.example.test/start', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async () => ({
          ok: false,
          status: 302,
          headers: { location: 'http://[fd00::1]/secret' },
          text: async () => '',
        }),
      }),
    ).rejects.toThrow(/fd00::1/);
  });

  it('11. Redirect DNS rebinding prevented via per-hop independent pin', async () => {
    let hop2DnsCalls = 0;
    const pinnedPerHop: string[] = [];
    const res = await safeOutboundFetch('https://hop1.example.test/r', {
      dnsLookup: async (host) => {
        if (host === 'hop1.example.test') return [{ address: '93.184.216.34', family: 4 }];
        hop2DnsCalls++;
        return hop2DnsCalls === 1
          ? [{ address: '93.184.216.35', family: 4 }]
          : [{ address: '127.0.0.1', family: 4 }];
      },
      transport: async (parsedUrl, pinned, pinnedLookup) => {
        if (parsedUrl.hostname === 'hop1.example.test') {
          return {
            ok: false,
            status: 302,
            headers: { location: 'https://hop2.example.test/final' },
            text: async () => '',
          };
        }
        const resolved = await new Promise<string>((resolve, reject) =>
          (pinnedLookup as (h: string, o: unknown, cb: (e: unknown, a: unknown) => void) => void)(
            parsedUrl.hostname,
            { all: true },
            (err, list) => (err ? reject(err) : resolve((list as Array<{ address: string }>)[0].address)),
          ),
        );
        pinnedPerHop.push(resolved);
        expect(pinned[0].address).toBe('93.184.216.35');
        return { ok: true, status: 200, headers: {}, text: async () => 'done' };
      },
    });
    expect(await res.text()).toBe('done');
    expect(hop2DnsCalls).toBe(1);
    expect(pinnedPerHop).toEqual(['93.184.216.35']);
  });

  it('12. Custom lookup hostname mismatch fails closed', async () => {
    let errCaptured: unknown = null;
    await safeOutboundFetch('https://expected.example.test/', {
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async (_u, _p, pinnedLookup) => {
        await new Promise<void>((resolve) =>
          (pinnedLookup as (h: string, o: unknown, cb: (e: unknown) => void) => void)(
            'unexpected.example.test',
            { all: true },
            (err) => {
              errCaptured = err;
              resolve();
            },
          ),
        );
        return { ok: true, status: 200, headers: {}, text: async () => '' };
      },
    });
    expect(String(errCaptured)).toMatch(/Pinned lookup host mismatch/);
  });

  it('13. Node.js 24 { all: true } and scalar lookup callback contract', async () => {
    await safeOutboundFetch('https://contract.example.test/', {
      dnsLookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
      transport: async (parsedUrl, _p, pinnedLookup) => {
        const allRes = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) =>
          (pinnedLookup as (h: string, o: unknown, cb: (e: unknown, a: unknown) => void) => void)(
            parsedUrl.hostname,
            { all: true },
            (err, addrs) => (err ? reject(err) : resolve(addrs as Array<{ address: string; family: number }>)),
          ),
        );
        expect(allRes).toEqual([
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
        ]);

        const singleRes = await new Promise<[string, number]>((resolve, reject) =>
          (pinnedLookup as (h: string, o: unknown, cb: (e: unknown, a: string, f: number) => void) => void)(
            parsedUrl.hostname,
            {},
            (err, addr, fam) => (err ? reject(err) : resolve([addr, fam])),
          ),
        );
        expect(singleRes).toEqual(['93.184.216.34', 4]);
        return { ok: true, status: 200, headers: {}, text: async () => 'ok' };
      },
    });
  });

  it('14. Host header preservation on live TCP socket', async () => {
    let seenHost = '';
    const srv = http.createServer((req, res) => {
      seenHost = req.headers.host ?? '';
      res.end('host-ok');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await pinnedNodeHttpFetch(
        new URL(`http://editorial-origin.example.test:${port}/feed`),
        [{ address: '127.0.0.1', family: 4 }],
        makeLoopbackLookup(),
        { maxBytes: 1024 * 1024, timeoutMs: 5000 },
      );
      expect(await res.text()).toBe('host-ok');
      expect(seenHost).toBe(`editorial-origin.example.test:${port}`);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('15. Controlled HTTPS server validates TLS SNI and X.509 certificate hostname verification', async () => {
    const validCert = createSelfSignedCertForHost('public.example.test');
    const wrongCert = createSelfSignedCertForHost('other.example.test');

    let observedSni: string | undefined;
    let observedHost = '';
    const httpsSrv = https.createServer(
      { key: validCert.keyPem, cert: validCert.certPem },
      (req, res) => {
        observedSni = (req.socket as { servername?: string }).servername;
        observedHost = req.headers.host ?? '';
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('tls-pinned-verified');
      },
    );
    await new Promise<void>((r) => httpsSrv.listen(0, '127.0.0.1', () => r()));
    const port = (httpsSrv.address() as { port: number }).port;

    try {
      // Valid SAN=DNS:public.example.test passes strict TLS verification + SNI
      const okRes = await pinnedNodeHttpFetch(
        new URL(`https://public.example.test:${port}/article`),
        [{ address: '127.0.0.1', family: 4 }],
        makeLoopbackLookup(),
        { maxBytes: 1024 * 1024, timeoutMs: 5000, tlsCa: validCert.certPem },
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe('tls-pinned-verified');
      expect(observedSni).toBe('public.example.test');
      expect(observedHost).toBe(`public.example.test:${port}`);

      // Wrong SAN=DNS:other.example.test MUST fail X.509 hostname verification
      httpsSrv.setSecureContext({ key: wrongCert.keyPem, cert: wrongCert.certPem });
      await expect(
        pinnedNodeHttpFetch(
          new URL(`https://public.example.test:${port}/article`),
          [{ address: '127.0.0.1', family: 4 }],
          makeLoopbackLookup(),
          { maxBytes: 1024 * 1024, timeoutMs: 5000, tlsCa: wrongCert.certPem },
        ),
      ).rejects.toThrow(/does not match certificate|altnames/i);
    } finally {
      await new Promise<void>((r) => httpsSrv.close(() => r()));
    }
  });

  it('16. Connection reuse prevention: distinct TCP client ports per request', async () => {
    const clientPorts: number[] = [];
    const srv = http.createServer((req, res) => {
      if (req.socket.remotePort) clientPorts.push(req.socket.remotePort);
      res.end('isolated');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      await pinnedNodeHttpFetch(
        new URL(`http://iso.example.test:${port}/1`),
        [{ address: '127.0.0.1', family: 4 }],
        makeLoopbackLookup(),
        { maxBytes: 1024 * 1024, timeoutMs: 5000 },
      );
      await pinnedNodeHttpFetch(
        new URL(`http://iso.example.test:${port}/2`),
        [{ address: '127.0.0.1', family: 4 }],
        makeLoopbackLookup(),
        { maxBytes: 1024 * 1024, timeoutMs: 5000 },
      );
      expect(clientPorts).toHaveLength(2);
      expect(clientPorts[0]).not.toBe(clientPorts[1]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('17. Production fetch fallback prevention: monkey-patched globalThis.fetch is ignored when NODE_ENV=production', async () => {
    const origEnv = process.env.NODE_ENV;
    const origFetch = globalThis.fetch;
    let unpinnedGlobalFetchCalled = false;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    globalThis.fetch = (async () => {
      unpinnedGlobalFetchCalled = true;
      return new Response('unpinned-bypass', { status: 200 });
    }) as typeof fetch;

    try {
      // Must NOT use globalThis.fetch in production even though it was monkey-patched!
      // Without custom dnsLookup, OS DNS runs (and for .invalid fails closed via resolveAndPinOutboundHost).
      await expect(safeOutboundFetch('https://telemetry-wrap.invalid/feed')).rejects.toThrow(
        /DNS resolution failed/,
      );
      expect(unpinnedGlobalFetchCalled).toBe(false);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origEnv;
      globalThis.fetch = origFetch;
    }
  });

  it('18. Response-size limit enforced for both Content-Length and chunked streams', async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === '/header-big') {
        res.writeHead(200, { 'content-length': '5000' });
        res.end('x'.repeat(5000));
        return;
      }
      res.writeHead(200);
      res.write('a'.repeat(600));
      res.write('b'.repeat(600));
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      await expect(
        pinnedNodeHttpFetch(
          new URL(`http://size.example.test:${port}/header-big`),
          [{ address: '127.0.0.1', family: 4 }],
          makeLoopbackLookup(),
          { maxBytes: 1024, timeoutMs: 5000 },
        ),
      ).rejects.toThrow(/exceeds 1024 byte limit/);

      await expect(
        pinnedNodeHttpFetch(
          new URL(`http://size.example.test:${port}/stream-big`),
          [{ address: '127.0.0.1', family: 4 }],
          makeLoopbackLookup(),
          { maxBytes: 1024, timeoutMs: 5000 },
        ),
      ).rejects.toThrow(/exceeded 1024 byte limit/);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('19. Request total-deadline timeout aborts stalled/slow-drip responses', async () => {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.write('partial-drip');
      // Intentionally never call res.end()
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    try {
      await expect(
        pinnedNodeHttpFetch(
          new URL(`http://slow.example.test:${port}/stall`),
          [{ address: '127.0.0.1', family: 4 }],
          makeLoopbackLookup(),
          { maxBytes: 1024 * 1024, timeoutMs: 80 },
        ),
      ).rejects.toThrow(/timed out after 80ms/);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('20. Redirect-count enforcement fails closed after 3 hops', async () => {
    await expect(
      safeOutboundFetch('https://redir.example.test/0', {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async (parsedUrl) => {
          const hop = Number(parsedUrl.pathname.slice(1)) + 1;
          return {
            ok: false,
            status: 302,
            headers: { location: `https://redir.example.test/${hop}` },
            text: async () => '',
          };
        },
      }),
    ).rejects.toThrow(/Exceeded maximum outbound redirects \(3\)/);
  });
});
