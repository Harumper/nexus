import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// UPD-2b — ONE update count: the last PACKAGE_CHECK (services/update-count.ts),
// deferred (phased / kept back / held) apart. Read by the machine page's
// banner and Attention panel (signals), the machines list, the Updates panel
// and the UPDATES_AVAILABLE alert; refreshed by every `updates.check.result`.
// health_summary's raw `updates` is no longer a source.

vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
});
const broadcasts: any[] = [];
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: (m: unknown) => broadcasts.push(m) }));
vi.mock("../../src/services/notifications.js", () => ({ dispatchNotifications: async () => [] }));

import { countUpdates, withCounts } from "../../src/services/update-count.js";
import { updateAlertState } from "../../src/services/alert-engine.js";
import { staleForCheck, UPDATE_CHECK_MAX_AGE_MS, MAX_CHECKS_PER_SWEEP } from "../../src/services/update-check-sweep.js";
import { withoutUpdates } from "../../src/services/machine-signals.js";
import { normalizeCheck } from "../../src/services/package-check.js";
import { countsFromCheckEvent, checkEventCounts } from "../../../frontend/src/services/update-counts";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const pkg = (name: string, o: { security?: boolean; deferred?: boolean } = {}) => ({ name, current_version: "1", new_version: "2", security_update: !!o.security, deferred: !!o.deferred });
// the gitlab case: 15 phased packages, nothing installable now
const PHASED = { package_manager: "apt", total_updates: 15, security_updates: 0, deferred_updates: 15, packages: Array.from({ length: 15 }, (_, i) => pkg(`p${i}`, { deferred: true })) };

describe("UPD-2b — the count (pure)", () => {
  it("pending = what apt installs now; deferred (phased / kept back / held) apart; security among pending", () => {
    expect(countUpdates(PHASED)).toEqual({ pending: 0, security: 0, deferred: 15, listed: 15 });
    const r = { packages: [pkg("openssl", { security: true }), pkg("curl"), pkg("gpgv", { deferred: true, security: true }), pkg("linux-image-generic")], holds: ["linux-image-generic"] };
    expect(countUpdates(r)).toEqual({ pending: 2, security: 1, deferred: 2, listed: 4 });
    expect(countUpdates({ packages: [], total_updates: 0, holds: [] })).toEqual({ pending: 0, security: 0, deferred: 0, listed: 0 });
    // a result without its list: the agent's totals, bounded
    expect(countUpdates({ total_updates: 5, deferred_updates: 2, security_updates: 9 })).toEqual({ pending: 3, security: 3, deferred: 2, listed: 5 });
    for (const junk of [null, undefined, 42, "x", { packages: "x" }, { packages: [null, 1] }]) expect(countUpdates(junk)).toEqual({ pending: 0, security: 0, deferred: 0, listed: 0 });
  });

  it("the check's stored / broadcast result carries its counts", () => {
    const r = normalizeCheck({ ...PHASED, packages: [...PHASED.packages, pkg("curl", { security: true })] }, ["p0"]);
    expect(r.counts).toEqual({ pending: 1, security: 1, deferred: 15, listed: 16 });
    expect(withCounts({ packages: [pkg("a")] }).counts.pending).toBe(1);
  });

  it("the alert: pending > threshold (deferred never counted); never checked = left as it is", () => {
    const at = "2026-12-11T08:00:00.000Z";
    expect(updateAlertState({ threshold: null }, { ...countUpdates(PHASED), checkedAt: at })).toMatchObject({ fired: false, details: { count: 0, deferred: 15 } });
    expect(updateAlertState({ threshold: 0 }, { pending: 1, security: 0, deferred: 0, listed: 1, checkedAt: at })!.fired).toBe(true);
    expect(updateAlertState({ threshold: 3 }, { pending: 3, security: 0, deferred: 9, listed: 12, checkedAt: at })!.fired).toBe(false);
    expect(updateAlertState({ threshold: 3 }, { pending: 4, security: 2, deferred: 0, listed: 4, checkedAt: at })).toEqual({
      fired: true,
      details: { conditionType: "UPDATES_AVAILABLE", count: 4, security: 2, deferred: 0, threshold: 3, checkedAt: at },
    });
    expect(updateAlertState({ threshold: 0 }, null)).toBeNull();
  });

  it("the sweep: ONLINE machines whose last check is older than 24 h (or none), oldest first, capped", () => {
    const now = new Date("2026-12-11T12:00:00Z");
    const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
    expect(UPDATE_CHECK_MAX_AGE_MS).toBe(24 * 3_600_000);
    const ms = [{ id: "a", status: "ONLINE" }, { id: "b", status: "ONLINE" }, { id: "c", status: "OFFLINE" }, { id: "d", status: "ONLINE" }, { id: "e", status: "ONLINE" }, { id: "f", status: "ONLINE" }];
    const last = new Map([["a", ago(23)], ["b", ago(25)], ["c", ago(100)], ["d", ago(48)], ["f", ago(24)]]);
    expect(staleForCheck(ms, last, now)).toEqual(["e", "d", "b"].slice(0, MAX_CHECKS_PER_SWEEP)); // e never checked
    expect(staleForCheck(ms.slice(0, 2), new Map([["a", ago(1)], ["b", ago(2)]]), now)).toEqual([]);
  });

  it("health_summary's raw `updates` is dropped from what the backend keeps", () => {
    expect(withoutUpdates({ services: { count: 0 }, updates: { count: 15, security: 0 } })).toEqual({ services: { count: 0 } });
    expect(withoutUpdates(null)).toBeNull();
  });

  it("the screens take the counts of a successful check of their machine only", () => {
    const counts = { pending: 2, security: 1, deferred: 15, listed: 17 };
    const ok = { type: "updates.check.result", machine_id: "m1", data: { success: true, counts, checked_at: "2026-12-11T10:00:00Z" } };
    expect(countsFromCheckEvent(ok, "m1")).toEqual({ ...counts, checkedAt: "2026-12-11T10:00:00Z" });
    expect(countsFromCheckEvent(ok, "m2")).toBeNull();
    expect(countsFromCheckEvent({ ...ok, data: { success: false, after_update: true, code: "RECHECK_BUSY" } }, "m1")).toBeNull();
    expect(countsFromCheckEvent({ ...ok, data: { success: true, result: {} } }, "m1")).toBeNull(); // no counts = not a source
    expect(countsFromCheckEvent({ ...ok, type: "update.result" }, "m1")).toBeNull();
    expect(checkEventCounts(ok)).toEqual({ machineId: "m1", counts: { ...counts, checkedAt: "2026-12-11T10:00:00Z" } });
  });
});

describe("UPD-2b — wiring", () => {
  it("the alert no longer polls health_summary for updates; it reads the count after each check and every 5 min", () => {
    const eng = read("backend/src/services/alert-engine.ts");
    const health = /const HEALTH_CHECK_CONDITIONS[^;]*;/.exec(eng)![0];
    expect(health).not.toContain("UPDATES_AVAILABLE");
    expect(eng).not.toMatch(/summary\?\.updates/);
    expect(read("backend/src/services/package-check-deps.ts")).toContain("afterCheck: (machineId) => evaluateUpdateAlerts([machineId])");
    expect(read("backend/src/index.ts")).toMatch(/jitteredInterval\(\s*"update-checks",\s*\(\) => runUpdateCheckSweep\(packageCheckDeps\)/);
    // the sweep starts checks through the button's path (apt lock)
    expect(read("backend/src/services/update-check-sweep.ts")).toContain("await startPackageCheck(id, undefined, deps)");
  });

  it("served with the machine (list, signals), and with a check stored before UPD-2b", () => {
    expect(read("backend/src/routes/machines.ts")).toContain("updates: updateCounts.get(m.id) ?? null,");
    expect(read("backend/src/routes/signals.ts")).toContain("updates: await machineUpdateCounts(id)");
    expect(read("backend/src/routes/tasks.ts")).toContain("task: task ? withCheckCounts(task) : task");
    expect(read("backend/src/services/machine-signals.ts")).toContain('kind === "health" ? withoutUpdates(payload.data) : payload.data');
  });

  it("the screens read THE count, never re-count packages, and follow updates.check.result", () => {
    const att = read("frontend/src/hooks/useMachineAttention.tsx");
    expect(att).toContain("updatesCount: updates?.pending ?? 0,");
    expect(att).not.toMatch(/health\?\.data\?\.updates/);
    expect(att).toContain("countsFromCheckEvent(msg, machineId)");
    const panel = read("frontend/src/components/UpdatePanel.tsx");
    expect(panel).toContain("const counts = packageData?.counts ?? null;");
    expect(panel).toContain("const deferredCount = counts?.deferred ?? 0;\n  const applicableCount = counts?.pending ?? 0;");
    expect(panel).not.toMatch(/\.filter\(\(p\) => !?p\.(deferred|security_update)\)/);
    expect(panel).not.toMatch(/\.filter\(\(p\) => p\.(deferred|security_update)\)/);
    expect(panel).toContain('data-testid="updates-pending">\n                {applicableCount}');
    expect(read("frontend/src/pages/Machines.tsx")).toContain("updateMachineStatus(c.machineId, { updates: c.counts })");
    const card = read("frontend/src/components/MachineCard.tsx");
    expect(card).toContain('data-testid="machine-updates"');
    expect(card).toMatch(/<Download className="w-3 h-3" \/>\s*\{machine\.updates\.pending\}/);
    const badges = read("frontend/src/components/HeaderBadges.tsx");
    expect(badges).toContain('{t("badges.updates", { count: updatesCount })}');
    expect(badges).toContain('{deferredUpdates > 0 && t("badges.deferredSuffix", { count: deferredUpdates })}');
    expect(read("frontend/src/services/update-counts.ts")).not.toMatch(/\.packages\b/);
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("UPD-2b — on a real PostgreSQL", () => {
  const IDS = ["m-u2b-a", "m-u2b-b", "m-u2b-c"];
  const [A, B, C] = IDS;
  let prisma: typeof import("../../src/services/database.js").prisma;
  let n = 7_000_000;
  const rid = () => `req_${(++n).toString(16).padStart(32, "0")}`;
  const check = async (machineId: string, result: unknown, at: Date, status: "SUCCEEDED" | "FAILED" = "SUCCEEDED") =>
    prisma.machineTask.create({ data: { machineId, kind: "PACKAGE_CHECK", lockKey: null, status, requestId: rid(), startedAt: at, finishedAt: at, expiresAt: at, result: result as object } });
  beforeAll(async () => {
    prisma = (await import("../../src/services/database.js")).prisma;
    for (const id of IDS) await prisma.machine.upsert({ where: { id }, create: { id, name: id, status: "ONLINE" }, update: { status: "ONLINE" } });
  });
  beforeEach(async () => {
    broadcasts.length = 0;
    await prisma.alertState.deleteMany({ where: { machineId: { in: IDS } } });
    await prisma.alertRule.deleteMany({ where: { name: { startsWith: "u2b-" } } });
    await prisma.machineTask.deleteMany({ where: { machineId: { in: IDS } } });
    const { initAlertState } = await import("../../src/services/alert-engine.js");
    await initAlertState();
  });
  afterAll(async () => {
    await prisma.alertState.deleteMany({ where: { machineId: { in: IDS } } });
    await prisma.alertRule.deleteMany({ where: { name: { startsWith: "u2b-" } } });
    await prisma.machine.deleteMany({ where: { id: { in: IDS } } });
    await prisma.$disconnect();
  });

  it("the count = the LAST successful check of each machine (a later failed one does not replace it)", async () => {
    const { latestUpdateCounts } = await import("../../src/services/update-count.js");
    await check(A, { packages: [pkg("x"), pkg("y")] }, new Date("2026-12-10T08:00:00Z"));
    await check(A, PHASED, new Date("2026-12-11T08:00:00Z"));
    await check(A, {}, new Date("2026-12-11T09:00:00Z"), "FAILED");
    await check(B, { packages: [pkg("openssl", { security: true })], holds: [] }, new Date("2026-12-11T07:00:00Z"));
    const c = await latestUpdateCounts(IDS);
    expect(c.get(A)).toEqual({ pending: 0, security: 0, deferred: 15, listed: 15, checkedAt: "2026-12-11T08:00:00.000Z" });
    expect(c.get(B)).toMatchObject({ pending: 1, security: 1, deferred: 0 });
    expect(c.has(C)).toBe(false); // never checked
  });

  it("UPDATES_AVAILABLE fires on pending updates, not on deferred ones, and resolves after the re-check", async () => {
    const { evaluateUpdateAlerts } = await import("../../src/services/alert-engine.js");
    const rule = await prisma.alertRule.create({ data: { name: "u2b-updates", conditionType: "UPDATES_AVAILABLE", threshold: 0, severity: "WARNING", enabled: true, machineIds: IDS } });
    await check(A, PHASED, new Date("2026-12-11T08:00:00Z"));
    await check(B, { packages: [pkg("openssl", { security: true }), pkg("curl")] }, new Date("2026-12-11T08:00:00Z"));
    await evaluateUpdateAlerts();
    const firing = async () => (await prisma.alertState.findMany({ where: { ruleId: rule.id, status: "FIRING" }, select: { machineId: true, details: true } }));
    expect((await firing()).map((a) => a.machineId)).toEqual([B]);
    expect((await firing())[0].details).toMatchObject({ count: 2, security: 1, deferred: 0 });
    // after the update, the re-check finds nothing left
    await check(B, { packages: [], holds: [] }, new Date("2026-12-11T09:00:00Z"));
    await evaluateUpdateAlerts([B]);
    expect(await firing()).toEqual([]);
  });

  it("after an update: the re-check's counts = what is stored = what the machine page and the list are served; the alert follows", async () => {
    const { startTaskedAction } = await import("../../src/services/task-dispatch.js");
    const { startTask, finishTask } = await import("../../src/services/machine-tasks.js");
    const { relayUpdateResponse } = await import("../../src/services/update-result-relay.js");
    const { recheckAfterUpdate } = await import("../../src/services/package-check.js");
    const { latestUpdateCounts, machineUpdateCounts } = await import("../../src/services/update-count.js");
    const { evaluateUpdateAlerts } = await import("../../src/services/alert-engine.js");
    const { waitFor } = await import("../helpers/wait-for.js");
    const rule = await prisma.alertRule.create({ data: { name: "u2b-chain", conditionType: "UPDATES_AVAILABLE", threshold: 0, severity: "WARNING", enabled: true, machineIds: [A] } });
    // before: 3 installable + 15 phased → the alert fires
    await check(A, { packages: [pkg("openssl", { security: true }), pkg("curl"), pkg("tzdata"), ...PHASED.packages], holds: [] }, new Date(Date.now() - 60_000));
    await evaluateUpdateAlerts([A]);
    expect(await prisma.alertState.count({ where: { ruleId: rule.id, status: "FIRING" } })).toBe(1);
    const tdeps = {
      startTask: (m: string, k: any, r: string, u?: string) => startTask(m, k, r, u),
      discardTask: async (id: string) => void (await prisma.machineTask.delete({ where: { id } })),
      dispatch: async (_m: string, _a: unknown, _u?: string, _r?: string, o?: { requestId?: string }) => ({ success: true, requestId: o?.requestId }),
    };
    const sent: any[] = [];
    const checkDeps = {
      start: (m: string, a: string, p: Record<string, unknown>, u: any) => startTaskedAction(m, a, p, u, tdeps as any),
      dispatch: async () => ({ success: true, requestId: rid() }),
      // the agent's list after the update: only the 15 phased packages are left
      wait: async (_r: string) => (sent.length === 0 ? (sent.push("list"), PHASED) : { holds: [] }),
      finish: (r: string, o: any) => finishTask(r, o),
      broadcast: (m: any) => broadcasts.push(m),
      afterCheck: (id: string) => evaluateUpdateAlerts([id]),
    };
    const upd = await startTaskedAction(A, "system.update", {}, { sub: "u1", role: "OPERATOR" }, tdeps as any);
    if (!upd.ok) throw new Error("update not started");
    let recheck: Promise<unknown> | null = null;
    relayUpdateResponse(A, { action_id: "system.update", request_id: upd.requestId, success: true, data: { success: true, output: "", package_count: 3 } }, {
      broadcast: () => {},
      finishTask: (r, o) => finishTask(r, o),
      onSucceeded: async (id) => {
        const started = await recheckAfterUpdate(id, checkDeps as any);
        recheck = (started as { done?: Promise<void> }).done ?? null;
      },
    });
    await waitFor("the re-check after the update started", () => recheck !== null);
    await recheck;
    const event = broadcasts.find((m) => m.type === "updates.check.result" && m.machine_id === A);
    expect(event.data).toMatchObject({ success: true, counts: { pending: 0, security: 0, deferred: 15, listed: 15 } });
    const stored = (await latestUpdateCounts([A])).get(A)!;
    const { checkedAt, ...storedCounts } = stored;
    expect(storedCounts).toEqual(event.data.counts); // the list (machines route) = the event
    expect(await machineUpdateCounts(A)).toEqual(stored); // the machine page (signals route) = the same
    expect(Date.parse(checkedAt)).toBeGreaterThan(Date.now() - 10_000);
    // the alert followed the re-check (afterCheck), deferred updates do not fire it
    expect(await prisma.alertState.count({ where: { ruleId: rule.id, status: "FIRING" } })).toBe(0);
  });

  it("the sweep checks a targeted machine whose list is stale, through the apt lock; nothing without a rule", async () => {
    const { runUpdateCheckSweep } = await import("../../src/services/update-check-sweep.js");
    const { startTask, finishTask } = await import("../../src/services/machine-tasks.js");
    const { startTaskedAction } = await import("../../src/services/task-dispatch.js");
    const sent: string[] = [];
    const deps = {
      start: (m: string, a: string, p: Record<string, unknown>, u: any) =>
        startTaskedAction(m, a, p, u, {
          startTask: (mm: string, k: any, r: string, uu?: string) => startTask(mm, k, r, uu),
          discardTask: async (id: string) => void (await prisma.machineTask.delete({ where: { id } })),
          dispatch: async (mm: string, _a: unknown, _u?: string, _r?: string, o?: { requestId?: string }) => (sent.push(mm), { success: true, requestId: o?.requestId }),
        } as any),
      dispatch: async () => ({ success: false }),
      wait: async () => {
        throw new Error("no answer in this test");
      },
      finish: (r: string, o: any) => finishTask(r, o),
      broadcast: () => {},
    };
    const now = new Date();
    expect((await runUpdateCheckSweep(deps as any, now)).started).toEqual([]); // no rule
    await prisma.alertRule.create({ data: { name: "u2b-sweep", conditionType: "UPDATES_AVAILABLE", threshold: 0, severity: "INFO", enabled: true, machineIds: [A, B, C] } });
    await check(A, PHASED, new Date(now.getTime() - 3_600_000)); // fresh
    await check(B, PHASED, new Date(now.getTime() - 30 * 3_600_000)); // stale
    await prisma.machine.update({ where: { id: C }, data: { status: "OFFLINE" } });
    const r = await runUpdateCheckSweep(deps as any, now);
    expect(r.started).toEqual([B]);
    expect(sent).toEqual([B]);
    // B's check now runs (apt lock): the next sweep does not start another one
    const r2 = await runUpdateCheckSweep(deps as any, now);
    expect(r2.started).toEqual([]);
    await prisma.machine.update({ where: { id: C }, data: { status: "ONLINE" } });
  });
});
