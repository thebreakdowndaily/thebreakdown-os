import type { Metadata } from 'next';
import Script from 'next/script';
import localFont from 'next/font/local';
import { Navigation } from '@/components/navigation';
import Footer from '@/components/layout/Footer';
import { AuthWrapper } from '@/features/auth/components/AuthWrapper';
import { GATracker } from '@/components/analytics/GATracker';
import { LandingTracker } from '@/components/analytics/LandingTracker';
import { InteractionTracker } from '@/components/analytics/InteractionTracker';
import { isProductionAnalytics } from '@/lib/analytics/environment';
import { Suspense } from 'react';
import '@/styles/globals.css';

const inter = localFont({
  src: './fonts/inter-latin.woff2',
  weight: '100 900',
  display: 'swap',
  variable: '--font-inter',
});

const playfair = localFont({
  src: [
    { path: './fonts/playfair-display-latin-normal.woff2', weight: '400 800', style: 'normal' },
    { path: './fonts/playfair-display-latin-italic.woff2', weight: '400 800', style: 'italic' },
  ],
  display: 'swap',
  variable: '--font-playfair',
});

/**
 * Source Serif 4 — Dedicated long-form reading typeface.
 * Used for article body, chapter text, and sustained reading surfaces.
 * Part of The Breakdown's three-level typographic system:
 *   Display (Playfair) + Reading (Source Serif 4) + Interface (Inter)
 */
const sourceSerif = localFont({
  src: [
    { path: './fonts/source-serif-4-latin-normal.woff2', weight: '300 700', style: 'normal' },
    { path: './fonts/source-serif-4-latin-italic.woff2', weight: '300 700', style: 'italic' },
  ],
  display: 'swap',
  variable: '--font-source-serif',
});

export const metadata: Metadata = {
  title: {
    default: 'The Breakdown — India Explained',
    template: '%s — The Breakdown',
  },
  description: 'Independent, data-driven journalism on Indian policy, politics, and society.',
  metadataBase: new URL('https://thebreakdown.in'),
  openGraph: {
    siteName: 'The Breakdown',
    type: 'website',
    locale: 'en_IN',
  },
  twitter: {
    card: 'summary_large_image',
  },
  robots: {
    index: true,
    follow: true,
  },
  alternates: {
    types: {
      'application/rss+xml': 'https://thebreakdown.in/rss',
    },
  },
  // DNS TXT verification completed via Cloudflare
};

const GA_MEASUREMENT_ID = process.env.NEXT_PUBLIC_GA_MEASUREMENT_ID;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const websiteSchema = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'The Breakdown',
    url: 'https://thebreakdown.in',
    description: 'Independent, data-driven journalism on Indian policy, politics, and society.',
    publisher: {
      '@type': 'Organization',
      name: 'The Breakdown',
      url: 'https://thebreakdown.in',
      logo: {
        '@type': 'ImageObject',
        url: 'https://thebreakdown.in/b-mark.jpg',
        width: 1024,
        height: 1024,
      }
    },
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: 'https://thebreakdown.in/search?q={search_term_string}',
      },
      'query-input': 'required name=search_term_string',
    },
  };

  // Organization entity — single canonical identity for The Breakdown.
  // publishingPrinciples / ethicsPolicy / correctionsPolicy help AI systems
  // understand the editorial standards governing every claim on this site.
  const organizationSchema = {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'The Breakdown',
    url: 'https://thebreakdown.in',
    logo: {
      '@type': 'ImageObject',
      url: 'https://thebreakdown.in/b-mark.jpg',
      width: 1024,
      height: 1024,
    },
    description: 'Independent, evidence-backed journalism on Indian policy, politics, and society.',
    publishingPrinciples: 'https://thebreakdown.in/editorial-constitution',
    ethicsPolicy: 'https://thebreakdown.in/methodology',
    correctionsPolicy: 'https://thebreakdown.in/trust',
  };

  return (
    <html lang="en" data-theme="dark" className={`${inter.variable} ${playfair.variable} ${sourceSerif.variable}`}>
      <head>
        <link rel="alternate" type="application/rss+xml" title="The Breakdown RSS Feed" href="https://thebreakdown.in/rss" />
      </head>
      <body className="min-h-screen bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-sans flex flex-col antialiased">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(websiteSchema).replace(/</g, '\\u003c'),
          }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(organizationSchema).replace(/</g, '\\u003c'),
          }}
        />
        {GA_MEASUREMENT_ID && process.env.NODE_ENV === 'production' && (
          <>
            <Script src={`https://www.googletagmanager.com/gtag/js?id=${GA_MEASUREMENT_ID}`} strategy="afterInteractive" />
            <Script id="ga-init" strategy="afterInteractive">
              {`window.dataLayer = window.dataLayer || [];function gtag(){dataLayer.push(arguments);}gtag('js', new Date());gtag('config', '${GA_MEASUREMENT_ID}', { page_path: window.location.pathname });`}
            </Script>
          </>
        )}
        <AuthWrapper>
          <Navigation />
          <main id="main-content" className="flex-1 pt-16 lg:pt-[72px]">{children}</main>
          <Footer />
        </AuthWrapper>
        {GA_MEASUREMENT_ID && process.env.NODE_ENV === 'production' && <Suspense><GATracker gaId={GA_MEASUREMENT_ID} /></Suspense>}
        {isProductionAnalytics() && (
          <>
            <LandingTracker />
            <InteractionTracker />
          </>
        )}
      </body>
    </html>
  );
}
