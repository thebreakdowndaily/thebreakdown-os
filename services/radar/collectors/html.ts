import { createHash } from 'node:crypto';
import {
  RadarCollector,
  sanitizeHtml,
  CollectorHttpError,
  fetchWithSafeRedirectsAndRetries,
} from './interface';
import { RadarSourceDefinition, CollectorResult, RawArtifact, CollectorConfig, DEFAULT_COLLECTOR_CONFIG } from '../types';
import { extractHtmlTables } from '../tables/html-extractor';

export class HtmlCollector implements RadarCollector {
  readonly type = 'html';
  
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
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        config: this.config,
        validateResponse: (response) => {
          const contentType = response.headers.get('content-type') || '';
          if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
            throw new Error(`Unsupported content type: ${contentType}`);
          }
        },
      });

      result.httpStatus = fetched.httpStatus;
      result.fetchDurationMs = fetched.fetchDurationMs;

      const combined = fetched.bytes;
      const htmlContent = new TextDecoder('utf-8').decode(combined);
      
      const sanitizedHtml = sanitizeHtml(htmlContent);
      const rawSha256 = createHash('sha256').update(combined).digest('hex');

      // Phase 4B-3B: Extract structured tables BEFORE HTML flattening
      const tables = extractHtmlTables(sanitizedHtml, {
        archiveId: rawSha256,
        sourceId: source.id,
        sourceUrl: fetched.finalUrl,
      });

      const textContent = sanitizedHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      const normalizedText = textContent.normalize('NFKC');
      
      // Extract title
      let title = source.name;
      const titleMatch = htmlContent.match(/<title[^>]*>([^<]+)<\/title>/i);
      if (titleMatch && titleMatch[1]) {
        title = titleMatch[1].trim();
      } else {
        const h1Match = htmlContent.match(/<h1[^>]*>([^<]+)<\/h1>/i);
        if (h1Match && h1Match[1]) {
          title = h1Match[1].trim();
        }
      }
      
      // Extract links
      const links: string[] = [];
      const linkRegex = /<a[^>]+href=["']([^"']+)["']/gi;
      let linkMatch;
      while ((linkMatch = linkRegex.exec(htmlContent)) !== null) {
        try {
          const urlStr = linkMatch[1];
          if (urlStr.startsWith('javascript:') || urlStr.startsWith('data:') || urlStr.startsWith('mailto:')) {
            continue;
          }
          const absoluteUrl = new URL(urlStr, fetched.finalUrl).toString();
          links.push(absoluteUrl);
        } catch {
          // ignore invalid URLs
        }
      }
      
      const uniqueLinks = [...new Set(links)];
      const documentLinks = uniqueLinks.filter(l => 
        l.endsWith('.pdf') || l.endsWith('.doc') || l.endsWith('.docx') || l.includes('download')
      );

      const contentHash = createHash('sha256')
        .update(normalizedText)
        .digest('hex');

      const contentType = fetched.headers.get('content-type') || '';
      result.artifacts.push({
        sourceId: source.id,
        url: fetched.finalUrl,
        retrievedAt: new Date().toISOString(),
        title: title.normalize('NFKC'),
        content: sanitizedHtml,
        contentHash,
        contentLength: normalizedText.length,
        rawPayload: Buffer.from(combined),
        rawSha256,
        mimeType: contentType.split(';')[0].trim() || 'text/html',
        metadata: {
          allLinks: uniqueLinks.length > 100 ? uniqueLinks.slice(0, 100) : uniqueLinks,
          documentLinks,
          tables: tables.length > 0 ? tables : undefined,
        }
      });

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
}
