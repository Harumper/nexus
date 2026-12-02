// INSTALL-2c — password strength for local accounts (first admin, reset-admin,
// and later self-service change in 2e). NIST SP 800-63B style, as in
// CentralDispatch: a minimum length, no composition rules, and a blocklist of
// common / context-specific passwords (compared lower-cased).

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

// Common passwords that clear the 12-character bar (shorter ones are rejected by
// length anyway) + Nexus-specific guesses.
const BLOCKLIST = new Set([
  "password1234", "password12345", "password123456", "password1234567", "password12345678",
  "passw0rd1234", "p@ssw0rd1234", "p@ssword1234", "passwordpassword", "password2024", "password2025",
  "password2026", "password2027", "administrator", "administrator1", "administrator123",
  "adminadmin12", "adminadmin123", "adminadminadmin", "admin1234567", "admin12345678", "admin123456789",
  "qwertyuiopas", "qwertyuiopasd", "qwertyuiopasdf", "qwertyuiop12", "qwertyuiop123", "qwerty123456",
  "qwerty1234567", "qwertyqwerty", "azertyuiopqs", "azerty123456", "azertyazerty", "asdfghjkl123",
  "zxcvbnm12345", "1q2w3e4r5t6y", "1qaz2wsx3edc", "123456789012", "1234567890123", "12345678901234",
  "123456789abc", "1234567890ab", "0123456789ab", "abcdefghijkl", "abcdefghijklm", "abcdef123456",
  "abc123abc123", "iloveyou1234", "iloveyou12345", "letmein12345", "letmeinletmein", "welcome12345",
  "welcome123456", "changeme1234", "changeme12345", "changemenow1", "changemeplease", "trustno1trustno1",
  "superman1234", "football1234", "baseball1234", "monkey123456", "dragon123456", "sunshine1234",
  "princess1234", "starwars1234", "motdepasse12", "motdepasse123", "motdepasse1234",
  "nexusnexusnexus", "nexus1234567", "nexus12345678", "nexusadmin123", "nexus-admin-1",
]);

// Returns a human-readable reason, or null when acceptable.
export function passwordRejection(password: string, context: { username?: string } = {}): string | null {
  if (typeof password !== "string") return "Password is required";
  if (password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Password must be at most ${MAX_PASSWORD_LENGTH} characters`;
  const lower = password.toLowerCase();
  if (BLOCKLIST.has(lower)) return "This password is too common";
  if (/^(.)\1+$/.test(password)) return "Password cannot be a single repeated character";
  const user = context.username?.trim().toLowerCase();
  if (user && user.length >= 3 && lower.includes(user)) return "Password must not contain the username";
  return null;
}
