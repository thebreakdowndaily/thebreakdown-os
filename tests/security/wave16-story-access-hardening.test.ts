import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '@/features/auth/principal';
import type { Story } from '@/types/canonical';

const mocks = vi.hoisted(() => {
  const dbSingle = vi.fn(async () => ({ data: null, error: { code: 'PGRST116' } }));
  const dbMaybeSingle = vi.fn(async () => ({ data: null, error: null }));
  const dbEq = vi.fn(() => ({ single: dbSingle, maybeSingle: dbMaybeSingle }));
  const dbSelect = vi.fn(() => ({ eq: dbEq }));
  const dbFrom = vi.fn(() => ({ select: dbSelect }));
  const db = vi.fn(() => ({ from: dbFrom }));

  const svcSingle = vi.fn(async () => ({ data: null, error: { code: 'PGRST116' } }));
  const svcMaybeSingle = vi.fn(async () => ({ data: null, error: null }));
  const svcEq = vi.fn(() => ({ single: svcSingle, maybeSingle: svcMaybeSingle }));
  const svcSelect = vi.fn(() => ({ eq: svcEq }));
  const svcFrom = vi.fn(() => ({ select: svcSelect }));
  const getServiceClient = vi.fn(() => ({ from: svcFrom }));

  const getCurrentPrincipal = vi.fn<() => Promise<Principal | null>>(async () => null);
  const getStoryPrivilegedSpy = vi.fn(async () => undefined);
  const saveStorySpy = vi.fn(async (s: any) => s);
  const bootstrapServices = vi.fn(async () => ({
    stories: {
      getStory: vi.fn(async () => undefined),
      getStoryPrivileged: getStoryPrivilegedSpy,
      saveStory: saveStorySpy,
    },
  }));

  return {
    db,
    dbSingle,
    dbMaybeSingle,
    getServiceClient,
    svcSingle,
    svcMaybeSingle,
    getCurrentPrincipal,
    getStoryPrivilegedSpy,
    saveStorySpy,
    bootstrapServices,
  };
});

vi.mock('@/lib/api-v2', () => ({
  db: mocks.db,
}));

vi.mock('@/supabase/client', () => ({
  getServiceClient: mocks.getServiceClient,
  createClient: vi.fn(),
}));

vi.mock('@/features/auth/principal', () => ({
  getCurrentPrincipal: mocks.getCurrentPrincipal,
}));

vi.mock('@/services/bootstrap', () => ({
  bootstrapServices: mocks.bootstrapServices,
}));

import { CanonicalStoryService } from '@/services/stories/canonical-repository';
import { SupabaseStoryRepository } from '@/services/repositories/supabase/story';
import { saveStoryAction } from '@/app/cms/actions';
import { publishNowAction } from '@/app/intel/editorial/actions';
import { requireRole } from '@/features/auth/require-role';
import { ForbiddenError, UnauthorizedError } from '@/features/auth/require-auth';

const DRAFT_ROW = {
  id: '22222222-2222-4222-8222-222222222222',
  title: 'Unpublished Draft',
  slug: 'unpublished-draft',
  headline: 'Unpublished Draft',
  summary: 'Draft summary',
  hero_image: '/images/stories/test.jpg',
  author: 'editor-1',
  category: 'policy',
  status: 'review',
  publication_status: 'draft',
  is_test_artifact: false,
  story_type: 'analysis',
  evidence_score: 75,
  reading_time: 3,
  published_at: null,
  created_at: '2026-12-09T00:00:00.000Z',
  updated_at: '2026-12-09T00:00:00.000Z',
  tags: [],
  blocks: [],
  sources: [],
  claims: [],
  timeline: [],
  faq: [],
  charts: [],
  related_story_ids: [],
  related_entity_ids: [],
  related_topic_ids: [],
  version: 1,
};

const READER_PRINCIPAL: Principal = {
  userId: 'reader-w16',
  email: 'reader@thebreakdown.in',
  name: 'Reader',
  role: 'reader',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const REPORTER_PRINCIPAL: Principal = {
  userId: 'reporter-w16',
  email: 'reporter@thebreakdown.in',
  name: 'Reporter',
  role: 'reporter',
  isSuperAdmin: false,
  status: 'active',
  organizationId: null,
};

const SUSPENDED_EDITOR: Principal = {
  userId: 'suspended-editor-w16',
  email: 'suspended@thebreakdown.in',
  name: 'Suspended Editor',
  role: 'editor',
  isSuperAdmin: false,
  status: 'suspended',
  organizationId: null,
};

describe('Wave 16: Story Repository Least-Privilege and Authorization Hardening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.dbSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116' } });
    mocks.dbMaybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.svcSingle.mockResolvedValue({ data: null, error: { code: 'PGRST116' } });
    mocks.svcMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('CanonicalStoryService.getStory() defaults to RLS-respecting db() while getStoryPrivileged() uses service client', async () => {
    const service = new CanonicalStoryService();
    mocks.dbSingle.mockResolvedValueOnce({ data: null, error: { code: 'PGRST116' } });
    mocks.svcSingle.mockResolvedValueOnce({ data: DRAFT_ROW, error: null });

    const publicResult = await service.getStory(DRAFT_ROW.id);
    expect(publicResult).toBeUndefined();
    expect(mocks.db).toHaveBeenCalledTimes(1);
    expect(mocks.getServiceClient).not.toHaveBeenCalled();

    const privilegedResult = await service.getStoryPrivileged(DRAFT_ROW.id);
    expect(privilegedResult?.id).toBe(DRAFT_ROW.id);
    expect(privilegedResult?.status).toBe('review');
    expect(mocks.getServiceClient).toHaveBeenCalledTimes(1);
  });

  it('browser invocation of privileged reads and writes fails closed', async () => {
    const canonical = new CanonicalStoryService();
    const repo = new SupabaseStoryRepository();

    vi.stubGlobal('window', {});

    await expect(canonical.getStoryPrivileged(DRAFT_ROW.id)).rejects.toThrow(/browser context/i);
    await expect(repo.getStoryPrivileged(DRAFT_ROW.id)).rejects.toThrow(/browser context/i);
    await expect(
      repo.saveStoryPrivileged({ id: DRAFT_ROW.id, title: 'T', slug: 's', status: 'review' } as Story),
    ).rejects.toThrow(/browser context/i);
    await expect(repo.deleteStoryPrivileged(DRAFT_ROW.id)).rejects.toThrow(/browser context/i);
  });

  it('saveStoryAction() rejects missing, suspended, and unauthorized principals before getStoryPrivileged()', async () => {
    // 1. Missing principal
    mocks.getCurrentPrincipal.mockResolvedValueOnce(null);
    const rUnauth = await saveStoryAction({
      id: DRAFT_ROW.id,
      title: 'Test',
      slug: 'test',
      status: 'review',
      blocks: [],
    } as any);
    expect(rUnauth.success).toBe(false);
    expect(rUnauth.error).toMatch(/Unauthorized/i);

    // 2. Suspended editor
    mocks.getCurrentPrincipal.mockResolvedValueOnce(SUSPENDED_EDITOR);
    const rSuspended = await saveStoryAction({
      id: DRAFT_ROW.id,
      title: 'Test',
      slug: 'test',
      status: 'review',
      blocks: [],
    } as any);
    expect(rSuspended.success).toBe(false);
    expect(rSuspended.error).toMatch(/Suspended/i);

    // 3. Reader attempting draft edit
    mocks.getCurrentPrincipal.mockResolvedValueOnce(READER_PRINCIPAL);
    const rReader = await saveStoryAction({
      id: DRAFT_ROW.id,
      title: 'Test',
      slug: 'test',
      status: 'review',
      blocks: [],
    } as any);
    expect(rReader.success).toBe(false);
    expect(rReader.error).toMatch(/Forbidden/i);

    // 4. Reporter attempting direct publish
    mocks.getCurrentPrincipal.mockResolvedValueOnce(REPORTER_PRINCIPAL);
    const rReporterPub = await saveStoryAction({
      id: DRAFT_ROW.id,
      title: 'Test',
      slug: 'test',
      status: 'published',
      blocks: [],
    } as any);
    expect(rReporterPub.success).toBe(false);
    expect(rReporterPub.error).toMatch(/cannot publish/i);

    // None of the unauthorized/suspended calls may reach bootstrapServices or getStoryPrivileged
    expect(mocks.bootstrapServices).not.toHaveBeenCalled();
    expect(mocks.getStoryPrivilegedSpy).not.toHaveBeenCalled();
  });

  it('requireRole() and publishNowAction() reject suspended editors before story lookup', async () => {
    mocks.getCurrentPrincipal.mockResolvedValueOnce(null);
    await expect(requireRole('editor')).rejects.toBeInstanceOf(UnauthorizedError);

    mocks.getCurrentPrincipal.mockResolvedValueOnce(SUSPENDED_EDITOR);
    await expect(requireRole('editor')).rejects.toBeInstanceOf(ForbiddenError);

    mocks.getCurrentPrincipal.mockResolvedValueOnce(SUSPENDED_EDITOR);
    const res = await publishNowAction(DRAFT_ROW.id);
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/suspended/i);
    expect(mocks.getServiceClient).not.toHaveBeenCalled();
  });
});
