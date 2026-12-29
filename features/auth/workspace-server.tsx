import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getCurrentPrincipal, type Principal } from './principal';
import {
  decideWorkspaceAccess,
  type WorkspaceSurface,
} from './workspace-auth';

export type WorkspaceAuthorizationResult =
  | { authorized: true; principal: Principal }
  | {
      authorized: false;
      reason: 'inactive' | 'forbidden';
      principal: Principal;
    };

/**
 * Server-side workspace guard for App Router layouts, pages, and metadata builders.
 * Fails closed: redirects unauthenticated callers to /login and denies inactive or
 * insufficient-role principals without loading internal data.
 */
export async function authorizeWorkspace(
  surface: WorkspaceSurface,
  returnPath: string,
  resolvePrincipal: () => Promise<Principal | null> = getCurrentPrincipal,
): Promise<WorkspaceAuthorizationResult> {
  const principal = await resolvePrincipal();
  const decision = decideWorkspaceAccess(principal, surface);

  if (!decision.allowed) {
    if (decision.reason === 'unauthenticated') {
      redirect(`/login?redirect=${encodeURIComponent(returnPath)}`);
    }
    return {
      authorized: false,
      reason: decision.reason,
      principal: principal!,
    };
  }

  return { authorized: true, principal: principal! };
}

export function WorkspaceAccessDenied({
  surface,
  message,
}: {
  surface: WorkspaceSurface;
  message?: string;
}) {
  const defaultMessage =
    surface === 'admin'
      ? 'You need owner or managing editor privileges to access this page.'
      : 'Staff editorial privileges are required to access this workspace.';

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: '60vh',
        flexDirection: 'column',
        gap: 'var(--spacing-4)',
        padding: '24px',
        textAlign: 'center',
      }}
    >
      <h1
        style={{
          fontSize: 'var(--text-2xl)',
          fontWeight: 700,
          color: 'var(--color-text-primary)',
        }}
      >
        Access Denied
      </h1>
      <p
        style={{
          color: 'var(--color-text-secondary)',
          fontSize: 'var(--text-sm)',
          maxWidth: '420px',
        }}
      >
        {message ?? defaultMessage}
      </p>
      <Link
        href="/"
        style={{
          padding: 'var(--spacing-2) var(--spacing-4)',
          background: 'var(--color-brand-400)',
          color: '#000',
          borderRadius: 'var(--radius-md)',
          textDecoration: 'none',
          fontSize: 'var(--text-sm)',
          fontWeight: 500,
        }}
      >
        Return Home
      </Link>
    </div>
  );
}
