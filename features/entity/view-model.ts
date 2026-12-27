import type { Story, Topic, Entity, EntityPageViewModel, Dataset, EntityBase, EntityTerminalViewModel, EntitySignals, StatItem, MetricStatus } from '@/types/canonical';
import type { Services } from '@/services/registry';
import { canPubliclyViewStory, storyPublicationContext } from '@/lib/story/publication';

function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) return false;
  return !Number.isNaN(new Date(value).getTime());
}

function resolveEntitySignals(entity: EntityBase, authenticLastMentioned: string): EntitySignals {
  const rawSignals = (entity as { signals?: Partial<EntitySignals> }).signals;
  const lastMentioned = isValidIsoDate(authenticLastMentioned)
    ? authenticLastMentioned
    : isValidIsoDate(rawSignals?.lastMentioned)
      ? rawSignals.lastMentioned
      : null;

  const mentionVelocity =
    typeof rawSignals?.mentionVelocity === 'number' && Number.isFinite(rawSignals.mentionVelocity)
      ? rawSignals.mentionVelocity
      : null;

  const coverageTrend =
    rawSignals?.coverageTrend === 'up' ||
    rawSignals?.coverageTrend === 'down' ||
    rawSignals?.coverageTrend === 'flat' ||
    rawSignals?.coverageTrend === 'unavailable' ||
    rawSignals?.coverageTrend === 'uncomputed'
      ? rawSignals.coverageTrend
      : 'uncomputed';

  const rank =
    typeof rawSignals?.rank === 'number' && Number.isFinite(rawSignals.rank)
      ? rawSignals.rank
      : null;

  return {
    lastMentioned,
    mentionVelocity,
    coverageTrend,
    rank,
  };
}

function deduplicateStatistics(rawStats: StatItem[] | undefined): StatItem[] {
  if (!Array.isArray(rawStats) || rawStats.length === 0) return [];
  const seen = new Set<string>();
  const result: StatItem[] = [];
  for (const stat of rawStats) {
    const label = typeof stat?.label === 'string' ? stat.label.trim() : '';
    if (!label) continue;
    const rawValue: unknown = stat.value;
    const isUnavailable =
      rawValue === null ||
      rawValue === undefined ||
      rawValue === '' ||
      rawValue === 'null' ||
      rawValue === 'undefined' ||
      rawValue === 'NaN' ||
      (typeof rawValue === 'number' && !Number.isFinite(rawValue));
    const value = isUnavailable ? null : String(rawValue).trim();
    const status: MetricStatus = isUnavailable
      ? (stat.status === 'uncomputed' ? 'uncomputed' : 'unavailable')
      : (stat.status ?? 'measured');
    const key = `${label.toLowerCase()}::${value ?? status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      label,
      value,
      status,
      ...(stat.trend ? { trend: stat.trend } : {}),
      ...(stat.change ? { change: stat.change } : {}),
    });
  }
  return result;
}

export async function buildEntityPage(services: Services, slug: string): Promise<EntityPageViewModel | null> {
  const entity = await services.entities.getEntityBySlug(slug);
  if (!entity) return null;
  const relatedStoriesPromises = (entity as any).relatedStoryIds?.map((id: string) => services.stories.getStory(id)) || [];
  const relatedStoriesResult = await Promise.all(relatedStoriesPromises);
  const stories = relatedStoriesResult.filter((s): s is Story => !!s && canPubliclyViewStory(storyPublicationContext(s)));
  const relatedEntitiesPromises = (entity.relationships || []).map(r => services.entities.getEntity(r.targetId));
  const relatedEntities = (await Promise.all(relatedEntitiesPromises)).filter((e): e is EntityBase => !!e);
  // Fallback to legacy relatedTopicIds if relationships don't map topics yet
  const relatedTopicsPromises = (entity as any).relatedTopicIds?.map((id: string) => services.topics.getTopic(id)) || [];
  const relatedTopics = (await Promise.all(relatedTopicsPromises)).filter((t): t is Topic => !!t);
  
  const storyDates = stories.map(s => s.publishedAt).filter(Boolean).sort().reverse();
  const authenticLastMentioned = storyDates[0] || '';

  const signals = resolveEntitySignals(entity, authenticLastMentioned);

  return {
    entity,
    stories,
    relatedEntities,
    relatedTopics,
    signals,
    seo: { title: entity.name, description: entity.description },
    breadcrumbs: [
      { label: 'Home', href: '/' },
      { label: entity.name, href: `/entity/${entity.slug}` },
    ],
  };
}

import { RepositoryFactory } from '@/services/factory/repository';
import { getKnowledgeLibrarySeedData } from '@/utils/data-layer/knowledge-library-data';
import type { Investigation } from '@/types/canonical';

export interface EntityTerminalExtendedViewModel extends EntityTerminalViewModel {
  relatedStories: Story[];
  relatedChapters: Array<{ slug: string; title: string; summary: string; collectionSlug: string; volumeSlug: string }>;
  relatedInvestigations: Investigation[];
}

export async function buildEntityTerminalViewModel(services: Services, slug: string): Promise<EntityTerminalExtendedViewModel | null> {
  const entity = await services.entities.getEntityBySlug(slug);
  if (!entity) return null;
  
  const usageStories = entity.usageGraph?.stories;
  const storyIds = (usageStories && usageStories.length > 0) ? usageStories : ((entity as any).relatedStoryIds || []);
  const terminalStoriesPromises = storyIds.map((id: string) => services.stories.getStory(id));
  const terminalStoriesResult = await Promise.all(terminalStoriesPromises);
  const stories = terminalStoriesResult.filter((s): s is Story => !!s && canPubliclyViewStory(storyPublicationContext(s)));
  
  // Flatten Assets
  const resolvedAssets = entity.assets?.map(a => a.resolvedAsset).filter(Boolean) as import('@/types/canonical').AssetBase[] || [];
  const hero = resolvedAssets.find(a => entity.assets?.find(ref => ref.assetId === a.id)?.role === 'hero');
  const logo = resolvedAssets.find(a => entity.assets?.find(ref => ref.assetId === a.id)?.role === 'logo');
  const media = resolvedAssets.filter(a => ['social', 'gallery', 'editorial'].includes(entity.assets?.find(ref => ref.assetId === a.id)?.role || ''));
  const documents = resolvedAssets.filter(a => ['document', 'report', 'dataset'].includes(entity.assets?.find(ref => ref.assetId === a.id)?.role || ''));
  
  // Derive authentic mention date from public stories
  const storyDates = stories.map(s => s.publishedAt).filter(Boolean).sort().reverse();
  const authenticLastMentioned = storyDates[0] || '';

  // Map Relationships
  const relationshipTargets = await Promise.all(
    (entity.relationships || []).map(rel => services.entities.getEntity(rel.targetId))
  );
  const relationships: import('@/types/canonical').ResolvedRelationship[] = (entity.relationships || []).map((rel, i) => {
    const target = relationshipTargets[i];
    if (!target) return null;
    return {
      entity: target,
      confidence: rel.confidence || 0,
      role: rel.role, // Map relation type to role
      evidence: (rel.metadata?.sharedStories as number) || 0,
      stories: [], // Expand if needed
      latestMention: authenticLastMentioned,
      sharedTopics: []
    };
  }).filter(Boolean) as import('@/types/canonical').ResolvedRelationship[];

  // Signals & Stats
  const signals = resolveEntitySignals(entity, authenticLastMentioned);

  const claims = entity.claims || [];
  const statistics = deduplicateStatistics(entity.statistics);
  const timeline = entity.timeline || [];

  // Query seed library for related chapters
  const repo = RepositoryFactory.getKnowledgeLibraryRepository(getKnowledgeLibrarySeedData());
  const library = await repo.getLibrary('india-and-the-world');
  const relatedChapters: Array<{ slug: string; title: string; summary: string; collectionSlug: string; volumeSlug: string }> = [];
  
  if (library) {
    for (const c of library.collections) {
      for (const v of c.volumes) {
        for (const ch of v.chapters) {
          const entityIds = ch.relatedEntityIds || [];
          if (entityIds.includes(entity.id) || entityIds.includes(entity.slug) || ch.slug === entity.slug) {
            relatedChapters.push({
              slug: ch.slug,
              title: ch.title,
              summary: ch.summary,
              collectionSlug: c.slug,
              volumeSlug: v.slug,
            });
          }
        }
      }
    }
  }

  // Resolve related investigations
  const allInvestigationsRes = services.investigations ? await services.investigations.getInvestigations() : { data: [] };
  const allInvestigations = allInvestigationsRes?.data || [];
  const relatedInvestigations = allInvestigations.filter((inv: any) =>
    inv.relatedEntityIds?.includes(entity.id) ||
    inv.relatedEntityIds?.includes(entity.slug) ||
    inv.chapters?.some((ch: any) => entity.usageGraph?.stories?.includes(ch.storySlug))
  );
  

  // Derive sourceCount authentically: count unique sources from claims and story sources
  const sourceSet = new Set<string>();
  claims.forEach(c => {
    if (c.source) sourceSet.add(c.source);
    if (c.sourceUrl) sourceSet.add(c.sourceUrl);
  });
  stories.forEach(s => {
    (s.sources || []).forEach(src => {
      if (src.title) sourceSet.add(src.title);
      else if (src.id) sourceSet.add(src.id);
    });
  });
  const sourceCount = sourceSet.size;

  // Derive confidence authentically from claims confidence and evidenceScore without coercing missing values
  const rawEvidenceScore =
    typeof entity.evidenceScore === 'number' && Number.isFinite(entity.evidenceScore)
      ? entity.evidenceScore
      : null;
  const claimConfidences = claims.map(c => c.confidence).filter((c): c is number => typeof c === 'number' && Number.isFinite(c));
  const avgClaimConf = claimConfidences.length > 0
    ? Math.round((claimConfidences.reduce((a, b) => a + b, 0) / claimConfidences.length) * 100)
    : null;

  let derivedConfidence: number | null = null;
  let confidenceStatus: MetricStatus = 'uncomputed';
  if (rawEvidenceScore !== null && avgClaimConf !== null) {
    derivedConfidence = Math.round((rawEvidenceScore + avgClaimConf) / 2);
    confidenceStatus = 'measured';
  } else if (rawEvidenceScore !== null) {
    derivedConfidence = rawEvidenceScore;
    confidenceStatus = 'measured';
  } else if (avgClaimConf !== null) {
    derivedConfidence = avgClaimConf;
    confidenceStatus = 'measured';
  }

  return {
    id: entity.id,
    slug: entity.slug,
    name: entity.name,
    type: entity.type,
    aliases: entity.aliases || [],
    description: entity.description || '',
    
    hero,
    logo,
    media,
    documents,
    
    signals,
    statistics,
    timeline,
    claims,
    relationships,
    
    evidenceScore: rawEvidenceScore,
    health: {
      confidence: derivedConfidence,
      confidenceStatus,
      evidenceCount: stories.length,
      sourceCount: sourceCount,
      relationshipCount: relationships.length,
      mediaCount: resolvedAssets.length,
      claimCount: claims.length,
      coverageTrend: signals.coverageTrend ?? 'uncomputed'
    },
    
    relatedStories: stories,
    relatedChapters,
    relatedInvestigations,
    
    seo: { title: `${entity.name} - Knowledge Terminal`, description: entity.description }
  };
}

export async function getDatasetsForEntity(services: Services, entityId: string): Promise<Dataset[]> {
  const allDatasets = (await services.datasets.getDatasets()).data;
  return allDatasets.filter(d => d.relatedEntityIds.includes(entityId));
}

export async function getDatasetsForStory(services: Services, storyId: string): Promise<Dataset[]> {
  const allDatasets = (await services.datasets.getDatasets()).data;
  return allDatasets.filter(d => d.relatedStoryIds.includes(storyId));
}

export async function getDatasetsForTopic(services: Services, topicId: string): Promise<Dataset[]> {
  const allDatasets = (await services.datasets.getDatasets()).data;
  return allDatasets.filter(d => d.relatedTopicIds.includes(topicId));
}
