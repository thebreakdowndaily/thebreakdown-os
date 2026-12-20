/**
 * Canonical Publication Broker — Fail-Closed Executor Interface
 *
 * The sole database publication authority is `public.fn_execute_publication(uuid)`,
 * owned by `publication_security_owner` and executable ONLY by a dedicated
 * PostgreSQL login holding `publisher_worker` membership (NEVER PostgREST
 * `anon`, `authenticated`, `authenticator`, or `service_role`).
 *
 * This module enforces that rule at the application boundary:
 * - No caller may fall back to `service_role` direct mutation or retired RPCs.
 * - Missing dedicated executor credentials fail closed with an explicit error.
 */

export type CanonicalBrokerErrorCode =
  | 'ERR_PUBLICATION_EXECUTOR_UNAVAILABLE'
  | 'ERR_PUBLICATION_OPERATION_REQUIRED'
  | 'ERR_PUBLICATION_EXECUTION_REJECTED';

export class CanonicalPublicationBrokerError extends Error {
  readonly code: CanonicalBrokerErrorCode;
  readonly httpStatus: number;

  constructor(code: CanonicalBrokerErrorCode, message: string, httpStatus = 503) {
    super(message);
    this.name = 'CanonicalPublicationBrokerError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface ExecuteCanonicalPublicationInput {
  operationId: string;
  storyId: string;
  scheduleId?: string | null;
  claimToken?: string | null;
  expectedStoryVersion?: number;
  contentFingerprint?: string | null;
  dryRun?: boolean;
}

export interface ExecuteCanonicalPublicationResult {
  success: boolean;
  operationId: string;
  storyId: string;
  publishedAt?: string;
  authorizationId?: string;
  candidateId?: string;
  candidateSha256?: string;
  executorRole?: string;
  code?: string;
  detail?: string;
}

export interface CanonicalPublicationExecutor {
  executeOperation(operationId: string): Promise<ExecuteCanonicalPublicationResult>;
}

/**
 * Checks whether a dedicated out-of-band `publisher_worker` database connection
 * string is configured. PostgREST / Supabase `service_role` keys are NEVER
 * accepted here.
 */
export function hasDedicatedPublicationExecutorCredentials(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const dsn = env.PUBLICATION_EXECUTOR_DATABASE_URL?.trim();
  if (!dsn) return false;
  return dsn.startsWith('postgres://') || dsn.startsWith('postgresql://');
}

/**
 * Dispatches a durable publication operation through the canonical executor.
 * Always fails closed if `operationId` is missing, `DRY_RUN=true`, or no
 * dedicated `publisher_worker` executor is configured.
 */
export async function executeCanonicalPublication(
  input: ExecuteCanonicalPublicationInput,
  executor?: CanonicalPublicationExecutor,
): Promise<ExecuteCanonicalPublicationResult> {
  if (!input.operationId || input.operationId.trim().length === 0) {
    throw new CanonicalPublicationBrokerError(
      'ERR_PUBLICATION_OPERATION_REQUIRED',
      'Publication requires a durable public.publication_operations.operation_id bound to an EIC-signed candidate.',
      400,
    );
  }

  if (input.dryRun === true || process.env.DRY_RUN === 'true') {
    throw new CanonicalPublicationBrokerError(
      'ERR_PUBLICATION_EXECUTOR_UNAVAILABLE',
      'Live publication execution is disabled while DRY_RUN=true.',
      503,
    );
  }

  if (!executor) {
    if (!hasDedicatedPublicationExecutorCredentials()) {
      throw new CanonicalPublicationBrokerError(
        'ERR_PUBLICATION_EXECUTOR_UNAVAILABLE',
        'Dedicated publisher_worker database credentials (PUBLICATION_EXECUTOR_DATABASE_URL) are not configured. Service-role publication bypass is prohibited.',
        503,
      );
    }
    throw new CanonicalPublicationBrokerError(
      'ERR_PUBLICATION_EXECUTOR_UNAVAILABLE',
      'No dedicated PostgreSQL publisher_worker executor instance was supplied. Route execution via public.fn_execute_publication(uuid).',
      503,
    );
  }

  const res = await executor.executeOperation(input.operationId);
  if (!res.success) {
    throw new CanonicalPublicationBrokerError(
      'ERR_PUBLICATION_EXECUTION_REJECTED',
      `Canonical executor rejected operation ${input.operationId}: ${res.code ?? 'rejected'} ${res.detail ?? ''}`.trim(),
      409,
    );
  }
  return res;
}
