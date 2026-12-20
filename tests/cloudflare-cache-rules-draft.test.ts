import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

interface CacheRule {
  ref: string;
  enabled: boolean;
  action: string;
  action_parameters: Record<string, unknown>;
  expression: string;
}

interface CacheRulesDraft {
  metadata: { status: string; phase: string; plan: string };
  ruleset: { phase: string; rules: CacheRule[] };
}

interface MockCfRequest {
  host?: string;
  method?: string;
  path: string;
  query?: string;
  headers?: Record<string, string>;
}

/**
 * Deterministic Cloudflare wirefilter subset evaluator covering all operators
 * used by our Free-plan ruleset (`eq`, `ne`, `contains`, `starts_with`, `any(...)`, `and`, `or`).
 */
function evaluateWirefilter(expr: string, req: MockCfRequest): boolean {
  const host = (req.host ?? 'thebreakdown.in').toLowerCase();
  const method = (req.method ?? 'GET').toUpperCase();
  const reqPath = req.path;
  const query = req.query ?? '';
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }

  let pos = 0;

  function skipWs() {
    while (pos < expr.length && /\s/.test(expr[pos]!)) pos++;
  }

  function readString(): string {
    skipWs();
    if (expr[pos] !== '"') throw new Error(`Expected '"' at ${pos}`);
    pos++;
    let out = '';
    while (pos < expr.length && expr[pos] !== '"') {
      if (expr[pos] === '\\') {
        pos++;
      }
      out += expr[pos++];
    }
    pos++;
    return out;
  }

  function readFieldOrCall(): { kind: 'string'; val: string } | { kind: 'bool'; val: boolean } {
    skipWs();
    if (expr.startsWith('starts_with(', pos)) {
      pos += 'starts_with('.length;
      const lhs = readFieldOrCall();
      skipWs();
      if (expr[pos] !== ',') throw new Error(`Expected ',' in starts_with at ${pos}`);
      pos++;
      const prefix = readString();
      skipWs();
      if (expr[pos] !== ')') throw new Error(`Expected ')' in starts_with at ${pos}`);
      pos++;
      return { kind: 'bool', val: lhs.kind === 'string' && lhs.val.startsWith(prefix) };
    }

    if (expr.startsWith('any(http.request.headers.names[*] eq ', pos)) {
      pos += 'any(http.request.headers.names[*] eq '.length;
      const name = readString().toLowerCase();
      skipWs();
      if (expr[pos] !== ')') throw new Error(`Expected ')' in any(names) at ${pos}`);
      pos++;
      return { kind: 'bool', val: Object.prototype.hasOwnProperty.call(headers, name) && headers[name] !== '' };
    }

    if (expr.startsWith('any(http.request.headers["', pos)) {
      pos += 'any(http.request.headers['.length;
      const headerName = readString().toLowerCase();
      skipWs();
      if (!expr.startsWith('][*] contains ', pos)) {
        throw new Error(`Expected '][*] contains ' at ${pos}`);
      }
      pos += '][*] contains '.length;
      const needle = readString();
      skipWs();
      if (expr[pos] !== ')') throw new Error(`Expected ')' in any(headers) at ${pos}`);
      pos++;
      const val = headers[headerName] ?? '';
      return { kind: 'bool', val: val.includes(needle) };
    }

    const fieldMap: Array<[string, string]> = [
      ['http.request.uri.path', reqPath],
      ['http.request.uri.query', query],
      ['http.request.method', method],
      ['http.host', host],
    ];
    for (const [token, val] of fieldMap) {
      if (expr.startsWith(token, pos)) {
        pos += token.length;
        return { kind: 'string', val };
      }
    }
    throw new Error(`Unexpected token at ${pos}: ${expr.slice(pos, pos + 32)}`);
  }

  function parsePrimary(): boolean {
    skipWs();
    if (expr.startsWith('not ', pos)) {
      pos += 4;
      return !parsePrimary();
    }
    if (expr[pos] === '(') {
      pos++;
      const inner = parseOr();
      skipWs();
      if (expr[pos] !== ')') throw new Error(`Expected ')' at ${pos}`);
      pos++;
      return inner;
    }
    const lhs = readFieldOrCall();
    if (lhs.kind === 'bool') return lhs.val;

    skipWs();
    if (expr.startsWith('eq ', pos)) {
      pos += 3;
      return lhs.val === readString();
    }
    if (expr.startsWith('ne ', pos)) {
      pos += 3;
      return lhs.val !== readString();
    }
    if (expr.startsWith('contains ', pos)) {
      pos += 9;
      return lhs.val.includes(readString());
    }
    throw new Error(`Expected operator at ${pos}: ${expr.slice(pos, pos + 24)}`);
  }

  function parseAnd(): boolean {
    let val = parsePrimary();
    while (true) {
      skipWs();
      if (expr.startsWith('and ', pos) || expr.startsWith('and(', pos)) {
        pos += 3;
        const rhs = parsePrimary();
        val = val && rhs;
      } else {
        break;
      }
    }
    return val;
  }

  function parseOr(): boolean {
    let val = parseAnd();
    while (true) {
      skipWs();
      if (expr.startsWith('or ', pos) || expr.startsWith('or(', pos)) {
        pos += 2;
        const rhs = parseAnd();
        val = val || rhs;
      } else {
        break;
      }
    }
    return val;
  }

  const result = parseOr();
  skipWs();
  if (pos !== expr.length) {
    throw new Error(`Trailing unparsed expression at ${pos}: ${expr.slice(pos, pos + 32)}`);
  }
  return result;
}

function classifyWithRules(rules: CacheRule[], req: MockCfRequest): 'BYPASS' | 'CACHE_ELIGIBLE' | 'DEFAULT_ORIGIN' {
  // Cloudflare Cache Rules are stackable: the last matching rule wins for conflicting settings.
  let result: 'BYPASS' | 'CACHE_ELIGIBLE' | 'DEFAULT_ORIGIN' = 'DEFAULT_ORIGIN';
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (evaluateWirefilter(rule.expression, req)) {
      result = rule.action_parameters.cache === false ? 'BYPASS' : 'CACHE_ELIGIBLE';
    }
  }
  return result;
}

function walkAppRoutes(rootDir: string): string[] {
  const results: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/^(page|route)\.(ts|tsx)$/.test(entry.name)) {
        const rel = path.relative(rootDir, full).replace(/\\/g, '/');
        const stripped = rel.replace(/\/?(page|route)\.(ts|tsx)$/, '');
        results.push(stripped === '' ? '/' : `/${stripped}`);
      }
    }
  }
  walk(rootDir);
  return results.sort();
}

describe('Cloudflare Free-Plan Cache Rules Draft', () => {
  const draftPath = path.resolve(
    process.cwd(),
    'docs/production-closeout/cloudflare-public-cache-rules-draft-2026-12-17.json',
  );
  const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8')) as CacheRulesDraft;
  const [, , allowRule] = draft.ruleset.rules;
  const allAppRoutes = walkAppRoutes(path.resolve(process.cwd(), 'app')).map((r) =>
    r.replace(/\[\.\.\.all\]/g, 'callback').replace(/\[[^\]]+\]/g, 'sample-slug'),
  );

  it('keeps draft marked unapplied and fits Cloudflare Free plan 10-rule & 4,096-char ceilings', () => {
    expect(draft.metadata.status).toBe('DRAFT_NOT_APPLIED');
    expect(draft.metadata.plan).toBe('Free');
    expect(draft.ruleset.phase).toBe('http_request_cache_settings');
    expect(draft.ruleset.rules).toHaveLength(3);
    expect(draft.ruleset.rules.length).toBeLessThanOrEqual(10);
    for (const rule of draft.ruleset.rules) {
      expect(rule.expression.length, `${rule.ref} exceeds 4096 chars`).toBeLessThanOrEqual(4096);
    }
    expect((allowRule.action_parameters.edge_ttl as { mode?: string }).mode).toBe('respect_origin');
    expect((allowRule.action_parameters.browser_ttl as { mode?: string }).mode).toBe('respect_origin');
  });

  it('bypasses all authenticated, editorial, health, search, preview, RSS, and v2 API routes', () => {
    const mustBypass = [
      '/api/health',
      '/api/auth/keys',
      '/api/auth/callback',
      '/api/editorial/gsr',
      '/api/editorial/publish-due',
      '/api/v2/newsroom/autopilot',
      '/api/v2/newsroom/scorecard',
      '/api/v2/radar/poll',
      '/api/v2/stories',
      '/api/v2/stories/sample-slug',
      '/api/v1/editorial/evaluate',
      '/api/v1/media/sample-id',
      '/api/search',
      '/api/v1/search',
      '/newsroom',
      '/newsroom/scorecard',
      '/cms/stories',
      '/intel/editorial',
      '/admin',
      '/editor/governance',
      '/editorial',
      '/preview/story/sample-slug',
      '/search',
      '/login',
      '/reader',
      '/rss',
      '/up403/search',
    ];

    for (const p of mustBypass) {
      expect(classifyWithRules(draft.ruleset.rules, { path: p }), `Expected BYPASS for ${p}`).toBe('BYPASS');
    }
  });

  it('bypasses non-GET/HEAD, Authorization, x-api-key, apikey, all cookies, and sensitive query params under last-match-wins semantics', () => {
    expect(classifyWithRules(draft.ruleset.rules, { method: 'POST', path: '/api/stories' })).toBe('BYPASS');
    expect(
      classifyWithRules(draft.ruleset.rules, {
        path: '/api/stories',
        headers: { Authorization: 'Bearer token' },
      }),
    ).toBe('BYPASS');
    expect(
      classifyWithRules(draft.ruleset.rules, {
        path: '/api/stories',
        headers: { 'x-api-key': 'tb_live_123' },
      }),
    ).toBe('BYPASS');
    expect(
      classifyWithRules(draft.ruleset.rules, {
        path: '/story/sample-slug',
        headers: { Cookie: 'sb-project-auth-token=abc; theme=dark' },
      }),
    ).toBe('BYPASS');
    expect(classifyWithRules(draft.ruleset.rules, { path: '/api/stories', headers: { apikey: 'publishable-key' } })).toBe('BYPASS');
    expect(classifyWithRules(draft.ruleset.rules, { path: '/api/stories', headers: { Cookie: 'theme=dark' } })).toBe('BYPASS');
    expect(evaluateWirefilter(allowRule.expression, { path: '/api/stories', headers: { apikey: 'key' } })).toBe(false);
    expect(evaluateWirefilter(allowRule.expression, { path: '/api/stories', headers: { Cookie: 'theme=dark' } })).toBe(false);
    expect(evaluateWirefilter(allowRule.expression, { path: '/api/stories', headers: { Authorization: 'Bearer token' } })).toBe(false);
    expect(classifyWithRules(draft.ruleset.rules, { path: '/api/stories', query: 'search=budget' })).toBe('BYPASS');
    expect(classifyWithRules(draft.ruleset.rules, { path: '/story/sample-slug', query: 'preview=true' })).toBe('BYPASS');
  });

  it('marks anonymous public editorial surfaces and public read APIs cache-eligible without misclassifying /editorial-constitution or /api/story', () => {
    const publicEligible = [
      '/',
      '/stories',
      '/story/sample-slug',
      '/topics',
      '/topic/sample-slug',
      '/entities',
      '/entity/sample-slug',
      '/fix',
      '/fix/sample-slug',
      '/editorial-constitution',
      '/methodology',
      '/feed.xml',
      '/news-sitemap.xml',
      '/api/stories',
      '/api/stories/sample-slug',
      '/api/topics',
      '/api/topics/sample-slug',
      '/api/entities',
      '/api/fixes',
      '/api/v1/stories',
      '/api/v1/topics',
      '/api/feed',
    ];

    for (const p of publicEligible) {
      expect(classifyWithRules(draft.ruleset.rules, { path: p }), `Expected CACHE_ELIGIBLE for ${p}`).toBe(
        'CACHE_ELIGIBLE',
      );
    }

    // Never allow /api/story or /editorial into cacheable rule
    expect(evaluateWirefilter(allowRule.expression, { path: '/api/story' })).toBe(false);
    expect(evaluateWirefilter(allowRule.expression, { path: '/editorial' })).toBe(false);
    expect(evaluateWirefilter(allowRule.expression, { path: '/newsroom' })).toBe(false);
    expect(evaluateWirefilter(allowRule.expression, { path: '/api/health' })).toBe(false);
  });

  it('evaluates cleanly across every single route discovered under app/ without ever caching sensitive routes', () => {
    const sensitivePrefixes = [
      '/api/health',
      '/api/auth',
      '/api/editorial',
      '/api/v2/newsroom',
      '/api/v2/radar',
      '/api/v2/research',
      '/api/v1/auth',
      '/api/v1/editorial',
      '/api/search',
      '/api/v1/search',
      '/api/v2/search',
      '/newsroom',
      '/cms',
      '/intel',
      '/admin',
      '/editor',
      '/research',
      '/workspace',
      '/dashboard',
      '/radar',
      '/preview',
      '/login',
      '/search',
    ];

    expect(allAppRoutes.length).toBeGreaterThan(50);

    for (const routePath of allAppRoutes) {
      const verdict = classifyWithRules(draft.ruleset.rules, { path: routePath });
      const isSensitive =
        routePath === '/editorial' ||
        routePath.startsWith('/editorial/') ||
        sensitivePrefixes.some((p) => routePath === p || routePath.startsWith(`${p}/`));

      if (isSensitive) {
        expect(verdict, `Sensitive route leaked to cache: ${routePath}`).toBe('BYPASS');
      }
    }
  });
});
