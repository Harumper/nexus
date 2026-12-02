import type { TFunction } from "i18next";

// INSTALL-2e — explain a server-side password refusal (services/password-policy.ts)
// in the user's language: the rule that failed, then zxcvbn's warning and
// suggestions (sent as KEYS by the server, translated from the official zxcvbn-ts
// fr/en language packs in auth.json → passwordPolicy).
export interface PasswordReasons {
  rule?: "TOO_SHORT" | "TOO_LONG" | "CONTAINS_USERNAME" | "COMMON" | "WEAK";
  warning?: string;
  suggestions?: string[];
  score?: number;
  minScore?: number;
  minLength?: number;
}

export function passwordFeedbackLines(t: TFunction, reasons: PasswordReasons | undefined): string[] {
  if (!reasons?.rule) return [];
  const lines = [
    t(`passwordPolicy.rules.${reasons.rule}`, {
      ns: "auth",
      score: reasons.score ?? 0,
      minScore: reasons.minScore ?? 3,
      minLength: reasons.minLength ?? 12,
    }),
  ];
  if (reasons.warning) lines.push(t(`passwordPolicy.warnings.${reasons.warning}`, { ns: "auth", defaultValue: "" }));
  for (const s of reasons.suggestions ?? []) {
    lines.push(t(`passwordPolicy.suggestions.${s}`, { ns: "auth", defaultValue: "" }));
  }
  if (reasons.rule === "WEAK" || reasons.rule === "COMMON") lines.push(t("passwordPolicy.hint", { ns: "auth" }));
  return lines.filter(Boolean);
}
