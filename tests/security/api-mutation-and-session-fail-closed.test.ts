import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mockState = vi.hoisted(() => ({
  user: null as null | {
    id: string;
    email: string;
    app_metadata: Record<string, unknown>;
    user_metadata: Record<string, unknown>;
    banned_until?: string | null;
  },
  userError: null as unknown,
  roleRow: null as null | { role?: string; status?: string; organization_id?: string | null },
  roleError: null as unknown,
  apiKeyVerifyResult: { valid: false } as {
    valid: boolean;
    key?: { id: string; owner_id?: string | null; name: string; role: string; revoked_at?: string | null };
  },
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => [],
    set: vi.fn(),
  }),
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: mockState.user }, error: mockState.userError }),
      getSession: async () => ({ data: { session: null } }),
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: mockState.roleRow, error: mockState.roleError }),
        }),
      }),
    }),
  }),
}));

vi.mock('@/features/auth/api-keys/service', () => ({
  createApiKey: vi.fn(),
  verifyApiKey: async () => mockState.apiKeyVerifyResult,
  revokeApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  listApiKeys: vi.fn(),
  maskKey: (k: string) => k,
}));

vi.mock('@/lib/data-sync', () => ({
  syncTopic: vi.fn(),
  deleteTopic: vi.fn(),
}));

vi.mock('@/lib/cache/revalidation', () => ({
  invalidateTaxonomyCacheBestEffort: vi.fn(),
}));

vi.mock('@/lib/api-v2', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-v2')>();
  return {
    ...actual,
    db: () => ({
      from: () => ({
        insert: () => ({
          select: () => ({
            single: async () => ({ data: { id: 'node-1', title: 'Test' }, error: null }),
          }),
        }),
      }),
    }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  mockState.user = null;
  mockState.userError = null;
  mockState.roleRow = null;
  mockState.roleError = null;
  mockState.apiKeyVerifyResult = { valid: false };
});

describe('Fail-closed principal/session lookup & API key privilege boundaries', () => {
  it('fails closed on getCurrentPrincipal() and getSession() when user_roles lookup errors or is revoked', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://dsqlehdkyzfscrhfzfjv.supabase.co');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-placeholder-length-over-20');

    mockState.user = {
      id: 'user-owner-1',
      email: 'editor@example.com',
      app_metadata: { role: 'owner', is_super_admin: true },
      user_metadata: { name: 'Editor' },
    };

    const { getCurrentPrincipal } = await import('@/features/auth/principal');
    const { getSession } = await import('@/features/auth/auth-server');
    const { guardIntel } = await import('@/features/auth/intel-auth');
    const { can } = await import('@/features/auth/policy');

    // Case 1: Database lookup error must fail closed (never trust stale app_metadata.role='owner')
    mockState.roleRow = null;
    mockState.roleError = { message: 'db timeout' };

    const errPrincipal = await getCurrentPrincipal();
    expect(errPrincipal).toMatchObject({ role: 'guest', status: 'suspended', isSuperAdmin: false });
    expect(can(errPrincipal, 'story.publish')).toBe(false);

    const errSession = await getSession();
    expect(errSession?.user).toMatchObject({ role: 'guest', status: 'suspended' });
    expect(await guardIntel('newsroom', async () => errSession)).toMatchObject({
      authorized: false,
      reason: 'forbidden',
    });

    // Case 2: Soft-revoked status in user_roles must deny even with unexpired owner claims
    mockState.roleError = null;
    mockState.roleRow = { role: 'owner', status: 'revoked', organization_id: null };

    const revPrincipal = await getCurrentPrincipal();
    expect(revPrincipal?.status).toBe('suspended');
    expect(can(revPrincipal, 'story.create')).toBe(false);

    const revSession = await getSession();
    expect(revSession?.user).toMatchObject({ role: 'guest', status: 'suspended' });
    expect(await guardIntel('editorial', async () => revSession)).toMatchObject({
      authorized: false,
      reason: 'forbidden',
    });
  });

  it('rejects unauthenticated and reader-scoped API keys on v1/v2 editorial mutation routes', async () => {
    const { POST: evaluatePost } = await import('@/app/api/v1/editorial/evaluate/route');
    const { POST: v2NodesPost } = await import('@/app/api/v2/graph/nodes/route');
    const { POST: v2TimelinesPost } = await import('@/app/api/v2/timelines/route');

    // Unauthenticated -> 401
    for (const [handler, url] of [
      [evaluatePost, 'https://thebreakdown.in/api/v1/editorial/evaluate'],
      [v2NodesPost, 'https://thebreakdown.in/api/v2/graph/nodes'],
      [v2TimelinesPost, 'https://thebreakdown.in/api/v2/timelines'],
    ] as const) {
      const res = await handler(
        new NextRequest(url, { method: 'POST', body: JSON.stringify({}) }),
      );
      expect(res.status).toBe(401);
    }

    // Reader API key -> 403 Forbidden
    mockState.apiKeyVerifyResult = {
      valid: true,
      key: { id: 'k-reader', owner_id: 'u-reader', name: 'ReaderKey', role: 'reader', revoked_at: null },
    };

    for (const [handler, url] of [
      [evaluatePost, 'https://thebreakdown.in/api/v1/editorial/evaluate'],
      [v2NodesPost, 'https://thebreakdown.in/api/v2/graph/nodes'],
      [v2TimelinesPost, 'https://thebreakdown.in/api/v2/timelines'],
    ] as const) {
      const res = await handler(
        new NextRequest(url, {
          method: 'POST',
          headers: { 'x-api-key': 'tb_live_reader_key' },
          body: JSON.stringify({ title: 'Node' }),
        }),
      );
      expect(res.status).toBe(403);
    }

    // Revoked editor API key -> 403 Forbidden
    mockState.apiKeyVerifyResult = {
      valid: true,
      key: {
        id: 'k-revoked',
        owner_id: 'u-editor',
        name: 'RevokedEditorKey',
        role: 'editor',
        revoked_at: '2026-12-01T00:00:00Z',
      },
    };
    const revokedRes = await v2NodesPost(
      new NextRequest('https://thebreakdown.in/api/v2/graph/nodes', {
        method: 'POST',
        headers: { 'x-api-key': 'tb_live_revoked_editor_key' },
        body: JSON.stringify({ title: 'Node' }),
      }),
    );
    expect(revokedRes.status).toBe(403);

    // Active editor API key -> 201 Created on /api/v2/graph/nodes
    mockState.apiKeyVerifyResult = {
      valid: true,
      key: { id: 'k-editor', owner_id: 'u-editor', name: 'EditorKey', role: 'editor', revoked_at: null },
    };
    const okRes = await v2NodesPost(
      new NextRequest('https://thebreakdown.in/api/v2/graph/nodes', {
        method: 'POST',
        headers: { 'x-api-key': 'tb_live_editor_key' },
        body: JSON.stringify({ title: 'Valid Node' }),
      }),
    );
    expect(okRes.status).toBe(201);
  });
});
