import type { CellAddress } from './canonical-table';
// ─── The Breakdown OS — Canonical Data Models ──────────────────────────────
// Single source of truth for every content type. No other file defines these shapes.
// Everything else (services, view models, API, graph) derives from these.

// ─── Primitives ─────────────────────────────────────────────────────────────

export type EntityKind =
  | 'person' | 'organization' | 'policy' | 'scheme' | 'budget'
  | 'report' | 'dataset' | 'source' | 'country';

export type StoryStatus = 'draft' | 'review' | 'fact_check' | 'scheduled' | 'published' | 'updated';

/** Publication lifecycle — controls public visibility. Separate from editorial status. */
export type PublicationStatus = 'draft' | 'review' | 'scheduled' | 'published' | 'archived' | 'superseded';

export type StoryType = 'standard' | 'investigation_chapter' | 'explainer' | 'analysis' | 'briefing';

export type EvidenceTier =
  | 'official_document' | 'audit_finding' | 'court_record'
  | 'scientific_study' | 'government_response' | 'rti_response'
  | 'parliament_record' | 'field_reporting' | 'verified_dataset';

/** The 8-tier Evidence Hierarchy defined in Constitution 3.2 */
export type EvidenceHierarchyTier =
  | 'tier_1_primary_archival'
  | 'tier_2_government_record'
  | 'tier_3_court_judgment'
  | 'tier_4_peer_reviewed'
  | 'tier_5_reputable_secondary'
  | 'tier_6_eyewitness_account'
  | 'tier_7_statistical_dataset'
  | 'tier_8_expert_analysis';

export interface EvidenceBadge {
  tier: EvidenceTier | EvidenceHierarchyTier;
  confidence: number;
  verifiedAt: string;
  sourceCount: number;
}

export interface InvestigationChapter {
  id: string;
  slug: string;
  storySlug: string;
  title: string;
  subtitle?: string;
  summary: string;
  order: number;
  estimatedReadingTime?: number;
  evidenceScore?: number;
  icon?: string;
}

export interface Investigation {
  id: string;
  slug: string;
  title: string;
  subtitle?: string;
  summary: string;
  heroImage: string;
  publishedAt: string;
  updatedAt: string;
  status: StoryStatus;
  chapters: InvestigationChapter[];
  keyFindings: string[];
  tags: string[];
  relatedEntityIds: string[];
  relatedTopicIds: string[];
  sources: Source[];
  faq: FAQItem[];
  timeline: TimelineEvent[];
  statistics: StatItem[];
  freshness?: FreshnessMetadata;
}

export type RelationType =
  | 'mentions' | 'belongs_to' | 'implemented_by' | 'announced_by'
  | 'funded_by' | 'affects' | 'related_to' | 'part_of' | 'located_in'
  | 'published_by' | 'criticized_by' | 'supports' | 'opposes'
  | 'covers' | 'analyzes' | 'references';

export type ConfidenceTier = 1 | 2 | 3 | 4 | 5;

export type UserRole = 'admin' | 'editor' | 'writer' | 'researcher' | 'designer' | 'reader';

// ─── Content Models ─────────────────────────────────────────────────────────

export type FreshnessStatus = 'Fresh' | 'Monitoring' | 'Changed' | 'Review Required' | 'Approved' | 'Archived';

export interface FreshnessMetadata {
  status: FreshnessStatus;
  lastVerified: string;
  confidence: number;
  primarySourcesCount: number;
  secondarySourcesCount?: number;
  nextCheckAt?: string;
  pendingUpdates?: number;
}

/** Structural metadata attached to every Story — editorial classification, not content. */
export interface StoryMetadata {
  /** Editorial classification (e.g., 'infrastructure', 'governance', 'conflict') */
  classification?: string;
  /** Content type label used by legacy stories */
  type?: string;
  /** Geographic scope */
  location?: string;
  /** Impact level for quick orientation */
  impactLevel?: 'low' | 'medium' | 'high' | 'critical';
}

/** Reader-facing verification state — avoids exposing multiple numeric scores. */
export type VerificationState =
  | 'evidence_reviewed'
  | 'partially_verified'
  | 'developing'
  | 'unverified';

/** Canonical reading mode — replaces both Tier (quick/standard/deep) and ReadingDepth (explorer/scholar/researcher). */
export type ReadingMode = 'quick' | 'standard' | 'deep';

/**
 * Lightweight story projection for list views, homepage cards, topic directories,
 * sitemaps, feeds, and CMS overview tables. Explicitly omits large JSONB fields
 * (blocks, sources, claims, timeline, faq, charts, goldStandardAudit).
 */
export type StorySummary = Omit<
  Story,
  | 'blocks'
  | 'sources'
  | 'claims'
  | 'timeline'
  | 'faq'
  | 'charts'
  | 'relatedStoryIds'
  | 'relatedEntityIds'
  | 'goldStandardAudit'
>;

export interface Story {
  isTestArtifact?: boolean;
  version?: number;
  heroImageAlt?: string;
  heroImageIsDecorative?: boolean;
  id: string;
  title: string;
  slug: string;
  headline: string;
  summary: string;
  heroImage: string;
  author: string;
  category: string;
  status: StoryStatus;
  /** Publication lifecycle — controls public visibility. Missing = draft (fail-closed). */
  publicationStatus?: PublicationStatus;
  storyType: StoryType;
  evidenceScore: number;
  readingTime: number;
  publishedAt: string;
  createdAt: string;
  updatedAt: string;
  tags: string[];
  blocks: StoryBlock[];
  sources: Source[];
  claims: Claim[];
  timeline: TimelineEvent[];
  faq: FAQItem[];
  charts: ChartDef[];
  primaryEntityId?: string;
  relatedStoryIds: string[];
  relatedEntityIds: string[];
  relatedTopicIds: string[];
  /** Slugs of related Fix knowledge objects. */
  relatedFixSlugs?: string[];
  /** Editorial metadata — classification, type, location, impact. */
  metadata?: StoryMetadata;
  notes?: string;
  updatedBy?: string;
  takeaway?: string;
  whoIsAffected?: string;
  impactLevel?: 'low' | 'medium' | 'high' | 'critical';
  location?: string;
  stakeholderNames?: string[];
  legislation?: string;
  costValue?: string;
  versionHistory?: Array<{ date: string; description: string }>;
  freshness?: FreshnessMetadata;
  /** Scheduled publication timestamp — NEVER causes publication alone. Requires gate pass. */
  scheduledAt?: string;
  /** Who scheduled this story */
  scheduledBy?: string;
  /** Reason the story is blocked from publication */
  blockReason?: string;
  /** When the story was blocked */
  blockedAt?: string;
  /** Fallback story if this one cannot be published */
  fallbackStoryId?: string;
  confidenceBreakdown?: {
    overallScore: number;
    sourceQuality: number;
    confirmations: number;
    dataAvailability: number;
    verificationStatus: number;
  };

  // ─── AEO Layer ─────────────────────────────────────────────────────────────
  // These fields are optional. New stories should populate them; legacy stories
  // continue to function without them. See docs/aeo-geo/architecture.md Phase 5.

  /**
   * A concise direct answer to "what happened / what changed" — 40–100 words.
   * Factual only. No hype. No unsupported claims.
   * Updated when material facts change (never update dateModified without changing content).
   * Used in structured data and as the AEO extraction anchor.
   */
  answerSummary?: string;

  /**
   * What remains uncertain, unconfirmed, or contested about this story.
   * Helps prevent AI systems from treating uncertainty as established fact.
   * Example: "The total number of affected residents is not yet confirmed officially."
   */
  whatIsUnknown?: string;

  /**
   * Editorial classification of the reporting type.
   * Used to signal original work vs. aggregated or attributed reporting.
   * Must only be set when editorially justified — never set 'original_reporting'
   * for content that is primarily synthesising other sources.
   */
  reportingType?:
    | 'original_reporting'
    | 'exclusive'
    | 'field_reporting'
    | 'data_analysis'
    | 'document_analysis'
    | 'interview'
    | 'investigation'
    | 'aggregated';

  /** Gold Standard Review (Article XI) audit record */
  goldStandardAudit?: import('@/lib/editorial/gold-standard-review').GoldStandardAuditRecord;
  /** SHA-256 fingerprint of editorially meaningful content */
  contentFingerprint?: string;
}

export interface TBSStory {
  id: string;
  slug: string;
  storyType: string;
  title: string;
  subtitle?: string;
  metadata: {
    difficulty: 'Beginner' | 'Intermediate' | 'Advanced';
    confidence: 'High' | 'Medium' | 'Low' | 'Insufficient';
    confidenceRationale: string;
    updateRequired: boolean;
    readingTimeMinutes: number;
    tags: string[];
    entities: Array<{ name: string; type: string; role: string }>;
    lastVerified: string;
    nextVerificationDue: string | null;
  };
  hero: {
    image: string;
    statistic?: string;
    statisticSource?: string;
    caption?: string;
    altText?: string;
    credit?: string;
    aspectRatio?: string;
  };
  summary: string;
  keyFacts: Array<{ claim: string; source: string; confidence: number }>;
  whyItMatters: string;
  narrative: string;
  timeline: Array<{ date: string; event: string; source: string; significance: string }>;
  systemExplanation?: {
    headline: string;
    summary: string;
    steps: Array<{ label: string; description: string; actor?: string; input?: string; output?: string }>;
    diagram?: string;
    diagramAlt?: string;
  };
  evidence: Array<{ claim: string; source: string; confidence: number; verifiedAt: string }>;
  charts: Array<{ title: string; type: string; data: Array<Record<string, unknown>>; source: string }>;
  maps?: Array<{ title: string; type: string; data: Record<string, unknown>; source: string }>;
  stakeholders?: {
    headline: string;
    stakeholders: Array<{ name: string; type: string; position: string; interest: string; stance: 'support' | 'oppose' | 'neutral' | 'conditional' }>;
    summary?: string;
  };
  perspectives?: {
    headline: string;
    perspectives: Array<{ label: string; source: string; quote: string; stance: string }>;
    note?: string;
  };
  tradeoffs?: Array<{ option: string; benefits: string[]; risks: string[]; evidence: string }>;
  futureOutlook?: {
    headline: string;
    scenarios: Array<{ label: string; description: string; probability?: string; source?: string }>;
    uncertainty?: string;
    confidence: 'High' | 'Medium' | 'Low';
  };
  faq: Array<{ question: string; answer: string; source?: string }>;
  takeaways: string[];
  sources: Array<{ title: string; author?: string; date?: string; url?: string; reliability: string }>;
  relatedKnowledge: Array<{ title: string; slug: string; relation: string }>;
  visuals: Array<{ section: string; type: string; placement: string; aspectRatio: string; caption: string; altText: string; credit: string }>;
}

export interface Topic {
  id: string;
  name: string;
  slug: string;
  description: string;
  overview?: string;
  image?: string;
  storyIds: string[];
  relatedEntityIds: string[];
  featuredStoryIds: string[];
  countries: string[];
  faq: FAQItem[];
  timeline: TimelineEvent[];
  statistics: StatItem[];
  freshness?: FreshnessMetadata;
  createdAt: string;
  updatedAt: string;
}

export interface Entity {
  id: string;
  type: EntityKind;
  name: string;
  slug: string;
  description: string;
  aliases: string[];
  image?: string;
  storyCount: number;
  evidenceScore?: number | null;
  relatedEntityIds: string[];
  relatedStoryIds: string[];
  relatedTopicIds: string[];
  statistics: StatItem[];
  timeline: TimelineEvent[];
  faq: FAQItem[];
  assets?: AssetReference[];
  claims?: Claim[];
  createdAt: string;
  updatedAt: string;
}

// ─── Entity Models (Phase 1) ────────────────────────────────────────────────────────────

export interface EntityRelationship {
  targetId: string;
  role: string; // e.g., 'founder', 'subsidiary', 'critic', 'supporter'
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export interface EntityUsageGraph {
  stories: string[];
  topics: string[];
  collections: string[];
}

export interface EntityBase {
  id: string;
  slug: string;
  type: EntityKind;
  name: string;
  description: string;
  aliases: string[];
  
  // Richer Asset Integration
  assets: AssetReference[]; 
  
  // Knowledge Graph Relationships
  relationships: EntityRelationship[];
  
  // Metadata & Analytics
  evidenceScore?: number | null;
  statistics: StatItem[];
  timeline: TimelineEvent[];
  faq: FAQItem[];
  claims: Claim[];
  
  // --- Legacy Compatibility ---
  /** @deprecated use AssetResolver and ImageAsset instead */
  image?: string;
  /** @deprecated use usageGraph.stories length or Pipeline instead */
  storyCount: number;
  /** @deprecated use relationships instead */
  relatedEntityIds: string[];
  /** @deprecated use relationships instead */
  relatedStoryIds: string[];
  /** @deprecated use relationships instead */
  relatedTopicIds: string[];

  version: number;
  usageGraph: EntityUsageGraph;
  freshness?: FreshnessMetadata;
  
  createdAt: string;
  updatedAt: string;
}

export interface PersonEntity extends EntityBase { type: 'person'; }
export interface OrganizationEntity extends EntityBase { type: 'organization'; }
export interface PolicyEntity extends EntityBase { type: 'policy'; }
export interface SchemeEntity extends EntityBase { type: 'scheme'; }
export interface BudgetEntity extends EntityBase { type: 'budget'; }
export interface ReportEntity extends EntityBase { type: 'report'; }
export interface DatasetEntity extends EntityBase { type: 'dataset'; }
export interface SourceEntity extends EntityBase { type: 'source'; }
export interface CountryEntity extends EntityBase { type: 'country'; }

export type KnowledgeEntity = PersonEntity | OrganizationEntity | PolicyEntity | SchemeEntity | BudgetEntity | ReportEntity | DatasetEntity | SourceEntity | CountryEntity;

export interface Timeline {
  id: string;
  title: string;
  description: string;
  category: string;
  storyIds: string[];
  entityIds: string[];
  topicIds: string[];
  events: TimelineEvent[];
  createdAt: string;
  updatedAt: string;
}


export type ImageCategory = 'PHOTO' | 'ILLUSTRATION' | 'INFOGRAPHIC' | 'MAP' | 'CHART' | 'DIAGRAM' | 'DOCUMENT' | 'SCREENSHOT' | 'SATELLITE' | 'LOGO';
export type EditorialPriority = 'PRIMARY' | 'SECONDARY' | 'SUPPORTING' | 'THUMBNAIL' | 'HERO';
export type VerificationStatus = 'PENDING' | 'EDITOR_VERIFIED' | 'SOURCE_VERIFIED' | 'AI_REVIEWED' | 'REJECTED' | 'ARCHIVED';
export type LicenseType = 'EDITORIAL' | 'OFFICIAL' | 'PUBLIC_DOMAIN' | 'CC0' | 'CC-BY' | 'CC-BY-SA' | 'COMMERCIAL' | 'LICENSED' | 'FAIR_USE' | 'AI';

export interface MediaItem {
  id: string;
  type: 'image' | 'video' | 'chart' | 'document' | 'svg' | 'map';
  src: string;
  alt: string;
  caption: string;
  tags: string[];
  credit: string;
  width?: number;
  height?: number;
  fileSize?: number;
  version: number;
  createdAt: string;
  updatedAt: string;
  
  // Editorial & Copyright
  agency?: string;
  copyrightOwner?: string;
  photographer?: string;
  capturedAt?: string;
  sourceUrl?: string;
  licenseType?: LicenseType;
  
  // Taxonomy & Accessibility
  imageCategory?: ImageCategory;
  editorialPriority?: EditorialPriority;
  longDescription?: string;
  
  // Technical & Automation
  sha256Hash?: string;
  blurHash?: string;
  focusPointX?: number;
  focusPointY?: number;
  dominantColor?: string;
  verificationStatus?: VerificationStatus;
  
  // AI Provenance
  isAiGenerated?: boolean;
  aiModel?: string;
  aiPrompt?: string;
  aiProvider?: string;
  generatedAt?: string;
  
  // EXIF
  orientation?: string;
  camera?: string;
  lens?: string;
  iso?: string;
  gps?: string;
}

// ─── Asset Models (Phase 1) ─────────────────────────────────────────────────────────────

export interface EntityRef { id: string; role?: string; confidence?: number; }
export interface TopicRef { id: string; role?: string; confidence?: number; }
export interface StoryRef { id: string; role?: string; confidence?: number; }
export interface CollectionRef { id: string; role?: string; confidence?: number; }

export interface AssetRelationships {
  entities: EntityRef[];
  topics: TopicRef[];
  stories: StoryRef[];
  collections: CollectionRef[];
}

export interface AssetAttribution {
  caption?: string;
  credit?: string;
  license: string;
  copyright?: string;
  displayText?: string;
  citation?: string;
}

export interface AssetOptimization {
  cdnUrl: string;
  webpUrl?: string;
  avifUrl?: string;
  thumbnailUrl?: string;
  cacheKey?: string;
}

export interface AssetMetadata {
  width?: number;
  height?: number;
  aspectRatio?: number;
  mimeType: string;
  fileSize?: number;
  sha256?: string;
  perceptualHash?: string;
  dominantColor?: string;
  blurHash?: string;
  focusPoint?: { x: number; y: number };
  aiGenerated: boolean;
}

export interface AssetVersion {
  id: string;
  assetId: string;
  versionNumber: number;
  metadata: AssetMetadata;
  optimization: AssetOptimization;
  createdAt: string;
  createdBy: string;
  reason?: string;
}

export interface AssetUsageGraph {
  stories: string[];
  topics: string[];
  entities: string[];
  homepages: string[];
  newsletters: string[];
  collections: string[];
}

export interface AssetBase {
  id: string;
  slug: string;
  type: string;
  title: string;
  altText: string;
  longDescription?: string;
  metadata: AssetMetadata;
  attribution: AssetAttribution;
  optimization: AssetOptimization;
  relationships: AssetRelationships;
  
  // Versioning
  currentVersion: number;
  versions: AssetVersion[];
  
  // CMS Usage Graph
  usageGraph: AssetUsageGraph;
  
  // Analytics & State
  priority: 'hero' | 'editorial' | 'commons' | 'ai' | 'placeholder';
  confidence: number;
  usageCount: number;
  verificationStatus: 'verified' | 'unverified' | 'flagged';
  uploadedAt: string;
}

export interface ImageAsset extends AssetBase { type: 'image'; }
export interface LogoAsset extends AssetBase { type: 'logo'; }
export interface ChartAsset extends AssetBase { type: 'chart'; }
export interface MapAsset extends AssetBase { type: 'map'; }
export interface DocumentAsset extends AssetBase { type: 'document'; }
export interface VideoAsset extends AssetBase { type: 'video'; }
export interface AudioAsset extends AssetBase { type: 'audio'; }
export interface DatasetPreviewAsset extends AssetBase { type: 'dataset_preview'; }

export type KnowledgeAsset = ImageAsset | LogoAsset | ChartAsset | MapAsset | DocumentAsset | VideoAsset | AudioAsset | DatasetPreviewAsset;

export interface AssetReference {
  assetId: string;
  role?: string;
  resolvedAsset?: AssetBase;
  crop?: string;
  priority?: 'hero' | 'editorial' | 'thumbnail' | 'social';
}

export interface User {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean;
  image?: string;
  displayName?: string;
  avatarUrl?: string;
  role: UserRole;
  avatar?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ReaderProfile {
  userId: string;
  displayName: string;
  bio?: string;
  avatarUrl?: string;
  preferences?: Record<string, unknown>;
}

export interface Bookmark {
  id: string;
  userId: string;
  storyId: string;
  storySlug: string;
  storyTitle: string;
  createdAt: string;
}

export interface ReadingHistoryEntry {
  id: string;
  userId: string;
  storyId: string;
  storySlug: string;
  storyTitle: string;
  progress: number;
  lastReadAt: string;
}

export interface Follow {
  id: string;
  userId: string;
  entityId?: string;
  entityType?: string;
  entitySlug?: string;
  entityName: string;
  createdAt: string;
}

// ─── Sub-models ─────────────────────────────────────────────────────────────

export interface StoryBlock {
  id: string;
  type: string;
  region?: 'hero' | 'header' | 'main' | 'footer' | 'sidebar' | 'metadata';
  data: Record<string, unknown>;
  collapsed?: boolean;
}

export interface Source {
  id?: string;
  title: string;
  url: string;
  accessedAt: string;
  tier: ConfidenceTier;
  archiveHash?: string;
  publisher?: string;
  /**
   * Classification of the source type — used in AEO structured data and editorial QA.
   * Primary sources (government, court, official, rti, parliament) carry higher evidentiary weight.
   * Original reporting (field_report) signals The Breakdown's own work.
   */
  sourceType?:
    | 'government'    // Ministry/department publication, official data release
    | 'court'         // Court order, judgment, filing
    | 'official'      // Official press release, statement, speech
    | 'academic'      // Peer-reviewed research
    | 'company'       // Corporate filing, annual report, press release
    | 'dataset'       // Government/research dataset
    | 'interview'     // Primary interview conducted by The Breakdown
    | 'document'      // Official PDF/document (non-court, non-govt)
    | 'news'          // Secondary source: report by another news outlet
    | 'rti'           // RTI (Right to Information) response
    | 'parliament'    // Lok Sabha / Rajya Sabha / State legislature record
    | 'field_report'  // The Breakdown's original field reporting
    | 'other';
  /** When the source itself was published (distinct from when we accessed it). */
  publishedAt?: string;
}

/** Step 2 in 7-Step Knowledge Pipeline: Entity -> KnowledgeObservation -> Claim -> Evidence -> Source -> Publication -> Projection */
export interface KnowledgeObservation {
  id: string;
  entityId: string;
  observedAt: string;
  description: string;
  rawData?: Record<string, unknown>;
  sourceId?: string;
  confidence: number;
}

/** Step 4 in 7-Step Knowledge Pipeline */
export interface Evidence {
  id: string;
  claimId: string;
  hierarchyTier: EvidenceHierarchyTier;
  summary: string;
  excerpt?: string;
  sourceId: string;
  sourceUrl?: string;
  archiveHash?: string;
  confidenceScore: number;
  verifiedAt: string;
  verifiedBy?: string;
}

export interface Publication {
  id: string;
  title: string;
  authors: string[];
  publisher?: string;
  publishedDate: string;
  doi?: string;
  isbn?: string;
  url?: string;
  citationString: string;
}

export interface Judgment {
  id: string;
  caseName: string;
  citation: string;
  court: string;
  judgmentDate: string;
  bench?: string[];
  keyRatio: string;
  fullTextUrl?: string;
}

export interface Location {
  id: string;
  name: string;
  country: string;
  coordinates?: { lat: number; lng: number };
  description?: string;
}

export type CounterArgument =
  | string
  | {
      title?: string;
      argument: string;
      source?: string;
      confidence?: 'high' | 'medium' | 'low';
    };

export interface Claim {
  isLegacy?: boolean;
  archiveId?: string;
  cellAddress?: CellAddress;
  id: string;
  claim: string;
  data: string;
  source: string;
  sourceUrl: string;
  tier: ConfidenceTier;
  evidenceTier?: EvidenceTier | EvidenceHierarchyTier;
  evidenceId?: string;
  confidence: number;
  status: 'verified' | 'strong' | 'moderate' | 'unverified';
  verificationStatus?: string;
  sourceId?: string;
  quote?: string;
  verificationLevel?: 'primary' | 'secondary';
  verifiedAt?: string;
  sourceCount?: number;
  counterArguments?: CounterArgument[];
}

export interface TimelineEvent {
  id?: string;
  date: string;
  title: string;
  description: string;
  storyId?: string;       // Linked story
  evidenceId?: string;    // Specific claim/evidence node
  sourceUrl?: string;     // Raw source
  confidence?: number;    // Git-style confidence node
}

export interface FAQItem {
  question: string;
  answer: string;
}

export interface ChartDef {
  type: string;
  chartType?: string; // For backward compatibility if needed
  title: string;
  description?: string;
  data: any[];
  xKey: string;
  yKey: string;
  color?: string;
  caption?: string;
}

export type MetricStatus = 'measured' | 'unavailable' | 'uncomputed';

export interface StatItem {
  label: string;
  value: string | null;
  trend?: string;
  change?: string;
  status?: MetricStatus;
}





// ─── Graph ──────────────────────────────────────────────────────────────────

export interface GraphNode {
  id: string;
  type: EntityKind | 'story' | 'topic' | 'timeline' | 'fix' | 'dataset' | 'claim' | 'citation';
  title: string;
  slug: string;
  subtitle?: string;
}

export interface GraphEdge {
  from: string;
  to: string;
  relation: RelationType;
  confidence: number;
}

export interface Graph {
  nodes: Map<string, GraphNode>;
  edges: GraphEdge[];
}

// ─── Dataset & Intelligence Engine ───────────────────────────────────────────

export type DatasetCategory =
  | 'economy' | 'climate' | 'health' | 'education' | 'demographics'
  | 'energy' | 'trade' | 'governance' | 'technology' | 'military'
  | 'infrastructure' | 'social' | 'environment' | 'finance';

export type DatasetFrequency = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'annual' | 'adhoc';

export type DataType = 'number' | 'percentage' | 'currency' | 'ratio' | 'index' | 'count' | 'text';

export interface Dataset {
  id: string;
  slug: string;
  title: string;
  description: string;
  category: DatasetCategory;
  frequency: DatasetFrequency;
  unitLabel: string;
  source: string;
  sourceUrl: string;
  methodology: string;
  tags: string[];
  versions: DatasetVersion[];
  metrics: Metric[];
  dimensions: Dimension[];
  visualizations: Visualization[];
  relatedEntityIds: string[];
  relatedStoryIds: string[];
  relatedTopicIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DatasetVersion {
  id: string;
  version: string;
  publishedAt: string;
  notes: string;
  series: Series[];
  metadata: Record<string, string>;
}

export interface Metric {
  id: string;
  name: string;
  label: string;
  description: string;
  dataType: DataType;
  unit: string;
  decimalPlaces: number;
  isPrimary: boolean;
}

export interface Dimension {
  id: string;
  name: string;
  label: string;
  values: string[];
}

export interface Series {
  id: string;
  metricId: string;
  dimensionFilters: Record<string, string>;
  observations: Observation[];
}

export interface Observation {
  period: string;
  value: number | null;
  annotation?: string;
}

export interface Visualization {
  id: string;
  title: string;
  type: 'line' | 'bar' | 'area' | 'pie' | 'table' | 'heatmap';
  metricIds: string[];
  dimensionFilter?: Record<string, string>;
  config: Record<string, unknown>;
}

// ─── Search ─────────────────────────────────────────────────────────────────

export interface SearchIndexEntry {
  id: string;
  type: 'story' | 'topic' | 'entity' | 'organization' | 'country' | 'timeline' | 'fix' | 'dataset' | 'problem';
  title: string;
  slug: string;
  description: string;
  tags: string[];
  content: string; // indexable text
  score: number;
  updatedAt: string;
}

// ─── Events ─────────────────────────────────────────────────────────────────

export type EventType =
  | 'story:created' | 'story:updated' | 'story:published' | 'story:deleted'
  | 'topic:created' | 'topic:updated' | 'topic:deleted'
  | 'entity:created' | 'entity:updated' | 'entity:deleted'
  | 'timeline:created' | 'timeline:updated' | 'timeline:deleted'
  | 'fix:created' | 'fix:updated' | 'fix:deleted'
  | 'dataset:created' | 'dataset:updated' | 'dataset:deleted'
  | 'media:uploaded' | 'media:updated' | 'media:deleted'
  | 'search:indexed'
  | 'graph:updated'
  | 'correction:submitted'
  | 'correction:triaged'
  | 'correction:published'
  | 'correction:handoff_to_verification';

export interface Event {
  type: EventType;
  payload: Record<string, unknown>;
  timestamp: string;
  userId?: string;
  idempotencyKey?: string;
}

// ─── Knowledge Lifecycle & Editorial Workflow ─────────────────────────────────

export interface RegisteredSource {
  id: string;
  name: string;
  provider: string;
  trustScore: number;
  refreshFrequency: string; // CRON expression
  country?: string;
  domain?: string;
  categories: string[];
  topics: string[];
  entities: string[];
  stories: string[];
  priority: 'critical' | 'high' | 'medium' | 'low';
  enabled: boolean;
  lastSuccess?: string;
  lastFailure?: string;
  failureCount: number;
  status: 'active' | 'failing' | 'paused' | 'archived';
}

export interface EditorialTask {
  id: string;
  title: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  severity: 'blocker' | 'major' | 'minor';
  owner?: string;
  createdAt: string;
  updatedAt: string;
  deadline?: string;
  evidence: {
    sourceId: string;
    diffSummary: string;
    url?: string;
  };
  affectedContent: {
    stories: string[];
    topics: string[];
    entities: string[];
    claims: string[];
  };
  resolution?: string;
  status: 'pending' | 'assigned' | 'in_review' | 'approved' | 'dismissed' | 'resolved';
}

// ─── ViewModels (page-level) ────────────────────────────────────────────────

export interface HomepageViewModel {
  seo: SEOData;
  sections: PageSection[];
}

// ─── Reading Mode View Models (derived, never stored) ──────────────────

export interface QuickStoryViewModel {
  summary: string;
  keyPoints: string[];
  readingTime: number;
}

export interface DeepStoryViewModel {
  methodology: string;
  expandedSources: ExpandedSource[];
  readingTime: number;
  sourceCount: number;
  claimCount: number;
  faqCount: number;
}

export interface ExpandedSource {
  name: string;
  url: string;
  description: string;
  tier: number;
}

export interface StoryPageViewModel {
  story: Story;
  relatedStories: Story[];
  relatedTopics: Topic[];
  relatedEntities: Entity[];
  seo: SEOData;
  breadcrumbs: Breadcrumb[];
  tableOfContents: TOCItem[];
  snapshot?: StorySnapshot;
  executiveBrief?: ExecutiveBrief;
  evidenceSummary?: EvidenceSummary;
  quickView: QuickStoryViewModel;
  deepView: DeepStoryViewModel;
}

export interface StorySnapshot {
  status: string;
  category: string;
  location?: string;
  stakeholders: string[];
  costValue?: string;
  impactLevel?: string;
  legislation?: string;
  lastUpdated: string;
}

export interface ExecutiveBrief {
  takeaway: string;
  keyPoints: string[];
  whoIsAffected?: string;
  impactLevel?: string;
}

export interface EvidenceSummary {
  overallScore: number;
  sourceQuality: number;
  confirmations: number;
  dataAvailability: number;
  verificationStatus: number;
  totalClaims: number;
  verified: number;
  misleading: number;
  unverifiable: number;
  sourceTierBreakdown: Record<number, number>;
}

export interface TOCItem {
  id: string;
  label: string;
  level: number;
}

export interface TopicTerminalViewModel {
  topic: Topic;
  storyGroups: {
    latest: (Story | StorySummary)[];
    important: (Story | StorySummary)[];
    highestEvidence: (Story | StorySummary)[];
    trending: (Story | StorySummary)[];
    historical: (Story | StorySummary)[];
    recommended: (Story | StorySummary)[];
  };
  rankedEntities: {
    entity: Entity;
    score: number;
    importance: 'Critical' | 'High' | 'Medium' | 'Low';
  }[];
  unifiedTimeline: TimelineEvent[];
  statistics: {
    coverageTrend: number;
    evidenceGrowth: number;
    averageConfidence: number;
    totalEntities: number;
    totalClaims: number;
    totalMediaAssets: number;
    totalSources: number;
    totalCountries: number;
    totalOrganizations: number;
    totalPeople: number;
  };
  qualityScore: {
    score: number;
    status: 'Excellent' | 'Good' | 'Needs Review';
    coverageCompleteness: number;
    missingStories: string[];
    weakEvidence: string[];
    missingTimeline: string[];
    missingMedia: string[];
    brokenLinks: string[];
  };
  freshness?: FreshnessMetadata;
  seo: SEOData;
  breadcrumbs: { label: string; href: string }[];
}

export interface EntitySignals {
  lastMentioned?: string | null;
  mentionVelocity?: number | null; // e.g. +14, 0 for measured zero, null when uncomputed
  coverageTrend?: 'up' | 'down' | 'flat' | 'unavailable' | 'uncomputed';
  rank?: number | null;
}

export interface EntityPageViewModel {
  entity: EntityBase;
  stories: Story[];
  relatedEntities: EntityBase[];
  relatedTopics: Topic[];
  signals: EntitySignals;
  seo: SEOData;
  breadcrumbs: Breadcrumb[];
}

export interface ResolvedRelationship {
  entity: EntityBase;
  confidence: number;
  role: string;
  evidence: number;
  stories: string[];
  latestMention: string;
  sharedTopics: string[];
}

export interface EntityTerminalViewModel {
  id: string;
  slug: string;
  name: string;
  type: string;
  aliases: string[];
  description: string;
  
  // Flattened Media
  hero?: AssetBase;
  logo?: AssetBase;
  media: AssetBase[];
  documents: AssetBase[];
  
  // Flattened Data
  signals: EntitySignals;
  statistics: StatItem[];
  timeline: TimelineEvent[];
  claims: Claim[];
  relationships: ResolvedRelationship[];
  
  // Health/Trust Metrics
  evidenceScore: number | null;
  health: {
    confidence: number | null;
    confidenceStatus?: MetricStatus;
    evidenceCount: number;
    sourceCount: number;
    relationshipCount: number;
    mediaCount: number;
    claimCount: number;
    coverageTrend: string;
  };
  
  freshness?: FreshnessMetadata;
  seo: SEOData;
}

export interface EntityCopilotContext {
  id: string;
  name: string;
  type: string;
  description: string;
  aliases: string[];
  timeline: TimelineEvent[];
  relationships: {
    targetName: string;
    role: string;
    confidence: number;
    evidenceCount: number;
  }[];
  claims: Claim[];
  statistics: StatItem[];
  signals: EntitySignals;
  health: {
    confidence: number | null;
    evidenceCount: number;
  };
}

export interface StoryQualityScore {
  score: number;
  issues: string[];
  status: 'Excellent' | 'Good' | 'Needs Review';
}

export interface StoryTerminalViewModel {
  story: Story;
  relatedStories: Story[];
  relatedTopics: Topic[];
  relatedEntities: Entity[];
  seo: SEOData;
  breadcrumbs: { label: string; href: string }[];
  tableOfContents: TOCItem[];
  snapshot?: StorySnapshot;
  executiveBrief?: ExecutiveBrief;
  evidenceSummary?: EvidenceSummary;
  quickView: QuickStoryViewModel;
  deepView: DeepStoryViewModel;
  visualAssets: {
    hero?: AssetReference;
    primary: AssetReference[];
    supporting: AssetReference[];
    gallery: AssetReference[];
    logos: AssetReference[];
    portraits: AssetReference[];
    maps: AssetReference[];
    charts: AssetReference[];
    documents: AssetReference[];
  };
  unifiedTimeline: TimelineEvent[];
  qualityScore: StoryQualityScore;
}

export interface SearchTerminalViewModel {
  query: string;
  intent: {
    primaryType: string;
    confidence: number;
  };
  spotlight: any; // Knowledge Card for direct match
  results: SearchIndexEntry[];
  grouped: {
    latestStories: SearchIndexEntry[];
    entities: SearchIndexEntry[];
    topics: SearchIndexEntry[];
    documents: SearchIndexEntry[];
    media: SearchIndexEntry[];
    problems: SearchIndexEntry[];
  };
  suggestions: {
    relatedSearches: string[];
    relatedTopics: string[];
    relatedEntities: string[];
  };
  quality: {
    exactMatch: boolean;
    confidence: number;
    coverage: number;
    reason: string;
  };
  total: number;
}

export interface DatasetPageViewModel {
  dataset: Dataset;
  relatedStories: Story[];
  relatedTopics: Topic[];
  relatedEntities: Entity[];
  versions: DatasetVersion[];
  seo: SEOData;
  breadcrumbs: Breadcrumb[];
}

export interface FixPageViewModel {
  fixJSON: Record<string, unknown>;
  headline: string;
  summary: string;
  tags: string[];
  heroImage?: string;
  publishedAt: string;
  evidenceScore: number;
  readingTime: number;
  storySlug: string;
  relatedStories: Story[];
  relatedEntities: Entity[];
  seo: SEOData;
  breadcrumbs: Breadcrumb[];
}

export interface PageSection {
  id: string;
  component: string;
  props: Record<string, unknown>;
}

export interface SEOData {
  title: string;
  description: string;
  ogImage?: string;
  canonical?: string;
}

export interface Breadcrumb {
  label: string;
  href: string;
}

// ─── API ────────────────────────────────────────────────────────────────────

export interface APIResponse<T> {
  data: T;
  meta?: {
    total: number;
    page: number;
    pageSize: number;
  };
  error?: string;
}

export interface APIListParams {
  page?: number;
  pageSize?: number;
  search?: string;
  sort?: string;
  filter?: Record<string, string>;
}

// ─── Analytics ──────────────────────────────────────────────────────────────

export interface AnalyticsEvent {
  type: string;
  storyId?: string;
  entityId?: string;
  topicId?: string;
  userId?: string;
  sessionId?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface DashboardStats {
  totalStories: number;
  totalTopics: number;
  totalEntities: number;
  totalTimelines: number;
  totalFixes: number;
  totalMedia: number;
  totalDatasets: number;
  drafts: number;
  review: number;
  scheduled: number;
  published: number;
  recentActivity: ActivityEntry[];
  topStories: Array<{ id: string; title: string; views: number }>;
  topTopics: Array<{ id: string; name: string; count: number }>;
  searchQueries: Array<{ query: string; count: number }>;
}

export interface ActivityEntry {
  id: string;
  type: string;
  label: string;
  timestamp: string;
  userId?: string;
  link?: string;
}

// ─── Monitoring ──────────────────────────────────────────────────────────────

export type WatcherSource =
  | 'supreme-court' | 'pib' | 'parliament' | 'rbi'
  | 'who' | 'election-commission' | 'oecd' | 'imf'
  | 'world-bank' | 'un' | 'cag' | 'press-releases'
  | 'state-govts';

export type AlertSeverity = 'critical' | 'major' | 'minor' | 'informational';

export type AlertAction = 'update_and_republish' | 'update_only' | 'log_only' | 'dismiss';

export interface MonitorAlert {
  id: string;
  source: WatcherSource;
  severity: AlertSeverity;
  title: string;
  summary: string;
  detectedAt: string;
  affectedStoryIds: string[];
  acknowledged: boolean;
  acknowledgedAt?: string;
  acknowledgedBy?: string;
  action: AlertAction;
  url?: string;
}

export interface WatcherStatus {
  id: string;
  source: WatcherSource;
  name: string;
  description: string;
  enabled: boolean;
  lastCheckAt: string | null;
  lastAlertAt: string | null;
  alertCount: number;
  criticalAlertCount: number;
  status: 'active' | 'error' | 'idle';
  errorMessage?: string;
}

export interface MonitorSummary {
  totalWatchers: number;
  activeWatchers: number;
  totalAlerts: number;
  unacknowledgedAlerts: number;
  criticalAlerts: number;
  watcherStatuses: WatcherStatus[];
  recentAlerts: MonitorAlert[];
}

// ── The Fix Types (AR-13A.0 Specification Baseline) ───────────────────────

export type InterventionType =
  | 'statutory'
  | 'administrative'
  | 'institutional'
  | 'fiscal'
  | 'technological'
  | 'behavioral'
  | 'judicial';

export type PolicyMaturity =
  | 'idea'
  | 'proposed'
  | 'expert_reviewed'
  | 'pilot'
  | 'implemented'
  | 'measured'
  | 'updated'
  | 'archived';

export type EvidenceGrade = 'High' | 'Moderate' | 'Low' | 'Contested';

export type TimeHorizon = 'immediate' | 'short-term' | 'medium-term' | 'long-term';

export interface TradeOffItem {
  dimension: string;
  advantage: string;
  disadvantage: string;
  affectedParties: string[];
}

export interface RiskItem {
  risk: string;
  impact: 'critical' | 'high' | 'medium' | 'low';
  mitigation: string;
  unintendedConsequence?: string;
}

export interface CostEstimate {
  amount: string;
  currency: string;
  timeframe: string;
  fundingMechanism: string;
  category: 'CapEx' | 'OpEx' | 'Budget-Neutral' | 'Revenue-Generating';
}

export interface LegalBasis {
  statuteOrArticle: string;
  enablingClause?: string;
  jurisdiction: string;
  gazetteReference?: string;
}

export interface UncertaintyNote {
  category: 'missing_data' | 'contested_evidence' | 'context_dependency' | 'unmeasured_variable';
  description: string;
  mitigationOrGap: string;
}

export interface Fix {
  id: string;
  slug: string;
  headline: string;
  summary: string;
  storySlug: string;
  heroImage?: string;
  publishedAt: string;
  updatedAt: string;
  readingTime: number;
  author: { name: string; role: string; bio?: string };
  evidenceScore: number;
  tags: string[];

  // Legacy FixSection properties
  problem: FixSection;
  whoIsAffected: FixSection;
  rootCauses: any;
  evidence: FixSection;
  stakeholders: Stakeholder[];
  existingSolutions: ExistingSolution[];
  globalExamples: GlobalExample[];
  recommendedActions: FixAction[];
  citizenActions: FixAction[];
  governmentActions: FixAction[];
  metricsToTrack: FixMetric[];

  // AR-13A.0 Canonical Domain Extensions
  title?: string;
  primaryCategory?: InterventionType;
  secondaryCategories?: InterventionType[];
  editorialStatus?: StoryStatus;
  publicationStatus?: PublicationStatus;
  maturityStatus?: PolicyMaturity;
  problemStatement?: string;
  responsibleActorIds?: string[];
  beneficiaryGroups?: string[];
  disadvantagedGroups?: string[];
  fiscalCost?: CostEstimate;
  timeToImpact?: TimeHorizon;
  globalPrecedents?: GlobalExample[];
  tradeOffs?: TradeOffItem[];
  risksAndFailures?: RiskItem[];
  constitutionalBasis?: LegalBasis;
  evidenceGrade?: EvidenceGrade;
  unknownsAndGaps?: UncertaintyNote[];
  successMetrics?: FixMetric[];
  sourceIds?: string[];
  claimIds?: string[];
  supersededByFixId?: string;
  lastVerified?: string;
  version?: string;

  // Comparative Intelligence (ACP-001)
  reversibility?: 'fully_reversible' | 'partially_reversible' | 'irreversible';
  scalability?: 'local_only' | 'state_level' | 'national' | 'universal';

  relatedStories?: Story[];
  relatedEntities?: Entity[];
  sources?: Source[];
}

export interface FixSection {
  title: string;
  content: string;
  supportingData?: Array<{ label: string; value: string }>;
}

export interface Stakeholder {
  name: string;
  type: 'government' | 'citizen' | 'private-sector' | 'civil-society' | 'international';
  role: string;
  interest: string;
  stance?: 'supports' | 'opposes' | 'neutral' | 'mixed';
}

export interface ExistingSolution {
  name: string;
  description: string;
  status: 'active' | 'proposed' | 'expired' | 'failed';
  effectiveness?: 'high' | 'medium' | 'low' | 'unknown';
  source?: string;
}

export interface GlobalExample {
  country: string;
  policy: string;
  description: string;
  outcome: string;
  source?: string;
  applicableToIndia?: boolean;
}

export interface FixAction {
  title: string;
  description: string;
  priority: 'critical' | 'high' | 'medium' | 'low';
  timeframe: TimeHorizon;
  actors: string[];
}

export interface FixMetric {
  name: string;
  currentValue: string;
  targetValue: string;
  dataSource: string;
  updateFrequency: string;
}



// ─── Knowledge Library (Sprint 2 — Knowledge Rendering Engine) ────────────────────

export type ReadingDepth = 'explorer' | 'scholar' | 'researcher';

export interface KnowledgeLibrary {
  id: string;
  slug: string;
  title: string;
  subtitle?: string;
  summary: string;
  heroImage: string;
  collections: KnowledgeCollection[];
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeCollection {
  id: string;
  librarySlug: string;
  slug: string;
  title: string;
  subtitle?: string;
  summary: string;
  order: number;
  dateRange: { start: string; end?: string };
  volumes: Volume[];
  createdAt: string;
  updatedAt: string;
}

export interface Volume {
  id: string;
  collectionSlug: string;
  slug: string;
  title: string;
  subtitle?: string;
  summary: string;
  order: number;
  dateRange: { start: string; end?: string };
  chapters: Chapter[];
  estimatedReadingTime?: Record<ReadingDepth, number>;
  createdAt: string;
  updatedAt: string;
}

// ── Chapter ─────────────────────────────────────────────────────────────────────────

export interface Chapter {
  id: string;
  collectionSlug: string;
  volumeSlug: string;
  slug: string;
  title: string;
  summary: string;
  order: number;
  content: KnowledgeBlock[];
  metadata: ChapterMetadata;
  keyQuestions: KeyQuestion[];
  misconceptions: Misconception[];
  keyTerms: GlossaryTerm[];
  sources: Source[];
  claims: Claim[];
  version: ChapterVersion;
  relatedEntityIds: string[];
  relatedConceptIds: string[];
  relatedSourceIds: string[];
  status: ChapterStatus;
  readingTime: Record<ReadingDepth, number>;
  studyTime: Record<ReadingDepth, number>;
  difficulty: 1 | 2 | 3 | 4 | 5;
  prerequisites: string[];
  learningObjectives: string[];
  recommendedNext: string[];
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt?: string;
}

export interface ChapterVersion {
  major: number;
  minor: number;
  patch: number;
  label?: string;
}

export interface ChapterMetadata {
  heroImage?: string;
  heroImageAlt?: string;
  heroImageIsDecorative?: boolean;
  editor?: string;
  reviewer?: string;
  wordCount?: number;
  sourceCount?: number;
}

export type ChapterStatus =
  | 'draft' | 'review' | 'published' | 'verified' | 'updated' | 'archived';

// ── Knowledge Blocks ────────────────────────────────────────────────────────────────

export type BlockType =
  | 'heading' | 'paragraph' | 'claim' | 'quote' | 'callout'
  | 'table' | 'image' | 'video' | 'document' | 'timeline'
  | 'map' | 'chart' | 'diagram' | 'thinker' | 'decision-matrix'
  | 'counterfactual' | 'primary-source' | 'faq' | 'glossary'
  | 'summary' | 'list' | 'evidence-summary'
  | 'relationship-card' | 'learning' | 'historiography';

export interface KnowledgeBlock {
  id: string;
  type: BlockType;
  data: Record<string, unknown>;
  depth?: ReadingDepth[];
}

// ── Block Data Shapes ───────────────────────────────────────────────────────────────

export interface HeadingBlockData {
  text: string;
  level: 1 | 2 | 3;
}

export interface ParagraphBlockData {
  text: string;
  citations: string[];
}

export interface ClaimBlockData {
  statement: string;
  confidence: 'established' | 'debated' | 'contested';
  evidence: EvidenceRef[];
}

export interface QuoteBlockData {
  text: string;
  attribution: string;
  source?: string;
}

export interface CalloutBlockData {
  variant: 'info' | 'warning' | 'question' | 'definition';
  text: string;
}

export interface ListBlockData {
  items: string[];
  ordered: boolean;
}

export interface EvidenceSummaryBlockData {
  claim: string;
  evidenceSummary: string;
  confidence: 'established' | 'debated' | 'contested';
  primarySources: EvidenceRef[];
  secondarySources: EvidenceRef[];
  academicPapers: EvidenceRef[];
  datasets: EvidenceRef[];
  verificationDate: string;
  contradictions: EvidenceRef[];
  editorNotes: string;
}

export interface DocumentBlockData {
  title: string;
  documentType: 'treaty' | 'speech' | 'resolution' | 'letter' | 'report' | 'constitution' | 'memorandum' | 'transcript';
  date: string;
  parties?: string[];
  sections: DocumentSection[];
  annotations: DocumentAnnotation[];
  linkedClaims: string[];
  linkedEntities: string[];
  sourceId: string;
  pdfUrl?: string;
}

export interface DocumentSection {
  id: string;
  heading: string;
  content: string;
  annotationIds: string[];
}

export interface DocumentAnnotation {
  id: string;
  sectionId: string;
  text: string;
  type: 'explanation' | 'context' | 'critique' | 'definition';
}

export interface TimelineBlockData {
  title: string;
  description?: string;
  events: KLEvent[];
}

export interface KLEvent {
  id: string;
  date: string;
  title: string;
  description: string;
  categories: string[];
  sources: string[];
  entities: string[];
  documents: string[];
  significance: number;
}

export interface ThinkerBlockData {
  name: string;
  school: string;
  birthYear?: number;
  deathYear?: number;
  corePrinciples: string[];
  arguments: ThinkerArgument[];
  criticism: ThinkerCriticism[];
  furtherReading: string[];
}

export interface ThinkerArgument {
  title: string;
  summary: string;
  supportingEvidence: EvidenceRef[];
}

export interface ThinkerCriticism {
  title: string;
  summary: string;
  counterarguments: EvidenceRef[];
}

export interface RelationshipCardData {
  mainEntity: string;
  mainEntitySlug: string;
  relationships: Relationship[];
}

export interface Relationship {
  entity: string;
  entitySlug: string;
  relationshipType: string;
  description: string;
}

export interface LearningBlockData {
  variant: 'key-takeaways' | 'quiz' | 'flashcards' | 'research-questions' | 'recommended-reading';
  items: LearningItem[];
}

export interface LearningItem {
  text: string;
  answer?: string;
  sources?: string[];
}

// ── New Block Data Shapes ───────────────────────────────────────────────────────────

export interface DecisionMatrixBlockData {
  title: string;
  context: string;
  options: DecisionOption[];
}

export interface DecisionOption {
  label: string;
  description: string;
  proponents: string[];
  opponents: string[];
  outcome: string;
  counterfactual: string;
}

export interface CounterfactualBlockData {
  question: string;
  scenario: string;
  historicalContext: string;
  analysis: string;
  probability: string;
  sources: string[];
}

export interface HistoriographyBlockData {
  title: string;
  approaches: HistoriographyApproach[];
}

export interface HistoriographyApproach {
  school: string;
  summary: string;
  keyHistorians: string[];
  keyWorks: string[];
  strengths: string;
  limitations: string;
}

// ── Concept Registry ────────────────────────────────────────────────────────────────

export interface KnowledgeConcept {
  id: string;
  slug: string;
  term: string;
  definition: string;
  category: ConceptCategory;
  relatedConceptIds: string[];
  relatedEntityIds: string[];
  createdAt: string;
  updatedAt: string;
}

export type ConceptCategory =
  | 'doctrine' | 'theory' | 'event' | 'movement' | 'policy'
  | 'institution' | 'agreement' | 'idea' | 'strategy' | 'period';

// ── Shared Sub-types ────────────────────────────────────────────────────────────────

export interface EvidenceRef {
  sourceId: string;
  relevance: 'direct' | 'supporting' | 'contextual';
  excerpt: string;
}

export interface KeyQuestion {
  question: string;
  answer: string;
  sources: string[];
}

export interface Misconception {
  misconception: string;
  correction: string;
  explanation: string;
}

export interface GlossaryTerm {
  term: string;
  definition: string;
}

// ── Canonical Knowledge Layer ────────────────────────────────────────────────────────

export interface CanonicalClaim {
  id: string;
  statement: string;
  confidence: 'established' | 'debated' | 'contested';
  evidence: EvidenceRef[];
  counterArguments: CounterArgument[];
  sourceIds: string[];
  documentIds: string[];
  entityIds: string[];
  conceptIds: string[];
  appearsIn: ClaimAppearance[];
  createdAt: string;
  updatedAt: string;
  lastVerifiedAt?: string;
}

export interface ClaimAppearance {
  contentType: 'chapter' | 'story' | 'timeline' | 'thinkpiece';
  contentId: string;
  contentTitle: string;
}

export type CanonicalSourceStatus =
  | 'verified'
  | 'partial'
  | 'unverified'
  | 'needs_review'
  | 'unresolved'
  | 'disputed'
  | 'retracted'
  | 'superseded';

export interface CanonicalSource {
  id: string;
  title: string;
  url?: string;
  tier: number;
  accessedAt: string;
  claimIds: string[];
  documentIds: string[];
  chapterIds: string[];
  thinkerIds: string[];
  storyIds: string[];
  datasetIds: string[];
  lastVerifiedAt?: string;
  verificationStatus?: CanonicalSourceStatus;
  publisher?: string;
  notes?: string;
}

export interface CanonicalDocument {
  id: string;
  title: string;
  documentType: string;
  date: string;
  parties?: string[];
  paragraphs: DocParagraph[];
  claimIds: string[];
  entityIds: string[];
  treatyIds: string[];
  mapIds: string[];
  chapterIds: string[];
  sourceId: string;
  pdfUrl?: string;
}

export interface DocParagraph {
  id: string;
  text: string;
  claimIds: string[];
}

export interface CanonicalTimelineEvent {
  id: string;
  date: string;
  title: string;
  description: string;
  categories: string[];
  claimIds: string[];
  documentIds: string[];
  countryIds: string[];
  organizationIds: string[];
  thinkerIds: string[];
  evidenceIds: string[];
  storyIds: string[];
}

export interface CanonicalThinker {
  id: string;
  name: string;
  school: string;
  birthYear?: number;
  deathYear?: number;
  corePrinciples: string[];
  arguments: ThinkerArgument[];
  criticism: ThinkerCriticism[];
  quoteIds: string[];
  bookIds: string[];
  chapterIds: string[];
  conceptIds: string[];
}

export interface CanonicalRelationship {
  id: string;
  sourceEntityId: string;
  targetEntityId: string;
  relationType: string;
  evidence: EvidenceRef[];
  confidence: number;
  documentIds: string[];
  storyIds: string[];
  timelineIds: string[];
}

export interface CanonicalEvidence {
  id: string;
  claimId: string;
  sourceId: string;
  relevance: 'direct' | 'supporting' | 'contextual';
  excerpt: string;
  documentId?: string;
  paragraphId?: string;
  verifiedAt?: string;
  confidence: number;
}

// ── Repository ──────────────────────────────────────────────────────────────────────

export interface KnowledgeLibraryRepository {
  getLibrary(slug: string): Promise<KnowledgeLibrary | null>;
  getCollection(librarySlug: string, collectionSlug: string): Promise<KnowledgeCollection | null>;
  getVolume(librarySlug: string, collectionSlug: string, volumeSlug: string): Promise<Volume | null>;
  getChapter(librarySlug: string, collectionSlug: string, volumeSlug: string, chapterSlug: string): Promise<Chapter | null>;
  getAllLibraries(): Promise<KnowledgeLibrary[]>;
}

// ─── Visual Intelligence ───────────────────────────────────────────────────────────

export type ChartType =
  | 'line' | 'bar' | 'horizontal-bar' | 'pie' | 'area' | 'scatter' | 'bubble'
  | 'treemap' | 'sankey' | 'network' | 'radar' | 'heatmap' | 'sunburst' | 'table'
  | 'waterfall' | 'histogram' | 'box-plot' | 'violin' | 'slope' | 'calendar'
  | 'dot-plot' | 'lollipop' | 'ridgeline' | 'chord';

export interface ChartSpec {
  chartId: string;
  type: ChartType;
  purpose: string;
  question?: string;
  xAxis: { label: string; field: string; type: 'category' | 'numeric' | 'time' | 'ordinal' };
  yAxis: { label: string; field: string; type: 'category' | 'numeric' | 'ordinal' };
  dataset: { source: string; fields: string[]; filters?: Record<string, unknown>; transformations?: string[] };
  colorField?: string;
  sizeField?: string;
  facetField?: string;
  interactive?: boolean;
  caption: string;
  altText: string;
  annotations?: Array<{ label: string; description: string }>;
  sortOrder?: 'ascending' | 'descending' | 'none';
  zeroBaseline?: boolean;
  theme?: string;
  responsive?: boolean;
  lazyLoad?: boolean;
}

export type MapType = 'india-state' | 'india-district' | 'world-choropleth' | 'trade-routes' | 'migration' | 'conflict' | 'infrastructure' | 'river-basin' | 'rail-network' | 'air-routes' | 'heatmap';

export interface MapSpec {
  mapId: string;
  type: MapType;
  purpose: string;
  geography: { scope: string; projection?: string; center?: [number, number]; zoom?: number };
  data?: { source?: string; valueField?: string; joinKey?: string; colorScale?: { type: 'sequential' | 'diverging' | 'categorical'; steps?: number } };
  interaction?: { hover?: string; click?: string };
  caption: string;
  altText: string;
  theme?: string;
  responsive?: boolean;
  lazyLoad?: boolean;
  accessible?: AccessibilitySpec;
}

export interface AccessibilitySpec {
  altText: string;
  longDescription?: string;
  keyboardNavigation?: boolean;
  focusable?: boolean;
  ariaLabel?: string;
  highContrast?: boolean;
  reducedMotion?: boolean;
  colorBlindSafe?: boolean;
  textZoom?: string;
}

export interface VisualPlan {
  storySlug: string;
  gateResult: 'visual_required' | 'text_only';
  gateReason?: string;
  primaryVisual?: { type: string; purpose: string; reason: string };
  secondaryVisuals?: Array<{ type: string; purpose: string; reason: string }>;
  heroVisual?: { type: 'hero'; heroImage?: string; caption?: string; altText?: string };
  charts?: ChartSpec[];
  maps?: MapSpec[];
  globes?: GlobeSpec[];
  svgs?: SVGSpec[];
  animations?: AnimationSpec[];
  infographics?: InfographicSpec[];
  cards?: CardSpec[];
  storyFlow?: Array<{ position: number; type: string; visualId: string }>;
  assets?: Array<{ id: string; type: string; lazyLoad: boolean }>;
  captions?: Array<{ visualId: string; caption: string; altText: string; longDescription?: string }>;
}

export interface GlobeSpec {
  globeId: string;
  type: string;
  purpose: string;
  features: Record<string, unknown>;
  technologies?: string[];
  autoRotate?: boolean;
  autoRotateSpeed?: number;
  pov?: { lat: number; lng: number; altitude: number };
  caption: string;
  altText: string;
  theme?: string;
  lazyLoad?: boolean;
  accessible?: AccessibilitySpec;
}

export interface SVGSpec {
  svgId: string;
  type: 'org-tree' | 'flowchart' | 'decision-tree' | 'sankey' | 'treemap' | 'timeline' | 'comparison-matrix';
  purpose: string;
  question?: string;
  structure: {
    layout: 'top-to-bottom' | 'left-to-right' | 'radial' | 'nested';
    nodes: Array<{ id: string; label: string; type?: string; children?: string[] }>;
    edges?: Array<{ from: string; to: string; label?: string; value?: number }>;
    levels?: number;
    orientation?: 'vertical' | 'horizontal';
  };
  styling?: Record<string, string | number>;
  caption: string;
  altText: string;
  interactive?: boolean;
  responsive?: boolean;
  theme?: string;
  lazyLoad?: boolean;
  accessible?: AccessibilitySpec;
}

export interface AnimationSpec {
  animationId: string;
  type: 'cascade' | 'progressive-reveal' | 'data-animation' | 'map-animation';
  purpose: string;
  duration: number;
  steps: Array<{
    step: number; time: number; duration: number; action: string;
    target?: string; description: string; easing?: string; transition?: string;
  }>;
  controls?: { autoplay?: boolean; loop?: boolean; showTimeline?: boolean; playPauseButton?: boolean; speedControl?: number[] };
  caption: string;
  altText: string;
  theme?: string;
  lazyLoad?: boolean;
  accessible?: AccessibilitySpec;
}

export interface InfographicSpec {
  infographicId: string;
  purpose?: string;
  cards: CardSpec[];
  theme?: string;
  responsive?: boolean;
  lazyLoad?: boolean;
}

export type CardSpec =
  | FactCard | ComparisonCard | TimelineCard | StatisticsCard | CountryCard | QuoteCard | ExplainerCard;

export interface FactCard {
  cardId: string; type: 'fact'; value: string; label: string;
  context?: string; icon?: string; caption?: string; altText?: string;
}

export interface ComparisonCard {
  cardId: string; type: 'comparison'; purpose: string;
  items: Array<{ label: string; color?: string; metrics: Array<{ label: string; value: string }> }>;
  caption?: string; altText?: string;
}

export interface TimelineCard {
  cardId: string; type: 'timeline'; purpose: string;
  events: Array<{ date: string; title: string; description?: string }>;
  orientation?: 'vertical' | 'horizontal';
}

export interface StatisticsCard {
  cardId: string; type: 'statistics'; purpose: string;
  stats: Array<{ value: string; label: string; change?: string }>;
  columns?: number; caption?: string;
}

export interface CountryCard {
  cardId: string; type: 'country'; purpose: string;
  country: { name: string; iso?: string; stats?: Array<{ label: string; value: string }>; highlight?: string };
}

export interface QuoteCard {
  cardId: string; type: 'quote'; quote: string; attribution: string; source?: string;
}

export interface ExplainerCard {
  cardId: string; type: 'explainer'; purpose: string;
  steps: Array<{ number: number; title: string; description: string }>;
  showConnector?: boolean;
}
export type { Citation } from './citation';
