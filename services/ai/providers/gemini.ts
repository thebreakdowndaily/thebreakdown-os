import { z } from 'zod';
import { AIClient } from '../core/ai-client';
import { PromptMessage } from '../core/prompt-builder';

export interface GeminiProviderConfig {
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxInputChars?: number;
  maxRetries?: number;
  temperature?: number;
}

export interface AiGenerationProvenance {
  provider: 'gemini';
  model: string;
  attempts: number;
  promptChars: number;
  responseChars: number;
  durationMs: number;
  timestamp: string;
}

export class AiProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiProviderConfigError';
  }
}

function parsePositiveNumber(value: unknown, name: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new AiProviderConfigError(`Invalid Gemini configuration: ${name} must be a positive finite number.`);
  }
  return parsed;
}

function parsePositiveInteger(value: unknown, name: string, max?: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || !Number.isInteger(parsed)) {
    throw new AiProviderConfigError(`Invalid Gemini configuration: ${name} must be a positive integer.`);
  }
  if (max !== undefined && parsed > max) {
    throw new AiProviderConfigError(`Invalid Gemini configuration: ${name} exceeds limit (${max}).`);
  }
  return parsed;
}

function parseTemperature(value: unknown, name: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
    throw new AiProviderConfigError(`Invalid Gemini configuration: ${name} must be between 0 and 2.`);
  }
  return parsed;
}

export function sanitizeErrorMessage(message: string, apiKey?: string): string {
  if (!message) return 'An unknown Gemini error occurred.';
  let sanitized = message;
  if (apiKey && apiKey.length > 5) {
    sanitized = sanitized.split(apiKey).join('[REDACTED_API_KEY]');
  }
  sanitized = sanitized.replace(/AIza[0-9A-Za-z\-_]{35}/g, '[REDACTED_API_KEY]');
  sanitized = sanitized.replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED_API_KEY]');
  return sanitized;
}

function isRetryableError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes('timed out') || msg.includes('abort')) return false;
  if (msg.includes('400') || msg.includes('401') || msg.includes('403') || msg.includes('invalid')) return false;
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('502') ||
    msg.includes('network') ||
    msg.includes('econnreset') ||
    msg.includes('temporarily')
  );
}

export interface GeminiClientLike {
  models: {
    generateContent: (args: {
      model: string;
      contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
      config?: Record<string, unknown>;
    }) => Promise<{ text?: string }>;
    generateContentStream?: (args: {
      model: string;
      contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
      config?: Record<string, unknown>;
    }) => Promise<AsyncIterable<{ text?: string }>>;
  };
}

/**
 * Official Google Gemini REST / injected-client adapter implementing AIClient.
 * Uses native fetch with x-goog-api-key header (Edge & Node compatible, zero URL key exposure).
 */
export class GeminiProvider implements AIClient {
  private injectedClient?: GeminiClientLike;
  public readonly apiKey: string;
  public readonly model: string;
  public readonly timeoutMs: number;
  public readonly maxOutputTokens: number;
  public readonly maxInputChars: number;
  public readonly maxRetries: number;
  public readonly temperature: number;
  public lastProvenance: AiGenerationProvenance | null = null;

  constructor(config?: GeminiProviderConfig, injectedClient?: GeminiClientLike) {
    this.apiKey = (config?.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
    this.model = (config?.model ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash').trim();

    this.timeoutMs =
      config?.timeoutMs !== undefined
        ? parsePositiveNumber(config.timeoutMs, 'timeoutMs')
        : process.env.GEMINI_TIMEOUT_MS
          ? parsePositiveNumber(process.env.GEMINI_TIMEOUT_MS, 'GEMINI_TIMEOUT_MS')
          : 30000;

    this.maxOutputTokens =
      config?.maxOutputTokens !== undefined
        ? parsePositiveInteger(config.maxOutputTokens, 'maxOutputTokens', 8192)
        : process.env.GEMINI_MAX_OUTPUT_TOKENS
          ? parsePositiveInteger(process.env.GEMINI_MAX_OUTPUT_TOKENS, 'GEMINI_MAX_OUTPUT_TOKENS', 8192)
          : 2048;

    this.maxInputChars =
      config?.maxInputChars !== undefined
        ? parsePositiveInteger(config.maxInputChars, 'maxInputChars', 200000)
        : 60000;

    this.maxRetries =
      config?.maxRetries !== undefined
        ? Math.max(0, Math.min(3, Math.floor(config.maxRetries)))
        : 2;

    this.temperature =
      config?.temperature !== undefined
        ? parseTemperature(config.temperature, 'temperature')
        : 0.2;

    if (injectedClient) {
      this.injectedClient = injectedClient;
    }
  }

  public formatMessages(messages: PromptMessage[]): {
    systemInstruction: string;
    contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
    promptChars: number;
  } {
    const systemParts: string[] = [];
    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
    let promptChars = 0;

    for (const msg of messages) {
      const content = msg.content || '';
      promptChars += content.length;
      if (msg.role === 'system') {
        if (content) systemParts.push(content);
      } else {
        contents.push({
          role: msg.role === 'user' ? 'user' : 'model',
          parts: [{ text: content }],
        });
      }
    }

    if (promptChars > this.maxInputChars) {
      throw new AiProviderConfigError(
        `Prompt size (${promptChars} chars) exceeds cost-control limit (${this.maxInputChars} chars).`
      );
    }

    if (contents.length === 0) {
      contents.push({ role: 'user', parts: [{ text: '' }] });
    }

    return {
      systemInstruction: systemParts.join('\n\n'),
      contents,
      promptChars,
    };
  }

  private async callRestGenerate(
    formatted: ReturnType<GeminiProvider['formatMessages']>,
    signal: AbortSignal
  ): Promise<string> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const body: Record<string, unknown> = {
      contents: formatted.contents,
      generationConfig: {
        maxOutputTokens: this.maxOutputTokens,
        temperature: this.temperature,
      },
    };
    if (formatted.systemInstruction) {
      body.systemInstruction = { parts: [{ text: formatted.systemInstruction }] };
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': this.apiKey,
      },
      body: JSON.stringify(body),
      signal,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status}: ${errText || res.statusText}`);
    }

    const payload = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    return (
      payload.candidates?.[0]?.content?.parts
        ?.map(p => p.text || '')
        .join('') || ''
    );
  }

  generateStream(messages: PromptMessage[]): ReadableStream {
    const encoder = new TextEncoder();
    let formatted: ReturnType<GeminiProvider['formatMessages']>;
    try {
      formatted = this.formatMessages(messages);
    } catch (err) {
      return new ReadableStream({
        start(controller) {
          controller.error(err);
        },
      });
    }

    const self = this;
    return new ReadableStream({
      async start(controller) {
        try {
          if (self.injectedClient?.models?.generateContentStream) {
            const stream = await self.injectedClient.models.generateContentStream({
              model: self.model,
              contents: formatted.contents,
              config: {
                systemInstruction: formatted.systemInstruction || undefined,
                maxOutputTokens: self.maxOutputTokens,
                temperature: self.temperature,
              },
            });
            for await (const chunk of stream) {
              if (chunk.text) controller.enqueue(encoder.encode(chunk.text));
            }
          } else {
            const text = await self.generate(messages);
            if (text) controller.enqueue(encoder.encode(text));
          }
          controller.close();
        } catch (err) {
          controller.error(err);
        }
      },
    });
  }

  async generate(messages: PromptMessage[]): Promise<string> {
    if (!this.apiKey && !this.injectedClient) {
      throw new AiProviderConfigError('GEMINI_API_KEY is not configured.');
    }

    const formatted = this.formatMessages(messages);
    const started = Date.now();
    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      const abortController = new AbortController();
      let isTimedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            isTimedOut = true;
            abortController.abort();
            reject(new Error(`Gemini request timed out after ${this.timeoutMs}ms.`));
          }, this.timeoutMs);
        });

        const apiPromise = this.injectedClient
          ? this.injectedClient.models
              .generateContent({
                model: this.model,
                contents: formatted.contents,
                config: {
                  abortSignal: abortController.signal,
                  systemInstruction: formatted.systemInstruction || undefined,
                  maxOutputTokens: this.maxOutputTokens,
                  temperature: this.temperature,
                },
              })
              .then(r => r.text || '')
          : this.callRestGenerate(formatted, abortController.signal);

        const text = await Promise.race([apiPromise, timeoutPromise]);
        this.lastProvenance = {
          provider: 'gemini',
          model: this.model,
          attempts: attempt,
          promptChars: formatted.promptChars,
          responseChars: text.length,
          durationMs: Date.now() - started,
          timestamp: new Date().toISOString(),
        };
        return text;
      } catch (err: any) {
        if (isTimedOut || err?.name === 'AbortError' || abortController.signal.aborted) {
          throw new Error(`Gemini request timed out after ${this.timeoutMs}ms.`);
        }
        const sanitized = sanitizeErrorMessage(err?.message || String(err), this.apiKey);
        lastError = new Error(sanitized);
        if (attempt <= this.maxRetries && isRetryableError(lastError)) {
          await new Promise(r => setTimeout(r, 150 * attempt));
          continue;
        }
        throw lastError;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    throw lastError || new Error('Gemini generation failed.');
  }

  async generateStructured<T>(
    messages: PromptMessage[],
    schema: z.ZodType<T>
  ): Promise<{ data: T; provenance: AiGenerationProvenance }> {
    const raw = await this.generate(messages);
    const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(cleaned);
    } catch {
      throw new Error('Structured AI output is not valid JSON.');
    }
    const validated = schema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(`Structured AI output failed schema validation: ${validated.error.message}`);
    }
    return {
      data: validated.data,
      provenance: this.lastProvenance!,
    };
  }
}
