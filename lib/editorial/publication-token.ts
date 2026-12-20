/**
 * ─── The Breakdown OS — Publication Capability Token Registry ───────────────
 * Governing Documents:
 *   - Level 1 Editorial Constitution v1.1 (Articles I, III, IV, XI, XIII)
 *   - AGENTS.md (Platform Beta v1.0 — Fail-Closed Publication Authority)
 *   - .planning/PHASE-4B-2J-PRODUCTION-BOUNDARY-BUILD-AUTHORITY-DESIGN.md
 *
 * Pure Node/TypeScript capability token registry with ZERO next/* dependencies.
 * Provides ephemeral single-use capability tokens for atomic publication
 * state transitions across repository and service layers.
 */

export interface PublicationTokenContext {
  expectedVersion?: number;
  expectedContentFingerprint?: string;
}

export interface ConsumedPublicationToken {
  valid: boolean;
  expectedVersion?: number;
  expectedContentFingerprint?: string;
}

// Ephemeral single-use capability token registry
const validPublicationTokens = new Map<
  string,
  {
    storyId: string;
    expiresAt: number;
    expectedVersion?: number;
    expectedContentFingerprint?: string;
  }
>();

/**
 * Issues a single-use capability token for a specific story ID, optionally bound
 * to the story version and content fingerprint evaluated before publication.
 * Valid for 60 seconds.
 */
export function issuePublicationToken(
  storyId: string,
  context?: PublicationTokenContext,
): string {
  const token = `pub_auth_${crypto.randomUUID()}_${Date.now()}`;
  validPublicationTokens.set(token, {
    storyId,
    expiresAt: Date.now() + 60000, // 60-second validity window
    expectedVersion: context?.expectedVersion,
    expectedContentFingerprint: context?.expectedContentFingerprint,
  });
  return token;
}

/**
 * Validates and consumes a single-use capability token, returning its bound version/fingerprint context.
 */
export function consumePublicationTokenWithContext(
  token: string,
  storyId: string,
): ConsumedPublicationToken {
  const entry = validPublicationTokens.get(token);
  if (!entry) return { valid: false };
  validPublicationTokens.delete(token); // Single-use consumption
  if (entry.storyId !== storyId) return { valid: false };
  if (Date.now() > entry.expiresAt) return { valid: false };
  return {
    valid: true,
    expectedVersion: entry.expectedVersion,
    expectedContentFingerprint: entry.expectedContentFingerprint,
  };
}

/**
 * Validates and consumes a single-use capability token for a specific story ID.
 * Returns true if valid and consumed; false otherwise.
 */
export function consumePublicationToken(token: string, storyId: string): boolean {
  return consumePublicationTokenWithContext(token, storyId).valid;
}
