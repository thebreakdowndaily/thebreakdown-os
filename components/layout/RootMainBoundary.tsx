'use client';

import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

/**
 * Standalone/internal routes whose own shell renders `<main id="main-content">`.
 * The root layout omits `<main>` and `id="main-content"` so the child owns both
 * without nested landmarks or duplicate IDs.
 */
const SELF_OWNED_MAIN_WITH_ID_PREFIXES = [
  '/editor',
  '/operations',
  '/explorer',
  '/workspace',
];

const SELF_OWNED_MAIN_WITH_ID_EXACT = ['/editorial'];

/**
 * Standalone sub-product, internal, and account routes that render their own
 * `<main>` without `id="main-content"`. The root layout omits `<main>` while
 * retaining `id="main-content"` on the wrapper so the global Navigation skip
 * link remains a valid focusable target.
 */
const SELF_OWNED_MAIN_NO_ID_PREFIXES = [
  '/up403',
  '/cms',
  '/intel',
  '/newsroom',
  '/preview',
];

const SELF_OWNED_MAIN_NO_ID_EXACT = [
  '/editorial/knowledge',
  '/dashboard',
  '/reader',
  '/accessibility',
  '/performance',
  '/membership/licenses',
  '/reset-password',
];

function matchesRoute(pathname: string, exact: string[], prefixes: string[]): boolean {
  return (
    exact.includes(pathname) ||
    prefixes.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))
  );
}

export function RootMainBoundary({ children }: { children: ReactNode }) {
  const pathname = usePathname() || '';

  if (matchesRoute(pathname, SELF_OWNED_MAIN_WITH_ID_EXACT, SELF_OWNED_MAIN_WITH_ID_PREFIXES)) {
    return <div className="flex-1 pt-16 lg:pt-[72px]">{children}</div>;
  }

  if (matchesRoute(pathname, SELF_OWNED_MAIN_NO_ID_EXACT, SELF_OWNED_MAIN_NO_ID_PREFIXES)) {
    return (
      <div id="main-content" tabIndex={-1} className="flex-1 pt-16 lg:pt-[72px] focus:outline-none">
        {children}
      </div>
    );
  }

  return (
    <main id="main-content" tabIndex={-1} className="flex-1 pt-16 lg:pt-[72px] focus:outline-none">
      {children}
    </main>
  );
}
