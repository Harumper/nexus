// LYNIS-UX-4 — scheduled Lynis audits.
//
// A schedule is per MACHINE or per GROUP (static members or dynamic filter,
// services/group-members.ts); a machine's own schedule overrides its groups'
// (a disabled machine schedule = no scheduled audit for that machine). Cadence
// DAILY or WEEKLY at an hour and a minute in the schedule's IANA time zone
// (LYNIS-UX-6a: "Friday 11:00 Europe/Paris" stays 11:00 in Paris, summer and
// winter). Schedules from before UX-6a keep timeZone "UTC" (unchanged).
//
// The slots are computed by croner (pinned, MIT, no dependency), never by
// hand: a local time that does not exist on a DST night (02:30 when clocks go
// 02:00 → 03:00) runs at the first valid time after it (03:00); a local time
// that happens twice (clocks going back) runs once, at its first occurrence.
//
// nextRunAt = the schedule's cursor: the slot (before any group offset) the
// sweep works on until it is closed. Set at each save to the first slot AFTER
// the save (saving never starts an audit for a past slot); null on a schedule
// from before UX-6a = the last slot if not older than the schedule, else the
// next one. A newer slot supersedes the cursor (one audit, never a backlog).
//
// The sweep (every SWEEP_MS = 1 min, index.ts) starts an audit on a machine when:
//   - the slot + its offset has passed: a MACHINE schedule = the exact minute
//     asked (offset 0); a GROUP schedule = a FIXED per-machine offset in
//     [0, SPREAD_MS), its machines spread over the hour that follows the time
//     asked (LYNIS-UX-5);
//   - and not more than CATCH_UP_MAX_MS ago (a backend down or a machine
//     offline at the slot: caught up within 12 h, else the next slot);
//   - no audit was STARTED on it since that slot (scheduled or by hand, whatever
//     its outcome: a failed audit is not retried before the next slot);
//   - it is ONLINE, and Lynis is not known to be absent (MachineTool);
//   - the lynis lock is free (a running audit → skipped, TaskBusyError);
//   - the slot is not already taken: the task records it (scheduledSlot, unique
//     per machine) — two backends never start the same slot twice.
// At most MAX_STARTS_PER_SWEEP audits per sweep: the rest waits for the next.
// It goes through the same path as the Security tab's button (MachineTask
// BEFORE dispatchAction; the answer is persisted by security-audit-relay.ts,
// which also evaluates the posture alerts). security.audit is read-only.

import { Cron } from "croner";
import { prisma } from "./database.js";
import { dispatchAction, newRequestId } from "./action-dispatcher.js";
import { discardTask, startTask, TaskBusyError, TaskMachineNotFoundError, TaskSlotTakenError } from "./machine-tasks.js";
import { groupMachinesWhere } from "./group-members.js";

export const SWEEP_MS = 60_000;
export const SPREAD_MS = 60 * 60_000;
export const MAX_STARTS_PER_SWEEP = 3;
/** A slot missed (backend down, machine offline) is still run up to 12 h after its time, never later. */
export const CATCH_UP_MAX_MS = 12 * 60 * 60_000;
/** Schedules from before LYNIS-UX-6a, and a body without a time zone. */
export const DEFAULT_TIME_ZONE = "UTC";

export interface ScheduleTiming {
  cadence: "DAILY" | "WEEKLY";
  dayOfWeek: number | null;
  /** 0-23, local time in timeZone */
  hour: number;
  /** 0-59; absent = 0 */
  minute?: number;
  /** IANA; absent = UTC */
  timeZone?: string;
}
export type ScheduleScope = "MACHINE" | "GROUP";

/** An IANA time zone the runtime knows (Intl), e.g. Europe/Paris, Asia/Kolkata, UTC. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validates a schedule body; a string = the refusal. */
export function parseScheduleInput(body: unknown): (Required<ScheduleTiming> & { enabled: boolean }) | string {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  if (b.cadence !== "DAILY" && b.cadence !== "WEEKLY") return "cadence must be DAILY or WEEKLY";
  if (!Number.isInteger(b.hour) || (b.hour as number) < 0 || (b.hour as number) > 23) return "hour must be an integer 0-23";
  let dayOfWeek: number | null = null;
  if (b.cadence === "WEEKLY") {
    if (!Number.isInteger(b.dayOfWeek) || (b.dayOfWeek as number) < 0 || (b.dayOfWeek as number) > 6) return "dayOfWeek must be an integer 0-6 (0 = Sunday) for a WEEKLY schedule";
    dayOfWeek = b.dayOfWeek as number;
  }
  // absent = :00 and UTC (clients from before LYNIS-UX-6)
  const minute = b.minute === undefined ? 0 : b.minute;
  if (!Number.isInteger(minute) || (minute as number) < 0 || (minute as number) > 59) return "minute must be an integer 0-59";
  const timeZone = b.timeZone === undefined ? DEFAULT_TIME_ZONE : b.timeZone;
  if (!isTimeZone(timeZone)) return "timeZone must be an IANA time zone (e.g. Europe/Paris)";
  const enabled = b.enabled === undefined ? true : b.enabled;
  if (typeof enabled !== "boolean") return "enabled must be a boolean";
  return { cadence: b.cadence, dayOfWeek, hour: b.hour as number, minute: minute as number, timeZone, enabled };
}

function cronOf(s: ScheduleTiming): Cron {
  const dow = s.cadence === "WEEKLY" ? String(s.dayOfWeek ?? 0) : "*";
  return new Cron(`${s.minute ?? 0} ${s.hour} * * ${dow}`, { timezone: s.timeZone ?? DEFAULT_TIME_ZONE, paused: true });
}

/** Pure: the most recent slot of a schedule at or before `at`. */
export function lastSlot(s: ScheduleTiming, at: Date): Date {
  const prev = cronOf(s).previousRuns(1, new Date(at.getTime() + 1))[0];
  if (!prev) throw new Error("audit schedule: no previous slot");
  return prev;
}

/** Pure: the first slot of a schedule strictly after `at`. */
export function slotAfter(s: ScheduleTiming, at: Date): Date {
  const next = cronOf(s).nextRun(at);
  if (!next) throw new Error("audit schedule: no next slot");
  return next;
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

export type CursorSchedule = ScheduleTiming & { scope: ScheduleScope; createdAt?: Date; nextRunAt?: Date | null };

/**
 * Pure: the slot the sweep works on (see the header): the cursor, or a newer
 * slot that supersedes it; no cursor (before UX-6a) = the last slot if not
 * older than the schedule, else the next one. After `now` = nothing due yet.
 */
export function currentSlot(s: CursorSchedule, now: Date): Date {
  const latest = lastSlot(s, now);
  if (s.nextRunAt) return s.nextRunAt.getTime() > now.getTime() || latest.getTime() <= s.nextRunAt.getTime() ? s.nextRunAt : latest;
  return !s.createdAt || latest.getTime() >= s.createdAt.getTime() ? latest : slotAfter(s, now);
}

/** Pure: when the sweep stops working on a slot (its last machine's catch-up window is over). */
export function slotClosesAt(scope: ScheduleScope, slot: Date): Date {
  return new Date(slot.getTime() + (scope === "GROUP" ? SPREAD_MS : 0) + CATCH_UP_MAX_MS);
}

/**
 * Pure: when the machine is due under this schedule, the time it became due
 * (slot + offset); else null.
 */
export function dueAt(s: CursorSchedule, machineId: string, lastAuditStartedAt: Date | null, now: Date): Date | null {
  const slot = currentSlot(s, now);
  const at = slot.getTime() + scheduleOffsetMs(s.scope, machineId);
  if (now.getTime() < at || now.getTime() - at > CATCH_UP_MAX_MS) return null;
  if (lastAuditStartedAt && lastAuditStartedAt.getTime() >= slot.getTime()) return null;
  return new Date(at);
}

/** Pure: the next run of a schedule for a machine, after `now` (for display). */
export function nextRun(s: CursorSchedule, machineId: string, now: Date): Date {
  const offset = scheduleOffsetMs(s.scope, machineId);
  const at = currentSlot(s, now).getTime() + offset;
  if (at > now.getTime()) return new Date(at);
  return new Date(slotAfter(s, new Date(now.getTime() - offset)).getTime() + offset);
}

type Schedule = Awaited<ReturnType<typeof prisma.securityAuditSchedule.findMany>>[number];

/** The schedule(s) that govern each machine: its own if any (even disabled), else its groups' enabled ones. */
export async function effectiveSchedules(only?: (s: Schedule) => boolean): Promise<Map<string, Schedule[]>> {
  const schedules = await prisma.securityAuditSchedule.findMany({ include: { group: true } });
  const out = new Map<string, Schedule[]>();
  const own = new Set<string>();
  for (const s of schedules) {
    if (s.scope === "MACHINE" && s.machineId) {
      own.add(s.machineId);
      out.set(s.machineId, s.enabled && (!only || only(s)) ? [s] : []);
    }
  }
  for (const s of schedules) {
    if (s.scope !== "GROUP" || !s.enabled || !s.group || (only && !only(s))) continue;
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
  // the slot each schedule works on; only the schedules whose slot has come
  const slots = new Map<string, Date>();
  const governed = await effectiveSchedules((s) => {
    const slot = currentSlot(s, now);
    slots.set(s.id, slot);
    return slot.getTime() <= now.getTime();
  });
  await moveCursors(governed, slots, now);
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

  const due: Array<{ machineId: string; at: Date; slot: Date; scheduleId: string }> = [];
  for (const id of ids) {
    let best: { at: Date; slot: Date; scheduleId: string } | null = null;
    for (const s of governed.get(id) ?? []) {
      const slot = slots.get(s.id)!;
      const at = dueAt({ ...s, nextRunAt: slot }, id, lastStart.get(id) ?? null, now);
      if (at && (!best || at < best.at)) best = { at, slot, scheduleId: s.id };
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
      task = await startTask(d.machineId, "SECURITY_AUDIT", requestId, undefined, prisma, now, undefined, d.slot);
    } catch (err) {
      if (err instanceof TaskBusyError || err instanceof TaskMachineNotFoundError || err instanceof TaskSlotTakenError) {
        result.skipped.push({ machineId: d.machineId, reason: err instanceof TaskBusyError ? "busy" : err instanceof TaskSlotTakenError ? "slot_taken" : "not_found" });
        continue;
      }
      throw err;
    }
    // system call (no user role): security.audit is a read-only action
    const r = await dispatchAction(d.machineId, { action_id: "security.audit", params: {} }, undefined, undefined, { requestId });
    if (!r.success) {
      await discardTask(task.id); // frees the slot: retried at the next sweep, within the catch-up window
      result.skipped.push({ machineId: d.machineId, reason: r.code === "AGENT_NOT_CONNECTED" ? "offline" : "refused" });
      continue;
    }
    result.started.push(d.machineId);
    await prisma.securityAuditSchedule.update({ where: { id: d.scheduleId }, data: { lastRunAt: now } });
  }
  if (result.started.length) console.log(`[AuditScheduler] started ${result.started.length} audit(s): ${result.started.join(", ")}`);
  return result;
}

/**
 * Stores each active schedule's cursor: the slot it works on (derived for a
 * schedule from before UX-6a, or superseded by a newer slot), then the next
 * slot once this one is closed. Conditional on the cursor read (another
 * backend may have moved it: then it is left to that one).
 */
async function moveCursors(governed: Map<string, Schedule[]>, slots: Map<string, Date>, now: Date): Promise<void> {
  const active = new Map<string, Schedule>();
  for (const list of governed.values()) for (const s of list) active.set(s.id, s);
  for (const s of active.values()) {
    let cursor = slots.get(s.id)!;
    if (now.getTime() >= slotClosesAt(s.scope, cursor).getTime()) cursor = slotAfter(s, cursor);
    if (s.nextRunAt?.getTime() === cursor.getTime()) continue;
    await prisma.securityAuditSchedule.updateMany({ where: { id: s.id, nextRunAt: s.nextRunAt }, data: { nextRunAt: cursor } });
  }
}

/** The cursor of a schedule just saved: its first slot after the save (null when disabled). */
export function cursorOnSave(s: Required<ScheduleTiming> & { enabled: boolean }, now = new Date()): Date | null {
  return s.enabled ? slotAfter(s, now) : null;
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
  minute: number;
  /** IANA; hour and minute are local to it */
  timeZone: string;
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
    minute: s.minute,
    timeZone: s.timeZone,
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
