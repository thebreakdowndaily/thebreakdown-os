import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { bootstrapServices } from '@/lib/bootstrap';
import { buildTopicPage } from '@/features/topic/view-model';
import Container from '@/components/ui/Container';
import Card from '@/components/ui/Card';
import SectionHeader from '@/components/ui/SectionHeader';
import StoryCard from '@/components/ui/StoryCard';
import EntityCard from '@/components/ui/EntityCard';
import Divider from '@/components/ui/Divider';
import SpatialNarrativeBreadcrumb from '@/components/narrative/SpatialNarrativeBreadcrumb';
import InteractiveTimelineBlock from '@/components/story/blocks/InteractiveTimelineBlock';
import FAQ from '@/components/story/FAQ';
import { TopicGraphSection } from '@/features/graph/components/TopicGraphSection';
import { ContentPageTracker } from '@/components/analytics/ContentPageTracker';
import Image from 'next/image';
import TopicHero from '@/components/topic/TopicHero';
import TopicStats from '@/components/topic/TopicStats';
import TopicFollowButton from '@/components/retention/TopicFollowButton';
import TopicUpdateBanner from '@/components/retention/TopicUpdateBanner';
import { RepositoryFactory } from '@/services/factory/repository';
import { getKnowledgeLibrarySeedData } from '@/utils/data-layer/knowledge-library-data';
import { FeedbackSection } from '@/components/rxs/LearningFooter';
import { getTrackersForTopic, getAllTrackers } from '@/lib/trackers/registry';


function createJsonLd(topic: { name: string; description: string; slug: string }) {
  return [
    {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: topic.name,
      description: topic.description,
      url: `https://thebreakdown.in/topic/${topic.slug}`,
      publisher: { '@type': 'Organization', name: 'The Breakdown' },
    },
    {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://thebreakdown.in/' },
        { '@type': 'ListItem', position: 2, name: 'Topics', item: 'https://thebreakdown.in/topics' },
        { '@type': 'ListItem', position: 3, name: topic.name, item: `https://thebreakdown.in/topic/${topic.slug}` },
      ],
    },
  ];
}

const entityTypeLabel: Record<string, string> = {
  person: 'People',
  organization: 'Organizations',
  policy: 'Policies',
  scheme: 'Schemes',
  budget: 'Budgets',
  report: 'Reports',
  country: 'Countries',
};

export const revalidate = 3600;

export async function generateStaticParams() {
  const { safeBuildStaticParams } = await import('@/lib/isr/static-params');
  return safeBuildStaticParams('/topic/[slug]', async () => {
    const services = bootstrapServices({ publicOnly: true });
    return (await services.topics.getTopics({ pageSize: 100 })).data.map((t) => ({ slug: t.slug }));
  });
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const services = bootstrapServices({ publicOnly: true });
  const vm = await buildTopicPage(services, slug);
  if (!vm) return { title: 'Topic Not Found — The Breakdown' };
  const { topic } = vm;
  return {
    title: topic.name,
    description: topic.description,
    alternates: { canonical: `https://thebreakdown.in/topic/${topic.slug}` },
    openGraph: {
      title: topic.name,
      description: topic.description,
      type: 'website',
      url: `https://thebreakdown.in/topic/${topic.slug}`,
      images: topic.image ? [{ url: topic.image, width: 1200, height: 630, alt: topic.name }] : [],
    },
    twitter: { card: 'summary_large_image', title: topic.name, description: topic.description },
  };
}

export default async function TopicPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const services = bootstrapServices({ publicOnly: true });
  const vm = await buildTopicPage(services, slug);
  if (!vm) notFound();
  
  const { topic, storyGroups, rankedEntities, unifiedTimeline, statistics, qualityScore } = vm;

  // ── Topic Hub Content Model (TASK-09 Phase D) ─────────────────────────
  // Deterministic multi-section hub: In Focus → Latest → Deep Research →
  // Important Developments → From the Archive. Each story renders once.
  // Replaces the recency-only `latest.slice(0,4)` so evidence-backed
  // evergreen stories stay discoverable regardless of newer additions.
  const sections: { key: string; title: string; stories: typeof storyGroups.latest }[] = [];
  const shown = new Set<string>();
  const pushSection = (key: string, title: string, cap: number, source: typeof storyGroups.latest) => {
    const items = source.filter((s) => !shown.has(s.slug)).slice(0, cap);
    if (items.length > 0) {
      items.forEach((s) => shown.add(s.slug));
      sections.push({ key, title, stories: items });
    }
  };
  pushSection('focus', 'In Focus', 3, storyGroups.recommended);
  pushSection('latest', 'Latest Intelligence', 6, storyGroups.latest);
  pushSection('deep', 'Deep Research', 4, storyGroups.highestEvidence);
  pushSection('important', 'Important Developments', 4, storyGroups.important);
  pushSection('archive', 'From the Archive', 4, storyGroups.historical);
  const totalStories = new Set([
    ...storyGroups.recommended.map((s) => s.slug),
    ...storyGroups.latest.map((s) => s.slug),
    ...storyGroups.highestEvidence.map((s) => s.slug),
    ...storyGroups.important.map((s) => s.slug),
    ...storyGroups.historical.map((s) => s.slug),
  ]).size;

  const repo = RepositoryFactory.getKnowledgeLibraryRepository(getKnowledgeLibrarySeedData());
  const library = await repo.getLibrary('india-and-the-world');
  
  const relatedCollections = [];
  const relatedChapters = [];
  
  if (library) {
    for (const c of library.collections) {
      let isCollectionRelated = false;
      for (const v of c.volumes) {
        for (const ch of v.chapters) {
          if (ch.relatedConceptIds?.includes(topic.id) || ch.relatedConceptIds?.includes(topic.slug) || ch.slug === slug) {
            relatedChapters.push({
              slug: ch.slug,
              title: ch.title,
              summary: ch.summary,
              collectionSlug: c.slug,
              volumeSlug: v.slug
            });
            isCollectionRelated = true;
          }
        }
      }
      if (isCollectionRelated) {
        relatedCollections.push(c);
      }
    }
  }

  return (
    <>
      {createJsonLd(topic).map((ld, i) => (
        <script
          key={`sc-${i}`}
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(ld).replace(/</g, '\\u003c'),
          }}
        />
      ))}
      <ContentPageTracker contentType="topic" id={topic.slug} />

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-4">
        <SpatialNarrativeBreadcrumb
          items={vm.breadcrumbs.map((b, idx) => ({
            label: b.label,
            href: b.href,
            current: idx === vm.breadcrumbs.length - 1,
          }))}
          theme="dark"
        />
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 mt-6 grid grid-cols-1 lg:grid-cols-12 gap-8">
        
        {/* Main Column */}
        <div className="col-span-1 lg:col-span-8 space-y-8">
          
          {/* Header */}
          <header className="space-y-4">
            <h1 className="text-4xl md:text-5xl font-black text-white leading-tight">
              {topic.name}
            </h1>
            
            <p className="text-xl text-neutral-300 leading-relaxed font-medium">
              {topic.description}
            </p>

            <div className="flex flex-wrap items-center gap-4 text-sm text-neutral-400 border-t border-b border-neutral-800 py-3">
              <span className="flex items-center gap-1.5 text-neutral-300">
                <svg className="w-4 h-4 text-emerald-500" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" /></svg>
                {totalStories} Published {totalStories === 1 ? 'Investigation' : 'Investigations'}
              </span>
              <span>•</span>
              <span className="text-neutral-300">Primary Sourced & Verified</span>

              {topic.freshness && (
                <>
                  <span>•</span>
                  <span className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-mono text-xs">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                    Verified {topic.freshness.lastVerified}
                  </span>
                </>
              )}

              <span className="ml-auto">
                <TopicFollowButton slug={topic.slug} name={topic.name} />
              </span>
            </div>
          </header>

          <TopicUpdateBanner
            slug={topic.slug}
            stories={[
              ...storyGroups.latest,
              ...storyGroups.important,
              ...storyGroups.recommended,
              ...storyGroups.highestEvidence,
            ].map((s) => ({ slug: s.slug, publishedAt: s.publishedAt, updatedAt: s.updatedAt }))}
          />

          {/* Flagship Policy Trackers (Sprint 2) */}
          {getTrackersForTopic(topic.slug).length > 0 && (
            <section className="space-y-4 p-5 sm:p-6 rounded-2xl bg-neutral-900/40 border border-emerald-500/30">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  <h2 className="text-xl font-bold text-white font-mono">Flagship Policy Trackers</h2>
                </div>
                <Link href="/trackers" className="text-xs font-mono text-emerald-400 hover:text-emerald-300 underline">
                  All Trackers ({getAllTrackers().length}) →
                </Link>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {getTrackersForTopic(topic.slug).map((t) => (
                  <div key={t.id} className="p-4 rounded-xl bg-neutral-950/70 border border-neutral-800 space-y-2.5">
                    <span className="text-[10px] font-mono text-emerald-400 uppercase font-bold tracking-wider block">
                      Live Tracker · {t.lastUpdated}
                    </span>
                    <h3 className="text-base font-bold text-white leading-snug">
                      <Link href={`/trackers/${t.slug}`} className="hover:text-emerald-300 transition-colors">
                        {t.title}
                      </Link>
                    </h3>
                    <p className="text-xs text-neutral-300 line-clamp-2 leading-relaxed">{t.subtitle}</p>
                    <Link
                      href={`/trackers/${t.slug}`}
                      className="inline-flex items-center gap-1 text-xs font-mono font-bold text-emerald-400 hover:text-emerald-300 pt-1"
                    >
                      Inspect Evidence Chain →
                    </Link>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Stories — TASK-09 topic hub model (Freshness + Importance + Evidence + Evergreen) */}
          {sections.map((section) => (
            <section key={section.key} className="space-y-6">
              <h2 className="text-2xl font-bold border-b border-neutral-800 pb-2">{section.title}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {section.stories.map((s) => (
                  <StoryCard key={s.slug} story={s} variant="compact" />
                ))}
              </div>
            </section>
          ))}
          {sections.length === 0 && (
            <section className="space-y-6">
              <h2 className="text-2xl font-bold border-b border-neutral-800 pb-2">Latest Intelligence</h2>
              <p className="text-neutral-400">No published stories are assigned to this topic yet.</p>
            </section>
          )}

          {/* Timeline Section */}
          {unifiedTimeline.length > 0 && (
            <section className="space-y-6">
              <h2 className="text-2xl font-bold border-b border-neutral-800 pb-2">Unified Timeline</h2>
              <InteractiveTimelineBlock events={unifiedTimeline} />
            </section>
          )}

          {/* Continue Exploring Section */}
          {(relatedCollections.length > 0 || relatedChapters.length > 0) && (
            <section className="space-y-6">
              <h2 className="text-2xl font-bold border-b border-neutral-800 pb-2">Continue Exploring</h2>
              <div className="space-y-6">
                 {relatedCollections.length > 0 && (
                  <div>
                    <h3 className="text-sm font-semibold uppercase tracking-wider text-neutral-500 mb-3">In This Collection</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {relatedCollections.map((c) => (
                        <Link key={c.slug} href={`/series/${c.slug}`} className="block transition-transform hover:-translate-y-0.5 outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl">
                          <Card className="p-4 border border-neutral-800 hover:border-emerald-500/30 bg-neutral-900" hover={true} accent="green">
                            <h4 className="font-bold text-emerald-400 mb-1">{c.title}</h4>
                            <p className="text-sm text-neutral-400 line-clamp-2">{c.summary}</p>
                          </Card>
                        </Link>
                      ))}
                    </div>
                  </div>
                )}
                {relatedChapters.length > 0 && (
                  <div>
                    <h3 className="text-sm font-semibold uppercase tracking-wider text-neutral-500 mb-3">Related Chapters</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      {relatedChapters.map((ch) => (
                        <Link key={ch.slug} href={`/series/${ch.collectionSlug}/volume/${ch.volumeSlug}/chapter/${ch.slug}`} className="block transition-transform hover:-translate-y-0.5 outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-2xl">
                          <Card className="p-4 border border-neutral-800 hover:border-emerald-500/30 bg-neutral-900" hover={true} accent="green">
                            <h4 className="font-bold text-emerald-400 mb-1">{ch.title}</h4>
                            <p className="text-sm text-neutral-400 line-clamp-2">{ch.summary}</p>
                          </Card>
                        </Link>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          <FeedbackSection className="mt-8" />
        </div>

        {/* Knowledge Terminal Sidebar */}
        <div className="col-span-1 lg:col-span-4 space-y-6">
          <div className="sticky top-6 space-y-6">
            
            {/* Statistics */}
            <section className="bg-[#0a0a0a] border border-neutral-800 rounded-xl p-5 shadow-2xl">
              <h3 className="text-xs uppercase tracking-widest text-neutral-500 font-bold mb-4">Topic Statistics</h3>
              <div className="grid grid-cols-2 gap-4">
                <div className="bg-neutral-900 rounded p-3 text-center border border-neutral-800">
                  <span className="block text-2xl font-mono text-emerald-400 mb-1">{totalStories}</span>
                  <span className="block text-[10px] uppercase tracking-widest text-neutral-500">Stories</span>
                </div>
                <div className="bg-neutral-900 rounded p-3 text-center border border-neutral-800">
                  <span className="block text-2xl font-mono text-emerald-400 mb-1">{statistics.totalClaims}</span>
                  <span className="block text-[10px] uppercase tracking-widest text-neutral-500">Claims</span>
                </div>
                <div className="bg-neutral-900 rounded p-3 text-center border border-neutral-800">
                  <span className="block text-2xl font-mono text-emerald-400 mb-1">{statistics.totalOrganizations}</span>
                  <span className="block text-[10px] uppercase tracking-widest text-neutral-500">Orgs</span>
                </div>
                <div className="bg-neutral-900 rounded p-3 text-center border border-neutral-800">
                  <span className="block text-2xl font-mono text-emerald-400 mb-1">{statistics.totalCountries}</span>
                  <span className="block text-[10px] uppercase tracking-widest text-neutral-500">Countries</span>
                </div>
              </div>
            </section>

            {/* Key Entities */}
            {rankedEntities.length > 0 && (
              <section className="bg-[#0a0a0a] border border-neutral-800 rounded-xl p-5 shadow-2xl">
                <h3 className="text-xs uppercase tracking-widest text-neutral-500 font-bold mb-4">Top Entities</h3>
                <div className="space-y-3">
                  {rankedEntities.slice(0, 5).map((re, i) => (
                    <div key={i} className="flex items-center justify-between">
                      <Link href={`/entity/${re.entity.slug}`} data-analytics="entity" data-entity-id={re.entity.slug} className="text-sm font-medium text-emerald-400 hover:underline">
                        {re.entity.name}
                      </Link>
                      <span className="text-xs text-neutral-500 border border-neutral-700 px-2 py-0.5 rounded">
                        {re.importance}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Knowledge Graph */}
            <section className="bg-[#0a0a0a] border border-neutral-800 rounded-xl p-5 shadow-2xl">
              <h3 className="text-xs uppercase tracking-widest text-neutral-500 font-bold mb-4">Knowledge Graph</h3>
              <div className="bg-neutral-900 rounded border border-neutral-800 h-48 overflow-hidden relative">
                 <TopicGraphSection topicSlug={slug} />
                 {/* Overlay to disable interactivity in small sidebar and prompt full view */}
                 <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 hover:opacity-100 transition-opacity">
                    <button className="text-xs bg-neutral-800 text-white px-3 py-1.5 rounded border border-neutral-700 hover:bg-neutral-700">
                      Expand Graph
                    </button>
                 </div>
              </div>
            </section>

          </div>
        </div>

      </div>
    </>
  );
}
