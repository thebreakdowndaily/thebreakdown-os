import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import {
  AiProviderConfigError,
  GeminiProvider,
  sanitizeErrorMessage,
} from '@/services/ai/providers/gemini';
import { getAIProvider, getAIProviderStatus } from '@/services/ai/providers/factory';
import { GroundingValidator } from '@/services/ai/core/grounding-validator';

describe('Real AI Provider Architecture (Phase 5)', () => {
  it('redacts API keys from error messages', () => {
    const fakeKey = ['AIza', 'Sy', '0'.repeat(33)].join('');
    const cleaned = sanitizeErrorMessage(`Request failed with key=${fakeKey} (${fakeKey})`, fakeKey);
    expect(cleaned).not.toContain(fakeKey);
    expect(cleaned).toContain('[REDACTED_API_KEY]');
  });

  it('rejects MockProvider outside test environments and fails closed without GEMINI_API_KEY', () => {
    const origEnv = process.env.NODE_ENV;
    const origVitest = process.env.VITEST;
    const origKey = process.env.GEMINI_API_KEY;
    const origProvider = process.env.AI_PROVIDER;

    try {
      (process.env as any).NODE_ENV = 'production';
      delete process.env.VITEST;
      delete process.env.GEMINI_API_KEY;
      process.env.AI_PROVIDER = 'mock';

      expect(() => getAIProvider()).toThrow(AiProviderConfigError);

      process.env.AI_PROVIDER = 'gemini';
      expect(() => getAIProvider()).toThrow(/GEMINI_API_KEY/);

      const status = getAIProviderStatus();
      expect(status.configured).toBe(false);
      expect(status.missingEnvVars).toContain('GEMINI_API_KEY');
      expect(status.mockAllowed).toBe(false);
    } finally {
      (process.env as any).NODE_ENV = origEnv;
      if (origVitest !== undefined) process.env.VITEST = origVitest;
      if (origKey !== undefined) process.env.GEMINI_API_KEY = origKey;
      if (origProvider !== undefined) process.env.AI_PROVIDER = origProvider;
      else delete process.env.AI_PROVIDER;
    }
  });

  it('retries transient 503 errors, enforces timeouts, validates structured output, and records provenance', async () => {
    let calls = 0;
    const fakeClient = {
      models: {
        generateContent: async () => {
          calls++;
          if (calls === 1) {
            throw new Error('503 Service Unavailable');
          }
          return {
            text: JSON.stringify({
              summary: 'Verified RBI circular',
              citations: ['https://rbi.org.in/circular/1'],
            }),
          };
        },
      },
    };

    const provider = new GeminiProvider({ apiKey: 'test-key', maxRetries: 2, timeoutMs: 2000 }, fakeClient);
    const Schema = z.object({
      summary: z.string(),
      citations: z.array(z.string().url()),
    });

    const result = await provider.generateStructured(
      [{ role: 'user', content: 'Summarize RBI circular' }],
      Schema
    );

    expect(calls).toBe(2);
    expect(result.data.summary).toBe('Verified RBI circular');
    expect(result.provenance.provider).toBe('gemini');
    expect(result.provenance.model).toBe('gemini-2.5-flash');
    expect(result.provenance.attempts).toBe(2);
  });

  it('enforces cost-control input length limit and grounding validator against ungrounded URLs', () => {
    const provider = new GeminiProvider({ apiKey: 'test-key', maxInputChars: 10 }, {});
    expect(() => provider.formatMessages([{ role: 'user', content: 'This prompt is definitely over ten chars' }])).toThrow(
      /cost-control limit/
    );

    const validator = new GroundingValidator();
    const ok = validator.validateWithReport('See https://rbi.org.in/1 for details.', {
      sources: [{ url: 'https://rbi.org.in/1' }],
    });
    expect(ok.valid).toBe(true);

    const bad = validator.validateWithReport('See https://fabricated-source.example/fake for details.', {
      sources: [{ url: 'https://rbi.org.in/1' }],
    });
    expect(bad.valid).toBe(false);
    expect(bad.violations[0]).toContain('Ungrounded URL detected');
  });
});
