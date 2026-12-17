import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { bootstrapServices } from '@/lib/bootstrap';
import { buildEntityTerminalViewModel } from '@/features/entity/view-model';
import { EditorialLayout } from '@/packages/editorial/src';

// Terminal Orchestrator
import EntityTerminal from '@/components/entity/EntityTerminal';
import { ContentPageTracker } from '@/components/analytics/ContentPageTracker';

function createJsonLd(vm: {
  name: string;
  description: string;
  slug: string;
  type: string;
  aliases?: string[];
  relatedStories?: Array<{ headline: string; slug: string }>;
  relatedChapters?: Array<{ title: string; slug: string; collectionSlug: string; volumeSlug: string }>;
}) {
  const schemaType =
    vm.type === 'organization' ? 'Organization' :
    vm.type === 'person' ? 'Person' : 'Thing';

  const subjectOf = [
    ...(vm.relatedStories ?? []).slice(0, 5).map((s) => ({
      '@type': 'NewsArticle',
      headline: s.headline,
      url: `https://thebreakdown.in/story/${s.slug}`,
    })),
    ...(vm.relatedChapters ?? []).slice(0, 5).map((c) => ({
      '@type': 'Article',
      headline: c.title,
      url: `https://thebreakdown.in/series/${c.collectionSlug}/volume/${c.volumeSlug}/chapter/${c.slug}`,
    })),
  ];

  const entitySchema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': schemaType,
    name: vm.name,
    description: vm.description,
    url: `https://thebreakdown.in/entity/${vm.slug}`,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': `https://thebreakdown.in/entity/${vm.slug}`,
    },
    publisher: { '@type': 'Organization', name: 'The Breakdown', url: 'https://thebreakdown.in' },
  };

  if (vm.aliases && vm.aliases.length > 0) {
    entitySchema.alternateName = vm.aliases;
  }

  if (subjectOf.length > 0) {
    entitySchema.subjectOf = subjectOf;
  }

  return [
    entitySchema,
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://thebreakdown.in/' },
        { '@type': 'ListItem', position: 2, name: 'Entities', item: 'https://thebreakdown.in/entities' },
        { '@type': 'ListItem', position: 3, name: vm.name, item: `https://thebreakdown.in/entity/${vm.slug}` },
      ],
    },
  ];
}

export const dynamicParams = true;
export const revalidate = 3600;

export async function generateStaticParams() {
  const { safeBuildStaticParams } = await import('@/lib/isr/static-params');
  return safeBuildStaticParams('/entity/[slug]', async () => {
    const services = bootstrapServices({ publicOnly: true });
    const all = (await services.entities.getEntities({ pageSize: 100 })).data;
    const eligiblePaths = [];
    for (const e of all) {
      const vm = await buildEntityTerminalViewModel(services, e.slug);
      if (vm) {
        eligiblePaths.push({ slug: e.slug });
      }
    }
    return eligiblePaths;
  });
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const services = bootstrapServices({ publicOnly: true });
  const vm = await buildEntityTerminalViewModel(services, slug);
  if (!vm) return { title: 'Entity Not Found - The Breakdown' };
  
  return {
    title: `${vm.name} - Knowledge Terminal`,
    description: vm.description,
    keywords: vm.aliases?.join(', ') || '',
    alternates: { canonical: `https://thebreakdown.in/entity/${vm.slug}` },
    openGraph: {
      title: vm.name,
      description: vm.description,
      type: 'article',
      url: `https://thebreakdown.in/entity/${vm.slug}`,
      images: vm.hero?.optimization?.cdnUrl ? [{ url: vm.hero.optimization.cdnUrl, width: 1200, height: 630, alt: vm.name }] : [],
    },
    twitter: { card: 'summary_large_image', title: vm.name, description: vm.description },
  };
}

export default async function EntityPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const services = bootstrapServices({ publicOnly: true });
  const viewModel = await buildEntityTerminalViewModel(services, slug);
  
  if (!viewModel) notFound();

  const breadcrumbs = [
    { label: 'Home', href: '/' },
    { label: 'Intelligence Terminal', href: '/entities' },
    { label: viewModel.name, href: `/entity/${viewModel.slug}` },
  ];

  return (
    <>
      {createJsonLd(viewModel).map((ld, i) => (
        <script
          key={`sc-${i}`}
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(ld).replace(/</g, '\\u003c'),
          }}
        />
      ))}

      <EditorialLayout breadcrumbItems={breadcrumbs}>
        <ContentPageTracker contentType="entity" id={viewModel.slug} />
        <EntityTerminal viewModel={viewModel} />
      </EditorialLayout>
    </>
  );
}
