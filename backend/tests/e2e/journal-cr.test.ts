// JOURNAL-CR — a task-log line rewritten in place with "\r" (dpkg's
// "(Reading database ... N%") is shown as a terminal shows it: the text after
// the last "\r". Display only — the stored line is untouched.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { terminalLine } from "../../../frontend/src/services/journal-line";
import { stepOfName, taskStep, RUN_MARKER } from "../../../frontend/src/services/task-step";

const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(resolve(root, p), "utf-8");

// dpkg's progress, as a real `pkg-install` task log holds it (one "\n"-line)
const READING_DB =
  "(Reading database ... \r" +
  [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100].map((p) => `(Reading database ... ${p}%\r`).join("") +
  "(Reading database ... 11875 files and directories currently installed.)";

describe("JOURNAL-CR — terminalLine", () => {
  it("keeps what a terminal shows: the last \\r segment", () => {
    expect(terminalLine(READING_DB)).toBe("(Reading database ... 11875 files and directories currently installed.)");
    expect(terminalLine("a\rb\rc")).toBe("c");
  });
  it("ignores empty trailing segments, leaves plain lines alone", () => {
    expect(terminalLine("50%\r100%\r")).toBe("100%");
    expect(terminalLine("\r\r")).toBe("");
    expect(terminalLine("")).toBe("");
    const plain = "Setting up htop (3.3.0-4build1) ...";
    expect(terminalLine(plain)).toBe(plain);
    expect(terminalLine("  indented  ")).toBe("  indented  ");
  });
  it("the journal window shows every line through it (both layouts), and keeps the raw count", () => {
    const d = read("frontend/src/components/TaskLogDrawer.tsx");
    expect(d.match(/\{terminalLine\(line\)\}/g)).toHaveLength(2);
    expect(d).not.toMatch(/>\{line\}</);
    expect(d).toContain('t("taskLog.lines", { count: lines.length })');
  });
});

describe("JOURNAL-CR — the simulation step has its own heading (SAFE-APT, UPD-2d)", () => {
  it("apt-get -s … = checking apt's plan", () => {
    for (const n of ["apt-get -s install", "apt-get -s remove", "apt-get -s -f install"]) expect(stepOfName(n), n).toBe("checkPlan");
    expect(stepOfName("apt-get install --no-remove")).toBe("installPackages");
    expect(taskStep([`${RUN_MARKER}apt-get -s install`, "Inst htop"], "working")).toBe("checkPlan");
    expect(taskStep([`${RUN_MARKER}apt-get -s install`, `${RUN_MARKER}apt-get install --no-remove`], "working")).toBe("installPackages");
  });
  it("translated in both languages", () => {
    for (const l of ["fr", "en"]) {
      const steps = JSON.parse(read(`frontend/src/i18n/locales/${l}/common.json`)).taskLog.steps;
      expect(steps.checkPlan, l).toBeTruthy();
    }
  });
});
