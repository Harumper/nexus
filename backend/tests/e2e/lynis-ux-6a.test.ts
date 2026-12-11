import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { enterExclusive, EXCLUSIVE_HOOK_TIMEOUT_MS } from "../helpers/exclusive.js";

// LYNIS-UX-6a — a scheduled audit = a local time (hour, minute) in an IANA time
// zone, its slots computed by croner (pinned): "Friday 11:00 Europe/Paris"
// stays 11:00 in Paris in April (it moved to 12:00 when stored in UTC). A
// cursor (nextRunAt) set at each save; a missed slot caught up within 12 h
// only, one audit; one task per (machine, slot) even with two backends.

const m = vi.hoisted(() => {
  if (process.env.NEXUS_TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.NEXUS_TEST_DATABASE_URL;
  return { dispatched: [] as Array<{ id: string }> };
});
vi.mock("../../src/services/action-dispatcher.js", async (orig) => ({
  ...((await orig()) as Record<string, unknown>),
  dispatchAction: async (machineId: string, _a: unknown, _u?: string, _r?: string, opts?: { requestId?: string }) => {
    m.dispatched.push({ id: machineId });
    return { success: true, requestId: opts?.requestId };
  },
}));
vi.mock("../../src/websocket/dashboard.js", () => ({ broadcastToDashboard: () => {} }));

import {
  CATCH_UP_MAX_MS,
  currentSlot,
  cursorOnSave,
  dueAt,
  isTimeZone,
  lastSlot,
  machineOffsetMs,
  nextRun,
  parseScheduleInput,
  slotAfter,
  slotClosesAt,
  SPREAD_MS,
  SWEEP_MS,
} from "../../src/services/audit-scheduler.js";

const read = (p: string) => readFileSync(join(__dirname, "../../..", p), "utf8");
const D = (iso: string) => new Date(iso);
const T = (iso: string) => Date.parse(iso);
const iso = (d: Date) => d.toISOString();
const HOUR = 3_600_000;
const friday11Paris = { cadence: "WEEKLY" as const, dayOfWeek: 5, hour: 11, minute: 0, timeZone: "Europe/Paris" };

describe("LYNIS-UX-6a — local time + IANA zone, slots by croner", () => {
  it("input: timeZone absent = UTC (clients from before), IANA only; minute 0-59", () => {
    expect(parseScheduleInput({ cadence: "DAILY", hour: 3 })).toEqual({ cadence: "DAILY", dayOfWeek: null, hour: 3, minute: 0, timeZone: "UTC", enabled: true });
    for (const tz of ["Europe/Paris", "Asia/Kolkata", "America/St_Johns", "Asia/Kathmandu", "UTC", "America/Argentina/Buenos_Aires", "Etc/GMT+5"])
      expect(parseScheduleInput({ cadence: "DAILY", hour: 3, minute: 45, timeZone: tz }), tz).toMatchObject({ timeZone: tz, minute: 45 });
    for (const tz of ["Mars/Olympus", "", "../../etc/passwd", "Europe/Paris; rm", 3, null, "A".repeat(65)]) {
      expect(isTimeZone(tz), String(tz)).toBe(false);
      expect(parseScheduleInput({ cadence: "DAILY", hour: 3, timeZone: tz })).toBe("timeZone must be an IANA time zone (e.g. Europe/Paris)");
    }
    for (const minute of [60, -1, 2.5, "15", null]) expect(typeof parseScheduleInput({ cadence: "DAILY", hour: 3, minute }), String(minute)).toBe("string");
  });

  it("THE defect: Friday 11:00 Europe/Paris entered in December still runs at 11:00 Paris in April", () => {
    expect(iso(slotAfter(friday11Paris, D("2026-12-10T00:00:00Z")))).toBe("2026-12-11T10:00:00.000Z"); // CET, UTC+1
    expect(iso(slotAfter(friday11Paris, D("2027-04-10T00:00:00Z")))).toBe("2027-04-16T09:00:00.000Z"); // CEST, UTC+2
    const local = (d: Date) => d.toLocaleString("fr-FR", { timeZone: "Europe/Paris", weekday: "long", hour: "2-digit", minute: "2-digit" });
    for (const from of ["2026-12-10T00:00:00Z", "2027-04-10T00:00:00Z", "2027-07-01T00:00:00Z", "2027-11-01T00:00:00Z"])
      expect(local(slotAfter(friday11Paris, D(from))), from).toBe("vendredi 11:00");
    // the display follows: the next run seen in April is 11:00 Paris
    expect(iso(nextRun({ ...friday11Paris, scope: "MACHINE" }, "m", D("2027-04-10T00:00:00Z")))).toBe("2027-04-16T09:00:00.000Z");
  });

  it("half-hour zones: Kolkata (+05:30) and St. John's (−03:30 / −02:30)", () => {
    const kolkata = { cadence: "WEEKLY" as const, dayOfWeek: 1, hour: 3, minute: 15, timeZone: "Asia/Kolkata" };
    expect(iso(slotAfter(kolkata, D("2026-12-11T00:00:00Z")))).toBe("2026-12-13T21:45:00.000Z"); // Sunday 21:45 UTC
    expect(iso(slotAfter(kolkata, D("2027-07-01T00:00:00Z")))).toBe("2027-07-04T21:45:00.000Z"); // no DST in India
    const stJohns = { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, minute: 0, timeZone: "America/St_Johns" };
    expect(iso(slotAfter(stJohns, D("2026-12-11T12:00:00Z")))).toBe("2026-12-12T06:30:00.000Z");
    expect(iso(slotAfter(stJohns, D("2027-07-01T12:00:00Z")))).toBe("2027-07-02T05:30:00.000Z");
    expect(iso(lastSlot(stJohns, D("2026-12-12T06:30:00Z")))).toBe("2026-12-12T06:30:00.000Z"); // at the slot = this slot
    expect(iso(lastSlot(stJohns, D("2026-12-12T06:29:59.999Z")))).toBe("2026-12-11T06:30:00.000Z");
    // a schedule from before UX-6a: UTC, exactly as before
    expect(iso(slotAfter({ cadence: "DAILY", dayOfWeek: null, hour: 3 }, D("2026-12-11T12:00:00Z")))).toBe("2026-12-12T03:00:00.000Z");
  });

  it("DST nights (Paris): 02:30 that does not exist runs at 03:00; 02:30 that happens twice runs once", () => {
    const s = { cadence: "DAILY" as const, dayOfWeek: null, hour: 2, minute: 30, timeZone: "Europe/Paris" };
    const runs = (from: string, n: number) => {
      const out: string[] = [];
      let t = D(from);
      for (let i = 0; i < n; i++) out.push(iso((t = slotAfter(s, t))));
      return out;
    };
    // 28/03/2027: 02:00 → 03:00
    expect(runs("2027-03-26T12:00:00Z", 3)).toEqual(["2027-03-27T01:30:00.000Z", "2027-03-28T01:00:00.000Z", "2027-03-29T00:30:00.000Z"]);
    // 31/10/2027: 03:00 → 02:00, 02:30 twice — only the first (00:30Z), not 01:30Z
    expect(runs("2027-10-29T12:00:00Z", 3)).toEqual(["2027-10-30T00:30:00.000Z", "2027-10-31T00:30:00.000Z", "2027-11-01T01:30:00.000Z"]);
  });

  it("machine = the exact minute; group = spread over the hour that follows it", () => {
    const s = { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, minute: 0, timeZone: "America/St_Johns", createdAt: D("2026-12-01T00:00:00Z") };
    const id = "machine-7";
    expect(dueAt({ ...s, scope: "MACHINE" }, id, null, D("2026-12-12T06:29:59Z"))).toBeNull();
    expect(iso(dueAt({ ...s, scope: "MACHINE" }, id, null, D("2026-12-12T06:30:00Z"))!)).toBe("2026-12-12T06:30:00.000Z");
    const at = T("2026-12-12T06:30:00Z") + machineOffsetMs(id);
    expect(machineOffsetMs(id)).toBeGreaterThan(0);
    expect(dueAt({ ...s, scope: "GROUP" }, id, null, new Date(at - 1))).toBeNull();
    expect(dueAt({ ...s, scope: "GROUP" }, id, null, new Date(at))!.getTime()).toBe(at);
    for (const x of Array.from({ length: 30 }, (_, i) => `m-${i}`)) {
      const n = nextRun({ ...s, scope: "GROUP" }, x, D("2026-12-11T12:00:00Z")).getTime() - T("2026-12-12T06:30:00Z");
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(SPREAD_MS);
    }
  });

  it("catch-up: up to 12 h after the slot, one audit, never later; nor after an audit since the slot", () => {
    expect(CATCH_UP_MAX_MS).toBe(12 * HOUR);
    const s = { cadence: "DAILY" as const, dayOfWeek: null, hour: 3, minute: 0, timeZone: "UTC", scope: "MACHINE" as const, createdAt: D("2026-12-01T00:00:00Z") };
    const slot = T("2026-12-11T03:00:00Z");
    expect(dueAt(s, "m", null, new Date(slot + CATCH_UP_MAX_MS))!.getTime()).toBe(slot);
    expect(dueAt(s, "m", null, new Date(slot + CATCH_UP_MAX_MS + 1))).toBeNull();
    expect(dueAt(s, "m", new Date(slot + 1), new Date(slot + HOUR))).toBeNull();
    // weekly, backend down for days: only the latest slot counts, and only within 12 h of it
    const w = { ...s, cadence: "WEEKLY" as const, dayOfWeek: 1 };
    expect(dueAt({ ...w, nextRunAt: D("2026-11-30T03:00:00Z") }, "m", null, D("2026-12-14T05:00:00Z"))!.toISOString()).toBe("2026-12-14T03:00:00.000Z");
    expect(dueAt({ ...w, nextRunAt: D("2026-11-30T03:00:00Z") }, "m", null, D("2026-12-16T05:00:00Z"))).toBeNull();
  });

  it("the cursor: set to the first slot after a save (a save never starts a past slot), superseded by a newer slot, closed after the window", () => {
    const s = { cadence: "DAILY" as const, dayOfWeek: null, hour: 9, minute: 0, timeZone: "Europe/Paris", enabled: true };
    const saved = cursorOnSave(s, D("2026-12-11T10:00:00Z"))!; // saved at 11:00 Paris for 09:00 Paris
    expect(iso(saved)).toBe("2026-12-12T08:00:00.000Z");
    expect(cursorOnSave({ ...s, enabled: false }, D("2026-12-11T10:00:00Z"))).toBeNull();
    const c = { ...s, scope: "MACHINE" as const, createdAt: D("2026-11-01T00:00:00Z"), nextRunAt: saved };
    expect(dueAt(c, "m", null, D("2026-12-11T10:00:00Z"))).toBeNull(); // today's 09:00 was before the save
    expect(iso(currentSlot(c, D("2026-12-11T10:00:00Z")))).toBe("2026-12-12T08:00:00.000Z");
    expect(iso(dueAt(c, "m", null, D("2026-12-12T08:00:00Z"))!)).toBe("2026-12-12T08:00:00.000Z");
    expect(iso(currentSlot(c, D("2026-12-20T12:00:00Z")))).toBe("2026-12-20T08:00:00.000Z"); // superseded
    // no cursor (before UX-6a): the last slot if the schedule existed, else the next
    expect(iso(currentSlot({ ...c, nextRunAt: null }, D("2026-12-11T10:00:00Z")))).toBe("2026-12-11T08:00:00.000Z");
    expect(iso(currentSlot({ ...c, nextRunAt: null, createdAt: D("2026-12-11T09:00:00Z") }, D("2026-12-11T10:00:00Z")))).toBe("2026-12-12T08:00:00.000Z");
    expect(iso(slotClosesAt("MACHINE", saved))).toBe("2026-12-12T20:00:00.000Z");
    expect(iso(slotClosesAt("GROUP", saved))).toBe("2026-12-12T21:00:00.000Z");
  });
});

describe("LYNIS-UX-6a — wiring", () => {
  it("croner pinned, a sweep every minute, the cursor on every save, the migration", () => {
    expect(JSON.parse(read("backend/package.json")).dependencies.croner).toBe("11.0.1");
    expect(SWEEP_MS).toBe(60_000);
    const routes = read("backend/src/routes/security.ts");
    expect(routes.match(/nextRunAt: cursorOnSave\(input\)/g)?.length).toBe(4); // create + update, machine and group
    const sched = read("backend/src/services/audit-scheduler.ts");
    expect(sched).toContain('import { Cron } from "croner";');
    expect(sched).toContain("startTask(d.machineId, \"SECURITY_AUDIT\", requestId, undefined, prisma, now, undefined, d.slot)");
    const sql = read("backend/prisma/migrations/20261211050000_audit_schedule_timezone/migration.sql");
    for (const x of [
      `ADD COLUMN "minute" INTEGER NOT NULL DEFAULT 0`,
      `CHECK ("minute" >= 0 AND "minute" <= 59)`,
      `ADD COLUMN "timeZone" TEXT NOT NULL DEFAULT 'UTC'`,
      `ADD COLUMN "nextRunAt" TIMESTAMP(3)`,
      `CREATE UNIQUE INDEX "MachineTask_machineId_scheduledSlot_key" ON "MachineTask"("machineId", "scheduledSlot")`,
    ])
      expect(sql).toContain(x);
    expect(read("backend/prisma/schema.prisma")).toContain("@@unique([machineId, scheduledSlot])");
    expect(read("CLAUDE.md")).not.toContain("never store a local time or a time zone");
  });

  it("every test file that writes schedules or sweeps takes the shared section (files run in parallel on one database)", () => {
    const dir = join(__dirname);
    const users = readdirSync(dir).filter((f) => f.endsWith(".test.ts") && /securityAuditSchedule\.(create|upsert|update)|runAuditSchedules\(/.test(readFileSync(join(dir, f), "utf8")));
    expect(users.sort()).toEqual(["lynis-ux-4.test.ts", "lynis-ux-5.test.ts", "lynis-ux-6a.test.ts"]);
    for (const f of users) expect(readFileSync(join(dir, f), "utf8"), f).toContain('release = await enterExclusive("audit-schedules");');
  });
});

const URL = process.env.NEXUS_TEST_DATABASE_URL;
describe.skipIf(!URL)("LYNIS-UX-6a — the sweep, on a real PostgreSQL", () => {
  const A = "m-ux6a-a";
  const B = "m-ux6a-b";
  const G = "g-ux6a";
  let prisma: typeof import("../../src/services/database.js").prisma;
  let sched: typeof import("../../src/services/audit-scheduler.js");
  const clean = async () => {
    await prisma.securityAuditSchedule.deleteMany({ where: { OR: [{ machineId: { in: [A, B] } }, { groupId: G }] } });
    await prisma.machineGroup.deleteMany({ where: { id: G } });
    await prisma.machineTask.deleteMany({ where: { machineId: { in: [A, B] } } });
  };
  /** what the PUT route stores */
  const save = async (where: { machineId: string } | { groupId: string }, body: unknown, at: Date) => {
    const input = parseScheduleInput(body);
    if (typeof input === "string") throw new Error(input);
    return prisma.securityAuditSchedule.create({
      data: { scope: "machineId" in where ? "MACHINE" : "GROUP", ...where, ...input, nextRunAt: cursorOnSave(input, at), createdAt: at },
    });
  };
  /** a sweep every minute; each audit ends at once */
  const sweepEveryMinute = async (from: string, to: string) => {
    const started: string[] = [];
    for (let t = T(from); t <= T(to); t += 60_000) {
      const r = await sched.runAuditSchedules(new Date(t));
      for (const id of r.started) started.push(`${id}@${new Date(t).toISOString()}`);
      await prisma.machineTask.updateMany({ where: { machineId: { in: [A, B] }, status: "RUNNING" }, data: { status: "SUCCEEDED", finishedAt: new Date(t) } });
    }
    return started;
  };
  let release = () => {};
  beforeAll(async () => {
    release = await enterExclusive("audit-schedules"); // the sweep sees every schedule: one file at a time
    prisma = (await import("../../src/services/database.js")).prisma;
    sched = await import("../../src/services/audit-scheduler.js");
    for (const id of [A, B]) await prisma.machine.upsert({ where: { id }, create: { id, name: id, status: "ONLINE" }, update: { status: "ONLINE" } });
  }, EXCLUSIVE_HOOK_TIMEOUT_MS);
  beforeEach(async () => {
    m.dispatched.length = 0;
    await clean();
    await prisma.machine.updateMany({ where: { id: { in: [A, B] } }, data: { status: "ONLINE" } });
  });
  afterAll(async () => {
    await clean();
    await prisma.machine.deleteMany({ where: { id: { in: [A, B] } } });
    await prisma.$disconnect();
    release();
  });

  it("Friday 11:00 Europe/Paris saved on 11/12/2026: in April it starts at 11:00 Paris, once, not at 12:00", async () => {
    await save({ machineId: A }, { cadence: "WEEKLY", dayOfWeek: 5, hour: 11, minute: 0, timeZone: "Europe/Paris" }, D("2026-12-11T09:00:00Z"));
    // Friday 16/04/2027, 10:30 → 12:30 Paris (CEST)
    expect(await sweepEveryMinute("2027-04-16T08:30:00Z", "2027-04-16T10:30:00Z")).toEqual([`${A}@2027-04-16T09:00:00.000Z`]);
    const s = await prisma.securityAuditSchedule.findUniqueOrThrow({ where: { machineId: A } });
    expect(iso(s.nextRunAt!)).toBe("2027-04-16T09:00:00.000Z"); // the slot it works on until closed
    expect((await sched.scheduleSummaries(D("2027-04-16T10:30:00Z"))).get(A)).toMatchObject({ timeZone: "Europe/Paris", hour: 11, minute: 0, nextRunAt: "2027-04-23T09:00:00.000Z" });
    const task = await prisma.machineTask.findFirstOrThrow({ where: { machineId: A } });
    expect(iso(task.scheduledSlot!)).toBe("2027-04-16T09:00:00.000Z");
  }, 60_000);

  it("Kolkata machine schedule (Monday 03:15): not at 21:44 UTC Sunday, at 21:45", async () => {
    await save({ machineId: A }, { cadence: "WEEKLY", dayOfWeek: 1, hour: 3, minute: 15, timeZone: "Asia/Kolkata" }, D("2026-12-11T10:00:00Z"));
    expect(await sweepEveryMinute("2026-12-13T21:40:00Z", "2026-12-13T21:50:00Z")).toEqual([`${A}@2026-12-13T21:45:00.000Z`]);
  });

  it("St. John's group schedule (03:00 = 06:30 UTC): the member starts at 06:30 + its offset", async () => {
    await prisma.machineGroup.create({ data: { id: G, name: "ux6a-group", type: "STATIC", members: { create: [{ machineId: B }] } } });
    await save({ groupId: G }, { cadence: "DAILY", hour: 3, minute: 0, timeZone: "America/St_Johns" }, D("2026-12-11T12:00:00Z"));
    const at = T("2026-12-12T06:30:00Z") + machineOffsetMs(B);
    expect(await sweepEveryMinute("2026-12-12T06:25:00Z", "2026-12-12T07:35:00Z")).toEqual([`${B}@${new Date(at).toISOString()}`]);
  }, 60_000);

  it("a save never starts a past slot; a schedule from before UX-6a (no cursor, UTC) runs as before", async () => {
    // 09:00 Paris saved at 11:00 Paris: nothing today
    await save({ machineId: A }, { cadence: "DAILY", hour: 9, timeZone: "Europe/Paris" }, D("2026-12-11T10:00:00Z"));
    expect(await sweepEveryMinute("2026-12-11T10:00:00Z", "2026-12-11T10:05:00Z")).toEqual([]);
    // old row: no cursor, timeZone default UTC, created long ago, slot 2 h ago → caught up now, cursor stored
    await prisma.securityAuditSchedule.create({ data: { scope: "MACHINE", machineId: B, cadence: "DAILY", hour: 8, createdAt: D("2026-11-01T00:00:00Z") } });
    expect((await sched.runAuditSchedules(D("2026-12-11T10:00:00Z"))).started).toEqual([B]);
    const s = await prisma.securityAuditSchedule.findUniqueOrThrow({ where: { machineId: B } });
    expect([s.timeZone, s.minute, iso(s.nextRunAt!)]).toEqual(["UTC", 0, "2026-12-11T08:00:00.000Z"]);
  });

  it("offline at the slot: caught up when back within 12 h; beyond, the next slot (cursor moved)", async () => {
    await save({ machineId: A }, { cadence: "DAILY", hour: 3, timeZone: "UTC" }, D("2026-12-10T12:00:00Z"));
    await save({ machineId: B }, { cadence: "DAILY", hour: 3, timeZone: "UTC" }, D("2026-12-10T12:00:00Z"));
    await prisma.machine.updateMany({ where: { id: { in: [A, B] } }, data: { status: "OFFLINE" } });
    expect((await sched.runAuditSchedules(D("2026-12-11T03:00:00Z"))).skipped.map((x) => x.reason)).toEqual(["offline", "offline"]);
    await prisma.machine.update({ where: { id: A }, data: { status: "ONLINE" } });
    expect((await sched.runAuditSchedules(D("2026-12-11T14:59:00Z"))).started).toEqual([A]); // 11 h 59 late
    await prisma.machine.update({ where: { id: B }, data: { status: "ONLINE" } });
    expect((await sched.runAuditSchedules(D("2026-12-11T15:00:01Z"))).started).toEqual([]); // 12 h late + 1 s
    expect(iso((await prisma.securityAuditSchedule.findUniqueOrThrow({ where: { machineId: B } })).nextRunAt!)).toBe("2026-12-12T03:00:00.000Z");
  });

  it("two backends sweeping at once: one audit; the same slot can never get a second task", async () => {
    await save({ machineId: A }, { cadence: "DAILY", hour: 3, timeZone: "UTC" }, D("2026-12-10T12:00:00Z"));
    const now = D("2026-12-11T03:00:00Z");
    const [r1, r2] = await Promise.all([sched.runAuditSchedules(now), sched.runAuditSchedules(now)]);
    expect([...r1.started, ...r2.started]).toEqual([A]);
    expect(await prisma.machineTask.count({ where: { machineId: A } })).toBe(1);
    // even once the first audit has ended (lock free), the slot stays taken
    await prisma.machineTask.updateMany({ where: { machineId: A }, data: { status: "SUCCEEDED" } });
    const { startTask, TaskSlotTakenError } = await import("../../src/services/machine-tasks.js");
    await expect(startTask(A, "SECURITY_AUDIT", "req-ux6a-dup", undefined, prisma, now, undefined, now)).rejects.toBeInstanceOf(TaskSlotTakenError);
  });
});
