import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextRequest } from 'next/server';
import type { User } from '@supabase/supabase-js';
import type { Principal } from '@/features/auth/principal';
import {
  extractAuthoritativeRole,
  intelRoleLabel,
  normalizeIntelRole,
} from '@/features/auth/roles';
import { can } from '@/features/auth/policy';
import {
  MIN_PASSWORD_LENGTH,
  validatePassword,
} from '@/features/auth/password';
import {
  canAccessWorkspace,
  decideWorkspaceAccess,
  isAdminRole,
  workspaceSurfaceFromPath,
} from '@/features/auth/workspace-auth';

const {
  mockGetCurrentPrincipal,
  mockRedirect,
  mockBootstrapServices,
  mockLibBootstrapServices,
  mockEnsureEosSeed,
  mockGetEosStory,
  mockGetEosDossier,
  mockMiddlewareAuthState,
  mockSignUp,
} = vi.hoisted(() => ({
  mockGetCurrentPrincipal: vi.fn<() => Promise<Principal | null>>(),
  mockRedirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  mockBootstrapServices: vi.fn(),
  mockLibBootstrapServices: vi.fn(),
  mockEnsureEosSeed: vi.fn(),
  mockGetEosStory: vi.fn(),
  mockGetEosDossier: vi.fn(),
  mockMiddlewareAuthState: {
    claims: null as null | { sub: string; app_metadata?: Record<string, unknown> },
    claimsError: null as unknown,
    roleRecord: null as null | { role: string; status: string },
    roleLookupError: null as unknown,
  },
  mockSignUp: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  redirect: mockRedirect,
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  usePathname: () => '/cms',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/headers', () => ({
  cookies: async () => ({
    getAll: () => [],
  }),
}));

vi.mock('@/features/auth/principal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/auth/principal')>();
  return {
    ...actual,
    getCurrentPrincipal: mockGetCurrentPrincipal,
  };
});

vi.mock('@/services/bootstrap', () => ({
  bootstrapServices: mockBootstrapServices,
}));

vi.mock('@/lib/bootstrap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bootstrap')>();
  return {
    ...actual,
    bootstrapServices: mockLibBootstrapServices,
  };
});

vi.mock('@/lib/editorial/eos/eos-store', () => ({
  ensureEosSeed: mockEnsureEosSeed,
  getEosStories: vi.fn(() => [{ id: 'eos-private-1', title: 'SECRET_UNPUBLISHED_EOS_STORY' }]),
  getEosStory: mockGetEosStory,
  getEosDossier: mockGetEosDossier,
  getEosDossiers: vi.fn(() => []),
  getEosAssignments: vi.fn(() => []),
  getEosCollections: vi.fn(() => []),
  getEosOpportunities: vi.fn(() => []),
  getEosActivities: vi.fn(() => []),
  getEosMetrics: vi.fn(() => ({})),
  getEosGovernanceGap: vi.fn(() => ({})),
  getEosBlockers: vi.fn(() => []),
  getEosRecord: vi.fn(() => null),
}));

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({
    auth: {
      getClaims: async () => ({
        data: mockMiddlewareAuthState.claims ? { claims: mockMiddlewareAuthState.claims } : null,
        error: mockMiddlewareAuthState.claimsError,
      }),
      signUp: mockSignUp,
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: mockMiddlewareAuthState.roleRecord,
            error: mockMiddlewareAuthState.roleLookupError,
          }),
        }),
      }),
    }),
  }),
}));

function makePrincipal(
  role: Principal['role'],
  overrides: Partial<Principal> = {},
): Principal {
  return {
    userId: `user-${role}`,
    email: `${role}@thebreakdown.in`,
    name: `Test ${intelRoleLabel(role)}`,
    role,
    isSuperAdmin: role === 'owner',
    status: 'active',
    organizationId: null,
    ...overrides,
  };
}

function makeSupabaseUser(appMetadata: Record<string, unknown> = {}): User {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    aud: 'authenticated',
    role: 'authenticated',
    email: 'staff@thebreakdown.in',
    created_at: '2026-01-01T00:00:00.000Z',
    app_metadata: appMetadata,
    user_metadata: { name: 'Staff User' },
  } as User;
}

describe('Staging Auth Consistency & Authorization Boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'a'.repeat(32);
    mockMiddlewareAuthState.claims = null;
    mockMiddlewareAuthState.claimsError = null;
    mockMiddlewareAuthState.roleRecord = null;
    mockMiddlewareAuthState.roleLookupError = null;
  });

  describe('1. Canonical /admin role model (owner & managing_editor only)', () => {
    it('allows owner and managing_editor, denies editor/reporter/guest and rejects non-canonical "admin"', () => {
      expect(isAdminRole('owner')).toBe(true);
      expect(isAdminRole('managing_editor')).toBe(true);
      expect(isAdminRole('editor')).toBe(false);
      expect(isAdminRole('reporter')).toBe(false);
      expect(isAdminRole('guest')).toBe(false);
      // Never introduce a database 'admin' role: normalizeIntelRole maps unknown strings to guest.
      expect(normalizeIntelRole('admin')).toBe('guest');
      expect(isAdminRole('admin')).toBe(false);

      expect(canAccessWorkspace('owner', 'admin')).toBe(true);
      expect(canAccessWorkspace('managing_editor', 'admin')).toBe(true);
      expect(canAccessWorkspace('owner', 'admin', 'revoked')).toBe(false);
      expect(canAccessWorkspace('managing_editor', 'admin', 'suspended')).toBe(false);
      expect(canAccessWorkspace('editor', 'admin')).toBe(false);
      expect(canAccessWorkspace('reporter', 'admin')).toBe(false);
      expect(canAccessWorkspace('guest', 'admin')).toBe(false);
    });

    it('AdminPage renders Admin Panel for owner and managing_editor, denies editor/reporter/guest, redirects unauthenticated', async () => {
      const { default: AdminPage } = await import('@/app/admin/page');

      for (const allowedRole of ['owner', 'managing_editor'] as const) {
        mockGetCurrentPrincipal.mockResolvedValueOnce(makePrincipal(allowedRole));
        const html = renderToStaticMarkup(await AdminPage());
        expect(html).toContain('Admin Panel');
        expect(html).toContain(intelRoleLabel(allowedRole));
        expect(html).not.toContain('Access Denied');
      }

      for (const deniedRole of ['editor', 'reporter', 'guest'] as const) {
        mockGetCurrentPrincipal.mockResolvedValueOnce(makePrincipal(deniedRole));
        const html = renderToStaticMarkup(await AdminPage());
        expect(html).toContain('Access Denied');
        expect(html).toContain('owner or managing editor');
        expect(html).not.toContain('Admin Panel');
      }

      mockGetCurrentPrincipal.mockResolvedValueOnce(null);
      await expect(AdminPage()).rejects.toThrow('NEXT_REDIRECT:/login?redirect=%2Fadmin');
    });
  });

  describe('2. Editor, reporter, and guest permission boundaries', () => {
    it('enforces role boundaries for story authoring, publishing, and workspace entry', async () => {
      const owner = makePrincipal('owner');
      const managingEditor = makePrincipal('managing_editor');
      const editor = makePrincipal('editor');
      const reporter = makePrincipal('reporter');
      const guest = makePrincipal('guest');

      expect(can(owner, 'story.publish')).toBe(true);
      expect(can(managingEditor, 'story.publish')).toBe(true);
      expect(can(editor, 'story.publish')).toBe(true);
      expect(can(reporter, 'story.create')).toBe(true);
      expect(can(reporter, 'story.publish')).toBe(false);
      expect(can(guest, 'story.create')).toBe(false);
      expect(can(guest, 'story.update')).toBe(false);
      expect(can(guest, 'story.publish')).toBe(false);

      for (const surface of ['cms', 'editor', 'editorial'] as const) {
        expect(canAccessWorkspace(owner.role, surface)).toBe(true);
        expect(canAccessWorkspace(managingEditor.role, surface)).toBe(true);
        expect(canAccessWorkspace(editor.role, surface)).toBe(true);
        expect(canAccessWorkspace(reporter.role, surface)).toBe(true);
        expect(canAccessWorkspace(guest.role, surface)).toBe(false);
        expect(canAccessWorkspace('reader', surface)).toBe(false);
      }

      const { saveStoryAction } = await import('@/app/cms/actions');
      mockGetCurrentPrincipal.mockResolvedValueOnce(guest);
      const guestSave = await saveStoryAction({
        id: 'story-draft-1',
        title: 'Guest Injection',
        slug: 'guest-injection',
        status: 'draft',
        blocks: [],
      } as any);
      expect(guestSave.success).toBe(false);
      expect(guestSave.error).toMatch(/Forbidden/);
      expect(mockBootstrapServices).not.toHaveBeenCalled();
    });
  });

  describe('3. CMS badge and /cms + /editor + /editorial server-side lockdown for guests', () => {
    it('CMSLayout displays the actual authenticated user role badge and blocks guest shells without mounting children', async () => {
      const { default: CMSLayout } = await import('@/app/cms/layout');

      mockGetCurrentPrincipal.mockResolvedValueOnce(
        makePrincipal('managing_editor', { name: 'Meera Nair' }),
      );
      const staffHtml = renderToStaticMarkup(
        await CMSLayout({ children: createElement('div', null, 'CMS_PROTECTED_CHILD') }),
      );
      expect(staffHtml).toContain('Managing Editor');
      expect(staffHtml).toContain('Meera Nair (Managing Editor)');
      expect(staffHtml).toContain('>M<');
      expect(staffHtml).toContain('CMS_PROTECTED_CHILD');
      expect(staffHtml).not.toContain('(admin)');

      mockGetCurrentPrincipal.mockResolvedValueOnce(makePrincipal('guest', { name: 'Reader User' }));
      const guestHtml = renderToStaticMarkup(
        await CMSLayout({ children: createElement('div', null, 'CMS_PROTECTED_CHILD') }),
      );
      expect(guestHtml).toContain('Access Denied');
      expect(guestHtml).not.toContain('CMS_PROTECTED_CHILD');
      expect(guestHtml).not.toContain('(admin)');
    });

    it('guest cannot trigger CMS or Editor data loaders or retrieve unpublished/dossier titles via pages or metadata', async () => {
      const guest = makePrincipal('guest');
      mockGetEosStory.mockReturnValue({
        id: 'eos-private-1',
        title: 'UNPUBLISHED_EOS_INVESTIGATION',
        claims: [],
      });
      mockGetEosDossier.mockReturnValue({
        id: 'dossier-private-1',
        title: 'CONFIDENTIAL_DOSSIER_TITLE',
        constituencyIds: ['up-01'],
      });

      const { default: CMSPage } = await import('@/app/cms/page');
      const { default: CMSStoryListPage } = await import('@/app/cms/stories/page');
      const { default: StoryEditorPage } = await import('@/app/cms/story/[id]/page');
      const { default: CmsDatasetsPage } = await import('@/app/cms/datasets/page');
      const { default: CmsDatasetEditPage } = await import('@/app/cms/datasets/[slug]/page');
      const { default: CmsDatasetNewPage } = await import('@/app/cms/datasets/new/page');
      const { default: EditorDashboardPage } = await import('@/app/editor/page');
      const { default: EditorLayout } = await import('@/app/editor/layout');
      const { default: EditorAnalyticsPage } = await import('@/app/editor/analytics/page');
      const { default: EditorAssignmentsPage } = await import('@/app/editor/assignments/page');
      const { default: EditorCollectionsPage } = await import('@/app/editor/collections/page');
      const { default: EditorGovernancePage } = await import('@/app/editor/governance/page');
      const { default: EditorStoryPage, generateMetadata: storyMeta } = await import(
        '@/app/editor/stories/[id]/page'
      );
      const { default: EditorDossierPage, generateMetadata: dossierMeta } = await import(
        '@/app/editor/dossier/[id]/page'
      );
      const { default: EditorFactCheckPage, generateMetadata: factCheckMeta } = await import(
        '@/app/editor/fact-check/[id]/page'
      );
      const { default: EditorCitationsPage, generateMetadata: citationsMeta } = await import(
        '@/app/editor/citations/[id]/page'
      );
      const { default: EditorialDashboardPage } = await import('@/app/editorial/page');
      const { default: KnowledgeEditorialPage } = await import('@/app/editorial/knowledge/page');

      mockGetCurrentPrincipal.mockResolvedValue(guest);

      const cmsHtml = renderToStaticMarkup(await CMSPage());
      const cmsListHtml = renderToStaticMarkup(await CMSStoryListPage());
      const cmsStoryHtml = renderToStaticMarkup(
        await StoryEditorPage({ params: Promise.resolve({ id: 'draft-1' }) }),
      );
      const cmsDatasetsHtml = renderToStaticMarkup(await CmsDatasetsPage());
      const cmsDatasetEditHtml = renderToStaticMarkup(
        await CmsDatasetEditPage({ params: Promise.resolve({ slug: 'test-ds' }) }),
      );
      const cmsDatasetNewHtml = renderToStaticMarkup(await CmsDatasetNewPage());
      const editorLayoutHtml = renderToStaticMarkup(
        await EditorLayout({ children: createElement('div', null, 'EOS_CHILD') }),
      );
      const editorHtml = renderToStaticMarkup(await EditorDashboardPage());
      const editorAnalyticsHtml = renderToStaticMarkup(await EditorAnalyticsPage());
      const editorAssignmentsHtml = renderToStaticMarkup(await EditorAssignmentsPage());
      const editorCollectionsHtml = renderToStaticMarkup(await EditorCollectionsPage());
      const editorGovernanceHtml = renderToStaticMarkup(await EditorGovernancePage());
      const editorStoryHtml = renderToStaticMarkup(
        await EditorStoryPage({ params: Promise.resolve({ id: 'eos-private-1' }) }),
      );
      const editorDossierHtml = renderToStaticMarkup(
        await EditorDossierPage({ params: Promise.resolve({ id: 'dossier-private-1' }) }),
      );
      const editorFactCheckHtml = renderToStaticMarkup(
        await EditorFactCheckPage({ params: Promise.resolve({ id: 'eos-private-1' }) }),
      );
      const editorCitationsHtml = renderToStaticMarkup(
        await EditorCitationsPage({ params: Promise.resolve({ id: 'eos-private-1' }) }),
      );
      const editorialHtml = renderToStaticMarkup(await EditorialDashboardPage());
      const knowledgeHtml = renderToStaticMarkup(await KnowledgeEditorialPage());

      for (const html of [
        cmsHtml,
        cmsListHtml,
        cmsStoryHtml,
        cmsDatasetsHtml,
        cmsDatasetEditHtml,
        cmsDatasetNewHtml,
        editorLayoutHtml,
        editorHtml,
        editorAnalyticsHtml,
        editorAssignmentsHtml,
        editorCollectionsHtml,
        editorGovernanceHtml,
        editorStoryHtml,
        editorDossierHtml,
        editorFactCheckHtml,
        editorCitationsHtml,
        editorialHtml,
        knowledgeHtml,
      ]) {
        expect(html).toContain('Access Denied');
        expect(html).not.toContain('UNPUBLISHED_EOS_INVESTIGATION');
        expect(html).not.toContain('CONFIDENTIAL_DOSSIER_TITLE');
        expect(html).not.toContain('EOS_CHILD');
      }

      expect(mockBootstrapServices).not.toHaveBeenCalled();
      expect(mockLibBootstrapServices).not.toHaveBeenCalled();
      expect(mockEnsureEosSeed).not.toHaveBeenCalled();

      // Metadata generators must not leak unpublished titles to guest either.
      const sMeta = await storyMeta({ params: Promise.resolve({ id: 'eos-private-1' }) });
      const dMeta = await dossierMeta({ params: Promise.resolve({ id: 'dossier-private-1' }) });
      const fMeta = await factCheckMeta({ params: Promise.resolve({ id: 'eos-private-1' }) });
      const cMeta = await citationsMeta({ params: Promise.resolve({ id: 'eos-private-1' }) });
      expect(sMeta.title).toBe('Editorial Operating System');
      expect(dMeta.title).toBe('Editorial Operating System');
      expect(fMeta.title).toBe('Editorial Operating System');
      expect(cMeta.title).toBe('Editorial Operating System');
      expect(mockEnsureEosSeed).not.toHaveBeenCalled();
    });

    it('middleware enforces role boundaries on /admin, /cms, /editor, /editorial while preserving public /api/stories', async () => {
      const { middleware } = await import('@/middleware');

      expect(workspaceSurfaceFromPath('/admin')).toBe('admin');
      expect(workspaceSurfaceFromPath('/cms/stories')).toBe('cms');
      expect(workspaceSurfaceFromPath('/editor/dossier/1')).toBe('editor');
      expect(workspaceSurfaceFromPath('/editorial/knowledge')).toBe('editorial');
      expect(workspaceSurfaceFromPath('/story/mgnrega-reform')).toBeNull();

      // Guest denied on /admin, /cms, /editor, /editorial
      mockMiddlewareAuthState.claims = { sub: 'guest-id', app_metadata: { role: 'reader' } };
      mockMiddlewareAuthState.roleRecord = { role: 'guest', status: 'active' };
      for (const path of ['/admin', '/cms', '/cms/stories', '/editor', '/editorial']) {
        const res = await middleware(new NextRequest(`https://staging.example${path}`));
        expect(res.status).toBe(403);
      }

      // Editor denied on /admin, allowed on /cms & /editor
      mockMiddlewareAuthState.claims = { sub: 'editor-id', app_metadata: { role: 'editor' } };
      mockMiddlewareAuthState.roleRecord = { role: 'editor', status: 'active' };
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(403);
      expect((await middleware(new NextRequest('https://staging.example/cms'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/editor'))).status).toBe(200);

      // Managing Editor & Owner allowed on /admin
      mockMiddlewareAuthState.roleRecord = { role: 'managing_editor', status: 'active' };
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(200);
      mockMiddlewareAuthState.roleRecord = { role: 'owner', status: 'active' };
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(200);

      // Public story route remains public without auth
      mockMiddlewareAuthState.claims = null;
      mockMiddlewareAuthState.roleRecord = null;
      const publicPageRes = await middleware(
        new NextRequest('https://staging.example/story/mgnrega-reform'),
      );
      expect(publicPageRes.status).toBe(200);
    });
  });

  describe('4. Registration & password-reset validation consistency', () => {
    it('shares a minimum password length of 8 across register API, authService, and reset-password', async () => {
      expect(MIN_PASSWORD_LENGTH).toBe(8);
      expect(validatePassword('123456').valid).toBe(false);
      expect(validatePassword('1234567').valid).toBe(false);
      expect(validatePassword('12345678').valid).toBe(true);

      const { POST: registerPost } = await import('@/app/api/v1/auth/register/route');
      const shortRes = await registerPost(
        new NextRequest('http://localhost:3000/api/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            name: 'Staging User',
            email: 'staging@example.com',
            password: '1234567',
          }),
        }),
      );
      expect(shortRes.status).toBe(400);
      expect(mockSignUp).not.toHaveBeenCalled();

      mockSignUp.mockResolvedValueOnce({ data: { user: { id: 'u1' }, session: null }, error: null });
      const validRes = await registerPost(
        new NextRequest('http://localhost:3000/api/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            name: 'Staging User',
            email: 'staging@example.com',
            password: '12345678',
          }),
        }),
      );
      expect(validRes.status).toBe(201);
      expect(mockSignUp).toHaveBeenCalledOnce();

      const { authService } = await import('@/services/auth/service');
      const serviceShortRes = await authService.signUpEmail({
        name: 'Staging User',
        email: 'staging@example.com',
        password: '1234567',
      });
      expect(serviceShortRes.error?.message).toContain('8');

      const { RegisterForm } = await import('@/features/auth/components/RegisterForm');
      const { default: ResetPasswordPage } = await import('@/app/reset-password/page');
      const registerHtml = renderToStaticMarkup(createElement(RegisterForm));
      const resetHtml = renderToStaticMarkup(createElement(ResetPasswordPage));
      expect(registerHtml).toContain('minLength="8"');
      expect(registerHtml).toContain('At least 8 characters');
      expect(resetHtml).toContain('minLength="8"');
    });
  });

  describe('5. Role revocation and app_metadata.role fallback behavior', () => {
    it('denies on the next DB-observing evaluation when user_roles is revoked/suspended, and shows residual JWT risk on row deletion', async () => {
      const { middleware } = await import('@/middleware');
      const { resolvePrincipalFromUser, fetchUserRoleFromDatabase } = await import(
        '@/features/auth/principal'
      );

      // Case A: Active database role grants expected access even if JWT app_metadata is lower/empty
      mockMiddlewareAuthState.claims = {
        sub: 'active-editor',
        app_metadata: { role: 'reader' },
      };
      mockMiddlewareAuthState.roleRecord = { role: 'editor', status: 'active' };
      expect((await middleware(new NextRequest('https://staging.example/cms'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(403);

      // Case B: Soft revocation via status='revoked' or 'suspended' takes effect on the next
      // authorization evaluation that observes the non-active database role status (e.g.,
      // middleware.ts workspace/intel lookups and fetchUserRoleFromDatabase/getCurrentPrincipal),
      // even with an unexpired/stale JWT carrying app_metadata.role='owner' and is_super_admin=true.
      // Soft revocation does not cancel in-flight requests/operations, and assumes the evaluated
      // path queries public.user_roles rather than relying purely on stateless claims.
      mockMiddlewareAuthState.claims = {
        sub: 'revoked-user',
        app_metadata: { role: 'owner', is_super_admin: true },
      };
      for (const blockedStatus of ['revoked', 'suspended'] as const) {
        mockMiddlewareAuthState.roleRecord = { role: 'owner', status: blockedStatus };
        expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(403);
        expect((await middleware(new NextRequest('https://staging.example/cms'))).status).toBe(403);
        expect(
          decideWorkspaceAccess({ role: 'owner', status: blockedStatus }, 'cms'),
        ).toEqual({ allowed: false, reason: 'inactive', status: 403 });

        const dbNormalized = await fetchUserRoleFromDatabase('revoked-user');
        expect(dbNormalized).toEqual({ role: 'owner', status: 'suspended', organizationId: null });
      }

      // Case C: Hard deletion of public.user_roles row (roleRecord=null) while JWT claims are still
      // unexpired leaves authorization active through stale app_metadata.role & is_super_admin.
      mockMiddlewareAuthState.roleRecord = null;
      mockMiddlewareAuthState.claims = {
        sub: 'deleted-role-user',
        app_metadata: { role: 'owner', is_super_admin: true },
      };
      // Stale access token still passes middleware if row was deleted without clearing app_metadata!
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(200);

      const userWithStaleMetadata = makeSupabaseUser({
        role: 'owner',
        is_super_admin: true,
      });
      expect(extractAuthoritativeRole(userWithStaleMetadata)).toBe('owner');
      const fallbackPrincipal = resolvePrincipalFromUser(userWithStaleMetadata);
      expect(fallbackPrincipal.role).toBe('owner');
      expect(fallbackPrincipal.isSuperAdmin).toBe(true);

      // Case D: Clearing BOTH app_metadata.role and is_super_admin plus banning/revoking sessions
      // stops future refreshes and updates getUser()/resolvePrincipalFromUser(), but MUST NOT be
      // claimed to immediately invalidate already-issued, unexpired JWT access tokens checked via
      // stateless getClaims()/auth.jwt() if the public.user_roles row was hard-deleted (residual
      // token-expiry risk). Only UPDATE public.user_roles SET status = 'revoked' / 'suspended'
      // enforces revocation on the next authorization evaluation that observes the database role
      // status (without cancelling in-flight requests or operations); hard deletion of an active
      // role row is prohibited for immediate revocation.
      const clearedUser = makeSupabaseUser({ role: null, is_super_admin: false });
      expect(extractAuthoritativeRole(clearedUser)).toBe('guest');
      const clearedPrincipal = resolvePrincipalFromUser(clearedUser);
      expect(clearedPrincipal.role).toBe('guest');
      expect(clearedPrincipal.isSuperAdmin).toBe(false);
      expect(can(clearedPrincipal, 'story.publish')).toBe(false);

      const bannedUser = makeSupabaseUser({ role: 'owner', is_super_admin: true });
      bannedUser.banned_until = new Date(Date.now() + 3600_000).toISOString();
      const bannedPrincipal = resolvePrincipalFromUser(bannedUser);
      expect(bannedPrincipal.status).toBe('suspended');
      expect(decideWorkspaceAccess(bannedPrincipal, 'admin')).toEqual({
        allowed: false,
        reason: 'inactive',
        status: 403,
      });

      // Already-issued unexpired JWT claims still pass middleware if role row was hard-deleted:
      mockMiddlewareAuthState.roleRecord = null;
      mockMiddlewareAuthState.claims = {
        sub: 'already-issued-jwt-after-hard-delete',
        app_metadata: { role: 'owner', is_super_admin: true },
      };
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(200);

      // Operations, Performance, Newsroom, Radar & Preview routes deny guest/revoked and allow active staff
      mockMiddlewareAuthState.roleRecord = { role: 'guest', status: 'active' };
      mockMiddlewareAuthState.claims = { sub: 'guest-ops-check', app_metadata: { role: 'guest' } };
      expect((await middleware(new NextRequest('https://staging.example/operations'))).status).toBe(403);
      expect((await middleware(new NextRequest('https://staging.example/performance'))).status).toBe(403);
      expect((await middleware(new NextRequest('https://staging.example/newsroom'))).status).toBe(403);
      expect((await middleware(new NextRequest('https://staging.example/radar'))).status).toBe(403);
      expect((await middleware(new NextRequest('https://staging.example/preview/story/mgnrega-reform'))).status).toBe(403);

      mockMiddlewareAuthState.roleRecord = { role: 'reporter', status: 'active' };
      mockMiddlewareAuthState.claims = { sub: 'staff-ops-check', app_metadata: { role: 'reporter' } };
      expect((await middleware(new NextRequest('https://staging.example/operations'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/performance'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/newsroom'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/radar'))).status).toBe(200);
      expect((await middleware(new NextRequest('https://staging.example/preview/story/mgnrega-reform'))).status).toBe(200);

      // Database lookup failure in middleware fails closed (503) rather than trusting stale claims
      mockMiddlewareAuthState.roleRecord = null;
      mockMiddlewareAuthState.roleLookupError = { message: 'connection refused' };
      mockMiddlewareAuthState.claims = { sub: 'db-err-user', app_metadata: { role: 'owner', is_super_admin: true } };
      expect((await middleware(new NextRequest('https://staging.example/admin'))).status).toBe(503);
      expect((await middleware(new NextRequest('https://staging.example/newsroom'))).status).toBe(503);
      mockMiddlewareAuthState.roleLookupError = null;

      // Unauthenticated redirect from /admin, /radar, and /preview carries no-store private cache headers
      mockMiddlewareAuthState.claims = null;
      for (const guardedPath of ['/admin', '/radar', '/preview/story/mgnrega-reform']) {
        const redir = await middleware(new NextRequest(`https://staging.example${guardedPath}`));
        expect(redir.status).toBe(307);
        expect(redir.headers.get('cache-control')).toContain('no-store');
      }

      // Intel guard fails closed on revoked/suspended status even when a cached role string is present
      const { guardIntel } = await import('@/features/auth/intel-auth');
      expect(
        await guardIntel('newsroom', async () => ({ user: { role: 'owner', status: 'suspended' } }))
      ).toMatchObject({ authorized: false, reason: 'forbidden', role: 'guest' });
    });
  });
});
