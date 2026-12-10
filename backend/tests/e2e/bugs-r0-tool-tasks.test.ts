import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { APT_LOCKED_ACTIONS, TASK_RULES } from "../../src/services/machine-tasks.js";
import { toolResultEvent } from "../../src/services/locked-action.js";
import {
  TOOL_CLIENT_TIMEOUT_MS,
  TOOL_TASK_KIND,
  expiredToolResult,
  followableBusyTask,
  toolFailureDetail,
  toolTaskAction,
} from "../../../frontend/src/services/tool-task";

// BUGS-R0 3b (UI) — the screens of the specialized installers follow their
// TOOL_INSTALL task: async start, real outcome over WS (`tool.result`, by
// request_id), resumed when the tab comes back; no long HTTP wait.

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");

describe("BUGS-R0 3b UI — installer screens follow their task", () => {
  it("tool.result carries the real outcome and the action's data, not the full output", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n\n";
    const ev = toolResultEvent(
      { request_id: "req_1", action_id: "security.harden_fail2ban", success: false, error: "fail2ban failed: E: x", data: { success: false, output, fail2ban_active: false } },
      "task_1",
    );
    expect(ev).toMatchObject({ request_id: "req_1", task_id: "task_1", success: false, error: "fail2ban failed: E: x", data: { success: false, fail2ban_active: false } });
    expect(ev.data).not.toHaveProperty("output");
    expect(ev.output_tail.split("\n")).toHaveLength(20);
    expect(ev.output_tail.endsWith("line 29")).toBe(true);
    // an answer without data (agent error before the task)
    expect(toolResultEvent({ request_id: "r", action_id: "logs.install_shipper", success: false, error: "boom" }, null)).toMatchObject({ data: null, output_tail: "", success: false });
    // success is only a real true
    expect(toolResultEvent({ request_id: "r", action_id: "logs.install_shipper", data: { success: true } }, null).success).toBe(false);
  });

  it("the screen helpers: task action, busy task of this screen (followed), failure detail, expiry", () => {
    expect(TOOL_TASK_KIND).toBe("TOOL_INSTALL");
    expect(TOOL_CLIENT_TIMEOUT_MS).toBeGreaterThan(TASK_RULES.TOOL_INSTALL.maxMs);
    expect(toolTaskAction({ kind: "TOOL_INSTALL", params: { action_id: "logs.install_shipper" } })).toBe("logs.install_shipper");
    expect(toolTaskAction({ kind: "PACKAGE_INSTALL", params: { action_id: "logs.install_shipper" } })).toBeNull();
    expect(toolTaskAction(null)).toBeNull();

    const busy = (kind: string, action_id?: string) => ({ status: 409, body: { code: "TASK_RUNNING", task: { kind, requestId: "req_x", params: action_id ? { action_id } : null } } });
    const ne = ["monitoring.install_node_exporter", "monitoring.uninstall_node_exporter"];
    expect(followableBusyTask(busy("TOOL_INSTALL", "monitoring.uninstall_node_exporter"), ne)).toEqual({ requestId: "req_x", actionId: "monitoring.uninstall_node_exporter" });
    // another screen's installer, or another apt task: an error to show, not followed
    expect(followableBusyTask(busy("TOOL_INSTALL", "logs.install_shipper"), ne)).toBeNull();
    expect(followableBusyTask(busy("SYSTEM_UPDATE"), ne)).toBeNull();
    expect(followableBusyTask({ status: 403, body: {} }, ne)).toBeNull();

    expect(toolFailureDetail({ ...expiredToolResult("r", "a", ""), output_tail: "a\nE: Unable to locate package" })).toBe("E: Unable to locate package");
    expect(toolFailureDetail(expiredToolResult("r", "a", "no answer"))).toBe("no answer");
    // the agent's error AND apt's real cause
    expect(toolFailureDetail({ ...expiredToolResult("r", "a", "fail2ban failed: exit status 100"), output_tail: "Reading package lists...\nE: Unable to locate package fail2ban\n" })).toBe(
      "fail2ban failed: exit status 100 — E: Unable to locate package fail2ban",
    );
    expect(toolFailureDetail({ ...expiredToolResult("r", "a", "x: E: boom"), output_tail: "E: boom" })).toBe("x: E: boom");
    expect(expiredToolResult("r", "a", "x")).toMatchObject({ success: false, request_id: "r", action_id: "a" });
  });

  it("every locked action has a screen that follows it; no installer goes through the sync route any more", () => {
    const api = read("frontend/src/services/api.ts");
    for (const id of APT_LOCKED_ACTIONS) expect(api).not.toContain(`action_id: "${id}"`);
    expect(api).toContain("async startToolAction(");
    const screens: Record<string, string> = {
      "frontend/src/components/SecurityTab.tsx": "security.harden_fail2ban|security.enable_auto_updates",
      "frontend/src/components/LogShippingTab.tsx": "logs.install_shipper",
      "frontend/src/components/NodeExporterCard.tsx": "monitoring.install_node_exporter|monitoring.uninstall_node_exporter",
    };
    const covered = new Set<string>();
    for (const [file, ids] of Object.entries(screens)) {
      const src = read(file);
      expect(src).toContain("useToolTask(machineId,");
      expect(src).not.toMatch(/dispatchActionSync\([^)]*(install_node_exporter|uninstall_node_exporter)/s);
      for (const id of ids.split("|")) {
        expect(src).toContain(`"${id}"`);
        covered.add(id);
      }
    }
    expect([...covered].sort()).toEqual([...APT_LOCKED_ACTIONS].sort());

    const hook = read("frontend/src/hooks/useToolTask.ts");
    expect(hook).toContain('msg.type === "tool.result"');
    expect(hook).toContain("requestEventOwner(");
    expect(hook).toContain(".currentTask(machineId, TOOL_TASK_KIND)");
    expect(hook).toContain('msg.type === "task.updated"');

    // the handler tells the screens, after closing the task
    const handler = read("backend/src/websocket/handler.ts");
    expect(handler).toMatch(/relayLockedActionResponse\(machineId, payload, \{[^}]*broadcast: broadcastToDashboard/s);
  });

  it("the apt-busy message names the tool install kind (fr / en)", () => {
    for (const lang of ["fr", "en"]) {
      const pk = JSON.parse(read(`frontend/src/i18n/locales/${lang}/packages.json`));
      expect(pk.taskKinds.TOOL_INSTALL).toBeTruthy();
      expect(JSON.parse(read(`frontend/src/i18n/locales/${lang}/security.json`)).toasts.toolExpired).toBeTruthy();
      const ls = JSON.parse(read(`frontend/src/i18n/locales/${lang}/logShipping.json`)).install;
      expect(ls.running && ls.failed && ls.expired).toBeTruthy();
      expect(JSON.parse(read(`frontend/src/i18n/locales/${lang}/machineDetail.json`)).nodeExporter.expired).toBeTruthy();
    }
  });
});
