'use client';

import React, { useState, useCallback } from 'react';
import Link from 'next/link';
import Image from 'next/image';
import SearchBar from '@/components/ui/SearchBar';

interface HeaderProps {
  transparent?: boolean;
}

const navLinks = [
  { label: "Topics", href: "/topics" },
  { label: "Briefings", href: "/stories" },
  { label: "Library", href: "/series" },
  { label: "Data", href: "/data" },
  { label: "Trust", href: "/trust" }
];

/* ── Inline SVG icons (no icon system dependency) ──────────────────────── */
const MenuIcon: React.FC = () => (
  <svg
    style={{ width: 'var(--spacing-6)', height: 'var(--spacing-6)' }}
    fill="none"
    stroke="currentColor"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
  </svg>
);

const CloseIcon: React.FC = () => (
  <svg
    style={{ width: 'var(--spacing-6)', height: 'var(--spacing-6)' }}
    fill="none"
    stroke="currentColor"
    viewBox="0 0 24 24"
    aria-hidden="true"
  >
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
  </svg>
);

/* ── Header ────────────────────────────────────────────────────────────── */
const Header: React.FC<HeaderProps> = ({ transparent = false }) => {
  const [mobileOpen, setMobileOpen] = useState(false);

  const toggleMobile = useCallback(() => { setMobileOpen((prev) => !prev); }, []);
  const closeMobile = useCallback(() => { setMobileOpen(false); }, []);

  return (
    <header
      style={{
        position: 'sticky',
        top: 0,
        zIndex: 'var(--z-sticky)',
        width: '100%',
        backgroundColor: transparent
          ? 'color-mix(in srgb, var(--color-bg-primary) 80%, transparent)'
          : 'var(--color-bg-primary)',
        backdropFilter: transparent ? 'blur(8px)' : 'none',
        WebkitBackdropFilter: transparent ? 'blur(8px)' : 'none',
        borderBottom: '1px solid var(--color-border-default)',
      }}
      role="banner"
    >
      {/* Skip to main content link for keyboard & screen reader accessibility */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-4 focus:z-[var(--z-modal)] focus:px-4 focus:py-2 focus:bg-neutral-900 focus:text-[var(--color-brand-400)] focus:border focus:border-amber-500/60 focus:rounded-md focus:shadow-lg focus:outline-none focus:font-mono focus:text-xs"
      >
        Skip to main content
      </a>

      <div
        style={{
          maxWidth: '80rem',
          margin: '0 auto',
          padding: '0 var(--spacing-4)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            height: '4rem',
            gap: 'var(--spacing-4)',
          }}
        >
          {/* Logo */}
<Link
  href="/"
  style={{
    display: "flex",
    alignItems: "center",
    gap: "12px",
    textDecoration: "none",
    flexShrink: 0,
  }}
>
  <Image
    src="/b-mark.jpg"
    alt=""
    width={24}
    height={24}
    style={{
      borderRadius: "2px",
      display: "block"
    }}
    priority
  />

  {/* Logo Text */}
  <div style={{ display: "flex", flexDirection: "column" }}>
    <span
      style={{
        fontSize: "var(--text-xl)",
        fontWeight: "var(--font-weight-bold)",
        color: "var(--color-brand-400)",
        lineHeight: 1.1,
      }}
    >
      The Breakdown{' '}
    </span>

    <span
      style={{
        fontSize: "var(--text-xs)",
        color: "var(--color-text-muted)",
        letterSpacing: "0.08em",
      }}
    >
      India Explained
    </span>
    <span className="sr-only"> — Home</span>
  </div>
  </Link>
          {/* Desktop nav */}
          <nav
            style={{
              display: 'none',
              alignItems: 'center',
              gap: 'var(--spacing-6)',
            }}
            className="nav-desktop"
            aria-label="Main navigation"
          >
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                style={{
                  fontSize: 'var(--text-sm)',
                  fontWeight: 'var(--font-weight-medium)',
                  color: 'var(--color-text-secondary)',
                  textDecoration: 'none',
                }}
                className="nav-link"
              >
                {link.label}
              </a>
            ))}
          </nav>

          {/* Search */}
          <div
            style={{
              display: 'none',
              flex: 1,
              maxWidth: '28rem',
              marginLeft: 'auto',
            }}
            className="search-desktop"
          >
            <SearchBar />
          </div>

          {/* Mobile menu button */}
          <button
            type="button"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 'var(--spacing-2)',
              borderRadius: 'var(--radius-lg)',
              color: 'var(--color-text-muted)',
              backgroundColor: 'transparent',
              border: 'none',
              cursor: 'pointer',
            }}
            className="mobile-menu-btn"
            onClick={toggleMobile}
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
            aria-expanded={mobileOpen}
          >
            {mobileOpen ? <CloseIcon /> : <MenuIcon />}
          </button>
        </div>
      </div>

      {/* Mobile menu */}
      {mobileOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            top: '4rem',
            zIndex: 'var(--z-overlay)',
            backgroundColor: 'var(--color-bg-primary)',
            borderTop: '1px solid var(--color-border-default)',
          }}
          role="dialog"
          aria-modal="true"
          aria-label="Mobile navigation"
        >
          <nav
            style={{
              display: 'flex',
              flexDirection: 'column',
              padding: 'var(--spacing-6)',
              gap: 'var(--spacing-4)',
            }}
            aria-label="Mobile navigation"
          >
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={closeMobile}
                style={{
                  fontSize: 'var(--text-lg)',
                  fontWeight: 'var(--font-weight-medium)',
                  color: 'var(--color-text-secondary)',
                  textDecoration: 'none',
                  padding: 'var(--spacing-2) 0',
                }}
              >
                {link.label}
              </a>
            ))}
            <div
              style={{
                marginTop: 'var(--spacing-4)',
                paddingTop: 'var(--spacing-4)',
                borderTop: '1px solid var(--color-border-default)',
              }}
            >
              <SearchBar />
            </div>
          </nav>
        </div>
      )}

      {/* Mobile-first responsive styles injected once */}
      <style>{`
        @media (min-width: 768px) {
          .nav-desktop { display: flex !important; }
          .search-desktop { display: block !important; }
          .mobile-menu-btn { display: none !important; }
        }
        .nav-link:hover,
        .nav-link:focus-visible {
          color: var(--color-brand-400) !important;
          transition: color var(--duration-fast) var(--easing-out);
        }
        .mobile-menu-btn:hover {
          color: var(--color-text-primary) !important;
          background-color: var(--color-bg-secondary) !important;
        }
      `}</style>
    </header>
  );
};

export default Header;
