import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// SAFE-APT — every apt-get install / remove the agent runs is simulated first
// (privhelper safe_apt.go); a plan removing a critical package is refused
// before anything changes (CRITICAL_REMOVAL), a failed simulation stops the
// task (SIMULATION_FAILED). The backend only names the outcome.

import { classifyPackageResponse } from "../../src/services/package-task-relay.js";
import { toolErrorCode } from "../../src/services/locked-action.js";
import { CRITICAL_PACKAGE_NAMES } from "../../src/services/machine-protection.js";
import { PACKAGE_FAILURE_CODES, packageFailureKey } from "../../../frontend/src/services/package-task";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const goSet = (src: string, name: string) => {
  const body = new RegExp(`var ${name} = map\\[string\\]bool\\{([\\s\\S]*?)\\n\\}`).exec(src)![1];
  return new Set([...body.matchAll(/"([^"]+)": true/g)].map((m) => m[1]));
};

describe("SAFE-APT", () => {
  it("package tasks: the agent's refusal and failed simulation have their own codes", () => {
    const fail = (error: string, output = "") => classifyPackageResponse({ success: false, error, data: { success: false, output } }).code;
    expect(fail("package install failed: CRITICAL_REMOVAL: apt-get install would remove openssh-server — refused, nothing was changed")).toBe("CRITICAL_REMOVAL");
    expect(fail("package install failed: SIMULATION_FAILED: apt-get -s install failed: exit status 100: E: Unable to locate package nope", "E: Unable to locate package nope")).toBe("PACKAGE_NOT_FOUND");
    expect(fail("package install failed: SIMULATION_FAILED: apt-get -s install failed: exit status 100: E: Broken packages")).toBe("SIMULATION_FAILED");
    // a package NAMED like a code does not make one
    expect(fail("package install failed: xCRITICAL_REMOVAL: y")).toBe("PACKAGE_FAILED");
    for (const c of ["CRITICAL_REMOVAL", "SIMULATION_FAILED"]) {
      expect(PACKAGE_FAILURE_CODES).toContain(c);
      expect(packageFailureKey(c)).toBe(`errors.${c}`);
      for (const l of ["fr", "en"]) expect(JSON.parse(read(`frontend/src/i18n/locales/${l}/packages.json`)).errors[c], `${l} ${c}`).toBeTruthy();
    }
  });

  it("tool installers: the task's error code", () => {
    expect(toolErrorCode("fail2ban failed: CRITICAL_REMOVAL: apt-get install would remove sudo — refused")).toBe("CRITICAL_REMOVAL");
    expect(toolErrorCode("x failed: SIMULATION_FAILED: apt-get -s install failed")).toBe("SIMULATION_FAILED");
    expect(toolErrorCode("fail2ban failed: exit status 1")).toBe("ACTION_FAILED");
    expect(toolErrorCode(undefined)).toBe("ACTION_FAILED");
    expect(read("backend/src/services/locked-action.ts")).toContain("errorCode: toolErrorCode(payload.error)");
  });

  it("drift: the agent's prefixes; system packages ⊂ critical packages ⊇ the backend's", () => {
    const go = read("agent/internal/privhelper/safe_apt.go");
    expect(go).toContain('"CRITICAL_REMOVAL: " + st.name + " would remove "');
    expect(go).toContain('"SIMULATION_FAILED: %s failed: %v: %s"');
    const critical = goSet(read("agent/internal/privhelper/apt_repair.go"), "criticalPackages");
    for (const p of goSet(go, "systemPackages")) expect(critical.has(p), p).toBe(true);
    for (const p of CRITICAL_PACKAGE_NAMES) expect(critical.has(p), p).toBe(true);
    // the plan check is in the generic task loop, before the real step
    const task = read("agent/internal/privhelper/task.go");
    const check = task.indexOf("run, failed, msg := checkAptPlan(st, logf)");
    expect(task.indexOf("st = run // + --no-remove", check)).toBeGreaterThan(check);
    expect(check).toBeGreaterThan(0);
    const realRun = task.indexOf("cmd := exec.Command(st.argv[0], st.argv[1:]...)", check);
    expect(realRun).toBeGreaterThan(check);
  });
});
