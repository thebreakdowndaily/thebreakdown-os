import { NextRequest, NextResponse } from 'next/server';
import type { AnalyticsEvent } from '@/utils/analytics';
import { validateApiKeyAsync } from '@/utils/api-auth';
import { getCurrentPrincipal } from '@/features/auth/principal';
import { isAdminRole } from '@/features/auth/workspace-auth';

interface EventStore {
  events: AnalyticsEvent[];
}

// Global store — persists across requests in development and test environments
const globalStore = global as unknown as { __analyticsEvents?: EventStore };
if (!globalStore.__analyticsEvents) {
  globalStore.__analyticsEvents = { events: [] };
}
const store = globalStore.__analyticsEvents;

export function getAnalyticsEvents(): AnalyticsEvent[] {
  return store.events;
}

export function getAnalyticsStore(): EventStore {
  return store;
}

export async function requireAnalyticsAdmin(request: NextRequest): Promise<NextResponse | null> {
  // 1. Check authoritative session principal (owner / managing_editor, active status).
  const sessionPrincipal = await getCurrentPrincipal();
  if (sessionPrincipal) {
    if (sessionPrincipal.status !== 'active' || !isAdminRole(sessionPrincipal.role)) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }
    return null;
  }

  // 2. Fallback to programmatic x-api-key authentication (admin/owner only).
  const key = request.headers.get('x-api-key');
  if (!key) return NextResponse.json({ error: 'Authentication required' }, { status: 401 });

  try {
    const principal = await validateApiKeyAsync(key);
    if (!principal || principal.role !== 'admin') {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }
  } catch {
    return NextResponse.json({ error: 'Authentication unavailable' }, { status: 503 });
  }
  return null;
}
