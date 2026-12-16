/**
 * Homepage View Model Builder — Release 1
 * Governance: docs/rxs/screens/homepage.md & AGENTS.md Architectural Hierarchy
 *
 * Transforms canonical domain stories and datasets into presentation-ready view models
 * for homepage sections. Keeps presentation rules out of UI components.
 */

import type { Services } from '@/services/registry';
import { getReaderTrustSignals, getStoryEvidenceSummary, TrustSignal } from '@/lib/story/trust-signals';
import { extractFinancialFeature, FinancialFeatureData } from '@/lib/story/financial-eligibility';


import { getStoryImagePresentation } from '@/lib/image-intelligence/presentation';

export interface HomepageLeadStory {
  slug: string;
  category: string;
  headline: string;
  dek: string;
  readingTime: number;
  updatedAt: string;
  byline: string;
  trustSignals: TrustSignal[];
  heroImage?: string;
  heroImageAlt?: string;
  heroImageIsDecorative?: boolean;
  actionText: string;
  stats?: {
    claims: number;
    sources: number;
    evidenceGrade: string;
    reviewStatus: string;
  };
}

export interface HomepageBriefing {
  slug: string;
  headline: string;
  summary: string;
  category: string;
  readingTime: number;
  trustSignals: TrustSignal[];
}

export interface HomepageDeepDive {
  slug: string;
  category: string;
  headline: string;
  summary: string;
  readingTime: number;
  trustSignals: TrustSignal[];
  heroImage?: string;
}

export interface HomepageTopic {
  slug: string;
  name: string;
  description?: string;
  storyCount?: number;
}

export interface HomepageUpdate {
  slug: string;
  headline: string;
  category: string;
  dateStr: string;
  readingTime: number;
}

export interface HomepageData {
  seo: { title: string; description: string; canonical: string; ogType: string };
  leadStory: HomepageLeadStory | null;
  briefings: HomepageBriefing[];
  deepDives: HomepageDeepDive[];
  financialFeature: FinancialFeatureData | null;
  topics: HomepageTopic[];
  recentlyUpdated: HomepageUpdate[];
}

export async function buildHomepage(services: Services): Promise<HomepageData> {
  const allStoriesRaw = [...(await services.stories.getPublicStorySummaries({ pageSize: 100 })).data]
    .sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

  // 1. Lead Story — dominant editorial priority (hydrate only the single lead story for full claim/source counts)
  const rawLeadSummary = allStoriesRaw[0];
  const fullLead = rawLeadSummary
    ? await services.stories.getPublicStoryBySlug(rawLeadSummary.slug)
    : undefined;
  const rawLead = fullLead ?? rawLeadSummary;
  let leadStory: HomepageLeadStory | null = null;

  if (rawLead) {
    const heroImage = getStoryImagePresentation(rawLead);
    const authorName = rawLead.author;

    leadStory = {
      slug: rawLead.slug,
      category: rawLead.category || 'policy',
      headline: rawLead.headline,
      dek: rawLead.summary,
      readingTime: rawLead.readingTime || 10,
      updatedAt: new Date(rawLead.updatedAt || rawLead.publishedAt).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }),
      byline: authorName || 'The Breakdown Desk',
      trustSignals: getReaderTrustSignals(rawLead),
      heroImage: heroImage.src,
      heroImageAlt: heroImage.alt,
      heroImageIsDecorative: rawLead.heroImageIsDecorative,
      actionText: 'Understand the story →',
      stats: {
        claims: getStoryEvidenceSummary(rawLead).claimsTotal,
        sources: getStoryEvidenceSummary(rawLead).primarySourcesCount || (fullLead ? fullLead.sources.length : 0),
        evidenceGrade: getStoryEvidenceSummary(rawLead).evidenceGrade,
        reviewStatus: getStoryEvidenceSummary(rawLead).reviewStatus,
      },
    };
  }

  // 2. The Short Version (Briefings 3–5 items)
  const rawBriefings = allStoriesRaw.slice(1, 5);
  const briefings: HomepageBriefing[] = rawBriefings.map((s) => ({
    slug: s.slug,
    headline: s.headline,
    summary: s.summary,
    category: s.category || 'policy',
    readingTime: s.readingTime || 5,
    trustSignals: getReaderTrustSignals(s),
  }));

  // 3. Deep Dives (2–4 items)
  const rawDeepDives = allStoriesRaw.slice(5, 9);
  const deepDives: HomepageDeepDive[] = await Promise.all(
    rawDeepDives.map((s) => {
      const heroImage = getStoryImagePresentation(s);
      return {
        slug: s.slug,
        category: s.category || 'investigation',
        headline: s.headline,
        summary: s.summary,
        readingTime: s.readingTime || 12,
        trustSignals: getReaderTrustSignals(s),
        heroImage: heroImage.src,
      };
    })
  );

  // 4. Follow the Money — eligible financial feature
  let financialFeature: FinancialFeatureData | null = null;
  for (const story of allStoriesRaw) {
    const feat = extractFinancialFeature(story);
    if (feat) {
      financialFeature = feat;
      break;
    }
  }

  // 5. Topics
  const rawTopics = (await services.topics.getTopics()).data;
  const topics: HomepageTopic[] = rawTopics.slice(0, 10).map((t) => ({
    slug: t.slug,
    name: t.name,
    description: t.description,
  }));

  // 6. Recently Updated Stories
  const recentlyUpdated: HomepageUpdate[] = allStoriesRaw.slice(0, 6).map((s) => ({
    slug: s.slug,
    headline: s.headline,
    category: s.category || 'policy',
    dateStr: new Date(s.updatedAt || s.publishedAt).toLocaleDateString('en-IN', {
      day: 'numeric',
      month: 'short',
    }),
    readingTime: s.readingTime || 8,
  }));

  return {
    seo: {
      title: 'The Breakdown — Evidence Before Conclusions',
      description: 'An evidence-driven explanatory journalism and public-knowledge platform.',
      canonical: 'https://thebreakdown.in',
      ogType: 'website',
    },
    leadStory,
    briefings,
    deepDives,
    financialFeature,
    topics,
    recentlyUpdated,
  };
}
