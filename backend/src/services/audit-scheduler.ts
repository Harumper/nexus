// LYNIS-UX-4 — scheduled Lynis audits.
//
// A schedule is per MACHINE or per GROUP (static members or dynamic filter,
// services/group-members.ts); a machine's own schedule overrides its groups'
// (a disabled machine schedule = no scheduled audit for that machine). Cadence
// DAILY or WEEKLY at an hour, in UTC.
//
// The sweep (every SWEEP_MS, jittered, index.ts) starts an audit on a machine
// when, at once:
//   - its slot has passed: the last slot of its schedule(s) — for a GROUP
//     schedule shifted by a FIXED per-machine offset in [0, SPREAD_MS) so the
//     group's machines don't all start together; a machine's OWN schedule runs
//     at the exact time asked (LYNIS-UX-5) — and the slot is not older than the
//     schedule itself;
//   - no audit was STARTED on it since that slot (scheduled or by hand, whatever
//     its outcome: a failed audit is not retried before the next slot);
//   - it is ONLINE, and Lynis is not known to be absent (MachineTool);
//   - the lynis lock is free (a running audit → skipped, TaskBusyError).
// At most MAX_STARTS_PER_SWEEP audits per sweep: the rest waits for the next.
// It goes through the same path as the Security tab's button (MachineTask
// BEFORE dispatchAction; the answer is persisted by security-audit-relay.ts,
// which also evaluates the posture alerts). security.audit is read-only.

import { prisma } from "./database.js";
import { dispatchAction, newRequestId } from "./action-dispatcher.js";
import { discardTask, startTask, TaskBusyError, TaskMachineNotFoundError } from "./machine-tasks.js";
import { groupMachinesWhere } from "./group-members.js";

export const SWEEP_MS = 5 * 60_000;
export const SPREAD_MS = 60 * 60_000;
export const MAX_STARTS_PER_SWEEP = 3;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface ScheduleTiming {
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
}
export type ScheduleScope = "MACHINE" | "GROUP";

/** Validates a schedule body; a string = the refusal. */
export function parseScheduleInput(body: unknown): (ScheduleTiming & { enabled: boolean }) | string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.cadence !== "DAILY" && b.cadence !== "WEEKLY") return "cadence must be DAILY or WEEKLY";
  if (!Number.isInteger(b.hour) || (b.hour as number) < 0 || (b.hour as number) > 23) return "hour must be an integer 0-23 (UTC)";
  let dayOfWeek: number | null = null;
  if (b.cadence === "WEEKLY") {
    if (!Number.isInteger(b.dayOfWeek) || (b.dayOfWeek as number) < 0 || (b.dayOfWeek as number) > 6) return "dayOfWeek must be an integer 0-6 (0 = Sunday) for a WEEKLY schedule";
    dayOfWeek = b.dayOfWeek as number;
  }
  const enabled = b.enabled === undefined ? true : b.enabled;
  if (typeof enabled !== "boolean") return "enabled must be a boolean";
  return { cadence: b.cadence, dayOfWeek, hour: b.hour as number, enabled };
}

/** Pure: the most recent slot of a schedule at or before `at` (UTC). */
export function lastSlot(s: ScheduleTiming, at: Date): Date {
  const day = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  let slot = day + s.hour * HOUR_MS;
  if (slot > at.getTime()) slot -= DAY_MS;
  if (s.cadence === "WEEKLY") {
    const dow = new Date(slot).getUTCDay();
    const back = (dow - (s.dayOfWeek ?? 0) + 7) % 7;
    slot -= back * DAY_MS;
  }
  return new Date(slot);
}

/** Pure: the machine's fixed offset in [0, SPREAD_MS) — same machine, same offset, every time. */
export function machineOffsetMs(machineId: string): number {
  let h = 2166136261;
  for (let i = 0; i < machineId.length; i++) {
    h ^= machineId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % (SPREAD_MS / 60_000)) * 60_000;
}

/**
 * Pure (LYNIS-UX-5): the shift of a machine's runs. Spread within the hour ONLY
 * for a group schedule (its machines must not start together); a machine's own
 * schedule = the exact time asked, no shift.
 */
export function scheduleOffsetMs(scope: ScheduleScope, machineId: string): number {
  return scope === "GROUP" ? machineOffsetMs(machineId) : 0;
}

/**
 * Pure: when the machine is due under this schedule, the time it became due
 * (slot + offset); else null. `createdAt` = the schedule's: a slot before it
 * does not count (creating a schedule does not start audits at once).
 */
export function dueAt(s: ScheduleTiming & { scope: ScheduleScope; createdAt: Date }, machineId: string, lastAuditStartedAt: Date | null, now: Date): Date | null {
  const offset = scheduleOffsetMs(s.scope, machineId);
  const slot = lastSlot(s, new Date(now.getTime() - offset));
  if (slot.getTime() < s.createdAt.getTime()) return null;
  if (lastAuditStartedAt && lastAuditStartedAt.getTime() >= slot.getTime()) return null;
  return new Date(slot.getTime() + offset);
}

/** Pure: the next run of a schedule for a machine (for display). */
export function nextRun(s: ScheduleTiming & { scope: ScheduleScope }, machineId: string, now: Date): Date {
  const offset = scheduleOffsetMs(s.scope, machineId);
  const last = lastSlot(s, new Date(now.getTime() - offset));
  return new Date(last.getTime() + (s.cadence === "WEEKLY" ? 7 : 1) * DAY_MS + offset);
}

type Schedule = Awaited<ReturnType<typeof prisma.securityAuditSchedule.findMany>>[number];

/** The schedule(s) that govern each machine: its own if any (even disabled), else its groups' enabled ones. */
export async function effectiveSchedules(): Promise<Map<string, Schedule[]>> {
  const schedules = await prisma.securityAuditSchedule.findMany({ include: { group: true } });
  const out = new Map<string, Schedule[]>();
  const own = new Set<string>();
  for (const s of schedules) {
    if (s.scope === "MACHINE" && s.machineId) {
      own.add(s.machineId);
      out.set(s.machineId, s.enabled ? [s] : []);
    }
  }
  for (const s of schedules) {
    if (s.scope !== "GROUP" || !s.enabled || !s.group) continue;
    const members = await prisma.machine.findMany({
      where: groupMachinesWhere({ id: s.group.id, type: s.group.type, filter: s.group.filter }),
      select: { id: true },
    });
    for (const m of members) {
      if (own.has(m.id)) continue;
      out.set(m.id, [...(out.get(m.id) ?? []), s]);
    }
  }
  return out;
}

export interface SweepResult {
  started: string[];
  skipped: Array<{ machineId: string; reason: string }>;
}

/** One pass of the scheduler. */
export async function runAuditSchedules(now = new Date()): Promise<SweepResult> {
  const result: SweepResult = { started: [], skipped: [] };
  const governed = await effectiveSchedules();
  const ids = [...governed.keys()].filter((id) => (governed.get(id) ?? []).length > 0);
  if (ids.length === 0) return result;

  const [machines, lastTasks, lynisAbsent] = await Promise.all([
    prisma.machine.findMany({ where: { id: { in: ids } }, select: { id: true, status: true } }),
    prisma.machineTask.findMany({
      where: { machineId: { in: ids }, kind: "SECURITY_AUDIT" },
      distinct: ["machineId"],
      orderBy: [{ machineId: "asc" }, { startedAt: "desc" }],
      select: { machineId: true, startedAt: true },
    }),
    prisma.machineTool.findMany({ where: { machineId: { in: ids }, name: "lynis", installed: false }, select: { machineId: true } }),
  ]);
  const status = new Map(machines.map((m) => [m.id, m.status]));
  const lastStart = new Map(lastTasks.map((t) => [t.machineId, t.startedAt]));
  const noLynis = new Set(lynisAbsent.map((t) => t.machineId));

  const due: Array<{ machineId: string; at: Date; scheduleId: string }> = [];
  for (const id of ids) {
    let best: { at: Date; scheduleId: string } | null = null;
    for (const s of governed.get(id) ?? []) {
      const at = dueAt(s, id, lastStart.get(id) ?? null, now);
      if (at && (!best || at < best.at)) best = { at, scheduleId: s.id };
    }
    if (!best) continue;
    if (status.get(id) !== "ONLINE") {
      result.skipped.push({ machineId: id, reason: "offline" });
      continue;
    }
    if (noLynis.has(id)) {
      result.skipped.push({ machineId: id, reason: "lynis_not_installed" });
      continue;
    }
    due.push({ machineId: id, ...best });
  }
  // earliest due first; same time (machine schedules at one exact minute) → by machine id
  due.sort((a, b) => a.at.getTime() - b.at.getTime() || (a.machineId < b.machineId ? -1 : a.machineId > b.machineId ? 1 : 0));

  for (const d of due) {
    if (result.started.length >= MAX_STARTS_PER_SWEEP) {
      result.skipped.push({ machineId: d.machineId, reason: "next_sweep" });
      continue;
    }
    const requestId = newRequestId();
    let task;
    try {
      task = await startTask(d.machineId, "SECURITY_AUDIT", requestId, undefined);
    } catch (err) {
      if (err instanceof TaskBusyError || err instanceof TaskMachineNotFoundError) {
        result.skipped.push({ machineId: d.machineId, reason: err instanceof TaskBusyError ? "busy" : "not_found" });
        continue;
      }
      throw err;
    }
    // system call (no user role): security.audit is a read-only action
    const r = await dispatchAction(d.machineId, { action_id: "security.audit", params: {} }, undefined, undefined, { requestId });
    if (!r.success) {
      await discardTask(task.id);
      result.skipped.push({ machineId: d.machineId, reason: r.code === "AGENT_NOT_CONNECTED" ? "offline" : "refused" });
      continue;
    }
    result.started.push(d.machineId);
    await prisma.securityAuditSchedule.update({ where: { id: d.scheduleId }, data: { lastRunAt: now } });
  }
  if (result.started.length) console.log(`[AuditScheduler] started ${result.started.length} audit(s): ${result.started.join(", ")}`);
  return result;
}

// ── display ─────────────────────────────────────────────────────────────────

export interface ScheduleSummary {
  scheduleId: string;
  source: "MACHINE" | "GROUP";
  groupId: string | null;
  groupName: string | null;
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  hour: number;
  enabled: boolean;
  /** null when disabled */
  nextRunAt: string | null;
}

/** For each machine: the schedule that governs it (its own, even disabled; else its first enabled group's), or nothing. */
export async function scheduleSummaries(now = new Date()): Promise<Map<string, ScheduleSummary>> {
  const schedules = await prisma.securityAuditSchedule.findMany({ include: { group: true }, orderBy: { createdAt: "asc" } });
  const out = new Map<string, ScheduleSummary>();
  const summary = (s: (typeof schedules)[number], machineId: string): ScheduleSummary => ({
    scheduleId: s.id,
    source: s.scope,
    groupId: s.groupId,
    groupName: s.group?.name ?? null,
    cadence: s.cadence,
    dayOfWeek: s.dayOfWeek,
    hour: s.hour,
    enabled: s.enabled,
    nextRunAt: s.enabled ? nextRun(s, machineId, now).toISOString() : null,
  });
  for (const s of schedules) if (s.scope === "MACHINE" && s.machineId) out.set(s.machineId, summary(s, s.machineId));
  for (const s of schedules) {
    if (s.scope !== "GROUP" || !s.enabled || !s.group) continue;
    const members = await prisma.machine.findMany({ where: groupMachinesWhere({ id: s.group.id, type: s.group.type, filter: s.group.filter }), select: { id: true } });
    for (const m of members) if (!out.has(m.id)) out.set(m.id, summary(s, m.id));
  }
  return out;
}
