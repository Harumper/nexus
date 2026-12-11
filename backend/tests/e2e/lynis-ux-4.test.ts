import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enterExclusive, EXCLUSIVE_HOOK_TIMEOUT_MS } from "../helpers/exclusive.js";

// LYNIS-UX-4 — scheduled Lynis audits (per machine / per group, daily or
// weekly, UTC; spread within the hour; ONLINE only; lynis lock; not when Lynis
// is known absent) and two posture alerts evaluated after each audit:
// HARDENING_INDEX_DROP and NEW_LYNIS_WARNING.

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return { dispatched: [] as Array<{ machineId: string; action: string; userId: unknown; role: unknown; requestId?: string }>, fail: new Set<string>() };
});
vi.mock("../../src/services/action-dispatcher.js", async (orig) => {
  const real = (await orig()) as Record<string, unknown>;
  return {
    ...real,
    dispatchAction: async (machineId: string, action: { action_id: string }, userId?: string, role?: string, opts?: { requestId?: string }) => {
      m.dispatched.push({ machineId, action: action.action_id, userId, role, requestId: opts?.requestId });
      if (m.fail.has(machineId)) return { success: false, code: "AGENT_NOT_CONNECTED", error: "not connected" };
      return { success: true, requestId: opts?.requestId };
    },
  };
});
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import { lastSlot, machineOffsetMs, dueAt, nextRun, parseScheduleInput, SPREAD_MS } from "../../src/services/audit-scheduler.js";
import { requestIds } from "../helpers/request-id.js";

const rid = requestIds();

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const D = (iso: string) => new Date(iso);

describe("LYNIS-UX-4 — schedule rules", () => {
  it("last slot, UTC: daily and weekly, at and around the hour", () => {
    expect(lastSlot({ cadence: "DAILY", dayOfWeek: null, hour: 3 }, D("2026-12-11T03:00:00Z")).toISOString()).toBe("2026-12-11T03:00:00.000Z");
    expect(lastSlot({ cadence: "DAILY", dayOfWeek: null, hour: 3 }, D("2026-12-11T02:59:59Z")).toISOString()).toBe("2026-12-10T03:00:00.000Z");
    // 2026-12-11 is a Friday (5); weekly Monday (1) 03:00 → Monday 2026-12-07
    expect(lastSlot({ cadence: "WEEKLY", dayOfWeek: 1, hour: 3 }, D("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-07T03:00:00.000Z");
    expect(lastSlot({ cadence: "WEEKLY", dayOfWeek: 5, hour: 13 }, D("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-04T13:00:00.000Z");
    expect(lastSlot({ cadence: "WEEKLY", dayOfWeek: 5, hour: 12 }, D("2026-12-11T12:00:00Z")).toISOString()).toBe("2026-12-11T12:00:00.000Z");
    // year boundary
    expect(lastSlot({ cadence: "DAILY", dayOfWeek: null, hour: 23 }, D("2027-01-01T01:00:00Z")).toISOString()).toBe("2026-12-31T23:00:00.000Z");
  });

  it("per-machine offset: fixed, whole minutes, within the hour, and spread", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `machine-${i}`);
    const offs = ids.map(machineOffsetMs);
    expect(offs.every((o) => o >= 0 && o < SPREAD_MS && o % 60_000 === 0)).toBe(true);
    expect(machineOffsetMs("machine-7")).toBe(machineOffsetMs("machine-7"));
    expect(new Set(offs).size).toBeGreaterThan(20); // not everyone at :00
  });

  it("due: after slot + offset, not if an audit started since the slot, not for a slot before the schedule existed", () => {
    const id = "machine-7";
    const off = machineOffsetMs(id);
    const s = { scope: "GROUP" as const, cadence: "DAILY" as const, dayOfWeek: null, hour: 3, createdAt: D("2026-12-01T00:00:00Z") }; // a group's: spread (LYNIS-UX-5)
    const slot = D("2026-12-11T03:00:00Z").getTime();
    expect(dueAt(s, id, null, new Date(slot + off - 1))).toBeNull(); // yesterday's: ~24 h late > CATCH_UP_MAX_MS (LYNIS-UX-6a), today's not reached
    expect(dueAt(s, id, new Date(slot - 3_600_000), new Date(slot + off - 1))).toBeNull(); // audited after yesterday's slot
    expect(dueAt(s, id, new Date(slot - 3_600_000), new Date(slot + off))!.getTime()).toBe(slot + off); // today's slot reached
    expect(dueAt(s, id, new Date(slot + 60_000), new Date(slot + off + 60_000))).toBeNull(); // audited (by hand) after the slot
    expect(dueAt({ ...s, createdAt: new Date(slot + 1) }, id, null, new Date(slot + off + 1))).toBeNull(); // created after the slot
    expect(nextRun(s, id, new Date(slot + off)).getTime()).toBe(slot + 86_400_000 + off);
  });

  it("schedule input: cadence, hour 0-23, day 0-6 for weekly, enabled boolean", () => {
    expect(parseScheduleInput({ cadence: "DAILY", hour: 3 })).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 3, minute: 0, timeZone: "UTC", enabled: true });
    expect(parseScheduleInput({ cadence: "WEEKLY", dayOfWeek: 0, hour: 23, enabled: false })).toEqual({ cadence: "WEEKLY", dayOfWeek: 0, hour: 23, minute: 0, timeZone: "UTC", enabled: false });
    expect(parseScheduleInput({ cadence: "DAILY", dayOfWeek: 4, hour: 3 })).toMatchObject({ dayOfWeek: null });
    for (const bad of [{ cadence: "HOURLY", hour: 3 }, { cadence: "DAILY", hour: 24 }, { cadence: "DAILY", hour: 2.5 }, { cadence: "WEEKLY", hour: 3 }, { cadence: "WEEKLY", dayOfWeek: 7, hour: 3 }, { cadence: "DAILY", hour: 3, enabled: "yes" }, null])
      expect(typeof parseScheduleInput(bad)).toBe("string");
  });

  it("wiring: alert checklist (enum+migration, engine, route, form, docs), sweep interval, routes and roles", () => {
    const sql = read("backend/prisma/migrations/20261211020000_lynis_audit_schedules/migration.sql");
    expect(sql).toContain(`ALTER TYPE "AlertConditionType" ADD VALUE 'HARDENING_INDEX_DROP';`);
    expect(sql).toContain(`ALTER TYPE "AlertConditionType" ADD VALUE 'NEW_LYNIS_WARNING';`);
    expect(sql).not.toContain("AptPackage");
    const engine = read("backend/src/services/alert-engine.ts");
    expect(engine).toContain('const HARDENING_CHECK_CONDITIONS: AlertConditionType[] = ["HARDENING_INDEX_BELOW", "HARDENING_INDEX_DROP", "NEW_LYNIS_WARNING"];');
    expect(read("backend/src/routes/alerts.ts")).toContain('"HARDENING_INDEX_BELOW", "HARDENING_INDEX_DROP", "NEW_LYNIS_WARNING", "AGENT_IP_BINDING_VIOLATION",');
    const form = read("frontend/src/pages/AlertCreate.tsx");
    expect(form).toContain('options: ["HARDENING_INDEX_BELOW", "HARDENING_INDEX_DROP", "NEW_LYNIS_WARNING", "AGENT_IP_BINDING_VIOLATION"]');
    expect(form).toContain('if (next === "HARDENING_INDEX_DROP" && conditionType !== next) setThreshold(DEFAULT_INDEX_DROP);');
    expect(form).toMatch(/needsThreshold[\s\S]*"NEW_LYNIS_WARNING"\]\.includes\(t\)/);
    expect(read("frontend/src/pages/Docs.tsx")).toContain('i18nKey="alerts.condNewLynisWarning"');
    for (const l of ["fr", "en"]) {
      const a = JSON.parse(read(`frontend/src/i18n/locales/${l}/alerts.json`));
      expect(a.conditions.HARDENING_INDEX_DROP && a.conditions.NEW_LYNIS_WARNING && a.units.points).toBeTruthy();
      const d = JSON.parse(read(`frontend/src/i18n/locales/${l}/docs.json`));
      expect(d.alerts.condHardeningDrop && d.alerts.condNewLynisWarning).toBeTruthy();
    }
    expect(read("backend/src/index.ts")).toContain('jitteredInterval("audit-schedules", () => runAuditSchedules(), AUDIT_SWEEP_MS)');
    const routes = read("backend/src/routes/security.ts");
    expect(routes).toMatch(/app\.put\(\s*"\/api\/machines\/:id\/security\/schedule",\s*\{ preHandler: \[requireOperator\] \}/);
    expect(routes).toMatch(/app\.put\(\s*"\/api\/groups\/:groupId\/security\/schedule",\s*\{ preHandler: \[requireAdmin\] \}/);
    expect(routes).toMatch(/app\.get\(\s*"\/api\/security\/schedules",\s*\{ preHandler: \[requireAdmin\] \}/);
    // the groups route and the scheduler share ONE definition of a group's machines
    expect(read("backend/src/routes/groups.ts")).toContain("groupMachinesWhere(");
    expect(read("backend/src/services/audit-scheduler.ts")).toContain("groupMachinesWhere(");
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-4 — on a real PostgreSQL", () => {
  const IDS = ["m-ux4-a", "m-ux4-b", "m-ux4-c", "m-ux4-d", "m-ux4-e"];
  const [A, B, C, Dm, E] = IDS;
  const G = "g-ux4";
  let prisma: typeof import("../../src/services/database.js").prisma;
  const now = new Date();
  const hourAgo2 = (now.getUTCHours() + 22) % 24; // slot two hours ago → due whatever the offset (< 1 h)
  const longAgo = new Date(now.getTime() - 3 * 86_400_000);
  let release = () => {};
  beforeAll(async () => {
    release = await enterExclusive("audit-schedules"); // the sweep sees every schedule: one file at a time
    prisma = (await import("../../src/services/database.js")).prisma;
    for (const id of IDS) await prisma.machine.upsert({ where: { id }, create: { id, name: id, status: "ONLINE" }, update: { status: "ONLINE" } });
  }, EXCLUSIVE_HOOK_TIMEOUT_MS);
  beforeEach(async () => {
    m.dispatched.length = 0;
    m.fail.clear();
    await prisma.securityAuditSchedule.deleteMany({ where: { OR: [{ machineId: { in: IDS } }, { groupId: G }] } });
    await prisma.machineGroup.deleteMany({ where: { id: G } });
    await prisma.machineTask.deleteMany({ where: { machineId: { in: IDS } } });
    await prisma.machineTool.deleteMany({ where: { machineId: { in: IDS } } });
    await prisma.securityScan.deleteMany({ where: { machineId: { in: IDS } } });
    await prisma.alertRule.deleteMany({ where: { name: { startsWith: "ux4-" } } });
    for (const id of IDS) await prisma.machine.update({ where: { id }, data: { status: "ONLINE" } });
  });
  afterAll(async () => {
    await prisma.alertRule.deleteMany({ where: { name: { startsWith: "ux4-" } } });
    await prisma.machineGroup.deleteMany({ where: { id: G } });
    await prisma.machine.deleteMany({ where: { id: { in: IDS } } });
    await prisma.$disconnect();
    release();
  });

  it("a sweep starts the due audits through a MachineTask (system call), skips offline / Lynis absent / busy, never twice", async () => {
    const { runAuditSchedules } = await import("../../src/services/audit-scheduler.js");
    const { startTask } = await import("../../src/services/machine-tasks.js");
    await prisma.machineGroup.create({ data: { id: G, name: "ux4-group", type: "STATIC", members: { create: [A, B, C, Dm].map((machineId) => ({ machineId })) } } });
    await prisma.securityAuditSchedule.create({ data: { scope: "GROUP", groupId: G, cadence: "DAILY", hour: hourAgo2, createdAt: longAgo } });
    await prisma.machine.update({ where: { id: B }, data: { status: "OFFLINE" } });
    await prisma.machineTool.create({ data: { machineId: C, name: "lynis", installed: false, source: "AUDIT_NOT_INSTALLED" } });
    await startTask(Dm, "SECURITY_AUDIT", rid(2), undefined); // an audit is running: lock taken… and it counts as started since the slot
    const r = await runAuditSchedules(now);
    expect(r.started).toEqual([A]);
    expect(r.skipped).toEqual(expect.arrayContaining([{ machineId: B, reason: "offline" }, { machineId: C, reason: "lynis_not_installed" }]));
    expect(m.dispatched).toEqual([{ machineId: A, action: "security.audit", userId: undefined, role: undefined, requestId: expect.stringMatching(/^req_/) }]);
    const task = await prisma.machineTask.findFirst({ where: { machineId: A, kind: "SECURITY_AUDIT" } });
    expect(task).toMatchObject({ status: "RUNNING", requestId: m.dispatched[0].requestId });
    expect((await prisma.securityAuditSchedule.findUnique({ where: { groupId: G } }))!.lastRunAt).not.toBeNull();
    // second sweep: A was started since the slot → nothing
    m.dispatched.length = 0;
    expect((await runAuditSchedules(now)).started).toEqual([]);
    expect(m.dispatched).toEqual([]);
  });

  it("busy (lynis lock) → skipped; agent refusal → the task is discarded; at most 3 per sweep, earliest first", async () => {
    const { runAuditSchedules, MAX_STARTS_PER_SWEEP } = await import("../../src/services/audit-scheduler.js");
    const { startTask, finishTask } = await import("../../src/services/machine-tasks.js");
    expect(MAX_STARTS_PER_SWEEP).toBe(3);
    for (const id of IDS) await prisma.securityAuditSchedule.create({ data: { scope: "MACHINE", machineId: id, cadence: "DAILY", hour: hourAgo2, createdAt: longAgo } });
    // A: an audit started BEFORE the slot is still running (lock held) → busy
    const t = await startTask(A, "SECURITY_AUDIT", rid(1), undefined);
    await prisma.machineTask.update({ where: { id: t.id }, data: { startedAt: longAgo } });
    m.fail.add(B);
    const r = await runAuditSchedules(now);
    expect(r.skipped).toEqual(expect.arrayContaining([{ machineId: A, reason: "busy" }, { machineId: B, reason: "offline" }]));
    expect(await prisma.machineTask.count({ where: { machineId: B } })).toBe(0); // discarded
    expect(r.started.length).toBe(3);
    expect(r.skipped.filter((s) => s.reason === "next_sweep").length).toBe(0);
    void finishTask;
  });

  it("cap: 5 due machines → 3 now (earliest due first), the other 2 at the next sweep", async () => {
    const { runAuditSchedules, dueAt } = await import("../../src/services/audit-scheduler.js");
    // a group schedule (spread within the hour: distinct due times)
    await prisma.machineGroup.create({ data: { id: G, name: "ux4-group", type: "STATIC", members: { create: IDS.map((machineId) => ({ machineId })) } } });
    await prisma.securityAuditSchedule.create({ data: { scope: "GROUP", groupId: G, cadence: "DAILY", hour: hourAgo2, createdAt: longAgo } });
    const at = (id: string) => dueAt({ scope: "GROUP", cadence: "DAILY", dayOfWeek: null, hour: hourAgo2, createdAt: longAgo }, id, null, now)!.getTime();
    const order = [...IDS].sort((x, y) => at(x) - at(y) || (x < y ? -1 : 1));
    const r1 = await runAuditSchedules(now);
    expect(r1.started).toEqual(order.slice(0, 3));
    expect(r1.skipped.filter((x) => x.reason === "next_sweep").map((x) => x.machineId).sort()).toEqual(order.slice(3).sort());
    const r2 = await runAuditSchedules(now);
    expect(r2.started.sort()).toEqual(order.slice(3).sort());
  });

  it("a machine's own schedule overrides its group's (disabled = none); a dynamic group by tag", async () => {
    const { effectiveSchedules, runAuditSchedules } = await import("../../src/services/audit-scheduler.js");
    const tag = await prisma.tag.upsert({ where: { name: "ux4-tag" }, create: { name: "ux4-tag" }, update: {} });
    for (const id of [A, B]) await prisma.machineTag.upsert({ where: { machineId_tagId: { machineId: id, tagId: tag.id } }, create: { machineId: id, tagId: tag.id }, update: {} });
    await prisma.machineGroup.create({ data: { id: G, name: "ux4-dyn", type: "DYNAMIC", filter: { tags: ["ux4-tag"] } } });
    await prisma.securityAuditSchedule.create({ data: { scope: "GROUP", groupId: G, cadence: "DAILY", hour: hourAgo2, createdAt: longAgo } });
    await prisma.securityAuditSchedule.create({ data: { scope: "MACHINE", machineId: B, cadence: "DAILY", hour: hourAgo2, enabled: false, createdAt: longAgo } });
    const eff = await effectiveSchedules();
    expect(eff.get(A)!.map((s) => s.groupId)).toEqual([G]);
    expect(eff.get(B)).toEqual([]);
    expect(eff.has(C)).toBe(false);
    expect((await runAuditSchedules(now)).started).toEqual([A]);
    await prisma.machineTag.deleteMany({ where: { tagId: tag.id } });
    await prisma.tag.delete({ where: { id: tag.id } });
  });

  it("HARDENING_INDEX_DROP and NEW_LYNIS_WARNING: fired after the audit that changes things, resolved by the next one; accepted warnings excluded", async () => {
    const { recordSecurityScan } = await import("../../src/services/security-scan.js");
    const { initAlertState, invalidateAlertRulesCache, evaluateMetrics } = await import("../../src/services/alert-engine.js");
    const drop = await prisma.alertRule.create({ data: { name: "ux4-drop", conditionType: "HARDENING_INDEX_DROP", threshold: 5, machineIds: [A] } });
    const warn = await prisma.alertRule.create({ data: { name: "ux4-warn", conditionType: "NEW_LYNIS_WARNING", machineIds: [A] } });
    invalidateAlertRulesCache();
    await initAlertState();
    const state = async (ruleId: string) => (await prisma.alertState.findFirst({ where: { ruleId, machineId: A }, orderBy: { firedAt: "desc" } }))?.status ?? null;
    const scan = async (idx: number, warnings: string[], suggestions: string[] = ["SSH-7408"]) => {
      await recordSecurityScan(A, { hardening_index: idx, warnings: warnings.map((id) => ({ id, text: `w ${id}` })), suggestions: suggestions.map((id) => ({ id, text: `s ${id}` })) });
      await new Promise((r) => setTimeout(r, 5));
    };
    await scan(70, ["PKGS-7392"]);
    expect([await state(drop.id), await state(warn.id)]).toEqual([null, null]); // one audit: nothing to compare
    await scan(66, ["PKGS-7392"]); // -4 < 5, no new warning
    expect([await state(drop.id), await state(warn.id)]).toEqual([null, null]);
    await scan(60, ["PKGS-7392", "AUTH-9308"]); // -6, + AUTH-9308
    expect([await state(drop.id), await state(warn.id)]).toEqual(["FIRING", "FIRING"]);
    const fired = await prisma.alertState.findFirst({ where: { ruleId: warn.id, machineId: A, status: "FIRING" } });
    expect(fired!.details).toMatchObject({ conditionType: "NEW_LYNIS_WARNING", count: 1, warnings: [{ testId: "AUTH-9308" }] });
    // a heartbeat's metrics no longer resolve posture alerts
    await evaluateMetrics(A, { cpu_percent: 1, memory_percent: 1 });
    expect([await state(drop.id), await state(warn.id)]).toEqual(["FIRING", "FIRING"]);
    await scan(61, ["PKGS-7392", "AUTH-9308"], ["SSH-7408", "BOOT-5122"]); // +1, a new SUGGESTION only: not a warning
    expect([await state(drop.id), await state(warn.id)]).toEqual(["RESOLVED", "RESOLVED"]);
    // a new warning that is ACCEPTED on the machine does not fire
    await prisma.findingAcceptance.create({ data: { machineId: A, testId: "FIRE-4512", status: "ACCEPTED", reason: "known" } });
    await scan(61, ["PKGS-7392", "AUTH-9308", "FIRE-4512"]);
    expect(await state(warn.id)).toBe("RESOLVED");
    await prisma.findingAcceptance.deleteMany({ where: { machineId: A } });
  });
});
