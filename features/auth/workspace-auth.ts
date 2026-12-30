import { normalizeIntelRole, type IntelRole } from './roles';

export type WorkspaceSurface =
  | 'admin'
  | 'cms'
  | 'editor'
  | 'editorial'
  | 'operations'
  | 'performance'
  | 'newsroom'
  | 'radar'
  | 'preview';

export interface WorkspacePrincipalLike {
  role: string | null | undefined;
  status?: string | null;
}

export type WorkspaceAccessDecision =
  | { allowed: true; role: IntelRole }
  | {
      allowed: false;
      reason: 'unauthenticated' | 'inactive' | 'forbidden';
      status: 401 | 403;
    };

/**
 * Resolve the protected newsroom workspace surface from a request pathname.
 * Public routes return null.
 */
export function workspaceSurfaceFromPath(pathname: string): WorkspaceSurface | null {
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return 'admin';
  if (pathname === '/cms' || pathname.startsWith('/cms/')) return 'cms';
  if (pathname === '/editor' || pathname.startsWith('/editor/')) return 'editor';
  if (pathname === '/editorial' || pathname.startsWith('/editorial/')) return 'editorial';
  if (pathname === '/operations' || pathname.startsWith('/operations/')) return 'operations';
  if (pathname === '/performance' || pathname.startsWith('/performance/')) return 'performance';
  if (pathname === '/newsroom' || pathname.startsWith('/newsroom/')) return 'newsroom';
  if (pathname === '/radar' || pathname.startsWith('/radar/')) return 'radar';
  if (pathname === '/preview' || pathname.startsWith('/preview/')) return 'preview';
  return null;
}

/**
 * Canonical administrative privilege check for /admin.
 * Uses only canonical roles (`owner` and `managing_editor`) and never relies on an `admin` DB role.
 */
export function isAdminRole(role: string | null | undefined): boolean {
  const normalized = normalizeIntelRole(role);
  return normalized === 'owner' || normalized === 'managing_editor';
}

/**
 * Determine whether a role/status tuple permits entry into an internal workspace surface.
 * - `/admin`: `owner` or `managing_editor` with active status.
 * - `/cms`, `/editor`, `/editorial`: any active canonical staff role (excludes `guest` / `reader`).
 */
export function canAccessWorkspace(
  role: string | null | undefined,
  surface: WorkspaceSurface,
  status: string | null | undefined = 'active',
): boolean {
  if (status && status !== 'active') {
    return false;
  }

  const normalized = normalizeIntelRole(role);
  if (surface === 'admin') {
    return normalized === 'owner' || normalized === 'managing_editor';
  }

  return normalized !== 'guest';
}

/**
 * Pure policy evaluation for internal workspace routes.
 */
export function decideWorkspaceAccess(
  principal: WorkspacePrincipalLike | null,
  surface: WorkspaceSurface,
): WorkspaceAccessDecision {
  if (!principal) {
    return { allowed: false, reason: 'unauthenticated', status: 401 };
  }
  if (principal.status && principal.status !== 'active') {
    return { allowed: false, reason: 'inactive', status: 403 };
  }
  const role = normalizeIntelRole(principal.role);
  if (!canAccessWorkspace(role, surface, principal.status ?? 'active')) {
    return { allowed: false, reason: 'forbidden', status: 403 };
  }
  return { allowed: true, role };
}
