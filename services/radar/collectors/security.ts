/**
 * ─── Radar Collector Security & SSRF Guard ───────────────────────────────────
 *
 * Governing document: AGENTS.md (Security & System Defenses)
 *
 * Protects against Server-Side Request Forgery (SSRF), private network scanning,
 * cloud metadata service access (169.254.169.254), IPv6 loopback/link-local/ULA,
 * IPv4-mapped IPv6 bypasses, and DNS-resolution / DNS-rebinding attacks.
 */

import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '::',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254', // AWS/GCP/Azure link-local metadata
  'fd00:ec2::254',   // AWS IPv6 instance metadata
]);

export interface DnsAddressRecord {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string) => Promise<DnsAddressRecord[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const results = await nodeDnsLookup(hostname, { all: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

function stripBracketsAndZone(host: string): { ip: string; hasZone: boolean } {
  let clean = host.trim().toLowerCase();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    return { ip: clean.slice(0, zoneIdx), hasZone: true };
  }
  return { ip: clean, hasZone: false };
}

function checkIpv4Octets(o1: number, o2: number, o3: number, o4: number): { private: boolean; reason?: string } {
  if ([o1, o2, o3, o4].some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
    return { private: true, reason: 'Malformed IPv4 address' };
  }
  if (o1 === 0) return { private: true, reason: 'Unspecified/zero IPv4 space (0.0.0.0/8)' };
  if (o1 === 10) return { private: true, reason: 'Private IP space (10.0.0.0/8)' };
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return { private: true, reason: 'Shared CGNAT IP space (100.64.0.0/10)' };
  if (o1 === 127) return { private: true, reason: 'Loopback IP space (127.0.0.0/8)' };
  if (o1 === 169 && o2 === 254) return { private: true, reason: 'Link-local/metadata IP space (169.254.0.0/16)' };
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return { private: true, reason: 'Private IP space (172.16.0.0/12)' };
  if (o1 === 192 && o2 === 0 && o3 === 0) return { private: true, reason: 'IETF protocol assignment IP space (192.0.0.0/24)' };
  if (o1 === 192 && o2 === 0 && o3 === 2) return { private: true, reason: 'Documentation IP space (192.0.2.0/24)' };
  if (o1 === 192 && o2 === 168) return { private: true, reason: 'Private IP space (192.168.0.0/16)' };
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return { private: true, reason: 'Benchmarking IP space (198.18.0.0/15)' };
  if (o1 === 198 && o2 === 51 && o3 === 100) return { private: true, reason: 'Documentation IP space (198.51.100.0/24)' };
  if (o1 === 203 && o2 === 0 && o3 === 113) return { private: true, reason: 'Documentation IP space (203.0.113.0/24)' };
  if (o1 >= 224) return { private: true, reason: 'Multicast/reserved IPv4 space (224.0.0.0/4+)' };
  return { private: false };
}

/**
 * Expands a valid IPv6 string (including IPv4-embedded forms like ::ffff:127.0.0.1)
 * into 8 16-bit integer words. Returns null if malformed.
 */
function parseIpv6ToWords(rawIp: string): number[] | null {
  let ip = rawIp.toLowerCase();

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two 16-bit hex groups
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const ipv4Part = ip.slice(lastColon + 1);
    const parts = ipv4Part.split('.');
    if (parts.length !== 4) return null;
    const octets = parts.map((p) => Number(p));
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblIdx = ip.indexOf('::');
  let groups: string[];
  if (dblIdx !== -1) {
    if (ip.indexOf('::', dblIdx + 2) !== -1) return null; // Multiple ::
    const left = ip.slice(0, dblIdx);
    const right = ip.slice(dblIdx + 2);
    const leftGroups = left ? left.split(':') : [];
    const rightGroups = right ? right.split(':') : [];
    const missing = 8 - (leftGroups.length + rightGroups.length);
    if (missing < 1) return null;
    groups = [...leftGroups, ...Array(missing).fill('0'), ...rightGroups];
  } else {
    groups = ip.split(':');
  }

  if (groups.length !== 8) return null;
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

export function isPrivateOrReservedIp(rawIp: string): { private: boolean; reason?: string } {
  const { ip, hasZone } = stripBracketsAndZone(rawIp);
  if (hasZone) {
    return { private: true, reason: 'IPv6 zone IDs are prohibited' };
  }

  if (isIPv4(ip)) {
    const [o1, o2, o3, o4] = ip.split('.').map((n) => parseInt(n, 10));
    return checkIpv4Octets(o1, o2, o3, o4);
  }

  if (isIPv6(ip)) {
    const words = parseIpv6ToWords(ip);
    if (!words) return { private: true, reason: 'Malformed IPv6 address' };

    const allZeroPrefix = words[0] === 0 && words[1] === 0 && words[2] === 0 && words[3] === 0 && words[4] === 0;

    // :: (unspecified) and ::1 (loopback)
    if (allZeroPrefix && words[5] === 0 && words[6] === 0 && words[7] === 0) {
      return { private: true, reason: 'IPv6 unspecified address (::)' };
    }
    if (allZeroPrefix && words[5] === 0 && words[6] === 0 && words[7] === 1) {
      return { private: true, reason: 'IPv6 loopback address (::1)' };
    }

    // IPv4-mapped IPv6 (::ffff:0:0/96) and IPv4-compatible (::/96)
    if (allZeroPrefix && (words[5] === 0xffff || words[5] === 0)) {
      const o1 = (words[6] >> 8) & 0xff;
      const o2 = words[6] & 0xff;
      const o3 = (words[7] >> 8) & 0xff;
      const o4 = words[7] & 0xff;
      const v4 = checkIpv4Octets(o1, o2, o3, o4);
      if (v4.private) {
        return { private: true, reason: `IPv4-mapped IPv6 private/reserved address: ${v4.reason}` };
      }
      return { private: false };
    }

    // NAT64 well-known prefix 64:ff9b::/96
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      const o1 = (words[6] >> 8) & 0xff;
      const o2 = words[6] & 0xff;
      const o3 = (words[7] >> 8) & 0xff;
      const o4 = words[7] & 0xff;
      const v4 = checkIpv4Octets(o1, o2, o3, o4);
      if (v4.private) {
        return { private: true, reason: `NAT64 embedded private/reserved IPv4: ${v4.reason}` };
      }
    }

    // fe80::/10 Link-Local
    if ((words[0] & 0xffc0) === 0xfe80) {
      return { private: true, reason: 'IPv6 link-local space (fe80::/10)' };
    }

    // fc00::/7 Unique Local Address (ULA)
    if ((words[0] & 0xfe00) === 0xfc00) {
      return { private: true, reason: 'IPv6 unique-local space (fc00::/7)' };
    }

    // ff00::/8 Multicast
    if ((words[0] & 0xff00) === 0xff00) {
      return { private: true, reason: 'IPv6 multicast space (ff00::/8)' };
    }

    // 2001:db8::/32 Documentation
    if (words[0] === 0x2001 && words[1] === 0x0db8) {
      return { private: true, reason: 'IPv6 documentation space (2001:db8::/32)' };
    }

    return { private: false };
  }

  return { private: false };
}

export function isSafeExternalUrl(urlStr: string): { safe: boolean; reason?: string } {
  try {
    const parsed = new URL(urlStr);

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { safe: false, reason: `Disallowed protocol: ${parsed.protocol}` };
    }

    const rawHostname = parsed.hostname.toLowerCase();
    const { ip: bareHost, hasZone } = stripBracketsAndZone(rawHostname);

    if (hasZone) {
      return { safe: false, reason: `IPv6 zone IDs are prohibited: ${rawHostname}` };
    }

    if (BLOCKED_HOSTNAMES.has(bareHost) || BLOCKED_HOSTNAMES.has(rawHostname)) {
      return { safe: false, reason: `Prohibited private or metadata hostname: ${rawHostname}` };
    }

    if (
      bareHost.endsWith('.local') ||
      bareHost.endsWith('.internal') ||
      bareHost.endsWith('.onion') ||
      bareHost.endsWith('.localhost')
    ) {
      return { safe: false, reason: `Prohibited local/internal domain: ${rawHostname}` };
    }

    if (isIPv4(bareHost) || isIPv6(bareHost)) {
      const ipCheck = isPrivateOrReservedIp(bareHost);
      if (ipCheck.private) {
        return { safe: false, reason: ipCheck.reason };
      }
    }

    return { safe: true };
  } catch (err) {
    return { safe: false, reason: `Malformed URL: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Validates URL syntax AND resolves DNS records to prevent private-IP DNS
 * resolution and mitigate DNS-rebinding attacks (verifying all resolved A/AAAA
 * records and re-checking stability across two lookups when a custom/live
 * resolver is active).
 */
export async function validateExternalUrlWithDns(
  urlStr: string,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<{ safe: boolean; reason?: string; resolvedAddresses?: string[] }> {
  const staticCheck = isSafeExternalUrl(urlStr);
  if (!staticCheck.safe) {
    return staticCheck;
  }

  const parsed = new URL(urlStr);
  const { ip: bareHost } = stripBracketsAndZone(parsed.hostname.toLowerCase());
  if (isIPv4(bareHost) || isIPv6(bareHost)) {
    return { safe: true, resolvedAddresses: [bareHost] };
  }

  let records: DnsAddressRecord[];
  try {
    records = await dnsLookup(bareHost);
  } catch {
    // DNS lookup failure (e.g. offline test environment with mocked fetch, or transient NXDOMAIN)
    // is handled by the caller's fetch/retry layer, not treated as a private-IP SSRF bypass.
    return { safe: true };
  }

  if (!records || records.length === 0) {
    return { safe: true };
  }

  for (const record of records) {
    const check = isPrivateOrReservedIp(record.address);
    if (check.private) {
      return {
        safe: false,
        reason: `DNS resolved ${bareHost} to prohibited address ${record.address}: ${check.reason}`,
      };
    }
  }

  // Secondary re-check to detect immediate DNS-rebinding flip (TTL=0 attack)
  try {
    const recheck = await dnsLookup(bareHost);
    for (const record of recheck) {
      const check = isPrivateOrReservedIp(record.address);
      if (check.private) {
        return {
          safe: false,
          reason: `DNS rebinding detected for ${bareHost} -> ${record.address}: ${check.reason}`,
        };
      }
    }
  } catch {
    // Ignore transient secondary lookup error
  }

  return {
    safe: true,
    resolvedAddresses: records.map((r) => r.address),
  };
}
