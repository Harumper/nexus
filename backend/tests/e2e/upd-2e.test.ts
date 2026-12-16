import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import Fastify from "fastify";

// UPD-2e — services still running old code after an update (needrestart):
// Nexus restarts only what the agent allows (SERVICES_RESTART task), the
// others and a newer kernel wait for a reboot, which is proposed;
// Machine.rebootRequired (+ reasons, + the scan) comes from the heartbeat.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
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
import { TASK_RULES, TASK_MANAGED_ACTIONS } from "../../src/services/machine-tasks.js";
import { READ_ONLY_ACTIONS } from "../../src/services/machine-manager.js";
import { CRITICAL_RULES, checkCriticalProtection } from "../../src/services/machine-protection.js";
import {
  sanitizeNeedRestart,
  heartbeatRebootData,
  needRestartView,
  classifyRestartResponse,
  relayNeedRestart,
  RESTART_ACTION,
  MAX_RESTART_UNITS,
  DEFER_REASONS,
  REBOOT_REASONS,
} from "../../src/services/needrestart-state.js";
import { restartableUnits, rebootProposed, needRestartWorthShowing, restartResultFrom } from "../../../frontend/src/services/needrestart";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
async function inject(method: "GET" | "POST", url: string, body?: unknown) {
  const app = Fastify();
  await updatesRoutes(app);
  const res = await app.inject({ method, url, ...(body !== undefined ? { payload: body as object } : {}) });
  return { status: res.statusCode, body: res.json() };
}
beforeEach(() => {
  m.started.length = 0;
});

const STATE = {
  boot_id: "b1",
  request_id: "req_x",
  at: "2026-12-11T10:00:00Z",
  available: true,
  services: ["cron.service", "nginx.service", "bad unit", 3],
  deferred: [{ unit: "dbus.service", reason: "system" }, { unit: "x.service", reason: "whatever" }],
  kernel: true,
  kernel_running: "6.8.0-31-generic",
  kernel_expected: "6.8.0-35-generic",
};

describe("UPD-2e — the state (pure)", () => {
  it("sanitize: shape only, unknown reasons / invalid units dropped", () => {
    const s = sanitizeNeedRestart(STATE)!;
    expect(s.services).toEqual(["cron.service", "nginx.service"]);
    expect(s.deferred).toEqual([{ unit: "dbus.service", reason: "system" }]);
    expect(s).toMatchObject({ available: true, kernel: true, kernel_running: "6.8.0-31-generic", at: "2026-12-11T10:00:00Z" });
    for (const bad of [null, "x", [], 3]) expect(sanitizeNeedRestart(bad)).toBeNull();
    expect(sanitizeNeedRestart({ at: "not a date" })!.at).toBeNull();
  });

  it("heartbeat: old agent = the file only (reason system), needRestart untouched; 0.5.0 = reasons + scan, cleared when absent", () => {
    expect(heartbeatRebootData({})).toEqual({});
    expect(heartbeatRebootData({ reboot_required: true })).toEqual({ rebootRequired: true, rebootReasons: ["system"] });
    expect(heartbeatRebootData({ reboot_required: false })).toEqual({ rebootRequired: false, rebootReasons: [] });
    const hb = heartbeatRebootData({ reboot_required: true, reboot_reasons: ["kernel", "services", "kernel", "bogus"], needrestart: STATE });
    expect(hb.rebootRequired).toBe(true);
    expect(hb.rebootReasons).toEqual(["kernel", "services"]);
    expect(hb.needRestart?.services).toEqual(["cron.service", "nginx.service"]);
    // after a reboot the agent sends no scan: cleared
    expect(heartbeatRebootData({ reboot_required: false, reboot_reasons: [] })).toEqual({ rebootRequired: false, rebootReasons: [], needRestart: null });
  });

  it("view: critical units flagged only on a critical machine", () => {
    const base = { needRestart: STATE, rebootRequired: true, rebootReasons: ["kernel"] };
    expect(needRestartView({ ...base, isCritical: false }).services).toEqual([{ unit: "cron.service", critical: false }, { unit: "nginx.service", critical: false }]);
    const v = needRestartView({ ...base, isCritical: true });
    expect(v.services).toEqual([{ unit: "cron.service", critical: false }, { unit: "nginx.service", critical: true }]);
    expect(needRestartView({ needRestart: null, rebootRequired: false, rebootReasons: [], isCritical: false }).state).toBeNull();
    // the frontend sends only the non-critical ones, proposes the reboot
    expect(restartableUnits(v as any)).toEqual(["cron.service"]);
    expect(rebootProposed(v as any)).toBe(true);
    expect(rebootProposed({ state: { ...v.state!, deferred: [], kernel: false }, services: [], rebootRequired: false, rebootReasons: [], isCritical: false } as any)).toBe(false);
    expect(needRestartWorthShowing(null)).toBe(false);
  });

  it("restart answer: stable codes from the agent's error prefixes", () => {
    const c = (error: string) => classifyRestartResponse({ success: false, error, data: { success: false } }).code;
    expect(c("REFUSED_UNIT: dbus.service is never restarted by Nexus (system)")).toBe("REFUSED_UNIT");
    expect(c("NEEDRESTART_MISSING: needrestart is not installed")).toBe("NEEDRESTART_MISSING");
    expect(c("SUDOERS_OUTDATED: x")).toBe("SUDOERS_OUTDATED");
    expect(c("RESTART_FAILED: cron.service")).toBe("RESTART_FAILED");
    expect(c("anything")).toBe("RESTART_FAILED");
    const ok = classifyRestartResponse({ success: true, data: { success: true, restarted: ["cron.service"], failed: [], skipped: ["x.service"], needrestart_state: STATE } });
    expect(ok).toMatchObject({ success: true, code: null, restarted: ["cron.service"], skipped: ["x.service"] });
    expect(restartResultFrom({ success: false, code: "RESTART_FAILED", failed: [{ unit: "cron.service", error: "exit 1" }, 3] })).toMatchObject({ failed: [{ unit: "cron.service", error: "exit 1" }] });
  });

  it("relay: any task's scan is kept; the restart task is closed and broadcast", async () => {
    const msgs: any[] = [];
    const saved: any[] = [];
    const finished: any[] = [];
    const deps = {
      broadcast: (x: any) => msgs.push(x),
      finishTask: async (rid: string, o: any) => (finished.push({ rid, o }), "t1"),
      saveState: async (id: string, s: any) => saved.push({ id, s }),
    };
    // an update answer carrying a scan: saved, no restart outcome
    expect(await relayNeedRestart("m1", { action_id: "system.update", request_id: "r0", success: true, data: { needrestart_state: STATE } }, deps)).toBeUndefined();
    expect(saved).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ type: "machine.needrestart", machine_id: "m1" });
    expect(finished).toEqual([]);
    // the restart answer
    msgs.length = 0;
    const o = await relayNeedRestart("m1", { action_id: RESTART_ACTION, request_id: "r1", success: false, error: "RESTART_FAILED: cron.service", data: { failed: [{ unit: "cron.service", error: "exit 1" }] } }, deps);
    expect(o?.code).toBe("RESTART_FAILED");
    expect(finished[0]).toMatchObject({ rid: "r1", o: { status: "FAILED", errorCode: "RESTART_FAILED" } });
    expect(msgs.at(-1)).toMatchObject({ type: "services.restart.result", data: { request_id: "r1", task_id: "t1", success: false, code: "RESTART_FAILED" } });
    // nothing for an unrelated answer without a scan
    msgs.length = 0;
    expect(await relayNeedRestart("m1", { action_id: "system.info", success: true, data: {} }, deps)).toBeUndefined();
    expect(msgs).toEqual([]);
  });
});

describe("UPD-2e — routes, task, protection", () => {
  it("restart route: units validated, nothing else reaches the task", async () => {
    expect((await inject("POST", "/api/machines/m1/services/restart-outdated", { units: ["cron.service", "nginx.service"] })).status).toBe(202);
    expect(m.started).toEqual([{ machineId: "m1", actionId: RESTART_ACTION, params: { units: ["cron.service", "nginx.service"] } }]);
    m.started.length = 0;
    const big = Array.from({ length: MAX_RESTART_UNITS + 1 }, (_, i) => `s${i}.service`);
    for (const bad of [{}, { units: [] }, { units: ["cron"] }, { units: ["-x.service"] }, { units: ["a b.service"] }, { units: big }, { units: [{}] }]) {
      expect((await inject("POST", "/api/machines/m1/services/restart-outdated", bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(m.started).toEqual([]);
  });

  it("taskParams (also bulk): units only, valid, deduplicated", async () => {
    const { taskParams } = await vi.importActual<typeof import("../../src/services/task-dispatch.js")>("../../src/services/task-dispatch.js");
    expect(taskParams(RESTART_ACTION, { units: ["cron.service", "cron.service"] })).toEqual({ ok: true, params: { units: ["cron.service"] } });
    const tooMany = { units: Array.from({ length: MAX_RESTART_UNITS + 1 }, (_, i) => `s${i}.service`) };
    expect(taskParams(RESTART_ACTION, { units: tooMany.units.slice(1) }).ok).toBe(true);
    for (const p of [{}, { units: [] }, { units: "cron.service" }, { units: ["cron"] }, { units: ["cron.service"], x: 1 }, tooMany]) {
      expect(taskParams(RESTART_ACTION, p).ok, JSON.stringify(p)).toBe(false);
    }
  });

  it("a task with its own lock, expiry = the agent's limit + 5 min, a mutation, protected on critical machines", () => {
    expect(TASK_MANAGED_ACTIONS[RESTART_ACTION].kind).toBe("SERVICES_RESTART");
    expect(TASK_RULES.SERVICES_RESTART.lockKey).toBe("svc-restart");
    const limit = Number(/"svc-restart":\s+(\d+) \* 60,/.exec(read("agent/internal/privhelper/task.go"))![1]);
    expect(TASK_RULES.SERVICES_RESTART.maxMs).toBe((limit + 5) * 60_000);
    expect(READ_ONLY_ACTIONS).not.toContain(RESTART_ACTION);
    expect(CRITICAL_RULES[RESTART_ACTION]).toEqual({ kind: "services" });
    expect(checkCriticalProtection(true, RESTART_ACTION, { units: ["cron.service", "nginx.service"] })).toMatchObject({ allowed: false });
    expect(checkCriticalProtection(true, RESTART_ACTION, { units: ["postgresql@16-main.service"] }).allowed).toBe(false);
    expect(checkCriticalProtection(true, RESTART_ACTION, { units: ["cron.service"] }).allowed).toBe(true);
    expect(checkCriticalProtection(false, RESTART_ACTION, { units: ["nginx.service"] }).allowed).toBe(true);
  });

  it("drift: the agent's unit format, cap and reasons = the backend's; no sudoers line; the heartbeat sends the reasons", () => {
    const nr = read("agent/internal/needrestart/needrestart.go");
    expect(nr).toContain("const MaxUnits = " + MAX_RESTART_UNITS);
    expect(nr).toContain("var UnitRe = regexp.MustCompile(`^[a-zA-Z0-9@_.][a-zA-Z0-9@_.\\-]{0,127}\\.service$`)");
    for (const r of DEFER_REASONS) expect(nr).toMatch(new RegExp(`= "${r}"`));
    const acts = read("agent/internal/actions/needrestart_actions.go");
    for (const r of REBOOT_REASONS) expect(acts).toMatch(new RegExp(`= "${r}"`));
    expect(read("agent/cmd/nexus-agent/main.go")).toContain('"reboot_reasons":  rebootReasons');
    expect(read("scripts/install-agent.sh")).not.toMatch(/svc-restart|needrestart -b/);
    // nexus-agent and ssh are never restarted (agent rule, tested in Go); the
    // privhelper revalidates against needrestart at run time
    expect(nr).toMatch(/\^\(nexus-agent\|ssh\|sshd\)\$`\), ReasonProtected/);
    expect(read("agent/internal/privhelper/svc_restart.go")).toContain('"[nexus-task] skip: %s (needrestart no longer lists it)\\n"');
  });

  it("needrestart runs ONLY in the transient task (privhelper task-run), never from the agent's unit", () => {
    const root = join(__dirname, "../../../agent");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const full = join(d, f);
        if (statSync(full).isDirectory()) walk(full);
        else if (f.endsWith(".go") && !f.endsWith("_test.go") && readFileSync(full, "utf8").includes("/usr/sbin/needrestart")) hits.push(full.slice(root.length + 1));
      }
    };
    walk(root);
    // svc_restart.go = the scan (privhelper, reached only through task-run);
    // tools_inventory.go = presence check only (fileExecutable, never run)
    expect(hits.sort()).toEqual(["internal/actions/tools_inventory.go", "internal/privhelper/svc_restart.go"]);
    const inv = read("agent/internal/actions/tools_inventory.go");
    expect(inv).not.toMatch(/exec\.Command\([^)]*needrestart/);
    const task = read("agent/internal/privhelper/task.go");
    expect(task).toMatch(/res\.NeedRestart = needrestartServices\(m\.RequestID, logf\)/);
    expect(task.indexOf("res := runTaskSteps(&m, logf)")).toBeGreaterThan(0); // the ONE caller: task-run
    expect(task.match(/runTaskSteps\(/g)).toHaveLength(2); // definition + task-run
  });

  it("handler: the relay runs before the waiters; its outcome counts", () => {
    const h = read("backend/src/websocket/handler.ts");
    expect(h.indexOf("const restartOutcome = await relayNeedRestart(")).toBeGreaterThan(0);
    expect(h.indexOf("const restartOutcome = await relayNeedRestart(")).toBeLessThan(h.indexOf("resolveResponse(payload.request_id, payload);"));
    expect(h).toContain("restartOutcome?.success ?? payload.success");
  });

  it("frontend: every message key in both languages; the reboot goes through the page's own confirmation", () => {
    for (const l of ["fr", "en"]) {
      const j = JSON.parse(read(`frontend/src/i18n/locales/${l}/updatePanel.json`)).needrestart;
      for (const r of DEFER_REASONS) expect(j.reason[r], `${l} ${r}`).toBeTruthy();
      for (const k of ["kernel", "kernelVersions", "services", "system", "button", "criticalMachine"]) expect(j.reboot[k], `${l} ${k}`).toBeTruthy();
      for (const c of ["RESTART_FAILED", "REFUSED_UNIT", "NEEDRESTART_MISSING", "SUDOERS_OUTDATED"]) expect(j.errors[c], `${l} ${c}`).toBeTruthy();
    }
    expect(read("frontend/src/pages/MachineDetail.tsx")).toContain("<UpdatePanel machineId={machine.id} machineName={machine.name} onReboot={handleReboot} aptFocus={aptFocus} />");
    const p = read("frontend/src/components/NeedRestartPanel.tsx");
    expect(p).toContain("api.restartOutdatedServices(machineId, units)");
    expect(p).toContain("const units = restartableUnits(view);");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("UPD-2e — on a real PostgreSQL", () => {
  const ID = "m-u2e-a";
  let prisma: typeof import("../../src/services/database.js").prisma;
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    await prisma.machine.upsert({ where: { id: ID }, create: { id: ID, name: ID, status: "ONLINE" }, update: { status: "ONLINE", isCritical: false, needRestart: undefined } });
  });
  afterAll(async () => {
    await prisma.machine.deleteMany({ where: { id: ID } });
    await prisma.$disconnect();
  });

  it("the heartbeat writes rebootRequired, the reasons and the scan; a reboot clears it; GET serves the view", async () => {
    const { processHeartbeat } = await import("../../src/services/machine-manager.js");
    await processHeartbeat(ID, { uptime: 0, agent_version: "0.5.0", reboot_required: true, reboot_reasons: ["kernel", "services"], needrestart: STATE } as any);
    let row = await prisma.machine.findUniqueOrThrow({ where: { id: ID } });
    expect(row.rebootRequired).toBe(true);
    expect(row.rebootReasons).toEqual(["kernel", "services"]);
    expect((row.needRestart as any).services).toEqual(["cron.service", "nginx.service"]);
    await prisma.machine.update({ where: { id: ID }, data: { isCritical: true } });
    const r = await inject("GET", `/api/machines/${ID}/needrestart`);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ rebootRequired: true, rebootReasons: ["kernel", "services"], isCritical: true, services: [{ unit: "cron.service", critical: false }, { unit: "nginx.service", critical: true }] });
    // an old agent's heartbeat: the flag, needRestart untouched
    await processHeartbeat(ID, { uptime: 0, agent_version: "0.4.0", reboot_required: false } as any);
    row = await prisma.machine.findUniqueOrThrow({ where: { id: ID } });
    expect(row.rebootRequired).toBe(false);
    expect(row.needRestart).not.toBeNull();
    // after a reboot (0.5.0, no scan in this boot): cleared
    await processHeartbeat(ID, { uptime: 0, agent_version: "0.5.0", reboot_required: false, reboot_reasons: [] } as any);
    row = await prisma.machine.findUniqueOrThrow({ where: { id: ID } });
    expect(row.needRestart).toBeNull();
    expect(row.rebootReasons).toEqual([]);
    expect((await inject("GET", "/api/machines/nope/needrestart")).status).toBe(404);
  });

  it("a task's scan is saved at once (no wait for the heartbeat)", async () => {
    const { saveNeedRestartState } = await import("../../src/services/needrestart-relay-deps.js");
    await saveNeedRestartState(ID, sanitizeNeedRestart({ ...STATE, services: ["rsyslog.service"] })!);
    const row = await prisma.machine.findUniqueOrThrow({ where: { id: ID } });
    expect((row.needRestart as any).services).toEqual(["rsyslog.service"]);
  });
});
