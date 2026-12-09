import { XMLParser } from 'fast-xml-parser';
import { createHash } from 'node:crypto';
import {
  RadarCollector,
  sanitizeHtml,
  CollectorHttpError,
  fetchWithSafeRedirectsAndRetries,
} from './interface';
import { RadarSourceDefinition, CollectorResult, RawArtifact, CollectorConfig, DEFAULT_COLLECTOR_CONFIG } from '../types';

export class RssCollector implements RadarCollector {
  readonly type = 'rss';
  
  constructor(private config: CollectorConfig = DEFAULT_COLLECTOR_CONFIG) {}

  async collect(source: RadarSourceDefinition): Promise<CollectorResult> {
    const startTime = Date.now();
    const result: CollectorResult = {
      artifacts: [],
      errors: [],
      fetchDurationMs: 0
    };

    try {
      const fetched = await fetchWithSafeRedirectsAndRetries(source.url, {
        accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml',
        config: this.config,
      });

      result.httpStatus = fetched.httpStatus;
      result.fetchDurationMs = fetched.fetchDurationMs;

      const xmlContent = new TextDecoder('utf-8').decode(fetched.bytes);
      
      const parser = new XMLParser({
        ignoreAttributes: false,
        attributeNamePrefix: '@_',
        textNodeName: '#text',
        parseTagValue: true
      });
      
      const parsedXml = parser.parse(xmlContent);
      const items = this.extractItems(parsedXml);

      for (const item of items) {
        try {
          const rawTitle = item.title || item.title?.['#text'] || '';
          const rawLink = this.extractLink(item);
          const rawContent = item.description || item.content || item['content:encoded'] || '';
          const pubDate = item.pubDate || item.published || item.updated;
          
          if (!rawLink || !rawTitle) continue;

          const title = rawTitle.normalize('NFKC');
          const content = sanitizeHtml(rawContent).normalize('NFKC');
          
          // Generate hash based on normalized title + content
          const contentHash = createHash('sha256')
            .update(title + content)
            .digest('hex');

          let publishedAt: string | undefined;
          if (pubDate) {
            const parsedDate = new Date(pubDate);
            if (!isNaN(parsedDate.getTime())) {
              publishedAt = parsedDate.toISOString();
            }
          }

          const itemPayload = Buffer.from(rawContent || content, 'utf-8');
          const rawSha256 = createHash('sha256').update(itemPayload).digest('hex');

          result.artifacts.push({
            sourceId: source.id,
            url: rawLink,
            retrievedAt: new Date().toISOString(),
            publishedAt,
            title,
            content,
            contentHash,
            contentLength: content.length,
            rawPayload: itemPayload,
            rawSha256,
            mimeType: 'application/rss+xml',
            metadata: {
              guid: item.guid?.['#text'] || item.guid || item.id,
              author: item.author || item['dc:creator']
            }
          });
        } catch (itemErr) {
          result.errors.push(`Error parsing item: ${itemErr instanceof Error ? itemErr.message : String(itemErr)}`);
        }
      }

    } catch (error) {
      if (error instanceof CollectorHttpError) {
        result.httpStatus = error.httpStatus;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        result.errors.push('Request timed out');
      } else {
        result.errors.push(error instanceof Error ? error.message : String(error));
      }
      result.fetchDurationMs = Date.now() - startTime;
    }

    return result;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private extractItems(parsedXml: any): any[] {
    if (parsedXml.rss && parsedXml.rss.channel && parsedXml.rss.channel.item) {
      const items = parsedXml.rss.channel.item;
      return Array.isArray(items) ? items : [items];
    }
    if (parsedXml.feed && parsedXml.feed.entry) {
      const entries = parsedXml.feed.entry;
      return Array.isArray(entries) ? entries : [entries];
    }
    if (parsedXml['rdf:RDF'] && parsedXml['rdf:RDF'].item) {
      const items = parsedXml['rdf:RDF'].item;
      return Array.isArray(items) ? items : [items];
    }
    return [];
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private extractLink(item: any): string {
    if (typeof item.link === 'string') return item.link;
    if (item.link && item.link['@_href']) return item.link['@_href'];
    if (Array.isArray(item.link)) {
      const altLink = item.link.find((l: any) => l['@_rel'] === 'alternate' || !l['@_rel']);
      if (altLink) return altLink['@_href'] || '';
    }
    return '';
  }
}
