import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  REPLAY_MAX_AGE_MS,
  isReplayable,
  isTaskResultSeen,
  markTaskResultSeen,
  packageResultFromTask,
  toolResultFromTask,
} from "../../../frontend/src/services/task-replay";

// Screens that follow a task (installers, Packages tab): an outcome that
// arrived while the screen was not shown is shown once when it comes back; a
// screen that left no longer receives anything (useWebSocket lifetimes).

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const RID = "req_" + "a".repeat(32);
const NOW = Date.parse("2026-12-10T12:00:00Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
}

describe("finished task replayed when its screen comes back", () => {
  beforeEach(() => {
    (globalThis as { sessionStorage?: unknown }).sessionStorage = new MemStorage();
  });

  it("only a finished, recent task not shown yet in this tab", () => {
    const none = () => false;
    const done = { status: "SUCCEEDED", requestId: RID, finishedAt: at(5 * 60_000) };
    expect(isReplayable(done, NOW, none)).toBe(true);
    expect(isReplayable({ ...done, status: "RUNNING" }, NOW, none)).toBe(false);
    expect(isReplayable({ ...done, finishedAt: at(REPLAY_MAX_AGE_MS + 1) }, NOW, none)).toBe(false);
    expect(isReplayable({ ...done, finishedAt: null }, NOW, none)).toBe(false);
    expect(isReplayable(null, NOW, none)).toBe(false);
    expect(isReplayable(done, NOW, (id) => id === RID)).toBe(false);
  });

  it("seen ids are kept per tab (sessionStorage), ids only, bounded", () => {
    expect(isTaskResultSeen(RID)).toBe(false);
    markTaskResultSeen(RID);
    markTaskResultSeen(null);
    expect(isTaskResultSeen(RID)).toBe(true);
    for (let i = 0; i < 60; i++) markTaskResultSeen(`req_${i}`);
    const stored = JSON.parse(sessionStorage.getItem("nexus_seen_task_results")!);
    expect(stored).toHaveLength(50);
    expect(stored.every((x: unknown) => typeof x === "string")).toBe(true);
  });

  it("TOOL_INSTALL task → the tool.result of THIS screen's action (output trimmed to its tail)", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const task = {
      kind: "TOOL_INSTALL",
      status: "FAILED",
      requestId: RID,
      finishedAt: at(1000),
      params: { action_id: "security.harden_fail2ban" },
      result: { success: false, exit_code: 100, output },
      error: "apt-get install fail2ban: exit status 100",
    };
    const ev = toolResultFromTask(task, ["security.harden_fail2ban", "security.enable_auto_updates"], "expired")!;
    expect(ev).toMatchObject({ request_id: RID, action_id: "security.harden_fail2ban", success: false, error: task.error });
    expect(ev.data).toEqual({ success: false, exit_code: 100 });
    expect(ev.output_tail.split("\n")).toHaveLength(20);
    expect(ev.output_tail.endsWith("line 29")).toBe(true);
    // another screen's action: not this screen's outcome
    expect(toolResultFromTask(task, ["logs.install_shipper"], "expired")).toBeNull();
    // expired without error text → the screen's expiry message
    expect(toolResultFromTask({ ...task, status: "EXPIRED", error: null }, ["security.harden_fail2ban"], "expired")!.error).toBe("expired");
    expect(toolResultFromTask({ ...task, status: "SUCCEEDED", error: null }, ["security.harden_fail2ban"], "x")!.success).toBe(true);
  });

  it("PACKAGE task → the package.result kept as its result", () => {
    const task = {
      kind: "PACKAGE_REMOVE",
      status: "FAILED",
      requestId: RID,
      finishedAt: at(1000),
      params: { packages: ["htop"] },
      result: { success: false, code: "PACKAGE_NOT_FOUND", packages: ["htop"], error: "", output_tail: "E: Unable to locate package htop" },
      error: "E: Unable to locate package htop",
    };
    expect(packageResultFromTask(task, "expired")).toEqual({
      request_id: RID,
      action_id: "package.remove",
      success: false,
      code: "PACKAGE_NOT_FOUND",
      packages: ["htop"],
      error: "E: Unable to locate package htop",
      output_tail: "E: Unable to locate package htop",
    });
    expect(packageResultFromTask({ ...task, kind: "TOOL_INSTALL" }, "expired")).toBeNull();
    expect(packageResultFromTask({ ...task, status: "EXPIRED", result: null, error: null }, "expired")).toMatchObject({ success: false, error: "expired", code: null });
  });

  it("wiring: the screens replay on resume and mark live outcomes as seen", () => {
    const hook = read("frontend/src/hooks/useToolTask.ts");
    expect(hook).toContain('await api.latestTask(machineId, TOOL_TASK_KIND, "finished")');
    expect(hook).toContain("markTaskResultSeen(ev.request_id ?? requestIdRef.current);");
    const tab = read("frontend/src/components/PackagesTab.tsx");
    expect(tab).toContain('await api.latestTask(machineId, PACKAGE_TASK_KINDS, "finished")');
    expect(tab).toContain("markTaskResultSeen(ev.request_id ?? requestIdRef.current);");
    for (const f of ["SecurityTab", "LogShippingTab", "PackagesTab"]) {
      expect(read(`frontend/src/components/${f}.tsx`)).toContain("replayToastOptions(meta)");
    }
    for (const lang of ["fr", "en"]) {
      expect(JSON.parse(read(`frontend/src/i18n/locales/${lang}/common.json`)).tasks.finishedAway).toContain("{{time}}");
    }
  });

  it("useWebSocket: one lifetime per effect; a socket that is not the current one does nothing", () => {
    const ws = read("frontend/src/hooks/useWebSocket.tsx");
    expect(ws).not.toContain("wantConnection");
    expect(ws).toContain("const mine = () => alive && current === ws;");
    for (const handler of ["onopen", "onmessage", "onclose"]) {
      expect(ws).toMatch(new RegExp(`ws\\.${handler} = \\([^)]*\\) => \\{\\s*(if \\(mine\\(\\)\\)|if \\(!mine\\(\\)\\) return;)`));
    }
    expect(ws).toMatch(/return \(\) => \{[^}]*alive = false;[^}]*clearTimeout\(timer\);[^}]*current\?\.close\(\);/s);
  });
});
