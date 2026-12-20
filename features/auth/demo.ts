import type { Session } from './auth-client';

const DEMO_FLAG = 'tb_demo_session';

export function isDemoMode(): boolean {
  const hasPublicKey = Boolean(
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );
  const noSupabase = !process.env.NEXT_PUBLIC_SUPABASE_URL || !hasPublicKey;
  return (
    noSupabase &&
    process.env.NODE_ENV === 'development' &&
    !process.env.VERCEL_ENV &&
    process.env.APP_ENV !== 'staging'
  );
}

export const DEMO_USER = {
  id: 'demo-editor',
  email: 'editor@demo.local',
  name: 'Demo Editor',
  image: null,
  emailVerified: true,
  role: 'editor',
} as const;

export function enableDemoSession(): void {
  if (typeof window !== 'undefined') localStorage.setItem(DEMO_FLAG, '1');
}

export function disableDemoSession(): void {
  if (typeof window !== 'undefined') localStorage.removeItem(DEMO_FLAG);
}

export function hasDemoSession(): boolean {
  if (typeof window === 'undefined') return false;
  return localStorage.getItem(DEMO_FLAG) === '1';
}

export function buildDemoSession(): Session {
  return {
    user: DEMO_USER,
    session: { id: DEMO_USER.id, expiresAt: Date.now() + 86400000 },
  };
}
