import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2c-2 — the routes: /updates/check and /updates/apply start apt tasks
// (202, 409 + the running task, dispatch refusal); /api/bulk/dispatch turns a
// system update into ONE TASK PER MACHINE and skips a machine whose apt lock
// is held, with the reason. Never the raw action.

const m = vi.hoisted(() => ({
  started: [] as Array<{ machineId: string; actionId: string }>,
  raw: [] as string[],
  busy: new Set<string>(),
  refuse: false,
  user: { sub: "u1", role: "OPERATOR" },
}));
const RUNNING = (id: string) => ({
  id: "t-" + id, machineId: id, kind: "SYSTEM_UPDATE", lockKey: "apt", status: "RUNNING", requestId: "req_" + "b".repeat(32),
  userId: null, progress: 40, log: null, result: null, errorCode: null, error: null,
  startedAt: new Date("2026-12-10T10:00:00Z"), expiresAt: new Date("2026-12-10T11:00:00Z"), finishedAt: null,
});
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: async () => {} }));
vi.mock("../../src/services/task-dispatch.js", () => ({
  startTaskedAction: async (machineId: string, actionId: string) => {
    if (m.busy.has(machineId)) return { ok: false, reason: "busy", running: RUNNING(machineId) };
    if (m.refuse) return { ok: false, reason: "refused", refusal: { success: false, error: "Role READONLY cannot run " + actionId } };
    m.started.push({ machineId, actionId });
    return { ok: true, taskId: "task-" + machineId, requestId: "req_" + machineId.padEnd(32, "0") };
  },
}));
vi.mock("../../src/services/action-dispatcher.js", () => ({
  dispatchAction: async (_id: string, a: { action_id: string }) => {
    m.raw.push(a.action_id);
    return { success: true, requestId: "req_raw" };
  },
}));
vi.mock("../../src/services/action-response.js", () => ({ waitForResponse: async () => ({}), ActionTimeoutError: class extends Error {} }));
vi.mock("../../src/services/database.js", () => ({
  prisma: {
    machine: {
      findMany: async ({ where }: any) =>
        where.id.in.map((id: string) => ({ id, name: "srv-" + id, status: id === "off" ? "OFFLINE" : "ONLINE", isCritical: false })),
    },
  },
}));
vi.mock("../../src/websocket/sessions.js", () => ({ getAgentSession: () => ({ authenticated: true }), getConnectedMachineIds: () => [] }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { bulkRoutes } from "../../src/routes/bulk.js";
import { updatesRoutes } from "../../src/routes/updates.js";
import {
  isUpdateTaskKind,
  lastUpdateWorthShowing,
  runningAptTaskFrom,
  updateEventFromTask,
} from "../../../frontend/src/services/update-result";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
async function post(routes: (a: any) => Promise<void>, url: string, body?: unknown) {
  const app = Fastify();
  await routes(app);
  const res = await app.inject({ method: "POST", url, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.json() };
}

beforeEach(() => {
  m.started.length = 0;
  m.raw.length = 0;
  m.busy.clear();
  m.refuse = false;
  m.user = { sub: "u1", role: "OPERATOR" };
});

describe("BUGS-R0 2c-2 — updates routes", () => {
  it("apply: 202 + task; security_only picks system.update_security", async () => {
    const a = await post(updatesRoutes, "/api/machines/m1/updates/apply", { security_only: true });
    expect(a.status).toBe(202);
    expect(a.body).toMatchObject({ success: true, task_id: "task-m1" });
    expect(m.started).toEqual([{ machineId: "m1", actionId: "system.update_security" }]);
    await post(updatesRoutes, "/api/machines/m2/updates/apply", {});
    expect(m.started[1]).toEqual({ machineId: "m2", actionId: "system.update" });
  });

  it("apply / check while an apt task runs: 409 TASK_RUNNING + the running task (the panel follows it)", async () => {
    m.busy.add("m1");
    for (const url of ["/api/machines/m1/updates/apply", "/api/machines/m1/updates/check"]) {
      const r = await post(updatesRoutes, url, url.endsWith("apply") ? {} : undefined);
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: "TASK_RUNNING", task: { id: "t-m1", kind: "SYSTEM_UPDATE", status: "RUNNING", progress: 40 } });
    }
    expect(m.raw).toEqual([]);
  });

  it("a refused start (RBAC) is answered as the dispatch error", async () => {
    m.refuse = true;
    const r = await post(updatesRoutes, "/api/machines/m1/updates/apply", {});
    expect(r.status).toBe(400);
    expect(r.body.error).toContain("READONLY");
  });

  it("apply: unknown fields are dropped, no free argument reaches the action (fixed action, empty params)", async () => {
    const r = await post(updatesRoutes, "/api/machines/m1/updates/apply", { security_only: true, params: { x: 1 }, action_id: "script.execute" });
    expect(r.status).toBe(202);
    expect(m.started).toEqual([{ machineId: "m1", actionId: "system.update_security" }]);
    expect(read("backend/src/routes/updates.ts")).toContain("await startTaskedAction(id, actionId, {}, { sub: user?.sub, role: user?.role });");
  });
});

describe("BUGS-R0 2c-2 — bulk update = one task per machine", () => {
  it("each machine gets its own task; a machine with a running apt task is skipped with the reason; never the raw action", async () => {
    m.busy.add("m2");
    const r = await post(bulkRoutes, "/api/bulk/dispatch", { action_id: "system.update", machineIds: ["m1", "m2", "m3", "off"], mode: "sync" });
    expect(r.status).toBe(200);
    expect(r.body.mode).toBe("fire"); // never waits: each task is followed
    const by = Object.fromEntries(r.body.results.map((x: any) => [x.machineId, x]));
    expect(by.m1).toMatchObject({ success: true, taskId: "task-m1", async: true });
    expect(by.m3).toMatchObject({ success: true, taskId: "task-m3" });
    expect(by.m2).toMatchObject({ success: false, skipped: true, code: "TASK_RUNNING", runningTaskId: "t-m2" });
    expect(by.m2.error).toContain("SYSTEM_UPDATE");
    expect(by.off).toMatchObject({ skipped: true });
    expect(r.body.summary).toEqual({ total: 4, success: 2, failed: 0, skipped: 2 });
    expect(m.started.map((s) => s.machineId)).toEqual(["m1", "m3"]);
    expect(m.raw).toEqual([]);
  });

  it("other bulk actions still dispatch the raw action", async () => {
    const r = await post(bulkRoutes, "/api/bulk/dispatch", { action_id: "package.hold", params: { name: "x" }, machineIds: ["m1"], mode: "fire" });
    expect(r.status).toBe(200);
    expect(m.raw).toEqual(["package.hold"]);
    expect(m.started).toEqual([]);
  });

  it("the dashboard's batch dialog goes through /api/bulk/dispatch, can be closed while running, shows skipped machines", () => {
    const d = read("frontend/src/components/BatchUpdateDialog.tsx");
    expect(d).not.toContain("/api/machines/actions/batch");
    expect(d).toContain("await api.bulkDispatch({");
    expect(d).toContain('r.code === "TASK_RUNNING" ? t("skippedAptBusy")');
    expect(d).not.toMatch(/disabled=\{!allDone\}/);
    expect(d).toContain('t("closeWhileRunning")');
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/batchUpdate.json`));
      for (const k of ["skippedAptBusy", "resultWithSkipped", "closeKeepsRunning", "closeWhileRunning"]) expect(j[k], `${l}.${k}`).toBeTruthy();
    }
  });
});

describe("BUGS-R0 2c-2 — the Updates panel", () => {
  const task = { kind: "SYSTEM_UPDATE", status: "RUNNING", requestId: "req_x", finishedAt: null };
  it("409 TASK_RUNNING → the running apt task (check or update); anything else → null", () => {
    expect(runningAptTaskFrom({ status: 409, body: { code: "TASK_RUNNING", task } })).toEqual(task);
    expect(runningAptTaskFrom({ status: 409, body: { code: "TASK_RUNNING", task: { ...task, status: "FAILED" } } })).toBeNull();
    expect(runningAptTaskFrom({ status: 400, body: { code: "TASK_RUNNING", task } })).toBeNull();
    expect(isUpdateTaskKind("SYSTEM_UPDATE_SECURITY")).toBe(true);
    expect(isUpdateTaskKind("PACKAGE_CHECK")).toBe(false);
  });
  it("the last update's outcome is shown only when newer than the list", () => {
    expect(lastUpdateWorthShowing({ finishedAt: "2026-12-10T10:05:00Z" }, { finishedAt: "2026-12-10T10:00:00Z" })).toBe(true);
    expect(lastUpdateWorthShowing({ finishedAt: "2026-12-10T10:05:00Z" }, { finishedAt: "2026-12-10T10:06:00Z" })).toBe(false);
    expect(lastUpdateWorthShowing({ finishedAt: "2026-12-10T10:05:00Z" }, null)).toBe(true);
    expect(lastUpdateWorthShowing(null, null)).toBe(false);
  });
  it("a finished update task gives back the 3a event (code, dpkg); expired → null", () => {
    const failed = { kind: "SYSTEM_UPDATE", status: "FAILED", requestId: "r", finishedAt: "x", errorCode: "DPKG_FAILED", result: { success: false, code: "DPKG_FAILED", dpkg_incomplete: true, package_count: 0, error: "exit status 100", output_tail: "E: ..." } };
    expect(updateEventFromTask(failed)).toMatchObject({ success: false, code: "DPKG_FAILED", dpkg_incomplete: true, output_tail: "E: ..." });
    expect(updateEventFromTask({ ...failed, status: "SUCCEEDED", result: { success: true, package_count: 3, code: null } })).toMatchObject({ success: true, package_count: 3 });
    expect(updateEventFromTask({ ...failed, status: "EXPIRED" })).toBeNull();
  });
  it("wiring: opens on the last list + date, resumes a running update, 'Check again' starts a task, no raw apt action", () => {
    const p = read("frontend/src/components/UpdatePanel.tsx");
    expect(p).toContain("api.currentTask(machineId, APT_TASK_KINDS)");
    expect(p).toContain('api.latestTask(machineId, "PACKAGE_CHECK")');
    expect(p).toContain('api.latestTask(machineId, UPDATE_TASK_KINDS, "finished")');
    expect(p).toMatch(/if \(current && isUpdateTaskKind\(current\.kind\)\) \{\s*followUpdate\(current\);/);
    expect(p).toContain("await api.updatesCheck(machineId);");
    expect(p).toContain(".updatesApply(machineId, securityOnly)");
    expect(p).toContain('t("checkedAt", { date: formatDateTime(checkedAt, NO_SECONDS) })');
    expect(p).not.toMatch(/"system\.(update|update_security|package_list)"/);
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/updatePanel.json`));
      for (const k of ["recheck", "checkedAt", "resumed", "checkFailed", "checkTimeout", "aptBusy"]) expect(j[k], `${l}.${k}`).toBeTruthy();
      expect(j.result.expired).toBeTruthy();
    }
  });
});
