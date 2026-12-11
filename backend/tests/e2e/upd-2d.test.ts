import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";

// UPD-2d — apt diagnosis (read-only) and repair (configure / fix-broken /
// refresh-index) as tasks. The agent never removes a lock; fix-broken is
// simulated first and refused if it would remove a critical package.

const m = vi.hoisted(() => ({ started: [] as any[], user: { sub: "u1", role: "OPERATOR" } as any }));
vi.mock("../../src/middleware/auth.js", () => ({ requireAuth: async () => {}, requireAdmin: async () => {}, getUserFromRequest: () => m.user }));
vi.mock("../../src/services/task-dispatch.js", () => ({
  startTaskedAction: async (machineId: string, actionId: string, params: unknown) => {
    m.started.push({ machineId, actionId, params });
    return { ok: true, taskId: "task-" + machineId, requestId: "req_" + machineId.padEnd(32, "0") };
  },
}));
vi.mock("../../src/services/package-check.js", () => ({ startPackageCheck: async () => ({ ok: false, reason: "not_found" }) }));
vi.mock("../../src/services/package-check-deps.js", () => ({ packageCheckDeps: {} }));

import { updatesRoutes } from "../../src/routes/updates.js";
import { APT_REPAIR_OPERATIONS } from "../../src/services/apt-repair-ops.js";
import { TASK_RULES, TASK_MANAGED_ACTIONS } from "../../src/services/machine-tasks.js";
import { READ_ONLY_ACTIONS } from "../../src/services/machine-manager.js";
import { CRITICAL_RULES, CRITICAL_PACKAGE_NAMES } from "../../src/services/machine-protection.js";
import { classifyAptMaintenance, relayAptMaintenanceResponse } from "../../src/services/apt-maintenance-relay.js";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
async function post(url: string, body?: unknown) {
  const app = Fastify();
  await updatesRoutes(app);
  const res = await app.inject({ method: "POST", url, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.json() };
}
beforeEach(() => {
  m.started.length = 0;
});

describe("UPD-2d — routes and parameters", () => {
  it("diagnose: 202 + task, no parameter reaches the agent", async () => {
    const r = await post("/api/machines/m1/apt/diagnose");
    expect(r.status).toBe(202);
    expect(m.started).toEqual([{ machineId: "m1", actionId: "apt.diagnose", params: {} }]);
  });

  it("repair: only the three operations; fix-broken carries the confirmed removals", async () => {
    for (const op of APT_REPAIR_OPERATIONS) {
      const body = op === "fix-broken" ? { operation: op, remove: ["nexus-broken"] } : { operation: op };
      expect((await post("/api/machines/m1/apt/repair", body)).status).toBe(202);
    }
    expect(m.started.map((s) => s.params)).toEqual(
      APT_REPAIR_OPERATIONS.map((operation) => (operation === "fix-broken" ? { operation, remove: ["nexus-broken"] } : { operation })),
    );
    m.started.length = 0;
    for (const bad of [{}, { operation: "purge" }, { operation: 3 }, { operation: "configure;id" }, { operation: "fix-broken", remove: ["-y"] }, { operation: "fix-broken", remove: [{}] }]) {
      expect((await post("/api/machines/m1/apt/repair", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(m.started).toEqual([]);
    // unknown fields are dropped (Fastify removeAdditional): only the operation reaches the task
    expect((await post("/api/machines/m1/apt/repair", { operation: "configure", packages: ["x"], action_id: "script.execute" })).status).toBe(202);
    expect(m.started).toEqual([{ machineId: "m1", actionId: "apt.repair", params: { operation: "configure" } }]);
  });

  it("taskParams (also /api/bulk/dispatch): operation validated, no extra key", async () => {
    const { taskParams } = await vi.importActual<typeof import("../../src/services/task-dispatch.js")>("../../src/services/task-dispatch.js");
    expect(taskParams("apt.repair", { operation: "fix-broken", remove: [] })).toEqual({ ok: true, params: { operation: "fix-broken", remove: [] } });
    expect(taskParams("apt.repair", { operation: "fix-broken", remove: ["a", "b", "a"] })).toEqual({ ok: true, params: { operation: "fix-broken", remove: ["a", "b"] } });
    expect(taskParams("apt.repair", { operation: "configure" })).toEqual({ ok: true, params: { operation: "configure" } });
    for (const p of [{}, { operation: "x" }, { operation: "configure", extra: 1 }, { operation: "configure", remove: [] },
      { operation: "fix-broken" }, { operation: "fix-broken", remove: ["-y"] }, { operation: "fix-broken", remove: "a" },
      { operation: "fix-broken", remove: Array.from({ length: 51 }, (_, i) => `p${i}`) }]) expect(taskParams("apt.repair", p).ok, JSON.stringify(p)).toBe(false);
    expect(taskParams("apt.diagnose", { x: 1 }).ok).toBe(false);
  });
});

describe("UPD-2d — tasks, roles, protection (drift with the agent)", () => {
  const priv = () => read("agent/internal/privhelper/task.go") + read("agent/internal/privhelper/apt_repair.go");
  const secs = (t: string) => {
    const mm = priv().match(new RegExp(`"${t}":\\s*([0-9* ]+),`));
    return mm![1].split("*").map((x) => Number(x.trim())).reduce((a, b) => a * b, 1);
  };
  it("expiry = the agent's limit + 5 min; diagnosis has its own lock (it must run while apt is stuck), repair takes the apt lock", () => {
    expect(TASK_RULES.APT_DIAGNOSE).toEqual({ lockKey: "apt-diagnose", maxMs: (secs("apt-diagnose") + 300) * 1000 });
    expect(TASK_RULES.APT_REPAIR).toEqual({ lockKey: "apt", maxMs: (secs("apt-repair") + 300) * 1000 });
    expect(TASK_MANAGED_ACTIONS["apt.diagnose"].kind).toBe("APT_DIAGNOSE");
    expect(TASK_MANAGED_ACTIONS["apt.repair"].kind).toBe("APT_REPAIR");
  });

  it("diagnosis is read-only (READONLY may run it), repair is a mutation; both declared for critical machines", () => {
    expect((READ_ONLY_ACTIONS as readonly string[]).includes("apt.diagnose")).toBe(true);
    expect((READ_ONLY_ACTIONS as readonly string[]).includes("apt.repair")).toBe(false);
    expect(CRITICAL_RULES["apt.diagnose"]).toBeTruthy();
    expect(CRITICAL_RULES["apt.repair"]).toBeTruthy();
  });

  it("the same three operations in the backend, the agent and privhelper", () => {
    const ops = (src: string, re: RegExp) => [...src.match(re)![1].matchAll(/"([a-z-]+)": true/g)].map((x) => x[1]).sort();
    expect(ops(read("agent/internal/privhelper/apt_repair.go"), /repairOps = map\[string\]bool\{([^}]*)\}/)).toEqual([...APT_REPAIR_OPERATIONS].sort());
    expect(ops(read("agent/internal/actions/apt_maintenance.go"), /AptRepairOperations = map\[string\]bool\{([^}]*)\}/)).toEqual([...APT_REPAIR_OPERATIONS].sort());
  });

  it("privhelper's critical packages include every backend critical package", () => {
    const go = read("agent/internal/privhelper/apt_repair.go");
    const block = go.match(/var criticalPackages = map\[string\]bool\{([\s\S]*?)\n\}/)![1];
    const agent = new Set([...block.matchAll(/"([a-z0-9.+-]+)": true/g)].map((x) => x[1]));
    for (const p of CRITICAL_PACKAGE_NAMES) expect(agent.has(p), p).toBe(true);
    for (const p of ["dpkg", "libc6"]) expect(agent.has(p)).toBe(true);
  });

  it("no sudoers line: through privhelper task only; nothing removes a lock file", () => {
    expect(read("scripts/install-agent.sh")).not.toMatch(/dpkg --configure|apt-get -f install|apt-get check|privhelper task apt-/);
    const go = read("agent/internal/privhelper/apt_repair.go");
    expect(go).not.toMatch(/os\.Remove|os\.RemoveAll|"\/bin\/rm"|Truncate/);
  });
});

describe("UPD-2d — the relay", () => {
  it("classify: stable codes from the privhelper's error prefixes", () => {
    const c = (error: string, action_id = "apt.repair") => classifyAptMaintenance({ action_id, success: false, error, data: { success: false } }).code;
    expect(c("LOCK_HELD: /var/lib/dpkg/lock-frontend is held by pid 12 (unattended-upgr)")).toBe("LOCK_HELD");
    expect(c("CRITICAL_REMOVAL: fix-broken would remove openssh-server — refused")).toBe("CRITICAL_REMOVAL");
    expect(c("SUDOERS_OUTDATED: the agent cannot start a task")).toBe("SUDOERS_OUTDATED");
    expect(c("PLAN_CHANGED: fix-broken would now also remove libfoo1 — not in the confirmed list; diagnose again")).toBe("PLAN_CHANGED");
    expect(c("dpkg --configure -a failed: exit status 1")).toBe("REPAIR_FAILED");
    expect(c("x", "apt.diagnose")).toBe("DIAGNOSE_FAILED");
    // a repair's data: operation, plan, locks, audit; the output only as its tail
    const ok = classifyAptMaintenance({ action_id: "apt.repair", success: true, data: { success: true, operation: "fix-broken", plan: { remove: ["x"] }, output: "a\n".repeat(100), dpkg_audit: ["y", 3] } });
    expect(ok).toMatchObject({ success: true, code: null, data: { operation: "fix-broken", plan: { remove: ["x"] }, dpkg_audit: ["y"] } });
    expect((ok.data.output_tail as string).split("\n")).toHaveLength(40);
  });

  it("ends the task, broadcasts with the request id; a successful repair that closed its task re-checks the list", async () => {
    const msgs: any[] = [];
    const finished: any[] = [];
    const rechecks: string[] = [];
    const deps = (taskId: string | null) => ({
      broadcast: (x: any) => msgs.push(x),
      finishTask: async (rid: string, o: any) => (finished.push({ rid, ...o }), taskId),
      onRepaired: async (id: string) => rechecks.push(id),
    });
    await relayAptMaintenanceResponse("m1", { action_id: "apt.repair", request_id: "req_1", success: true, data: { success: true, operation: "configure" } }, deps("t1"));
    expect(finished[0]).toMatchObject({ rid: "req_1", status: "SUCCEEDED" });
    expect(msgs[0]).toMatchObject({ type: "apt.repair.result", machine_id: "m1", data: { request_id: "req_1", task_id: "t1", success: true, operation: "configure" } });
    expect(rechecks).toEqual(["m1"]);
    // a duplicate answer (task already closed) or a failure: no re-check
    await relayAptMaintenanceResponse("m1", { action_id: "apt.repair", request_id: "req_1", success: true, data: { success: true } }, deps(null));
    await relayAptMaintenanceResponse("m1", { action_id: "apt.repair", request_id: "req_2", success: false, error: "LOCK_HELD: x", data: { success: false, locks: [{ path: "/var/lib/dpkg/lock", pid: 9 }] } }, deps("t2"));
    expect(rechecks).toEqual(["m1"]);
    expect(finished[2]).toMatchObject({ status: "FAILED", errorCode: "LOCK_HELD" });
    expect(msgs[2].data).toMatchObject({ code: "LOCK_HELD", locks: [{ pid: 9 }] });
    // diagnosis
    await relayAptMaintenanceResponse("m1", { action_id: "apt.diagnose", request_id: "req_3", success: true, data: { locks: [], dpkg_audit: ["z"] } }, deps("t3"));
    expect(msgs[3]).toMatchObject({ type: "apt.diagnose.result", data: { success: true, dpkg_audit: ["z"] } });
    // another action: not ours
    expect(await relayAptMaintenanceResponse("m1", { action_id: "system.update", success: true }, deps("t4"))).toBeUndefined();
  });

  it("the handler closes the task BEFORE resolving the waiters", () => {
    const h = read("backend/src/websocket/handler.ts");
    expect(h.indexOf("relayAptMaintenanceResponse(machineId, payload")).toBeGreaterThan(0);
    expect(h.indexOf("relayAptMaintenanceResponse(machineId, payload")).toBeLessThan(h.indexOf("resolveResponse(payload.request_id, payload)"));
  });
});

describe("UPD-2d — the panel's proposals (display only)", () => {
  it("configure when dpkg is half-done, fix-broken when deps are broken, refresh always; a lock blocks all; a critical removal blocks fix-broken", async () => {
    const { aptProposals, aptHealthy, fixBrokenRefused } = await import("../../../frontend/src/services/apt-maintenance");
    expect(aptProposals(null)).toEqual([]);
    const clean = { locks: [], dpkg_audit: [], apt_check_ok: true, fix_broken: { ok: true, install: [], remove: [], critical_remove: [] } };
    expect(aptHealthy(clean)).toBe(true);
    expect(aptProposals(clean)).toEqual([{ op: "refresh-index", blocked: null }]);
    const broken = { ...clean, dpkg_audit: ["x"], apt_check_ok: false, fix_broken: { ok: true, install: [], remove: ["x"], critical_remove: [] } };
    expect(aptHealthy(broken)).toBe(false);
    expect(aptProposals(broken)).toEqual([
      { op: "configure", blocked: null },
      { op: "fix-broken", blocked: null },
      { op: "refresh-index", blocked: null },
    ]);
    const locked = { ...broken, locks: [{ path: "/var/lib/dpkg/lock-frontend", pid: 9 }] };
    expect(aptProposals(locked).every((p) => p.blocked === "lock")).toBe(true);
    const critical = { ...broken, fix_broken: { ok: true, remove: ["openssh-server"], critical_remove: ["openssh-server"] } };
    expect(aptProposals(critical).find((p) => p.op === "fix-broken")?.blocked).toBe("critical");
    expect(fixBrokenRefused({ essential_warning: true })).toBe(true);
  });

  it("the confirmation sends the removals it shows; the agent's cap = the backend's", () => {
    const comp = read("frontend/src/components/AptMaintenance.tsx");
    expect(comp).toMatch(/const removes = op === "fix-broken" \? plan\?\.remove \?\? \[\] : \[\];/);
    expect(comp).toContain("api.aptRepair(machineId, op, removes)");
    expect(read("frontend/src/services/api.ts")).toContain('operation === "fix-broken" ? { operation, remove: remove ?? [] } : { operation }');
    expect(read("agent/internal/actions/apt_maintenance.go")).toMatch(/const MaxConfirmedRemovals = 50\b/);
    expect(read("agent/internal/privhelper/task.go")).toMatch(/maxTaskPackages\s+= 50\b/);
    expect(read("backend/src/services/apt-repair-ops.ts")).toMatch(/MAX_PACKAGES_PER_TASK = 50\b/);
  });

  it("every message key exists in both languages", () => {
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/updatePanel.json`)).apt;
      for (const op of APT_REPAIR_OPERATIONS) {
        expect(j.op[op], `${l} op ${op}`).toBeTruthy();
        expect(j.confirm[op], `${l} confirm ${op}`).toBeTruthy();
      }
      for (const c of ["LOCK_HELD", "CRITICAL_REMOVAL", "SUDOERS_OUTDATED", "PLAN_CHANGED", "REPAIR_FAILED", "DIAGNOSE_FAILED"]) expect(j.errors[c], `${l} ${c}`).toBeTruthy();
      for (const b of ["lock", "critical"]) expect(j.blocked[b]).toBeTruthy();
      expect(j.lockHeld).toContain("{{pid}}");
    }
  });
});
