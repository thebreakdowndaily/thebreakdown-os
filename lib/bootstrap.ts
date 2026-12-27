import { escapeHtmlText } from '@/lib/security/sanitize-rich-html';
import { getStories, getPublicStories, getTopics, getEntities, getTimelines, getFixes, getInvestigations, LEGACY_PUBLIC_SLUGS } from '@/utils/data-layer/store';
import { initDefaultServices } from '@/services/init';
import { getFixtureBySlug } from '../fixtures/fixes/index';
import { getServices } from '@/services/registry';
import type { Services } from '@/services/registry';
import type { Story, Topic, Entity, Timeline, Fix, Dataset, MediaItem, StoryBlock, Source, Claim, TimelineEvent, FAQItem, ChartDef, ExistingSolution, GlobalExample, FixAction, FixMetric, Investigation } from '@/types/canonical';
import { seedDatasets } from '@/lib/datasets/seed-data';
import { extractProblems } from '@/lib/problem-helpers';
import type { APIStory, APITopic, APIEntity, APITimeline, APIFix, APIInvestigation } from '@/utils/data-layer/types';
import { positionalClaimId, deterministicClaimId } from '@/lib/story/claim-identity';

export function bootstrapServices(options?: { publicOnly?: boolean }): Services {
  try { return getServices(); } catch {}

  const apiStories = options?.publicOnly
    ? getPublicStories({ pageSize: 100 }).data
    : getStories({ pageSize: 100 }).data;
  const apiTopics = getTopics({ pageSize: 100 }).data;
  const apiEntities = getEntities({ pageSize: 100 }).data;
  const apiTimelines = getTimelines({ pageSize: 100 }).data;
  const apiFixes = getFixes({ pageSize: 100 }).data;
  const apiInvestigations = getInvestigations();

  const stories = apiStories.map(apiStoryToCanonical);
  const topics = apiTopics.map(apiTopicToCanonical);
  const entities = apiEntities.map(apiEntityToCanonical);
  const timelines = apiTimelines.map(apiTimelineToCanonical);
  const fixes = apiFixes.map(apiFixToCanonical);
  const investigations = apiInvestigations.map(apiInvestigationToCanonical);
  const media: MediaItem[] = [];

  const services = initDefaultServices(stories, topics, entities, timelines, fixes, seedDatasets, media, investigations);
  const problems = extractProblems(fixes);
  services.search.rebuild(stories, topics, entities, timelines, fixes, seedDatasets, problems);
  return services;
}

export function createBlocksFromStory(s: APIStory): StoryBlock[] {
  if ((s as any).blocks && Array.isArray((s as any).blocks) && (s as any).blocks.length > 0) {
    return (s as any).blocks;
  }

  const blocks: StoryBlock[] = [];

  const allSources = [
    ...(s.sources || []).map((src) => ({ name: src.name, url: src.url, type: src.type, tier: src.tier })),
    ...(s.sources || []).filter(src => src.type === 'primary').map((ps) => ({ name: ps.name, url: ps.url, type: ps.type || 'primary', tier: 1 })),
  ];

  // HERO BLOCK (Region: hero)
  blocks.push({
    id: 'hero',
    type: 'hero',
    region: 'hero',
    data: {
      headline: s.headline,
      summary: s.summary,
      heroImage: s.heroImage,
      publishedAt: s.publishedAt,
      updatedAt: s.updatedAt,
      readingTime: s.readingTime,
      author: typeof s.author === 'string' ? s.author : (s.author?.name || ''),
      evidenceScore: s.evidenceScore ?? 0,
      sources: allSources,
      tags: s.tags || [],
      category: s.category || '',
      slug: s.slug,
      versionHistory: s.versionHistory,
    }
  });

  // STORY SNAPSHOT BLOCK (Region: sidebar)
  blocks.push({
    id: 'story-snapshot',
    type: 'story-snapshot',
    region: 'sidebar',
    data: {
      status: s.status,
      category: s.category,
      location: s.location,
      stakeholderNames: s.stakeholderNames || [],
      impactLevel: s.impactLevel,
      legislation: s.legislation,
      costValue: s.costValue,
      updatedAt: s.updatedAt,
      evidenceScore: s.evidenceScore ?? 0,
      sourceCount: allSources.length,
    }
  });

  // 1. Chapter 1: Context & Core Significance
  blocks.push({
    id: 'ch-context-heading',
    type: 'chapter-heading',
    region: 'main',
    data: { title: 'Context & Core Significance' },
  });

  const contextParagraphs: string[] = [];
  const whyItMatters = (s as any).whyItMatters;
  const takeaway = (s as any).takeaway;

  if (s.summary) {
    contextParagraphs.push(`<p class="leading-relaxed text-neutral-200 text-lg mb-4">${escapeHtmlText(s.summary)}</p>`);
  }
  if (whyItMatters && whyItMatters !== s.summary) {
    contextParagraphs.push(`<p class="leading-relaxed text-neutral-300 mt-2">${escapeHtmlText(String(whyItMatters))}</p>`);
  }
  if (takeaway && takeaway !== s.summary && takeaway !== whyItMatters) {
    contextParagraphs.push(`<blockquote class="border-l-2 border-emerald-500 pl-4 py-2 my-4 text-white font-medium italic bg-neutral-900/40 rounded-r-lg">${escapeHtmlText(String(takeaway))}</blockquote>`);
  }
  if (contextParagraphs.length === 0 && s.keyPoints && s.keyPoints.length > 0) {
    contextParagraphs.push(`<p class="leading-relaxed text-neutral-200">${escapeHtmlText(s.keyPoints[0])}</p>`);
  }

  blocks.push({
    id: 'ch-context-text',
    type: 'text',
    region: 'main',
    data: { content: contextParagraphs.join('\n') },
  });

  // 2. Chapter 2: Key Developments
  const keyPoints = (s.keyPoints && s.keyPoints.length > 0) 
    ? s.keyPoints 
    : (s.claims && s.claims.length >= 2 ? s.claims.slice(0, 4).map((c) => c.claim) : []);

  if (keyPoints.length > 0) {
    blocks.push({
      id: 'ch-developments-heading',
      type: 'chapter-heading',
      region: 'main',
      data: { title: 'Key Developments' },
    });

    const developmentsHtml = [
      '<ul class="space-y-3 my-4 list-disc pl-5">',
      ...keyPoints.map((kp) => `<li class="leading-relaxed text-neutral-200">${escapeHtmlText(kp)}</li>`),
      '</ul>',
    ].join('\n');

    blocks.push({
      id: 'ch-developments-text',
      type: 'text',
      region: 'main',
      data: { content: developmentsHtml },
    });
  }

  // 3. Chapter 3: Investigative Evidence & Detailed Analysis (Authored Claims with Explanations)
  const claimsWithExplanations = (s.claims || []).filter((c) => c.explanation && c.explanation.trim().length > 0);
  if (claimsWithExplanations.length > 0) {
    blocks.push({
      id: 'ch-evidence-analysis-heading',
      type: 'chapter-heading',
      region: 'main',
      data: { title: 'Investigative Evidence & Findings' },
    });

    const claimsAnalysisHtml = claimsWithExplanations.map((c) => `
      <div class="my-5 p-5 rounded-xl bg-neutral-900/40 border border-neutral-800 space-y-2">
        <div class="flex items-center justify-between gap-2">
          <span class="px-2 py-0.5 rounded text-[10px] font-mono uppercase font-bold tracking-wider text-emerald-400 bg-emerald-950/50 border border-emerald-800/40">
            ${c.verification === 'false' ? 'Common Misconception' : 'Verified Finding'}
          </span>
          ${c.source ? `<span class="text-xs font-mono text-neutral-400">Source: ${escapeHtmlText(c.source)}</span>` : ''}
        </div>
        <h4 class="text-base font-semibold text-white leading-snug">${escapeHtmlText(c.claim)}</h4>
        <p class="text-sm text-neutral-300 leading-relaxed">${escapeHtmlText(c.explanation)}</p>
      </div>
    `).join('\n');

    blocks.push({
      id: 'ch-evidence-analysis-text',
      type: 'text',
      region: 'main',
      data: { content: claimsAnalysisHtml },
    });
  }

  // 3. Chapter 3: Key Figures & Official Data
  if ((s.facts && s.facts.length > 0) || (s.charts && s.charts.length > 0)) {
    blocks.push({
      id: 'ch-data-heading',
      type: 'chapter-heading',
      region: 'main',
      data: { title: 'Key Figures & Data' },
    });

    if (s.facts && s.facts.length > 0) {
      blocks.push({
        id: 'key-numbers',
        type: 'key-numbers',
        region: 'main',
        data: { items: s.facts.map((f) => ({ value: f.value, label: f.label, source: f.source })) },
      });
    }

    if (s.charts && s.charts.length > 0) {
      s.charts.forEach((c, i: number) => {
        blocks.push({
          id: `chart-${i}`,
          type: 'chart',
          region: 'main',
          data: { chartId: String(i), type: c.type, title: c.title, data: c.data, xKey: c.xKey, yKey: c.yKey },
        });
      });
    }
  }

  // 4. Chapter 4: Key Clarifications & Analysis (if FAQs exist)
  if (s.faq && s.faq.length > 0) {
    blocks.push({
      id: 'ch-clarifications-heading',
      type: 'chapter-heading',
      region: 'main',
      data: { title: 'Key Clarifications' },
    });

    const faqHtml = s.faq
      .map((item) => `
        <div class="my-4 p-4 rounded-xl bg-neutral-900/50 border border-neutral-800">
          <h4 class="font-bold text-white text-base mb-1.5">${escapeHtmlText(item.question)}</h4>
          <p class="text-sm text-neutral-300 leading-relaxed">${escapeHtmlText(item.answer)}</p>
        </div>
      `)
      .join('\n');

    blocks.push({
      id: 'ch-clarifications-text',
      type: 'text',
      region: 'main',
      data: { content: faqHtml },
    });
  }

  const relData: Record<string, unknown> = {};
  if (s.relatedStories && s.relatedStories.length > 0) {
    relData.stories = s.relatedStories;
  }
  if (s.relatedEntities && s.relatedEntities.length > 0) {
    relData.entities = s.relatedEntities;
  }
  if (Object.keys(relData).length > 0) {
    blocks.push({ id: 'related-intelligence', type: 'related-intelligence', region: 'footer', data: relData });
  }

  // AUTHOR BOX BLOCK (Region: footer)
  blocks.push({
    id: 'author-box',
    type: 'author-box',
    region: 'footer',
    data: {
      author: typeof s.author === 'string' ? { name: s.author } : (s.author || { name: 'The Breakdown' })
    }
  });

  return blocks;
}

import { apiStoryToCanonicalAdapter } from '@/lib/story/adapters';

export function apiStoryToCanonical(s: APIStory): Story {
  return apiStoryToCanonicalAdapter(s);
}

export function apiTopicToCanonical(t: APITopic): Topic {
  return {
    ...t as unknown as Topic,
    overview: t.description,
    storyIds: (t.stories || []).map((s) => s.slug),
    relatedEntityIds: (t.entities || []).map((e) => e.id),
    featuredStoryIds: (t.stories || []).slice(0, 2).map((s) => s.slug),
    countries: (t.entities || []).filter((e) => e.type === 'country').map((e) => e.slug),
    createdAt: t.updatedAt,
    repo: undefined,
  } as unknown as Topic;
}

export function apiEntityToCanonical(e: APIEntity): Entity {
  const entity = {
    ...e as unknown as Entity,
    aliases: e.aliases || [],
    evidenceScore: typeof e.evidenceScore === 'number' && Number.isFinite(e.evidenceScore) ? e.evidenceScore : null,
    relatedEntityIds: (e.relatedEntities || []).map((re) => re.id),
    relatedStoryIds: (e.relatedStories || []).map((rs) => rs.slug),
    relatedTopicIds: (e.relatedTopics || []).map((rt) => rt.id),
    statistics: Object.entries(e.statistics || {}).map(([label, value]) => {
      if (value === null || value === undefined || value === '') {
        return { label, value: null, status: 'unavailable' as const };
      }
      return { label, value: String(value), status: 'measured' as const };
    }),
    createdAt: e.updatedAt,
    repo: undefined,
    _raw: e as unknown as Record<string, unknown>,
  };
  return entity as unknown as Entity;
}

export function apiTimelineToCanonical(t: APITimeline): Timeline {
  return {
    ...t as unknown as Timeline,
    storyIds: t.storySlugs || [],
    entityIds: [], // APITimeline missing entityIds in types
    topicIds: [], // APITimeline missing topicIds in types
    createdAt: '',
    repo: undefined,
  } as unknown as Timeline;
}

export function apiInvestigationToCanonical(i: APIInvestigation): Investigation {
  return {
    id: i.id,
    slug: i.slug,
    title: i.title,
    subtitle: i.subtitle,
    summary: i.summary,
    heroImage: i.heroImage || '',
    publishedAt: i.publishedAt,
    updatedAt: i.updatedAt,
    status: (i as any).status || 'published',
    chapters: (i.chapters || []).map((ch) => ({
      id: ch.id,
      slug: ch.slug,
      storySlug: ch.storySlug,
      title: ch.title,
      subtitle: ch.subtitle,
      summary: ch.summary,
      order: ch.order,
    })),
    keyFindings: i.keyFindings || [],
    tags: i.tags || [],
    relatedEntityIds: [],
    relatedTopicIds: [],
    sources: (i.sources || []).map((src): Source => ({ title: src.name, url: src.url, accessedAt: '', tier: src.tier as any })),
    faq: (i.faq || []).map((q): FAQItem => ({ question: q.question, answer: q.answer })),
    timeline: (i.timeline || []).map((e) => ({ date: e.date, title: e.title, description: e.description, sourceUrl: e.source })),
    statistics: (i.facts || []).map((f) => ({ label: f.label, value: f.value })),
  } as Investigation;
}

export function apiFixToCanonical(f: APIFix): Fix {
  const fixture = getFixtureBySlug(f.slug);

  const base: Record<string, unknown> = {
    ...(f as unknown as Record<string, unknown>),
    title: fixture?.title || f.headline,
    createdAt: f.publishedAt,
    status: (f as any).status || 'published',
    repo: undefined,
    _raw: f as unknown as Record<string, unknown>,
  };

  if (fixture) {
    const AR13A_FIELDS = [
      'primaryCategory', 'secondaryCategories', 'maturityStatus', 'publicationStatus',
      'evidenceGrade', 'problemStatement', 'responsibleActorIds', 'beneficiaryGroups',
      'disadvantagedGroups', 'fiscalCost', 'timeToImpact', 'globalPrecedents',
      'tradeOffs', 'risksAndFailures', 'successMetrics', 'sourceIds', 'lastVerified',
      'version', 'relatedStories', 'relatedEntities', 'sources',
    ];
    for (const key of AR13A_FIELDS) {
      const val = (fixture as unknown as Record<string, unknown>)[key];
      if (val !== undefined && val !== null && !(Array.isArray(val) && val.length === 0)) {
        base[key] = val;
      }
    }
  }

  return base as unknown as Fix;
}
