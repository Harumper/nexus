import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkPassword, rejectionReasons, MIN_PASSWORD_LENGTH, MIN_ZXCVBN_SCORE,
} from "../../src/services/password-policy.js";

// INSTALL-2e — password policy: length 12+, blocklist, zxcvbn-ts score ≥ 3 with
// the username / email penalized. No composition rule (deliberate).

const CTX = { username: "harumper", email: "jean.loiseau@example.com" };

describe("required refusals come with a useful explanation", () => {
  const refused: [string, string, RegExp][] = [
    ["aaaaaaaaaaaa", "WEAK", /Repeated characters/],
    ["azertyuiopqs", "COMMON", /too common.*Straight rows of keys/s],
    ["nexusnexus123", "WEAK", /Repeated character patterns/],
    ["harumperharumper", "CONTAINS_USERNAME", /must not contain the username/],
  ];
  for (const [pw, rule, why] of refused) {
    it(`${pw} → ${rule}, with warning + suggestions`, () => {
      const r = checkPassword(pw, CTX)!;
      expect(r).not.toBeNull();
      expect(r.rule).toBe(rule);
      expect(r.message).toMatch(why);
      if (rule !== "CONTAINS_USERNAME") expect(r.warning).toBeTruthy();
      expect(r.suggestions!.length).toBeGreaterThan(0);
      if (rule === "WEAK") expect(r.score).toBeLessThan(MIN_ZXCVBN_SCORE);
      if (rule === "CONTAINS_USERNAME") expect(r.warning).toBeUndefined();
    });
  }

  it("the email (and its parts) is penalized like the username", () => {
    expect(checkPassword("jean.loiseau.2026", CTX)).toMatchObject({ rule: "WEAK", warning: "userInputs" });
    expect(checkPassword("jean.loiseau.2026", {})).toBeNull(); // same password, no personal context
  });

  it("too short / too long", () => {
    expect(checkPassword("Sh0rt-but-ok", CTX)).not.toMatchObject({ rule: "TOO_SHORT" });
    expect(checkPassword("x".repeat(MIN_PASSWORD_LENGTH - 1), CTX)).toMatchObject({ rule: "TOO_SHORT", minLength: 12 });
    expect(checkPassword("y".repeat(257), CTX)).toMatchObject({ rule: "TOO_LONG" });
  });
});

describe("the username rule (≥ 4 chars, case-insensitive), on top of zxcvbn", () => {
  it("harumper2026harumper (zxcvbn alone would accept it) → CONTAINS_USERNAME, clear message", () => {
    const r = checkPassword("harumper2026harumper", CTX)!;
    expect(r).toMatchObject({ rule: "CONTAINS_USERNAME", message: "Password must not contain the username" });
    expect(rejectionReasons(r)).toEqual({ rule: "CONTAINS_USERNAME", suggestions: ["anotherWord"] });
  });
  it("case-insensitive, anywhere in the password", () => {
    expect(checkPassword("orbit HaRuMpEr tulip gravel", CTX)).toMatchObject({ rule: "CONTAINS_USERNAME" });
  });
  it("usernames shorter than 4 characters are not enforced by this rule", () => {
    expect(checkPassword("orbit ops tulip gravel monsoon", { username: "ops" })).toBeNull();
    expect(checkPassword("orbit opsx tulip gravel monsoon", { username: "opsx" })).toMatchObject({ rule: "CONTAINS_USERNAME" });
  });
});

describe("accepted: passphrases of random words, no composition rule", () => {
  for (const pw of ["orbit tulip gravel monsoon", "pomme radeau givre lucarne", "violet harbor lantern 2026", "correct horse battery staple"]) {
    it(`"${pw}" (all lower case, no symbol) → accepted`, () => {
      expect(checkPassword(pw, CTX)).toBeNull();
    });
  }
  it("a 256-character value is evaluated quickly (only the first 100 chars go to zxcvbn)", () => {
    const t = performance.now();
    checkPassword("q".repeat(256), CTX);
    expect(performance.now() - t).toBeLessThan(500);
  });
});

describe("wire format", () => {
  it("API reasons = keys only (the UI translates them)", () => {
    const r = checkPassword("aaaaaaaaaaaa", CTX)!;
    expect(rejectionReasons(r)).toEqual({
      rule: "WEAK", warning: "simpleRepeat", suggestions: ["anotherWord", "repeated"], score: 0, minScore: 3,
    });
  });

  it("every key zxcvbn can return has a FR and EN translation in the UI", async () => {
    const en = (await import("@zxcvbn-ts/language-en")).translations;
    for (const lang of ["fr", "en"]) {
      const ui = JSON.parse(readFileSync(join(__dirname, `../../../frontend/src/i18n/locales/${lang}/auth.json`), "utf8")).passwordPolicy;
      for (const k of Object.keys(en.warnings)) expect(ui.warnings[k], `${lang} warning ${k}`).toBeTruthy();
      for (const k of Object.keys(en.suggestions)) expect(ui.suggestions[k], `${lang} suggestion ${k}`).toBeTruthy();
      for (const rule of ["TOO_SHORT", "TOO_LONG", "CONTAINS_USERNAME", "COMMON", "WEAK"]) expect(ui.rules[rule]).toBeTruthy();
    }
  });
});

describe("the same policy everywhere", () => {
  it("setup, change-password and reset-admin all call checkPassword with username + email", () => {
    const src = (f: string) => readFileSync(join(__dirname, "../../src", f), "utf8");
    expect(src("services/setup.ts")).toContain("checkPassword(input.password, { username, email })");
    expect(src("routes/auth.ts")).toContain("checkPassword(newPassword, { username: me.username, email: account?.email })");
    expect(src("services/admin-reset.ts")).toContain("checkPassword(input.password, { username, email: policyEmail })");
    for (const f of ["services/setup.ts", "routes/auth.ts", "services/admin-reset.ts"]) {
      expect(src(f)).not.toMatch(/passwordRejection/);
    }
  });

  it("no composition rule exists in the policy", () => {
    const src = readFileSync(join(__dirname, "../../src/services/password-policy.ts"), "utf8");
    expect(src).not.toMatch(/\[A-Z\]|\[0-9\]|\\d|uppercase letter|special character/i);
  });
});

