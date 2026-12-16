import { StreamService } from './core/stream-service';
import { GroundingValidator } from './core/grounding-validator';
import { AIClient } from './core/ai-client';
import { getAIProvider, type ProviderFactoryOptions } from './providers/factory';
import { EntitySkill } from './skills/entity';

/**
 * KnowledgeCopilot
 * The main orchestrator for AI interactions across the platform.
 * Lazily resolves the real server-side AI provider so production fails closed
 * when GEMINI_API_KEY is missing rather than falling back to MockProvider.
 */
export class KnowledgeCopilot {
  private streamService: StreamService;
  private validator: GroundingValidator;
  private overrideProvider?: AIClient;
  private providerOptions?: ProviderFactoryOptions;

  constructor(options?: ProviderFactoryOptions | AIClient) {
    this.streamService = new StreamService();
    this.validator = new GroundingValidator();

    if (options && typeof options === 'object' && 'generateStream' in options && 'generate' in options) {
      this.overrideProvider = options as AIClient;
    } else {
      this.providerOptions = options as ProviderFactoryOptions | undefined;
    }
  }

  public getProvider(): AIClient {
    return this.overrideProvider ?? getAIProvider(this.providerOptions);
  }

  public setProvider(provider: AIClient): void {
    this.overrideProvider = provider;
  }

  public get entity(): EntitySkill {
    return new EntitySkill(() => this.getProvider(), this.validator);
  }

  createStreamResponse(stream: ReadableStream): Response {
    return this.streamService.createStreamResponse(stream);
  }
}

export const copilot = new KnowledgeCopilot();
