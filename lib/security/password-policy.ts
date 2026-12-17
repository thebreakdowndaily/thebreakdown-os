/**
 * Free-tier application-layer password hygiene policy.
 *
 * Supabase Auth's built-in HaveIBeenPwned leaked-password integration requires a
 * Supabase Pro plan. Under our Free-plan constraint, registration enforces basic
 * length, non-triviality, and a zero-cost compromised-password blocklist locally
 * before calling `supabase.auth.signUp`.
 */

const COMMON_COMPROMISED_PASSWORDS = new Set([
  '123456',
  '12345678',
  '123456789',
  '1234567890',
  'password',
  'password1',
  'password123',
  'qwerty',
  'qwerty123',
  'abc123',
  '111111',
  '000000',
  'letmein',
  'welcome',
  'admin',
  'admin123',
  'iloveyou',
  'monkey',
  'dragon',
  'passw0rd',
  'p@ssw0rd',
  'changeme',
  'changeme123',
  'trustno1',
  'thebreakdown',
  'newsroom123',
]);

export interface PasswordValidationResult {
  valid: boolean;
  reason?: string;
}

export function validateRegistrationPassword(
  password: unknown,
  email?: string,
): PasswordValidationResult {
  if (typeof password !== 'string' || password.length < 10) {
    return {
      valid: false,
      reason: 'Password must be at least 10 characters long.',
    };
  }

  if (password.length > 128) {
    return {
      valid: false,
      reason: 'Password must not exceed 128 characters.',
    };
  }

  const normalized = password.trim().toLowerCase();
  if (COMMON_COMPROMISED_PASSWORDS.has(normalized)) {
    return {
      valid: false,
      reason: 'This password appears in common breach lists. Choose a stronger passphrase.',
    };
  }

  // Reject single-character repeats like "aaaaaaaaaa"
  if (/^(.)\1+$/.test(password)) {
    return {
      valid: false,
      reason: 'Password must not consist of a single repeated character.',
    };
  }

  // Reject passwords that simply echo the user's email local-part or full email
  if (typeof email === 'string' && email.includes('@')) {
    const localPart = email.split('@')[0]?.trim().toLowerCase();
    if (localPart && localPart.length >= 4 && normalized.includes(localPart)) {
      return {
        valid: false,
        reason: 'Password must not contain your email address or username.',
      };
    }
  }

  return { valid: true };
}
