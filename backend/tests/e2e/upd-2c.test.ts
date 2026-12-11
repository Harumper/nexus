import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentHolds, normalizeCheck, CHECK_WAIT_MS } from "../../src/services/package-check.js";
import { TASK_RULES, TASK_MANAGED_ACTIONS } from "../../src/services/machine-tasks.js";
import { READ_ONLY_ACTIONS } from "../../src/services/machine-manager.js";
import { CHECK_CLIENT_TIMEOUT_MS } from "../../../frontend/src/services/update-result";
import { deferredBadge, reasonParts, simulationFailed, unitFallback } from "../../../frontend/src/services/deferred-reason";

// UPD-2c — the list check is the agent's `apt-check` transient task (apt as
// root, C locale, the same phasing/holds as the update); each deferred package
// says why (held / phased N% / kept back); a failed simulation is in the
// answer, never silent; health_summary no longer counts updates.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const taskGo = () => read("agent/internal/privhelper/task.go");

describe("UPD-2c — the check is a transient task", () => {
  it("apt-check: a task type with fixed steps; the backend's expiry = its systemd limit + 5 min, the wait = limit + 1 min", () => {
    const m = taskGo().match(/"apt-check":\s*([0-9* ]+),/);
    expect(m).not.toBeNull();
    const secs = m![1].split("*").map((x) => Number(x.trim())).reduce((a, b) => a * b, 1);
    expect(secs).toBe(600);
    expect(TASK_RULES.PACKAGE_CHECK.maxMs).toBe((secs + 300) * 1000);
    expect(CHECK_WAIT_MS).toBe((secs + 60) * 1000);
    expect(CHECK_WAIT_MS).toBeLessThan(TASK_RULES.PACKAGE_CHECK.maxMs);
    // the panel gives up only after the backend's expiry
    expect(CHECK_CLIENT_TIMEOUT_MS).toBeGreaterThan(TASK_RULES.PACKAGE_CHECK.maxMs);
    expect(TASK_MANAGED_ACTIONS["system.package_list"].kind).toBe("PACKAGE_CHECK");
  });

  it("the agent runs it as a task, re-attaches it, and falls back to the in-unit commands only if it cannot start", () => {
    const pl = read("agent/internal/actions/package_list.go");
    expect(pl).toContain('RunTask(rid, a.ID(), "apt-check", nil)');
    expect(pl).toContain("aptCheckInUnit = collector.AptCheckInUnit");
    expect(pl).toContain("raw, err := aptCheckInUnit()");
    const tasks = read("agent/internal/actions/tasks.go");
    expect(tasks).toMatch(/case "apt-check":\s*return "system\.package_list"/);
    expect(tasks).toMatch(/case "apt-check":\s*return aptCheckTaskAnswer\(o, m\.RequestID\)/);
    // no sudoers line for it: through privhelper task, like every transient task
    // (apt-mark showhold keeps its own line: package.holds_list, older agents)
    expect(read("scripts/install-agent.sh")).not.toMatch(/apt-get -s|apt-cache policy|privhelper task apt-check/);
  });

  it("the old in-unit parser that hid a failed simulation is gone", () => {
    const pk = read("agent/internal/collector/packages.go");
    expect(pk).not.toContain("aptInstallableSet");
    expect(pk).not.toContain("Returns nil on failure");
    expect(read("agent/internal/aptcheck/aptcheck.go")).toContain("SimulationError");
  });
});

describe("UPD-2c — reasons and holds", () => {
  it("the agent's own holds are used when present and readable; else null (the backend asks package.holds_list)", () => {
    expect(agentHolds({ apt_holds: ["libc-bin", 3] })).toEqual(["libc-bin"]);
    expect(agentHolds({ apt_holds: [] })).toEqual([]);
    expect(agentHolds({ apt_holds: ["x"], holds_error: "apt-mark showhold failed" })).toBeNull();
    for (const old of [null, undefined, {}, { holds: ["x"] }, "x"]) expect(agentHolds(old)).toBeNull();
  });

  it("normalizeCheck keeps the reasons and the simulation state; counts unchanged in meaning", () => {
    const r = normalizeCheck(
      {
        total_updates: 3, security_updates: 1, deferred_updates: 2, simulation_ok: true, deferred_by: { held: 1, phased: 1, kept_back: 0 },
        packages: [
          { name: "gpgv", deferred: true, deferred_reason: "phased", phased_percent: 30 },
          { name: "libc-bin", deferred: true, deferred_reason: "held", security_update: true },
          { name: "tar", security_update: true },
        ],
      },
      ["libc-bin"],
    );
    expect(r.counts).toEqual({ pending: 1, security: 1, deferred: 2, listed: 3 });
    expect(r.simulation_ok).toBe(true);
    expect(r.deferred_by).toEqual({ held: 1, phased: 1, kept_back: 0 });
    expect((r.packages[0] as any).phased_percent).toBe(30);
    // a failed simulation: nothing deferred but the holds, and it says so
    const f = normalizeCheck({ simulation_ok: false, simulation_error: "apt-get -s upgrade failed", packages: [{ name: "a" }, { name: "b" }] }, ["b"]);
    expect(f.counts).toEqual({ pending: 1, security: 0, deferred: 1, listed: 2 });
    expect(f.simulation_error).toContain("failed");
  });
});

describe("UPD-2c — the C locale and one count", () => {
  it("the agent forces LC_ALL=C first thing in main (agent AND privhelper inherit it)", () => {
    const main = read("agent/cmd/nexus-agent/main.go");
    const i = main.indexOf("func main() {");
    const force = main.indexOf("sysenv.ForceCLocale()", i);
    const priv = main.indexOf('os.Args[1] == "privhelper"', i);
    expect(force).toBeGreaterThan(i);
    expect(force).toBeLessThan(priv);
    expect(read("agent/internal/sysenv/sysenv.go")).toContain('const Locale = "C.UTF-8"');
    const task = read("agent/internal/privhelper/task.go");
    expect(task).toMatch(/func taskEnv\(\)[\s\S]{0,200}"LC_ALL=" \+ sysenv\.Locale/);
    // script.execute: the system's locale (the operator's code, not parsed)
    expect(task).toMatch(/func stepEnv\(typ string\)[\s\S]{0,120}typ == "script"[\s\S]{0,40}return scriptEnv\(\)/);
    expect(task).toMatch(/func scriptEnv\(\)[\s\S]{0,250}sysenv\.SystemLocaleEnv\(\)/);
    expect(task).toContain("cmd.Env = stepEnv(m.Type)");
  });

  it("health_summary no longer counts updates; system.updates_available is gone (agent and READ_ONLY_ACTIONS)", () => {
    const hc = read("agent/internal/actions/health_check.go");
    expect(hc).not.toContain('"updates"');
    expect(hc).not.toMatch(/\/usr\/bin\/apt/);
    expect(hc).not.toContain(`"system.updates_available"`);
    expect((READ_ONLY_ACTIONS as readonly string[]).includes("system.updates_available")).toBe(false);
  });
});

describe("UPD-2c — the panel shows the reason (display only)", () => {
  it("badge: held (hold known by the backend wins), phased with its %, kept back, unknown for an old agent, none when installable", () => {
    expect(deferredBadge({ deferred: true, deferred_reason: "phased", phased_percent: 30 }, false)).toEqual({ key: "phasedPct", params: { pct: 30 } });
    expect(deferredBadge({ deferred: true, deferred_reason: "phased" }, false)?.key).toBe("phased");
    expect(deferredBadge({ deferred: true, deferred_reason: "held" }, false)?.key).toBe("held");
    expect(deferredBadge({ deferred: false }, true)?.key).toBe("held");
    expect(deferredBadge({ deferred: true, deferred_reason: "kept_back" }, false)?.key).toBe("keptBack");
    expect(deferredBadge({ deferred: true }, false)?.key).toBe("unknown");
    expect(deferredBadge({ deferred: false }, false)).toBeNull();
  });

  it("the sentence's parts: non-zero reasons in a fixed order; the warning only for apt's failed simulation", () => {
    expect(reasonParts({ held: 1, phased: 2, kept_back: 0 })).toEqual([{ reason: "phased", count: 2 }, { reason: "held", count: 1 }]);
    expect(reasonParts(undefined)).toEqual([]);
    expect(reasonParts({ phased: "x", held: -3 } as any)).toEqual([]);
    expect(simulationFailed({ package_manager: "apt", simulation_ok: false })).toBe(true);
    expect(simulationFailed({ package_manager: "apt" })).toBe(false); // old agent: unknown, no warning
    expect(simulationFailed({ package_manager: "dnf", simulation_ok: false })).toBe(false);
    // the in-unit fallback: apt ignores phasing there — the panel warns
    expect(unitFallback({ execution: "unit-fallback" })).toBe(true);
    for (const e of ["task", "agent-unit", undefined]) expect(unitFallback({ execution: e })).toBe(false);
    expect(read("agent/internal/actions/package_list.go")).toMatch(/aptCheckAnswer\(aptcheck\.Build\(raw\), ExecutionUnitFallback\)/);
    expect(read("agent/internal/actions/package_list.go")).toContain('const ExecutionUnitFallback = "unit-fallback"');
  });

  it("every reason key exists in both languages", () => {
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/updatePanel.json`));
      for (const k of ["held", "phased", "phasedPct", "keptBack", "unknown"]) expect(j.reason[k], `${l} ${k}`).toBeTruthy();
      for (const k of ["held", "phased", "keptBack", "unknown"]) expect(j.reason[`${k}_title`], `${l} ${k}_title`).toBeTruthy();
      for (const k of ["phased", "held", "kept_back"]) expect(j.deferred.parts[`${k}_other`]).toBeTruthy();
      expect(j.simulationFailed).toBeTruthy();
      expect(j.unitFallback).toBeTruthy();
    }
  });
});
