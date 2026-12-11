import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// SEC-CRIT — critical-machine protection. Every path that can reach the agent
// with a protected action is exercised through the REAL routes and services
// (only the DB, the agent session and auth are stubbed): the refusal happens
// before any task is recorded and before anything is sent.

const m = vi.hoisted(() => ({
  machines: {
    crit: { id: "crit", name: "crit", status: "ONLINE", isCritical: true, backendPrivateKey: "k", agentVersion: "0.4.0" },
    norm: { id: "norm", name: "norm", status: "ONLINE", isCritical: false, backendPrivateKey: "k", agentVersion: "0.4.0" },
  } as Record<string, any>,
  startTask: [] as string[],
  user: { sub: "u1", role: "ADMIN" },
}));
vi.mock("../../src/middleware/auth.js", () => ({
  requireAuth: async () => {},
  requireAdmin: async () => {},
  requireOperator: async () => {},
  getUserFromRequest: () => m.user,
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: async () => {} }));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));
vi.mock("../../src/websocket/sessions.js", () => ({
  getAgentSession: () => ({ authenticated: true, established: true, sessionKey: Buffer.alloc(32) }),
  getConnectedMachineIds: () => Object.keys(m.machines),
}));
vi.mock("../../src/services/database.js", () => ({
  prisma: {
    machine: {
      findUnique: async ({ where }: any) => m.machines[where.id] ?? null,
      findMany: async ({ where }: any) => Object.values(m.machines).filter((x: any) => !where?.id?.in || where.id.in.includes(x.id)),
    },
    machineGroupMember: { findMany: async () => [] },
  },
}));
vi.mock("../../src/services/machine-tasks.js", async (orig) => {
  const real = await orig<typeof import("../../src/services/machine-tasks.js")>();
  return {
    ...real,
    startTask: async (machineId: string, kind: string) => {
      m.startTask.push(`${machineId}:${kind}`);
      return { id: "t1" };
    },
    discardTask: async () => {},
  };
});

import {
  checkCriticalProtection,
  criticalPackageHits,
  serviceBase,
  CRITICAL_RULES,
  CRITICAL_PACKAGE_NAMES,
} from "../../src/services/machine-protection.js";
import { startTaskedAction } from "../../src/services/task-dispatch.js";
import { startLockedAction } from "../../src/services/locked-action.js";
import { dispatchAction } from "../../src/services/action-dispatcher.js";
import { TASK_MANAGED_ACTIONS, APT_LOCKED_ACTIONS } from "../../src/services/machine-tasks.js";
import { actionRoutes } from "../../src/routes/actions.js";
import { bulkRoutes, BULK_ALLOWED_ACTIONS } from "../../src/routes/bulk.js";
import { packageTaskRoutes } from "../../src/routes/packages-tasks.js";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");

describe("SEC-CRIT — the rule itself", () => {
  const remove = (packages: unknown, critical = true) => checkCriticalProtection(critical, "package.remove", { packages });

  it("package.remove reads the WHOLE list and refuses if ONE package is critical", () => {
    expect(remove(["curl", "jq"]).allowed).toBe(true);
    const r = remove(["curl", "openssh-server", "jq"]);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("openssh-server");
    expect(remove("docker-ce").allowed).toBe(false); // the agent also accepts a string
    expect(checkCriticalProtection(true, "package.remove", { name: "sudo" }).allowed).toBe(false); // legacy field
    expect(remove(["openssh-server"], false).allowed).toBe(true); // not a critical machine
  });

  it("…as apt reads a name: arch, version, release, trailing '-', unanchored regex (apt 2.8)", () => {
    for (const n of ["openssh-server:amd64", "openssh-server=1:9.6p1", "nginx/noble", "nginx-", "OpenSSH-Server", "ssh.", "o.enssh-s.rver", "docker.i."]) {
      expect(remove([n]).allowed, n).toBe(false);
    }
    expect(criticalPackageHits("ssh.").sort()).toEqual(["openssh-client", "openssh-server"]);
    for (const n of ["python3.12", "libc6", "g++", "openssh-sftp-server", "nginx-extras"]) expect(remove([n]).allowed, n).toBe(true);
  });

  it("services: the unit systemd acts on — .service/.socket, @instance, case", () => {
    for (const u of ["ssh", "sshd.service", "ssh.socket", "postgresql@16-main.service", "Docker", "docker.socket", "containerd"]) {
      expect(checkCriticalProtection(true, "system.service_stop", { service: u }).allowed, u).toBe(false);
      expect(checkCriticalProtection(true, "system.service_restart", { service: u }).allowed, u).toBe(false);
    }
    expect(serviceBase("postgresql@16-main.service")).toBe("postgresql");
    expect(checkCriticalProtection(true, "system.service_stop", { service: "cron" }).allowed).toBe(true);
    expect(checkCriticalProtection(true, "system.service_start", { service: "ssh" }).allowed).toBe(true);
    expect(checkCriticalProtection(true, "system.reboot").allowed).toBe(false);
  });

  it("every task type and every bulk action has its protection DECLARED (a new one fails here)", () => {
    const go = read("agent/internal/actions/tasks.go");
    const fn = go.slice(go.indexOf("func taskActionID"), go.indexOf("\n}\n", go.indexOf("func taskActionID")));
    const goTypes = Object.keys(
      Object.fromEntries([...read("agent/internal/privhelper/task.go").matchAll(/^\s+"([a-z_-]+)":\s+[\d*\s]+,/gm)].map((x) => [x[1], 1])),
    );
    // every privhelper task type is mapped to an action…
    for (const t of goTypes) expect(fn, `task type ${t} not mapped in taskActionID`).toContain(`case "${t}":`);
    const goActions = [...fn.matchAll(/return "([a-z_.]+)"/g)].map((x) => x[1]);
    const overrides = [...go.slice(go.indexOf("var taskActionOverrides")).split("\n}")[0].matchAll(/"([a-z_.]+\.[a-z_.]+)"/g)].map((x) => x[1]);
    const mustDeclare = new Set([...goActions, ...overrides, ...Object.keys(TASK_MANAGED_ACTIONS), ...APT_LOCKED_ACTIONS, ...BULK_ALLOWED_ACTIONS]);
    expect(goActions.length).toBeGreaterThanOrEqual(10); // sanity: the switch was parsed
    for (const a of mustDeclare) expect(CRITICAL_RULES[a], `no critical-machine protection declared for ${a}`).toBeDefined();
    for (const [a, r] of Object.entries(CRITICAL_RULES)) if (r.kind === "none") expect(r.why.length, a).toBeGreaterThan(5);
    expect(CRITICAL_PACKAGE_NAMES.has("openssh-server")).toBe(true);
  });
});

describe("SEC-CRIT — refused on every path, before any task", () => {
  let app: FastifyInstance;
  beforeAll(async () => {
    app = Fastify();
    await app.register(actionRoutes);
    await app.register(bulkRoutes);
    await app.register(packageTaskRoutes);
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    m.startTask = [];
    m.user = { sub: "u1", role: "ADMIN" };
  });
  const post = (url: string, payload: unknown) => app.inject({ method: "POST", url, payload: payload as any });

  it("task route POST /packages/remove: 400 CRITICAL_PROTECTED, no task recorded", async () => {
    for (const packages of [["curl", "openssh-server"], ["ssh."], ["sudo-"], ["o.enssh-s.rver"]]) {
      const r = await post("/api/machines/crit/packages/remove", { packages });
      expect(r.statusCode, JSON.stringify(packages) + r.body).toBe(400);
      expect(r.json(), r.body).toMatchObject({ code: "CRITICAL_PROTECTED" });
    }
    // an arch suffix never even reaches the check: refused as an invalid name
    expect((await post("/api/machines/crit/packages/remove", { packages: ["sudo:amd64"] })).json().code).toBe("INVALID_PARAMS");
    expect(m.startTask).toEqual([]);
  });

  it("bulk dispatch: package.remove (task per machine), service stop/restart, reboot — the critical machine refused", async () => {
    for (const [action_id, params] of [
      ["package.remove", { packages: ["jq", "nginx"] }],
      ["system.service_stop", { service: "ssh.socket" }],
      ["system.service_restart", { service: "postgresql@16-main.service" }],
      ["system.reboot", {}],
    ] as const) {
      const r = await post("/api/bulk/dispatch", { action_id, params, machineIds: ["crit"], mode: "fire" });
      expect(r.statusCode).toBe(200);
      const row = r.json().results.find((x: any) => x.machineId === "crit");
      expect(row, action_id).toMatchObject({ success: false });
      expect(row.error, action_id).toMatch(/critical/i);
    }
    expect(m.startTask).toEqual([]);
  });

  it("generic routes (sync, async, batch): service stop/restart and reboot refused; package.remove never goes this way", async () => {
    for (const url of ["/api/machines/crit/actions/sync", "/api/machines/crit/actions"]) {
      for (const body of [
        { action_id: "system.service_stop", params: { service: "docker" } },
        { action_id: "system.service_restart", params: { service: "sshd.service" } },
        { action_id: "system.reboot", params: {} },
      ]) {
        const r = await post(url, body);
        expect(r.statusCode, `${url} ${body.action_id}`).toBe(400);
        expect(r.json(), r.body).toMatchObject({ code: "CRITICAL_PROTECTED" });
      }
      const pr = await post(url, { action_id: "package.remove", params: { packages: ["openssh-server"] } });
      expect(pr.statusCode).toBe(409);
      expect(pr.json().code).toBe("ACTION_REQUIRES_TASK");
    }
    const b = await post("/api/machines/actions/batch", { action_id: "system.service_stop", params: { service: "nginx.service" }, machine_ids: ["crit"] });
    expect(JSON.stringify(b.json())).toMatch(/critical/i);
    expect(JSON.stringify(b.json().dispatched ?? [])).not.toContain("crit");
    expect((await post("/api/machines/actions/batch", { action_id: "package.remove", params: { packages: ["sudo"] }, machine_ids: ["crit"] })).statusCode).toBe(409);
    expect(m.startTask).toEqual([]);
  });

  it("internal calls (no user: alert engine, scheduler) are protected too; the scheduler only sends security.audit", async () => {
    expect(await dispatchAction("crit", { action_id: "system.reboot", params: {} })).toMatchObject({ success: false, code: "CRITICAL_PROTECTED" });
    expect(await startTaskedAction("crit", "package.remove", { packages: ["apt"] }, undefined)).toMatchObject({ ok: false, reason: "refused" });
    const sched = read("backend/src/services/audit-scheduler.ts");
    expect([...sched.matchAll(/action_id: "([a-z_.]+)"/g)].map((x) => x[1])).toEqual(["security.audit"]);
    expect(m.startTask).toEqual([]);
  });

  it("the apt-locked path checks before its TOOL_INSTALL task too; a non-critical machine is not refused", async () => {
    const calls: string[] = [];
    const deps = {
      startTask: (async () => (calls.push("task"), { id: "t" })) as any,
      discardTask: async () => {},
      dispatch: (async () => (calls.push("dispatch"), { success: true, requestId: "req_" + "c".repeat(32) })) as any,
      isCritical: async (id: string) => id === "crit",
    };
    expect(await startLockedAction("crit", { action_id: "system.reboot" }, m.user, deps)).toMatchObject({ ok: false, refusal: { code: "CRITICAL_PROTECTED" } });
    expect(calls).toEqual([]);
    expect(await startTaskedAction("norm", "package.remove", { packages: ["openssh-server"] }, m.user, deps)).toMatchObject({ ok: true });
    expect(calls).toEqual(["task", "dispatch"]);
    // the real dependencies wire the check
    for (const f of ["backend/src/services/task-dispatch.ts", "backend/src/services/locked-action.ts"]) {
      expect(read(f)).toContain("isCritical: machineIsCritical");
      expect(read(f)).toMatch(/criticalRefusal\([^)]*\);\s+if \(critical\) return critical;\s+const requestId/);
    }
  });
});
