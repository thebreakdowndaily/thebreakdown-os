import { getSupabaseAuth } from './auth-server';
import { isDemoMode, DEMO_USER } from './demo';
import { extractAuthoritativeRole, isDatabaseRoleSuperAdmin, normalizeIntelRole, type IntelRole } from './roles';
import type { User } from '@supabase/supabase-js';
import type { AppPermission } from './permissions';

export interface Principal {
  userId: string;
  email: string;
  name: string;
  role: IntelRole;
  isSuperAdmin: boolean;
  status: 'active' | 'suspended';
  organizationId: string | null;
  permissions?: AppPermission[];
}

export type DatabaseRoleLookupResult =
  | { ok: true; record: { role: IntelRole; status: 'active' | 'suspended'; organizationId: string | null } | null }
  | { ok: false };

/**
 * Queries the authoritative PostgreSQL user_roles table for server-side role assignment,
 * explicitly distinguishing an unavailable/failing lookup from a missing role row.
 */
export async function fetchUserRoleLookup(userId: string): Promise<DatabaseRoleLookupResult> {
  try {
    const supabase = await getSupabaseAuth();
    const { data, error } = await supabase
      .from('user_roles')
      .select('role, status, organization_id')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) {
      return { ok: false };
    }
    if (!data) {
      return { ok: true, record: null };
    }

    const row = data as { role?: string; status?: string; organization_id?: string | null };
    const role = normalizeIntelRole(typeof row.role === 'string' ? row.role : null);
    const status = row.status === 'active' ? 'active' : 'suspended';
    const organizationId = typeof row.organization_id === 'string' ? row.organization_id : null;
    return {
      ok: true,
      record: {
        role,
        status,
        organizationId,
      },
    };
  } catch {
    return { ok: false };
  }
}

/**
 * Queries the authoritative PostgreSQL user_roles table for server-side role assignment.
 * Returns null if database is unavailable or no record exists yet.
 */
export async function fetchUserRoleFromDatabase(
  userId: string
): Promise<{ role: IntelRole; status: 'active' | 'suspended'; organizationId: string | null } | null> {
  const res = await fetchUserRoleLookup(userId);
  return res.ok ? res.record : null;
}

/**
 * Derives a canonical, authoritative Principal from a verified Supabase User.
 * Privileges are derived strictly from server-controlled app_metadata and system claims.
 * Mutable user_metadata is NEVER used to grant permissions.
 */
export function resolvePrincipalFromUser(user: User): Principal {
  const role = extractAuthoritativeRole(user);
  const isSuperAdmin = role === 'owner' || user.app_metadata.is_super_admin === true;
  const status = (user.app_metadata.status === 'suspended' || (user.banned_until && new Date(user.banned_until) > new Date()))
    ? 'suspended'
    : 'active';

  return {
    userId: user.id,
    email: user.email ?? '',
    name: (user.user_metadata?.name as string | undefined) || user.email?.split('@')[0] || 'User',
    role,
    isSuperAdmin,
    status,
    organizationId: (user.app_metadata.organization_id as string | undefined) ?? null,
  };
}

/**
 * Retrieves the verified identity and authoritative principal of the current caller.
 * Flow:
 * Supabase Auth identity (getUser)
 * -> server-side user ID
 * -> database user_roles lookup (authoritative source of truth)
 * -> fallback to server-verified app_metadata claim (convenience cache)
 * -> centralized policy engine
 */
export async function getCurrentPrincipal(): Promise<Principal | null> {
  if (process.env.NODE_ENV === 'test') {
    return null;
  }

  if (isDemoMode()) {
    return {
      userId: DEMO_USER.id,
      email: DEMO_USER.email,
      name: DEMO_USER.name,
      role: DEMO_USER.role as IntelRole,
      isSuperAdmin: false,
      status: 'active',
      organizationId: null,
    };
  }

  try {
    const supabase = await getSupabaseAuth();
    const { data: { user }, error } = await supabase.auth.getUser();

    if (error || !user) {
      return null;
    }

    // 1. Authoritative database lookup
    const dbLookup = await fetchUserRoleLookup(user.id);
    if (!dbLookup.ok) {
      // Fail closed if authoritative role/status lookup fails so revoked/suspended
      // accounts never regain privileges via cached app_metadata claims.
      return {
        userId: user.id,
        email: user.email ?? '',
        name: (user.user_metadata?.name as string | undefined) || user.email?.split('@')[0] || 'User',
        role: 'guest',
        isSuperAdmin: false,
        status: 'suspended',
        organizationId: null,
      };
    }

    const dbRole = dbLookup.record;
    if (dbRole) {
      const isSuperAdmin = isDatabaseRoleSuperAdmin(dbRole.role);
      const isBanned = Boolean(user.banned_until && new Date(user.banned_until) > new Date());
      const status = (dbRole.status === 'suspended' || isBanned) ? 'suspended' : 'active';

      return {
        userId: user.id,
        email: user.email ?? '',
        name: (user.user_metadata?.name as string | undefined) || user.email?.split('@')[0] || 'User',
        role: dbRole.role,
        isSuperAdmin,
        status,
        organizationId: dbRole.organizationId ?? (user.app_metadata.organization_id as string | undefined) ?? null,
      };
    }

    // 2. Fallback to server-verified app_metadata claim (convenience cache).
    // Revocation invariant:
    // - Required soft-revocation method:
    //     UPDATE public.user_roles SET status = 'revoked' (or 'suspended').
    //   Keeping a non-active row denies access on the next authorization evaluation that
    //   observes the non-active database role status (including getCurrentPrincipal(),
    //   middleware.ts intel/workspace checks, and SQL current_app_role()), even for
    //   already-issued JWTs. It does not cancel in-flight requests or operations, and
    //   paths that do not query public.user_roles on an operation will not observe it.
    // - PROHIBITED for immediate revocation: hard deletion of an active public.user_roles
    //   row (DELETE). Removing the row makes dbRole null so database-backed checks fall
    //   back to app_metadata.role. Even if app_metadata is cleared and sessions are
    //   revoked in Auth, already-issued, unexpired JWT access tokens carry stale claims
    //   until token expiry (residual token-expiry risk) on stateless getClaims()/auth.jwt()
    //   checks. Do not treat metadata clearing or session revocation alone as immediate
    //   JWT invalidation.
    return resolvePrincipalFromUser(user);
  } catch {
    return null;
  }
}
