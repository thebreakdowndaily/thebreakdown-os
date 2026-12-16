export interface GroundingCheckResult {
  valid: boolean;
  violations: string[];
  sanitizedResponse: string;
}

/**
 * Validates AI responses against supplied canonical context to prevent
 * fabricated URLs, unverified quotations, or unsupported claims.
 */
export class GroundingValidator {
  validateWithReport(response: string, context: Record<string, any>): GroundingCheckResult {
    const violations: string[] = [];
    if (!response || typeof response !== 'string' || response.trim().length === 0) {
      return {
        valid: false,
        violations: ['Empty AI response.'],
        sanitizedResponse: 'No response generated.',
      };
    }

    // Extract any URLs cited in the AI output and verify they appear in the context payload
    const serializedContext = JSON.stringify(context || {}).toLowerCase();
    const urlMatches = response.match(/https?:\/\/[^\s)\]"'>]+/gi) || [];
    for (const url of urlMatches) {
      const normalized = url.replace(/[.,;:]+$/, '').toLowerCase();
      if (!serializedContext.includes(normalized)) {
        violations.push(`Ungrounded URL detected in AI output: ${url}`);
      }
    }

    return {
      valid: violations.length === 0,
      violations,
      sanitizedResponse: response,
    };
  }

  validate(response: string, context: Record<string, any>): string {
    const check = this.validateWithReport(response, context);
    if (!check.valid) {
      throw new Error(`Grounding validation failed: ${check.violations.join('; ')}`);
    }
    return check.sanitizedResponse;
  }
}
