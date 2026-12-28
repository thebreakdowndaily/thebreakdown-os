export const MIN_PASSWORD_LENGTH = 8;

export const PASSWORD_MIN_LENGTH_MESSAGE =
  `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;

export function validatePassword(
  password: unknown,
): { valid: true } | { valid: false; error: string } {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return { valid: false, error: PASSWORD_MIN_LENGTH_MESSAGE };
  }
  return { valid: true };
}
