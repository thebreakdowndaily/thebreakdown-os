import { describe, expect, it, vi } from 'vitest';
import {
  CanonicalPublicationBrokerError,
  executeCanonicalPublication,
  hasDedicatedPublicationExecutorCredentials,
} from '@/lib/editorial/canonical-publication-broker';

describe('Canonical Publication Broker (fail-closed)', () => {
  it('detects dedicated postgres DSNs only and rejects missing/non-postgres values', () => {
    expect(hasDedicatedPublicationExecutorCredentials({})).toBe(false);
    expect(hasDedicatedPublicationExecutorCredentials({ PUBLICATION_EXECUTOR_DATABASE_URL: 'https://proj.supabase.co' })).toBe(false);
    expect(hasDedicatedPublicationExecutorCredentials({ PUBLICATION_EXECUTOR_DATABASE_URL: 'postgres://publisher_worker@host:5432/postgres' })).toBe(true);
    expect(hasDedicatedPublicationExecutorCredentials({ PUBLICATION_EXECUTOR_DATABASE_URL: 'postgresql://publisher_worker@host:5432/postgres' })).toBe(true);
  });

  it('rejects calls missing operationId', async () => {
    await expect(
      executeCanonicalPublication({ operationId: '', storyId: 's1', dryRun: false }),
    ).rejects.toMatchObject({ code: 'ERR_PUBLICATION_OPERATION_REQUIRED', httpStatus: 400 });
  });

  it('fails closed when DRY_RUN=true', async () => {
    await expect(
      executeCanonicalPublication({ operationId: 'op-1', storyId: 's1', dryRun: true }),
    ).rejects.toMatchObject({ code: 'ERR_PUBLICATION_EXECUTOR_UNAVAILABLE', httpStatus: 503 });
  });

  it('fails closed when dedicated publisher_worker credentials are absent', async () => {
    const prevDsn = process.env.PUBLICATION_EXECUTOR_DATABASE_URL;
    const prevDry = process.env.DRY_RUN;
    delete process.env.PUBLICATION_EXECUTOR_DATABASE_URL;
    process.env.DRY_RUN = 'false';
    try {
      await expect(
        executeCanonicalPublication({ operationId: 'op-1', storyId: 's1' }),
      ).rejects.toBeInstanceOf(CanonicalPublicationBrokerError);
    } finally {
      if (prevDsn === undefined) delete process.env.PUBLICATION_EXECUTOR_DATABASE_URL;
      else process.env.PUBLICATION_EXECUTOR_DATABASE_URL = prevDsn;
      if (prevDry === undefined) delete process.env.DRY_RUN;
      else process.env.DRY_RUN = prevDry;
    }
  });

  it('propagates executor rejection and returns success on valid execution', async () => {
    const rejecting = {
      executeOperation: vi.fn().mockResolvedValue({
        success: false,
        operationId: 'op-1',
        storyId: 's1',
        code: '23514',
        detail: 'invalid signature',
      }),
    };
    await expect(
      executeCanonicalPublication({ operationId: 'op-1', storyId: 's1', dryRun: false }, rejecting),
    ).rejects.toMatchObject({ code: 'ERR_PUBLICATION_EXECUTION_REJECTED', httpStatus: 409 });

    const accepting = {
      executeOperation: vi.fn().mockResolvedValue({
        success: true,
        operationId: 'op-2',
        storyId: 's1',
        publishedAt: '2026-12-20T10:00:00.000Z',
        executorRole: 'publisher_worker',
      }),
    };
    const res = await executeCanonicalPublication(
      { operationId: 'op-2', storyId: 's1', dryRun: false },
      accepting,
    );
    expect(res.success).toBe(true);
    expect(res.executorRole).toBe('publisher_worker');
  });
});
