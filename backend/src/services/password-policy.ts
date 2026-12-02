// INSTALL-2c/2e — password policy for LOCAL accounts, enforced server-side by the
// first-admin setup, the self-service password change and the reset-admin CLI.
//
//   1. length: 12 to 256 characters;
//   2. blocklist of common / context-specific passwords (compared lower-cased);
//   3. must not contain the username (case-insensitive, when it has ≥ 4 chars);
//   4. strength estimate with zxcvbn-ts (common + en + fr dictionaries): score ≥ 3,
//      the username, the email (and its local part) and the product's own words
//      being passed as user inputs, i.e. penalized like dictionary words.
// No composition rule (upper case / digit / symbol) — deliberate (NIST SP 800-63B):
// a long passphrase beats "P@ssw0rd!".
//
// A refusal carries machine-readable reasons (rule + zxcvbn warning/suggestion
// KEYS) so the UI can explain it in the user's language, plus an English message
// for the API `error` field and the CLI.

import { ZxcvbnFactory } from "@zxcvbn-ts/core";
import * as zxCommon from "@zxcvbn-ts/language-common";
import * as zxEn from "@zxcvbn-ts/language-en";
import * as zxFr from "@zxcvbn-ts/language-fr";

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
export const MIN_ZXCVBN_SCORE = 3;
// zxcvbn's cost grows with the length; the first 100 characters are plenty to
// judge a password and bound the CPU an attacker-supplied value can cost.
const ZXCVBN_MAX_CHARS = 100;
// Product / context words penalized like the username.
const CONTEXT_WORDS = ["nexus", "admin", "administrator", "password", "motdepasse"];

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

export type PasswordRule = "TOO_SHORT" | "TOO_LONG" | "CONTAINS_USERNAME" | "COMMON" | "WEAK";

// Shorter usernames ("ops", "ad") would forbid too many legitimate passwords.
export const MIN_USERNAME_LENGTH_FOR_RULE = 4;

export interface PasswordRejection {
  rule: PasswordRule;
  // English, for the API `error` field and the CLI.
  message: string;
  // zxcvbn feedback KEYS (translated by the UI): e.g. "simpleRepeat", "useWords".
  warning?: string;
  suggestions?: string[];
  score?: number;
  minLength?: number;
  minScore?: number;
}

// zxcvbn configured to return KEYS instead of sentences: a "translation" table
// mapping every key to itself (same shape as the language packs).
const keyTranslations = {
  warnings: Object.fromEntries(Object.keys(zxEn.translations.warnings).map((k) => [k, k])),
  suggestions: Object.fromEntries(Object.keys(zxEn.translations.suggestions).map((k) => [k, k])),
  timeEstimation: zxEn.translations.timeEstimation,
} as typeof zxEn.translations;
const zxcvbn = new ZxcvbnFactory({
  translations: keyTranslations,
  graphs: zxCommon.adjacencyGraphs,
  dictionary: { ...zxCommon.dictionary, ...zxEn.dictionary, ...zxFr.dictionary },
});

const enWarning = (k: string) => (zxEn.translations.warnings as Record<string, string>)[k] ?? k;
const enSuggestion = (k: string) => (zxEn.translations.suggestions as Record<string, string>)[k] ?? k;

export function checkPassword(
  password: string,
  context: { username?: string; email?: string } = {}
): PasswordRejection | null {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return {
      rule: "TOO_SHORT",
      message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
      minLength: MIN_PASSWORD_LENGTH,
    };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { rule: "TOO_LONG", message: `Password must be at most ${MAX_PASSWORD_LENGTH} characters` };
  }
  const username = context.username?.trim();
  if (username && username.length >= MIN_USERNAME_LENGTH_FOR_RULE && password.toLowerCase().includes(username.toLowerCase())) {
    return {
      rule: "CONTAINS_USERNAME",
      message: "Password must not contain the username",
      suggestions: ["anotherWord"],
    };
  }

  const inputs = [...CONTEXT_WORDS];
  if (username) inputs.push(username);
  const email = context.email?.trim().toLowerCase();
  if (email) inputs.push(email, ...email.split("@")[0].split(/[._+-]/).filter((p) => p.length >= 3));

  const result = zxcvbn.check(password.slice(0, ZXCVBN_MAX_CHARS), inputs);
  const blocklisted = BLOCKLIST.has(password.toLowerCase());
  if (!blocklisted && result.score >= MIN_ZXCVBN_SCORE) return null;

  // Blocklisted: always refused, with zxcvbn's advice (or a generic one) so the
  // message stays useful.
  const warning = result.feedback.warning || (blocklisted ? "common" : undefined);
  const suggestions = result.feedback.suggestions?.length
    ? result.feedback.suggestions
    : blocklisted
      ? ["useWords"]
      : [];
  const parts = blocklisted
    ? ["This password is too common"]
    : [`Password is too easy to guess (strength ${result.score}/4, minimum ${MIN_ZXCVBN_SCORE})`];
  if (warning) parts.push(enWarning(warning));
  parts.push(...suggestions.map(enSuggestion));
  return {
    rule: blocklisted ? "COMMON" : "WEAK",
    message: parts.join(". ").replace(/\.\./g, "."),
    warning,
    suggestions,
    score: result.score,
    minScore: MIN_ZXCVBN_SCORE,
  };
}

// Compact wire format for API errors (no English message duplication).
export function rejectionReasons(r: PasswordRejection) {
  return {
    rule: r.rule,
    ...(r.warning ? { warning: r.warning } : {}),
    ...(r.suggestions?.length ? { suggestions: r.suggestions } : {}),
    ...(r.score !== undefined ? { score: r.score, minScore: r.minScore } : {}),
    ...(r.minLength ? { minLength: r.minLength } : {}),
  };
}
