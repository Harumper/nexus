import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2d + 3b — the backend side of the new agent version: progress lines
// WITH their request id, the specialized installers under the apt lock
// (TOOL_INSTALL), the tool inventory, the Lynis codes, limits aligned with the
// agent's. DB parts: NEXUS_TEST_DATABASE_URL (CI: test-backend's PostgreSQL).

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return { sent: [] as Array<{ action: string; requestId?: string }>, user: { sub: "u1", role: "OPERATOR" } };
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: async () => {} }));
vi.mock("../../src/websocket/sessions.js", () => ({ getAgentSession: () => ({ authenticated: true }), getConnectedMachineIds: () => [] }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
vi.mock("../../src/services/action-dispatcher.js", async () => {
  const crypto = await import("node:crypto");
  return {
    newRequestId: () => `req_${crypto.randomBytes(16).toString("hex")}`,
    dispatchAction: async (_id: string, a: { action_id: string }, _u?: string, _r?: string, o?: { requestId?: string }) => {
      const requestId = o?.requestId ?? `req_${crypto.randomBytes(16).toString("hex")}`;
      m.sent.push({ action: a.action_id, requestId });
      return { success: true, requestId };
    },
  };
});

import { prisma } from "../../src/services/database.js";
import { actionRoutes } from "../../src/routes/actions.js";
import { bulkRoutes } from "../../src/routes/bulk.js";
import {
  APT_LOCKED_ACTIONS,
  TASK_RULES,
  _resetLiveTasksForTests,
  appendTaskProgressByRequest,
  finishTask,
  getCurrentTask,
  startTask,
} from "../../src/services/machine-tasks.js";
import { relayLockedActionResponse } from "../../src/services/locked-action.js";
import { parseToolsInventory, recordToolsInventory } from "../../src/services/machine-tools.js";
import { classifySecurityAuditError } from "../../src/services/security-audit-relay.js";
import { MSG_TYPES } from "../../src/websocket/protocol.js";
import { AGENT_AUDIT_LIMIT_MS, AUDIT_ERROR_CODES } from "../../../frontend/src/services/security-audit";
import { requestIds } from "../helpers/request-id.js";

const URL = process.env.NEXUS_TEST_DATABASE_URL;
const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const M = "m-2d-1";
const M2 = "m-2d-2";
const rid = requestIds();

async function post(routes: (a: any) => Promise<void>, url: string, body: unknown) {
  const app = Fastify();
  await routes(app);
  const res = await app.inject({ method: "POST", url, payload: body as object });
  return { status: res.statusCode, body: res.json() };
}

describe.skipIf(!URL)("BUGS-R0 2d/3b — on a real PostgreSQL", () => {
  beforeAll(async () => {
    for (const id of [M, M2]) {
      await prisma.machine.upsert({ where: { id }, create: { id, name: id, status: "ONLINE" }, update: { status: "ONLINE" } });
    }
  });
  afterAll(async () => {
    await prisma.machine.deleteMany({ where: { id: { in: [M, M2] } } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.machineTask.deleteMany({ where: { machineId: { in: [M, M2] } } });
    await prisma.machineTool.deleteMany({ where: { machineId: { in: [M, M2] } } });
    _resetLiveTasksForTests();
    m.sent.length = 0;
  });

  it("a progress line WITH its request id goes to that task — not to another running task, not from another machine", async () => {
    const audit = await startTask(M, "SECURITY_AUDIT", rid(), "u", prisma);
    const update = await startTask(M, "SYSTEM_UPDATE", rid(), "u", prisma);
    expect(await appendTaskProgressByRequest(M, update.requestId, "Setting up libc6", 42, prisma)).toEqual({ taskId: update.id, fresh: true });
    expect(await appendTaskProgressByRequest(M, audit.requestId, "[+] Boot and services", 10, prisma)).toEqual({ taskId: audit.id, fresh: true });
    expect(await appendTaskProgressByRequest(M2, update.requestId, "forged from another machine", 99, prisma)).toBeNull();
    expect(await appendTaskProgressByRequest(M, rid(), "unknown request", 1, prisma)).toBeNull();
    const cur = await getCurrentTask(M, "SYSTEM_UPDATE", prisma);
    expect(cur?.log).toEqual(["Setting up libc6"]);
    expect(cur?.progress).toBe(42);
  });

  it("an installer (fail2ban) during a system update: 409 TASK_RUNNING, nothing sent; free → a TOOL_INSTALL task closed by the answer", async () => {
    await startTask(M, "SYSTEM_UPDATE", rid(), "u", prisma);
    const busy = await post(actionRoutes, `/api/machines/${M}/actions/sync`, { action_id: "security.harden_fail2ban", params: {}, timeout: 1000 });
    expect(busy.status).toBe(409);
    expect(busy.body).toMatchObject({ code: "TASK_RUNNING", task: { kind: "SYSTEM_UPDATE" } });
    expect(m.sent).toEqual([]);

    await prisma.machineTask.deleteMany({ where: { machineId: M } });
    _resetLiveTasksForTests();
    const fire = await post(actionRoutes, `/api/machines/${M}/actions`, { action_id: "monitoring.install_node_exporter", params: {} });
    expect(fire.status).toBe(200);
    const task = await prisma.machineTask.findUniqueOrThrow({ where: { requestId: fire.body.request_id } });
    expect(task).toMatchObject({ kind: "TOOL_INSTALL", lockKey: "apt", status: "RUNNING", params: { action_id: "monitoring.install_node_exporter" } });
    // a package install now waits for it
    const again = await post(actionRoutes, `/api/machines/${M}/actions`, { action_id: "logs.install_shipper", params: {} });
    expect(again.status).toBe(409);
    const told: any[] = [];
    await relayLockedActionResponse(M, { request_id: fire.body.request_id, action_id: "monitoring.install_node_exporter", success: false, error: "node exporter install failed: E: boom", data: { success: false, output: "a\nE: boom\n", installed: false } }, {
      finishTask: (r, o) => finishTask(r, o, prisma),
      broadcast: (msg) => told.push(msg),
    });
    expect(await prisma.machineTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({ status: "FAILED", errorCode: "ACTION_FAILED" });
    // the screens get the REAL outcome over WS, with the request id, without the full output
    expect(told).toEqual([{
      type: "tool.result",
      machine_id: M,
      data: { request_id: fire.body.request_id, task_id: task.id, action_id: "monitoring.install_node_exporter", success: false, error: "node exporter install failed: E: boom", data: { success: false, installed: false }, output_tail: "a\nE: boom" },
    }]);
    // another action's answer: nothing closed, nothing told
    await relayLockedActionResponse(M, { request_id: rid(), action_id: "package.install", success: true }, { finishTask: () => { throw new Error("closed"); }, broadcast: (msg) => told.push(msg) });
    expect(told).toHaveLength(1);
  });

  it("bulk logs.install_shipper: one TOOL_INSTALL task per machine; a machine under an update is skipped with the reason", async () => {
    await startTask(M2, "SYSTEM_UPDATE", rid(), "u", prisma);
    m.user = { sub: "admin", role: "ADMIN" };
    const r = await post(bulkRoutes, "/api/bulk/dispatch", { action_id: "logs.install_shipper", params: {}, machineIds: [M, M2] });
    m.user = { sub: "u1", role: "OPERATOR" };
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.machineId, x]));
    expect(by[M]).toMatchObject({ success: true, async: true });
    expect(by[M2]).toMatchObject({ skipped: true, code: "TASK_RUNNING" });
    expect(m.sent.map((s) => s.action)).toEqual(["logs.install_shipper"]);
  });

  it("the tool inventory feeds the known state (MachineTool)", async () => {
    const count = await recordToolsInventory(M, {
      tools: {
        lynis: { installed: true, version: "3.0.9-1", path: "/usr/sbin/lynis" },
        fail2ban: { installed: false },
        evil: { installed: true, version: "1", path: "/x" },
      },
    }, prisma);
    expect(count).toBe(2);
    const tools = await prisma.machineTool.findMany({ where: { machineId: M }, orderBy: { name: "asc" } });
    expect(tools.map((t) => [t.name, t.installed, t.version, t.path, t.source])).toEqual([
      ["fail2ban", false, null, null, "INVENTORY"],
      ["lynis", true, "3.0.9-1", "/usr/sbin/lynis", "INVENTORY"],
    ]);
  });
});

describe("BUGS-R0 2d/3b — rules", () => {
  it("inventory: only known tools, bounded and well-formed values", () => {
    expect(parseToolsInventory(null)).toEqual([]);
    expect(parseToolsInventory({ tools: { lynis: { installed: true, version: "1;rm -rf /", path: "relative/x" } } })).toEqual([
      { name: "lynis", installed: true, version: null, path: null },
    ]);
    expect(parseToolsInventory({ tools: { lynis: { installed: true, version: "3.0.9", path: "/../etc" } } })[0].path).toBeNull();
    expect(parseToolsInventory({ tools: { lynis: { installed: "yes" } } })).toEqual([]);
  });

  it("Lynis: 'audit already running' and 'stale sudoers' are distinct codes (0.3.0's messages still map)", () => {
    expect(classifySecurityAuditError("AUDIT_RUNNING: a Lynis audit is already running on this machine").code).toBe("AUDIT_RUNNING");
    expect(classifySecurityAuditError("SUDOERS_OUTDATED: Lynis could not run: sudo refused").code).toBe("SUDOERS_OUTDATED");
    expect(classifySecurityAuditError("Lynis could not run (insufficient sudo rights? stale sudoers…)").code).toBe("LYNIS_CANNOT_RUN");
    expect(classifySecurityAuditError("Lynis audit interrupted: timeout (20m0s) exceeded").code).toBe("LYNIS_TIMEOUT");
    expect(AUDIT_ERROR_CODES).toEqual(expect.arrayContaining(["AUDIT_RUNNING", "SUDOERS_OUTDATED"]));
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/security.json`));
      expect(j.auditDialog.errors.AUDIT_RUNNING).toBeTruthy();
      expect(j.auditDialog.errors.SUDOERS_OUTDATED).toBeTruthy();
    }
  });

  it("limits: the backend's task expiry = the agent's limit + margin (Lynis 20 min, units' RuntimeMaxSec + 5 min)", () => {
    const go = read("agent/internal/actions/security_audit.go");
    const lynisMin = Number(go.match(/lynisTimeout\s*=\s*(\d+) \* time\.Minute/)![1]);
    expect(lynisMin).toBe(20);
    expect(AGENT_AUDIT_LIMIT_MS).toBe(lynisMin * 60_000);
    expect(TASK_RULES.SECURITY_AUDIT.maxMs).toBe((lynisMin + 1) * 60_000);
    const task = read("agent/internal/privhelper/task.go");
    const secs = (t: string) => {
      const mm = task.match(new RegExp(`"${t}":\\s*([0-9* ]+),`));
      return mm![1].split("*").map((x) => Number(x.trim())).reduce((a, b) => a * b, 1);
    };
    expect(TASK_RULES.SYSTEM_UPDATE.maxMs).toBe((secs("apt-upgrade") + 300) * 1000);
    expect(TASK_RULES.SYSTEM_UPDATE_SECURITY.maxMs).toBe((secs("apt-security") + 300) * 1000);
    expect(TASK_RULES.PACKAGE_INSTALL.maxMs).toBe((secs("pkg-install") + 300) * 1000);
    expect(TASK_RULES.PACKAGE_REMOVE.maxMs).toBe((secs("pkg-remove") + 300) * 1000);
    for (const t of ["install_node_exporter", "install_shipper", "harden_fail2ban", "enable_auto_updates"]) {
      expect(TASK_RULES.TOOL_INSTALL.maxMs, t).toBe((secs(t) + 300) * 1000);
    }
  });

  it("the 4 specialized installers (+ the node exporter removal) take the apt lock; each has a transient task type in the agent", () => {
    expect([...APT_LOCKED_ACTIONS].sort()).toEqual([
      "logs.install_shipper",
      "monitoring.install_node_exporter",
      "monitoring.uninstall_node_exporter",
      "security.enable_auto_updates",
      "security.harden_fail2ban",
    ]);
    const tasks = read("agent/internal/actions/tasks.go");
    for (const [typ, action] of [
      ["install_node_exporter", "monitoring.install_node_exporter"],
      ["install_shipper", "logs.install_shipper"],
      ["harden_fail2ban", "security.harden_fail2ban"],
      ["enable_auto_updates", "security.enable_auto_updates"],
    ]) {
      expect(tasks).toContain(`case "${typ}":\n\t\treturn "${action}"`);
    }
    // the node exporter removal is a pkg-remove task (dpkg outside the agent's
    // sandbox), re-attached as ITS action after an agent restart
    const ne = read("agent/internal/actions/node_exporter.go");
    expect(ne).toContain('RunTask(rid, a.ID(), "pkg-remove", []string{nodeExporterPackage})');
    expect(ne).not.toMatch(/"privhelper", "pkg"/);
    expect(tasks).toContain('"pkg-remove": {"monitoring.uninstall_node_exporter"}');
  });

  it("the agent's message types match the backend's", () => {
    const msgs = read("agent/internal/transport/messages.go");
    expect(msgs).toContain(`TypeTaskProgress         = "${MSG_TYPES.TASK_PROGRESS}"`);
    expect(msgs).toContain(`TypeToolsInventory       = "${MSG_TYPES.TOOLS_INVENTORY}"`);
    const main = read("agent/cmd/nexus-agent/main.go");
    // every progress line carries its request id
    // NUM-LOG: the message is built first (+ its offset), then sent with its request id
    expect(main).toMatch(/msg := map\[string\]interface\{\}\{\s*"request_id": requestID,[\s\S]*?client\.SendSigned\(typ, requestID, msg\)/);
    expect(main).toMatch(/client\.SendSigned\(transport\.TypeSecurityProgress, requestID, map\[string\]interface\{\}\{\s*"request_id": requestID,/);
    // a failure is success:false WITH its data, and logged
    expect(main).toContain("sendActionResponse(client, request.RequestID, request.ActionID, false, f.Data, f.Msg)");
    expect(main).toContain('log.Printf("[Agent] Action %s (request_id=%s) FAILED: %v"');
  });

  it("sudoers: the lines made useless by the transient tasks are gone; scripts = a root-owned opt-in marker, no bash line", () => {
    const s = read("scripts/install-agent.sh");
    for (const gone of ["apt-get upgrade -y -q", "unattended-upgrades --minimal_upgrade_steps", "NOPASSWD: /usr/sbin/sysctl", "NOPASSWD: /bin/bash", "nexus-script-*.sh"]) {
      expect(s, gone).not.toContain(gone);
    }
    expect(s).toContain('install -m 0644 -o root -g root /dev/null "$REMOTE_SCRIPT_MARKER"');
    expect(s).toContain('rm -f "$REMOTE_SCRIPT_MARKER"');
    expect(s).not.toMatch(/NOPASSWD:.*systemd-run/);
    // the sudoers hash is the agent's job, not an init() of every privhelper call
    const sud = read("agent/internal/actions/agent_sudoers.go");
    expect(sud).not.toMatch(/func init\(\) \{\s*cachedSudoersHash/);
    expect(sud).toContain("sudoersHashEvery  = 6 * time.Hour");
  });
});
