import { createHash } from 'node:crypto';
import {
  RadarCollector,
  CollectorHttpError,
  fetchWithSafeRedirectsAndRetries,
} from './interface';
import { RadarSourceDefinition, CollectorResult, CollectorConfig, DEFAULT_COLLECTOR_CONFIG } from '../types';
import { parsePdfBuffer } from './pdf-parser';

export const DEFAULT_PDF_MAX_BYTES = 10 * 1024 * 1024; // 10MB limit

export class PdfCollector implements RadarCollector {
  readonly type = 'pdf';

  constructor(
    private config: CollectorConfig = {
      ...DEFAULT_COLLECTOR_CONFIG,
      maxResponseBytes: DEFAULT_PDF_MAX_BYTES,
    }
  ) {}

  async collect(source: RadarSourceDefinition): Promise<CollectorResult> {
    const startTime = Date.now();
    const result: CollectorResult = {
      artifacts: [],
      errors: [],
      fetchDurationMs: 0,
    };

    try {
      const fetched = await fetchWithSafeRedirectsAndRetries(source.url, {
        accept: 'application/pdf,application/octet-stream,*/*',
        config: this.config,
        validateResponse: (response, currentUrl) => {
          const contentType = response.headers.get('content-type') || '';
          const isPdfMime =
            contentType.includes('application/pdf') ||
            contentType.includes('application/x-pdf') ||
            contentType.includes('application/octet-stream') ||
            currentUrl.toLowerCase().endsWith('.pdf');

          if (!isPdfMime) {
            throw new Error(`Unsupported content-type for PDF collector: ${contentType}`);
          }
        },
      });

      result.httpStatus = fetched.httpStatus;
      result.fetchDurationMs = fetched.fetchDurationMs;

      const pdfBuffer = Buffer.from(fetched.bytes);
      if (!pdfBuffer.subarray(0, 1024).toString('binary').includes('%PDF-')) {
        throw new Error('Invalid PDF format: missing %PDF- header');
      }

      const parsed = parsePdfBuffer(pdfBuffer);
      const contentHash = createHash('sha256').update(parsed.normalizedText || pdfBuffer).digest('hex');

      const rawSha256 = createHash('sha256').update(pdfBuffer).digest('hex');

      result.artifacts.push({
        sourceId: source.id,
        url: fetched.finalUrl || source.url,
        retrievedAt: new Date().toISOString(),
        title: (parsed.title || source.name).normalize('NFKC'),
        content: parsed.normalizedText,
        contentHash,
        contentLength: parsed.normalizedText.length,
        rawPayload: pdfBuffer,
        rawSha256,
        mimeType: 'application/pdf',
        metadata: {
          isPdf: true,
          pdfVersion: parsed.pdfVersion,
          orderNumber: parsed.orderNumber,
          isAmendment: parsed.isAmendment,
          isCorrigendum: parsed.isCorrigendum,
          versionMarker: parsed.versionMarker,
          creationDate: parsed.creationDate,
          modDate: parsed.modDate,
          byteSize: fetched.bytes.length,
        },
      });
    } catch (err) {
      if (err instanceof CollectorHttpError) {
        result.httpStatus = err.httpStatus;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        result.errors.push('PDF request timed out');
      } else {
        result.errors.push(err instanceof Error ? err.message : String(err));
      }
      result.fetchDurationMs = Date.now() - startTime;
    }

    return result;
  }
}
