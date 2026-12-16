import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2c — package.install / package.remove are PACKAGE_INSTALL /
// PACKAGE_REMOVE tasks under the apt lock (the Lynis install of 2b included).
// Real routes, real services, a REAL PostgreSQL (NEXUS_TEST_DATABASE_URL):
// only the agent and auth are fakes.

const m = vi.hoisted(() => {
  // the app's prisma client (services/database.ts) uses the test database
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return { sent: [] as Array<{ action: string; params: any; requestId?: string }>, user: { sub: "u1", role: "OPERATOR" } as { sub: string; role: string } };
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireOperator: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: async () => {} }));
vi.mock("../../src/websocket/sessions.js", () => ({ getAgentSession: () => ({ authenticated: true }), getConnectedMachineIds: () => [] }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
// The agent: records what is sent (RBAC as dispatchAction does it).
vi.mock("../../src/services/action-dispatcher.js", async () => {
  const crypto = await import("node:crypto");
  return {
    newRequestId: () => `req_${crypto.randomBytes(16).toString("hex")}`,
    dispatchAction: async (_id: string, a: { action_id: string; params?: any }, _u?: string, role?: string, o?: { requestId?: string }) => {
      if (role === "READONLY" && a.action_id.startsWith("package.")) return { success: false, error: `Role READONLY cannot run ${a.action_id}` };
      m.sent.push({ action: a.action_id, params: a.params, requestId: o?.requestId });
      return { success: true, requestId: o?.requestId ?? "req_x" };
    },
  };
});

import { prisma } from "../../src/services/database.js";
import { packageTaskRoutes } from "../../src/routes/packages-tasks.js";
import { securityRoutes } from "../../src/routes/security.js";
import { bulkRoutes } from "../../src/routes/bulk.js";
import { _resetLiveTasksForTests, finishTask, startTask } from "../../src/services/machine-tasks.js";
import { relayPackageResponse, classifyPackageResponse } from "../../src/services/package-task-relay.js";
import { taskParams } from "../../src/services/task-dispatch.js";
import { busyAptKind, packageFailureKey, taskPackages } from "../../../frontend/src/services/package-task";
import { requestIds } from "../helpers/request-id.js";

const URL = process.env.NEXUS_TEST_DATABASE_URL;
const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const M = "m-pkg-1";
const rid = requestIds();

async function post(routes: (a: any) => Promise<void>, url: string, body?: unknown) {
  const app = Fastify();
  await routes(app);
  const res = await app.inject({ method: "POST", url, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.json() };
}

describe.skipIf(!URL)("BUGS-R0 2c — package tasks on a real PostgreSQL", () => {
  beforeAll(async () => {
    await prisma.machine.upsert({ where: { id: M }, create: { id: M, name: "pkg-test", status: "ONLINE" }, update: { status: "ONLINE" } });
    await prisma.machine.upsert({ where: { id: "m-pkg-2" }, create: { id: "m-pkg-2", name: "pkg-test-2", status: "ONLINE" }, update: { status: "ONLINE" } });
  });
  afterAll(async () => {
    await prisma.machine.deleteMany({ where: { id: { in: [M, "m-pkg-2"] } } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.machineTask.deleteMany({ where: { machineId: { in: [M, "m-pkg-2"] } } });
    _resetLiveTasksForTests();
    m.sent.length = 0;
    m.user = { sub: "u1", role: "OPERATOR" };
  });

  it("an install during a system update is refused: 409 TASK_RUNNING + the running update, nothing sent", async () => {
    const upd = await startTask(M, "SYSTEM_UPDATE", rid(), "u9", prisma);
    const r = await post(packageTaskRoutes, `/api/machines/${M}/packages/install`, { packages: ["htop"] });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "TASK_RUNNING", task: { id: upd.id, kind: "SYSTEM_UPDATE", status: "RUNNING" } });
    const rm = await post(packageTaskRoutes, `/api/machines/${M}/packages/remove`, { packages: ["htop"] });
    expect(rm.status).toBe(409);
    expect(m.sent).toEqual([]);
    expect(await prisma.machineTask.count({ where: { machineId: M } })).toBe(1);
  });

  it("the Lynis install (2b) too: 409 during an update, nothing sent", async () => {
    await startTask(M, "SYSTEM_UPDATE_SECURITY", rid(), "u9", prisma);
    const r = await post(securityRoutes, `/api/machines/${M}/security/lynis/install`);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "TASK_RUNNING", task: { kind: "SYSTEM_UPDATE_SECURITY" } });
    expect(m.sent).toEqual([]);
  });

  it("an install is a PACKAGE_INSTALL task (params kept, same request_id sent); it holds the apt lock until the agent answers", async () => {
    const r = await post(packageTaskRoutes, `/api/machines/${M}/packages/install`, { packages: ["htop", "htop", "jq"] });
    expect(r.status).toBe(202);
    expect(m.sent).toEqual([{ action: "package.install", params: { packages: ["htop", "jq"] }, requestId: r.body.request_id }]);
    const task = await prisma.machineTask.findUniqueOrThrow({ where: { id: r.body.task_id } });
    expect(task).toMatchObject({ kind: "PACKAGE_INSTALL", lockKey: "apt", status: "RUNNING", params: { packages: ["htop", "jq"] } });
    // an update now waits for it
    expect((await post(packageTaskRoutes, `/api/machines/${M}/packages/remove`, { packages: ["jq"] })).status).toBe(409);
    // agent 0.3.0's answer: apt's outcome in data.success
    const sent: any[] = [];
    const out = await relayPackageResponse(M, { action_id: "package.install", request_id: r.body.request_id, success: true, data: { success: true, output: "Setting up htop (3.3.0-4build1) ...\n", packages: ["htop", "jq"] } }, {
      broadcast: (x) => sent.push(x), finishTask: (q, o) => finishTask(q, o, prisma),
    });
    expect(out?.success).toBe(true);
    expect(await prisma.machineTask.findUniqueOrThrow({ where: { id: r.body.task_id } })).toMatchObject({ status: "SUCCEEDED", result: { success: true, packages: ["htop", "jq"] } });
    expect(sent[0]).toMatchObject({ type: "package.result", data: { request_id: r.body.request_id, task_id: r.body.task_id, success: true } });
    // lock free
    expect((await post(packageTaskRoutes, `/api/machines/${M}/packages/remove`, { packages: ["jq"] })).status).toBe(202);
  });

  it("apt failed but agent 0.3.0 said success:true → the task is FAILED with its code (no more false 'installed')", async () => {
    const r = await post(packageTaskRoutes, `/api/machines/${M}/packages/install`, { packages: ["nosuchpkg"] });
    await relayPackageResponse(M, { action_id: "package.install", request_id: r.body.request_id, success: true, data: { success: false, output: "E: Unable to locate package nosuchpkg\n", packages: ["nosuchpkg"] } }, {
      broadcast: () => {}, finishTask: (q, o) => finishTask(q, o, prisma),
    });
    expect(await prisma.machineTask.findUniqueOrThrow({ where: { id: r.body.task_id } })).toMatchObject({ status: "FAILED", errorCode: "PACKAGE_NOT_FOUND" });
  });

  it("invalid params → 400 INVALID_PARAMS, no task; READONLY → refused, no task", async () => {
    for (const body of [{ packages: [] }, { packages: ["-oDpkg::x"] }, { packages: ["ok"], extra: 1 }, { name: "htop" }, {}]) {
      const r = await post(packageTaskRoutes, `/api/machines/${M}/packages/install`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.code).toBe("INVALID_PARAMS");
    }
    m.user = { sub: "u2", role: "READONLY" };
    const ro = await post(packageTaskRoutes, `/api/machines/${M}/packages/install`, { packages: ["htop"] });
    expect(ro.status).toBe(400);
    expect(ro.body.error).toContain("READONLY");
    expect(m.sent).toEqual([]);
    expect(await prisma.machineTask.count({ where: { machineId: M } })).toBe(0);
  });

  it("bulk install = one PACKAGE_INSTALL task per machine; a machine under an update is skipped with the reason", async () => {
    await startTask("m-pkg-2", "SYSTEM_UPDATE", rid(), "u9", prisma);
    m.user = { sub: "admin", role: "ADMIN" };
    const r = await post(bulkRoutes, "/api/bulk/dispatch", { action_id: "package.install", params: { packages: ["htop"] }, machineIds: [M, "m-pkg-2"] });
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.machineId, x]));
    expect(by[M]).toMatchObject({ success: true, async: true });
    expect(by["m-pkg-2"]).toMatchObject({ skipped: true, code: "TASK_RUNNING" });
    expect(by["m-pkg-2"].error).toContain("SYSTEM_UPDATE");
    expect(m.sent.map((s) => s.action)).toEqual(["package.install"]);
  });
});

describe("BUGS-R0 2c — package task rules", () => {
  it("params: only `packages`, Debian names, deduplicated, at most 50; other task actions take none", () => {
    expect(taskParams("package.install", { packages: ["a", "a", "lib+x.y-1"] })).toEqual({ ok: true, params: { packages: ["a", "lib+x.y-1"] } });
    expect(taskParams("package.remove", { packages: ["Bad"] }).ok).toBe(false);
    expect(taskParams("package.remove", { packages: Array.from({ length: 51 }, (_, i) => `p${i}`) }).ok).toBe(false);
    expect(taskParams("system.update", { x: 1 }).ok).toBe(false);
    expect(taskParams("system.update", {})).toEqual({ ok: true, params: {} });
  });
  it("outcome classification from apt's output (agent 0.3.0)", () => {
    expect(classifyPackageResponse({ success: true, data: { success: false, output: "E: Could not get lock /var/lib/dpkg/lock-frontend" } }).code).toBe("APT_LOCKED");
    expect(classifyPackageResponse({ success: true, data: { success: false, output: "E: Package 'x' has no installation candidate" } }).code).toBe("PACKAGE_NOT_FOUND");
    expect(classifyPackageResponse({ success: false, error: "boom" })).toMatchObject({ success: false, code: "PACKAGE_FAILED", error: "boom" });
    expect(classifyPackageResponse({ success: true, data: { success: true } })).toMatchObject({ success: true, code: null });
  });
  it("UI helpers: failure keys, the packages of a running task, the busy apt task's kind", () => {
    expect(packageFailureKey("APT_LOCKED")).toBe("errors.APT_LOCKED");
    expect(packageFailureKey("weird")).toBe("errors.PACKAGE_FAILED");
    expect(taskPackages({ params: { packages: ["htop", 3] } })).toEqual(["htop"]);
    expect(taskPackages({ params: null })).toEqual([]);
    expect(busyAptKind({ status: 409, body: { code: "TASK_RUNNING", task: { kind: "SYSTEM_UPDATE" } } })).toBe("SYSTEM_UPDATE");
    expect(busyAptKind({ status: 400, body: {} })).toBeNull();
  });
  it("wiring: handler closes package tasks BEFORE resolving waiters; screens use the task routes; bulk sends `packages`", () => {
    const h = read("backend/src/websocket/handler.ts");
    const fn = h.slice(h.indexOf("async function handleActionResponse("));
    expect(fn.indexOf("await relayPackageResponse(machineId, payload, {")).toBeLessThan(fn.indexOf("resolveResponse(payload.request_id, payload);"));
    const api = read("frontend/src/services/api.ts");
    expect(api).toContain("`/machines/${machineId}/packages/install`");
    expect(api).toContain("`/machines/${machineId}/packages/remove`");
    expect(api).not.toMatch(/action_id: "package\\.(install|remove)"/);
    const tab = read("frontend/src/components/PackagesTab.tsx");
    expect(tab).toMatch(/api\s*\.currentTask\(machineId, PACKAGE_TASK_KINDS\)/);
    expect(tab).toContain('if (msg.type === "package.result") finish(msg.data as PackageResultEvent);');
    // unmount / machine change: the old instance stops following (no second toast on resume)
    const resume = tab.slice(tab.indexOf("// Coming back:"), tab.indexOf("}, [machineId]);"));
    expect(resume).toMatch(/return \(\) => \{[^}]*followGenRef\.current\+\+;[^}]*jobRef\.current = null;[^}]*requestIdRef\.current = null;/s);
    expect(tab).toMatch(/await api\.removePackage\(machineId, name\);\s*if \(gen !== followGenRef\.current\) return;/);
    expect(read("frontend/src/components/BulkActionDialog.tsx")).toContain('if (actionId === "package.install" || actionId === "package.remove") params.packages = [paramValue.trim()];');
    expect(read("backend/src/services/lynis-ops-deps.ts")).toContain('startTaskedAction(machineId, "package.install", { packages: ["lynis"] }, user)');
    expect(read("backend/prisma/migrations/20261210160000_machine_task_params/migration.sql")).toContain('ALTER TABLE "MachineTask" ADD COLUMN "params" JSONB;');
  });
});
