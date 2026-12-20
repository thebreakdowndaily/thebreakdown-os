import { createServerClient } from '@supabase/ssr';
import { createBrowserClient } from '@supabase/ssr';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import type { GetAllCookies, SetAllCookies } from '@supabase/ssr';
import type { Database } from './schema';

type AddRelationships<T> = {
  [K in keyof T]: T[K] & { Relationships: [] }
}

export type TypedDatabase = {
  public: {
    Tables: AddRelationships<Database['public']['Tables']>;
    Views: Record<string, never>;
    Functions: Database['public']['Functions'];
    Enums: Record<string, never>;
  };
};

function getConfig() {
  const configuredUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const configuredKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (
    configuredUrl &&
    /^https?:\/\//.test(configuredUrl) &&
    configuredKey &&
    configuredKey.trim().length > 20
  ) {
    return { url: configuredUrl.trim(), anonKey: configuredKey.trim() };
  }

  // In production, misconfiguration must fail closed. In development/test, use
  // inert placeholders so demo mode and unit imports never touch live production.
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Supabase is not configured: set NEXT_PUBLIC_SUPABASE_URL and a publishable/anon key.');
  }

  return {
    url: 'https://placeholder.supabase.co',
    anonKey: 'placeholder-key-for-development-only',
  };
}

let browserClient: ReturnType<typeof createBrowserClient<TypedDatabase>> | null = null;

export function getBrowserClient() {
  if (browserClient) return browserClient;
  const { url, anonKey } = getConfig();
  browserClient = createBrowserClient<TypedDatabase>(url, anonKey);
  return browserClient;
}

export function getServerClient(getAll: GetAllCookies, setAll?: SetAllCookies) {
  const { url, anonKey } = getConfig();
  return createServerClient<TypedDatabase>(url, anonKey, {
    cookies: { getAll, setAll: setAll || (async () => {}) },
  });
}

let adminClient: ReturnType<typeof createClient<TypedDatabase>> | null = null;
let anonServerClient: ReturnType<typeof createClient<TypedDatabase>> | null = null;

export function getAnonClient(): SupabaseClient<TypedDatabase> {
  if (typeof window !== 'undefined') {
    return getBrowserClient();
  }
  if (!anonServerClient) {
    const { url, anonKey } = getConfig();
    anonServerClient = createClient<TypedDatabase>(url, anonKey, {
      auth: { persistSession: false },
    });
  }
  return anonServerClient;
}

/**
 * Returns an authoritative user-scoped Supabase client that preserves JWT context
 * and is constrained by PostgreSQL Row Level Security (RLS).
 */
export async function createUserScopedClient(): Promise<SupabaseClient<TypedDatabase>> {
  if (typeof window !== 'undefined') {
    return getBrowserClient();
  }

  try {
    const { cookies } = await import('next/headers');
    const cookieStore = await cookies();
    const { url, anonKey } = getConfig();
    return createServerClient<TypedDatabase>(url, anonKey, {
      cookies: {
        getAll: () => cookieStore.getAll(),
        setAll: (cookiesToSet) => {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Read-only context (e.g. Server Component)
          }
        },
      },
    });
  } catch {
    // Outside request context (e.g. build-time or background execution)
    return getAnonClient();
  }
}

/**
 * Explicitly privileged Supabase client powered by SUPABASE_SERVICE_ROLE_KEY.
 * Bypasses RLS. Strictly forbidden in client/browser environments.
 */
export function createServiceClient(): SupabaseClient<TypedDatabase> {
  if (typeof window !== 'undefined') {
    throw new Error('createServiceClient() is strictly forbidden in client/browser environments.');
  }
  return getServiceClient();
}

const KNOWN_PROD_SUPABASE_REF = 'mskyhaunnlwtwvsqcmav';
const KNOWN_STAGING_SUPABASE_REF = 'lvfovvidtowadmnggzzf';

export interface ResolvedServerSupabaseConfig {
  url: string;
  serviceRoleKey: string;
  environment: 'staging' | 'production' | 'default';
  projectRef: string | null;
  isMockFallback: boolean;
}

function isPlaceholderCredential(value?: string): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return (
    trimmed.includes('dummy.supabase.co') ||
    trimmed.includes('placeholder.supabase.co') ||
    trimmed.includes('YOUR-PROJECT') ||
    trimmed === 'placeholder_service_role_key' ||
    trimmed === 'dummy-admin-key'
  );
}

export function extractSupabaseProjectRef(urlStr?: string): string | null {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr.trim());
    const host = parsed.hostname.toLowerCase();
    const match = host.match(/^(?:db\.)?([a-z0-9]{15,32})\.supabase\.co$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function decodeJwtProjectRef(token?: string): string | null {
  if (!token) return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const json = atob(padded);
    const parsed = JSON.parse(json) as { ref?: unknown };
    return typeof parsed.ref === 'string' && parsed.ref.length > 0 ? parsed.ref : null;
  } catch {
    return null;
  }
}

function isStagingServerRuntime(): boolean {
  return (
    process.env.VERCEL_ENV === 'preview' ||
    process.env.APP_ENV === 'staging' ||
    process.env.TARGET_ENV === 'staging'
  );
}

function isProductionServerRuntime(): boolean {
  return (
    !isStagingServerRuntime() &&
    (process.env.VERCEL_ENV === 'production' || process.env.APP_ENV === 'production')
  );
}

function isValidHttpUrl(value?: string): string | null {
  if (isPlaceholderCredential(value)) return null;
  const trimmed = value!.trim();
  return /^https?:\/\//.test(trimmed) ? trimmed : null;
}

/**
 * Resolves authoritative server-side Supabase URL and service-role credentials.
 * In Preview / Staging deployments, prefers STAGING_SUPABASE_URL and STAGING_SUPABASE_SERVICE_ROLE_KEY,
 * forbids production project refs, and validates JWT project `ref` alignment without logging secrets.
 */
export function resolveServerSupabaseConfig(): ResolvedServerSupabaseConfig {
  if (typeof window !== 'undefined') {
    throw new Error('resolveServerSupabaseConfig() is strictly forbidden in client/browser environments.');
  }

  const isStaging = isStagingServerRuntime();
  const isProd = isProductionServerRuntime();
  const environment: ResolvedServerSupabaseConfig['environment'] = isStaging
    ? 'staging'
    : isProd
      ? 'production'
      : 'default';

  const stagingUrl = isValidHttpUrl(process.env.STAGING_SUPABASE_URL);
  const prodOrPublicUrl =
    isValidHttpUrl(process.env.SUPABASE_URL) || isValidHttpUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);

  if (isStaging && stagingUrl && stagingUrl.includes(KNOWN_PROD_SUPABASE_REF)) {
    throw new Error(
      'Cross-environment configuration error: STAGING_SUPABASE_URL points to a production Supabase project.'
    );
  }

  const selectedUrl = isStaging
    ? stagingUrl || prodOrPublicUrl
    : isProd
      ? isValidHttpUrl(process.env.SUPABASE_URL) || isValidHttpUrl(process.env.NEXT_PUBLIC_SUPABASE_URL)
      : prodOrPublicUrl;

  if (isStaging && selectedUrl && selectedUrl.includes(KNOWN_PROD_SUPABASE_REF)) {
    throw new Error(
      'Cross-environment configuration error: staging/preview runtime cannot connect to production Supabase project.'
    );
  }

  if (
    isProd &&
    selectedUrl &&
    (selectedUrl.includes(KNOWN_STAGING_SUPABASE_REF) || selectedUrl.toLowerCase().includes('staging'))
  ) {
    throw new Error(
      'Cross-environment configuration error: production runtime cannot connect to staging Supabase project.'
    );
  }

  const projectRef = extractSupabaseProjectRef(selectedUrl ?? undefined);

  const keyCandidates: Array<{ name: string; value: string }> = [];
  if (isStaging && !isPlaceholderCredential(process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY)) {
    const val = process.env.STAGING_SUPABASE_SERVICE_ROLE_KEY!.trim();
    if (decodeJwtProjectRef(val) === KNOWN_PROD_SUPABASE_REF) {
      throw new Error(
        'Cross-environment configuration error: STAGING_SUPABASE_SERVICE_ROLE_KEY references production Supabase project.'
      );
    }
    keyCandidates.push({ name: 'STAGING_SUPABASE_SERVICE_ROLE_KEY', value: val });
  }
  if (!isPlaceholderCredential(process.env.SUPABASE_SERVICE_ROLE_KEY)) {
    const val = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();
    keyCandidates.push({ name: 'SUPABASE_SERVICE_ROLE_KEY', value: val });
  }

  let selectedKey: string | null = null;
  let mismatchMessage: string | null = null;

  for (const candidate of keyCandidates) {
    const keyRef = decodeJwtProjectRef(candidate.value);
    if (isStaging && keyRef === KNOWN_PROD_SUPABASE_REF) {
      mismatchMessage = `Cross-environment configuration error: ${candidate.name} references production Supabase project in staging runtime.`;
      continue;
    }
    if (isProd && keyRef === KNOWN_STAGING_SUPABASE_REF) {
      mismatchMessage = `Cross-environment configuration error: ${candidate.name} references staging Supabase project in production runtime.`;
      continue;
    }
    if (projectRef && keyRef && keyRef !== projectRef) {
      mismatchMessage = `Supabase credential mismatch: ${candidate.name} project ref "${keyRef}" does not match target URL project ref "${projectRef}".`;
      continue;
    }
    selectedKey = candidate.value;
    break;
  }

  if (selectedUrl && !selectedKey && mismatchMessage) {
    throw new Error(mismatchMessage);
  }

  if (!selectedUrl || !selectedKey) {
    if (isStaging || isProd || process.env.NODE_ENV === 'production') {
      throw new Error(
        `Supabase service configuration missing for ${environment} environment: valid Supabase URL and service-role key are required.`
      );
    }
    return {
      url: selectedUrl || 'https://placeholder.supabase.co',
      serviceRoleKey: selectedKey || 'dummy-admin-key',
      environment,
      projectRef,
      isMockFallback: true,
    };
  }

  return {
    url: selectedUrl,
    serviceRoleKey: selectedKey,
    environment,
    projectRef,
    isMockFallback: false,
  };
}

export function hasServerSupabaseConfig(): boolean {
  try {
    const config = resolveServerSupabaseConfig();
    return !config.isMockFallback;
  } catch {
    return false;
  }
}

export function getServiceClient(): SupabaseClient<TypedDatabase> {
  if (typeof window !== 'undefined') {
    throw new Error('getServiceClient() is strictly forbidden in client/browser environments.');
  }
  if (adminClient) return adminClient;

  const config = resolveServerSupabaseConfig();
  if (config.isMockFallback && process.env.NODE_ENV !== 'production') {
    console.warn('SUPABASE_SERVICE_ROLE_KEY is missing. Using mock values.');
  }

  adminClient = createClient<TypedDatabase>(config.url, config.serviceRoleKey);
  return adminClient;
}

/**
 * Injects a service client instance for testing or server initialization.
 */
export function setServiceClient(client: SupabaseClient<TypedDatabase> | null): void {
  adminClient = client;
}

/**
 * Standard data-access client.
 * Enforces PostgreSQL Row-Level Security (RLS) by routing to user/anon scope.
 * Silent escalation to service_role is permanently eliminated.
 */
export function getSupabaseClient(): SupabaseClient<TypedDatabase> {
  if (typeof window === 'undefined') {
    return getAnonClient();
  }
  return getBrowserClient();
}
