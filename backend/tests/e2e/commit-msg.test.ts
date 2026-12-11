import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Project rule (CLAUDE.md): no commit message carries a Co-Authored-By
// trailer. The check is EXECUTED here: the versioned commit-msg hook in a
// throwaway repository (core.hooksPath), and the CI's range mode.

const root = join(__dirname, "../../..");
const script = join(root, "scripts/check-commit-messages.sh");
const hookDir = join(root, "scripts/git-hooks");
const BAD = "Co-Authored-By: Someone <x@example.com>";

describe("commit messages — no Co-Authored-By trailer", () => {
  let dir: string;
  const git = (...a: string[]) => spawnSync("git", a, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  const check = (...a: string[]) => spawnSync("sh", [script, ...a], { cwd: dir, encoding: "utf8" });
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "nexus-commitmsg-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "core.hooksPath", hookDir], { cwd: dir });
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("the hook refuses the trailer in any case, accepts a clean message", () => {
    expect(statSync(join(hookDir, "commit-msg")).mode & 0o111).not.toBe(0);
    expect(git("commit", "-q", "--allow-empty", "-m", "feat: clean").status).toBe(0);
    // a mention in prose is not a trailer (this rule's own commit subject)
    expect(git("commit", "-q", "--allow-empty", "-m", "chore(git): refuse Co-Authored-By trailers (commit-msg hook + CI check)").status).toBe(0);
    for (const t of [BAD, "co-authored-by: a <b@c>", "CO-AUTHORED-BY: a", "  Co-Authored-By : a"]) {
      const r = git("commit", "-q", "--allow-empty", "-m", "feat: x", "-m", t);
      expect(r.status, t).not.toBe(0);
      expect(r.stderr).toContain("Co-Authored-By");
    }
    expect(git("rev-list", "--count", "HEAD").stdout.trim()).toBe("2");
  });

  it("file mode: comment lines and the part below git's scissors are ignored", () => {
    const f = join(dir, "MSG");
    writeFileSync(f, `feat: y\n\n# ${BAD}\n`);
    expect(check("--file", f).status).toBe(0);
    writeFileSync(f, `feat: y\n\n# ------------------------ >8 ------------------------\ndiff --git a/x b/x\n ${BAD}\n`); // a diff context line
    expect(check("--file", f).status).toBe(0);
    writeFileSync(f, `feat: y\n\nbody\n\n${BAD}\n`);
    expect(check("--file", f).status).toBe(1);
  });

  it("range mode (the CI job): every commit of the push is checked", () => {
    const base = git("rev-parse", "HEAD").stdout.trim();
    expect(git("-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "fix: z", "-m", BAD).status).toBe(0); // bypassed locally
    expect(git("commit", "-q", "--allow-empty", "-m", "chore: after").status).toBe(0);
    const r = check("--range", `${base}..HEAD`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("fix: z");
    const ok = check("--range", "--max-count=1", "HEAD");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("1 commit message(s) checked");
  });

  it("wired: CI job on push pipelines, rule written in CLAUDE.md", () => {
    const ci = readFileSync(join(root, ".gitlab-ci.yml"), "utf8");
    const job = ci.slice(ci.indexOf("\ncommit-message-check:"), ci.indexOf("# ====", ci.indexOf("\ncommit-message-check:")));
    expect(job).toContain('sh scripts/check-commit-messages.sh --range "$BEFORE..$CI_COMMIT_SHA"');
    expect(job).toContain("GIT_DEPTH: 0");
    expect(job).toContain('$CI_PIPELINE_SOURCE == "push"');
    expect(readFileSync(join(root, "CLAUDE.md"), "utf8")).toContain("git config core.hooksPath scripts/git-hooks");
  });
});
