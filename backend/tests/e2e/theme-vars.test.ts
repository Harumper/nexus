import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// Every `var(--nx-…)` the frontend uses must be defined by EACH theme
// (`styles/themes.css`): an undefined variable silently renders nothing — an
// invisible progress bar (`--nx-accent`, never defined) or a button text that
// falls back to the inherited color (`--nx-primary-foreground`).

const FRONT = join(__dirname, "../../../frontend/src");
const THEMES = ["theme-dark", "theme-light", "theme-blue"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(tsx?|css)$/.test(n) ? [p] : [];
  });
}

/** The --nx-* variables declared inside each `.theme-X { … }` block. */
export function themeVariables(css: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of css.matchAll(/((?:[:.\w-]+\s*,\s*)*\.(theme-[a-z]+))\s*\{([^}]*)\}/g)) {
    const vars = new Set([...m[3].matchAll(/(--nx-[a-z0-9-]+)\s*:/g)].map((v) => v[1]));
    out.set(m[2], new Set([...(out.get(m[2]) ?? []), ...vars]));
  }
  return out;
}

describe("theme variables", () => {
  const css = readFileSync(join(FRONT, "styles/themes.css"), "utf8");
  const themes = themeVariables(css);
  const used = new Map<string, string[]>();
  for (const f of files(FRONT)) {
    for (const m of readFileSync(f, "utf8").matchAll(/var\((--nx-[a-z0-9-]+)/g)) {
      used.set(m[1], [...new Set([...(used.get(m[1]) ?? []), relative(FRONT, f)])]);
    }
  }

  it("the three themes are parsed and declare the core tokens", () => {
    for (const t of THEMES) {
      expect(themes.get(t), t).toBeDefined();
      for (const v of ["--nx-primary", "--nx-primary-text", "--nx-danger", "--nx-border"]) expect(themes.get(t)!.has(v), `${t} ${v}`).toBe(true);
    }
    expect(used.size).toBeGreaterThan(10);
  });

  it("every var(--nx-*) used is defined in every theme", () => {
    const missing: string[] = [];
    for (const [v, where] of used) for (const t of THEMES) if (!themes.get(t)!.has(v)) missing.push(`${v} (${t}) used in ${where.join(", ")}`);
    expect(missing).toEqual([]);
  });

  it("--nx-accent and --nx-primary-foreground are gone (never defined)", () => {
    expect(used.has("--nx-accent")).toBe(false);
    expect(used.has("--nx-primary-foreground")).toBe(false);
  });
});
