import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// BUGS-R0 2c — the generic action routes refuse the actions that run only as
// followed tasks (409 ACTION_REQUIRES_TASK + the route to use): nothing is sent.

const m = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  getUserFromRequest: () => ({ sub: "u1", role: "ADMIN" }),
}));
vi.mock("../../src/services/action-dispatcher.js", () => ({
  dispatchAction: async (_id: string, a: { action_id: string }) => {
    m.sent.push(a.action_id);
    return { success: true, requestId: "req_" + "0".repeat(32) };
  },
}));
vi.mock("../../src/services/action-response.js", () => ({ waitForResponse: async () => ({ ok: true }) }));
vi.mock("../../src/services/database.js", () => ({ prisma: {} }));
vi.mock("../../src/websocket/sessions.js", () => ({ getConnectedMachineIds: () => ["m1", "m2"] }));

import { actionRoutes } from "../../src/routes/actions.js";
import { TASK_MANAGED_ACTIONS, taskManagedRefusal } from "../../src/services/machine-tasks.js";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");

async function post(url: string, body: unknown) {
  const app = Fastify();
  await actionRoutes(app);
  const res = await app.inject({ method: "POST", url, payload: body as object });
  return { status: res.statusCode, body: res.json() };
}

beforeEach(() => {
  m.sent.length = 0;
});

describe("BUGS-R0 2c — task-managed actions are refused by the generic routes", () => {
  for (const [label, url, extra] of [
    ["sync", "/api/machines/m1/actions/sync", {}],
    ["async", "/api/machines/m1/actions", {}],
    ["batch", "/api/machines/actions/batch", { machine_ids: ["m1", "m2"] }],
  ] as const) {
    it(`${label}: security.audit → 409 ACTION_REQUIRES_TASK with the route to use, nothing sent`, async () => {
      const res = await post(url, { action_id: "security.audit", ...extra });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        success: false,
        code: "ACTION_REQUIRES_TASK",
        error: "'security.audit' runs as a followed task: use POST /api/machines/:id/security/audit",
        route: "POST /api/machines/:id/security/audit",
      });
      expect(m.sent).toEqual([]);
    });
  }

  it("other actions still go through (sync, async, batch)", async () => {
    expect((await post("/api/machines/m1/actions/sync", { action_id: "system.health_summary" })).status).toBe(200);
    expect((await post("/api/machines/m1/actions", { action_id: "service.list" })).status).toBe(200);
    expect((await post("/api/machines/actions/batch", { action_id: "service.list", machine_ids: ["m1"] })).status).toBe(200);
    expect(m.sent).toEqual(["system.health_summary", "service.list", "service.list"]);
  });

  it("the list: only known task kinds, each with its own route; lookalikes are not caught", () => {
    expect(Object.keys(TASK_MANAGED_ACTIONS)).toEqual([
      "security.audit",
      "system.package_list",
      "system.update",
      "system.update_security",
      "package.install",
      "package.remove",
      "apt.diagnose",
      "apt.repair",
      "system.restart_outdated_services",
    ]);
    expect(taskManagedRefusal("security.audit.progress")).toBeNull();
    expect(taskManagedRefusal("toString")).toBeNull();
    expect(taskManagedRefusal(undefined)).toBeNull();
    for (const { route } of Object.values(TASK_MANAGED_ACTIONS)) expect(route).toMatch(/^POST \/api\/machines\/:id\//);
  });

  for (const a of ["system.update", "system.update_security", "system.package_list"]) {
    it(`${a} is refused by the generic routes too`, async () => {
      const res = await post("/api/machines/m1/actions/sync", { action_id: a });
      expect(res.status).toBe(409);
      expect(res.body.route).toBe(TASK_MANAGED_ACTIONS[a].route);
      expect(m.sent).toEqual([]);
    });
  }
});
