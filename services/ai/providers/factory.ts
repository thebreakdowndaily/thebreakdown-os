import { AIClient } from '../core/ai-client';
import { MockProvider } from './mock';
import { AiProviderConfigError, GeminiProvider, type GeminiProviderConfig } from './gemini';

export type AIProviderType = 'mock' | 'gemini';

export interface ProviderFactoryOptions {
  providerType?: AIProviderType;
  geminiConfig?: GeminiProviderConfig;
  injectedClient?: any;
}

export function getAIProviderStatus(): {
  configured: boolean;
  provider: AIProviderType;
  missingEnvVars: string[];
  mockAllowed: boolean;
} {
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  const explicit = (process.env.AI_PROVIDER || '').toLowerCase().trim();
  const hasGeminiKey = Boolean((process.env.GEMINI_API_KEY || '').trim());

  if (isTest && explicit !== 'gemini') {
    return { configured: true, provider: 'mock', missingEnvVars: [], mockAllowed: true };
  }

  return {
    configured: hasGeminiKey,
    provider: 'gemini',
    missingEnvVars: hasGeminiKey ? [] : ['GEMINI_API_KEY'],
    mockAllowed: isTest,
  };
}

/**
 * Resolves the authoritative AI provider.
 * MockProvider is strictly restricted to test environments (or explicit test injection);
 * production and non-test runtimes fail closed if GEMINI_API_KEY is missing.
 */
export function getAIProvider(options?: ProviderFactoryOptions): AIClient {
  const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  const requested = (options?.providerType || process.env.AI_PROVIDER || (isTest ? 'mock' : 'gemini'))
    .toLowerCase()
    .trim();

  if (requested === 'mock') {
    if (!isTest) {
      throw new AiProviderConfigError(
        'MockProvider is strictly restricted to test environments. Configure GEMINI_API_KEY for live AI.'
      );
    }
    return new MockProvider();
  }

  const key = (options?.geminiConfig?.apiKey ?? process.env.GEMINI_API_KEY ?? '').trim();
  if (!key && !options?.injectedClient) {
    throw new AiProviderConfigError(
      'Real AI provider requires GEMINI_API_KEY environment variable (MockProvider is disabled outside tests).'
    );
  }

  return new GeminiProvider(options?.geminiConfig, options?.injectedClient);
}
