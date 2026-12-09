import { RadarSourceDefinition, CollectorResult, CollectorConfig, DEFAULT_COLLECTOR_CONFIG } from '../types';
import { isSafeExternalUrl } from './security';

export interface RadarCollector {
  readonly type: string;
  collect(source: RadarSourceDefinition): Promise<CollectorResult>;
}

export class CollectorHttpError extends Error {
  constructor(
    public readonly httpStatus: number,
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = 'CollectorHttpError';
  }
}

export interface SafeFetchOptions {
  accept: string;
  config?: Partial<CollectorConfig>;
  maxRedirects?: number;
  validateResponse?: (response: Response, currentUrl: string) => void;
}

export interface SafeFetchResult {
  httpStatus: number;
  finalUrl: string;
  headers: Headers;
  bytes: Uint8Array;
  fetchDurationMs: number;
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

function isRetryableCollectorError(err: unknown): boolean {
  if (err instanceof CollectorHttpError) {
    return err.retryable;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (
    msg.includes('ssrf') ||
    msg.includes('unsupported content') ||
    msg.includes('exceeds maximum allowed size') ||
    msg.includes('too many redirects') ||
    msg.includes('invalid redirect protocol')
  ) {
    return false;
  }
  return (
    msg.includes('abort') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('eai_again') ||
    msg.includes('socket') ||
    msg.includes('network')
  );
}

/**
 * Performs an SSRF-checked HTTP fetch with manual redirect validation, strict
 * timeout cleanup across headers and body streaming, response size capping, and
 * bounded retries on transient network or 5xx/429 failures.
 */
export async function fetchWithSafeRedirectsAndRetries(
  url: string,
  options: SafeFetchOptions
): Promise<SafeFetchResult> {
  const config: CollectorConfig = { ...DEFAULT_COLLECTOR_CONFIG, ...options.config };
  const maxRetries = Math.max(0, config.maxRetries ?? DEFAULT_COLLECTOR_CONFIG.maxRetries);
  const maxRedirects = options.maxRedirects ?? 5;
  const startTime = Date.now();

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const abortController = new AbortController();
    const timeoutId = setTimeout(() => abortController.abort(), config.timeoutMs);

    try {
      let currentUrl = url;
      if (!config.allowPrivateIps) {
        const check = isSafeExternalUrl(currentUrl);
        if (!check.safe) {
          throw new Error(`SSRF blocked: ${check.reason}`);
        }
      }

      const fetchInit: RequestInit = {
        signal: abortController.signal,
        redirect: 'manual',
        headers: {
          'User-Agent': config.userAgent,
          Accept: options.accept,
        },
      };

      let response = await fetch(currentUrl, fetchInit);
      let redirectCount = 0;

      while (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.has('location')
      ) {
        if (redirectCount >= maxRedirects) {
          throw new Error(`Too many redirects (max ${maxRedirects})`);
        }
        const location = response.headers.get('location')!;
        const redirectUrl = new URL(location, currentUrl);

        if (redirectUrl.protocol !== 'http:' && redirectUrl.protocol !== 'https:') {
          throw new Error(`Invalid redirect protocol: ${redirectUrl.protocol}`);
        }

        if (!config.allowPrivateIps) {
          const check = isSafeExternalUrl(redirectUrl.toString());
          if (!check.safe) {
            throw new Error(`SSRF redirect blocked: ${check.reason}`);
          }
        }

        currentUrl = redirectUrl.toString();
        response = await fetch(currentUrl, fetchInit);
        redirectCount++;
      }

      if (!response.ok) {
        throw new CollectorHttpError(
          response.status,
          `HTTP error ${response.status}: ${response.statusText}`,
          RETRYABLE_HTTP_STATUSES.has(response.status)
        );
      }

      options.validateResponse?.(response, currentUrl);

      const contentLengthHeader = response.headers.get('content-length');
      if (contentLengthHeader && parseInt(contentLengthHeader, 10) > config.maxResponseBytes) {
        throw new Error('Response exceeds maximum allowed size based on Content-Length header');
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('Response body is null');
      }

      let bytesReceived = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          bytesReceived += value.length;
          if (bytesReceived > config.maxResponseBytes) {
            await reader.cancel?.().catch(() => {});
            throw new Error(`Response exceeds maximum allowed size of ${config.maxResponseBytes} bytes`);
          }
          chunks.push(value);
        }
      }

      const combined = new Uint8Array(bytesReceived);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }

      return {
        httpStatus: response.status,
        finalUrl: response.url || currentUrl,
        headers: response.headers,
        bytes: combined,
        fetchDurationMs: Date.now() - startTime,
      };
    } catch (err) {
      lastError = err;
      if (attempt >= maxRetries || !isRetryableCollectorError(err)) {
        throw err;
      }
      const backoffMs = Math.min(1000, 150 * Math.pow(2, attempt));
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Strips scripts, styles, event handlers, data URIs, and other dangerous content.
 * CRITICAL for security - all external HTML must be sanitized before any processing.
 */
export function sanitizeHtml(html: string): string {
  if (!html) return '';
  
  let sanitized = html;
  
  // Remove script tags and their content
  sanitized = sanitized.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
  
  // Remove style tags and their content
  sanitized = sanitized.replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, '');
  
  // Remove inline event handlers (on...)
  sanitized = sanitized.replace(/(\bon[a-z]+\s*=\s*)(['"]?)(.*?)\2/gi, '');
  
  // Remove javascript: and data: URIs
  sanitized = sanitized.replace(/href\s*=\s*(['"]?)\s*(javascript|data):.*?\1/gi, 'href=""');
  sanitized = sanitized.replace(/src\s*=\s*(['"]?)\s*(javascript|data):.*?\1/gi, 'src=""');
  
  // Remove iframe, object, embed tags
  sanitized = sanitized.replace(/<(iframe|object|embed|applet)\b[^>]*>(?:.*?<\/\1>)?/gi, '');
  
  return sanitized;
}
