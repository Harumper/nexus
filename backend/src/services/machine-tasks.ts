// BUGS-R0 2c — MachineTask: a long action on a machine followed from start to
// end, whatever screen is open (or none).
//
// - Created RUNNING with the action's request_id BEFORE the action is sent
//   (dispatchAction opts.requestId): the answer may come back in milliseconds.
// - One RUNNING task per (machine, lockKey): partial unique index in the
//   migration → a second start gets TaskBusyError with the running task (409),
//   so the screen attaches to it instead of starting another one.
// - The answer ends it (SUCCEEDED with the FULL result / FAILED with a stable
//   code); no answer by expiresAt → EXPIRED (sweep every minute + before each
//   start). A late answer still lands on an EXPIRED task: it is the truth.
// - Live output: kept in memory while RUNNING (a page that comes back gets the
//   lines so far), written to `log` when the task ends.
// - 100 finished tasks kept per machine and kind.

import { Prisma } from "@prisma/client";
import { prisma } from "./database.js";

export const TASK_KINDS = [
  "SECURITY_AUDIT",
  "PACKAGE_CHECK",
  "SYSTEM_UPDATE",
  "SYSTEM_UPDATE_SECURITY",
  "PACKAGE_INSTALL",
  "PACKAGE_REMOVE",
  "TOOL_INSTALL",
  // UPD-2d — apt diagnosis (read-only, its own lock: it must run while an apt
  // task is stuck) and repair (the apt lock)
  "APT_DIAGNOSE",
  "APT_REPAIR",
  // UPD-2e — restart of the services needrestart lists (its own lock)
  "SERVICES_RESTART",
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export const TASK_RULES: Record<TaskKind, { lockKey: string | null; maxMs: number }> = {
  // BUGS-R0 2d — the agent stops Lynis after 20 min (0.3.0: 5 min); 1 min of
  // margin for the answer to come back.
  SECURITY_AUDIT: { lockKey: "lynis", maxMs: 21 * 60_000 },
  // apt: one task at a time per machine (check, update — dpkg's own lock would
  // make the second one fail anyway). UPD-2c: the check is a transient task
  // too (apt-check, 10 min), waited 11 min (services/package-check.ts). BUGS-R0 3b: the agent's transient units have
  // a systemd limit (privhelper/task.go taskTypes): update 2 h, install /
  // remove / installers 30 min — the task expires 5 min after it. An agent
  // restart no longer kills dpkg: the agent re-attaches and answers.
  PACKAGE_CHECK: { lockKey: "apt", maxMs: 15 * 60_000 },
  SYSTEM_UPDATE: { lockKey: "apt", maxMs: 125 * 60_000 },
  SYSTEM_UPDATE_SECURITY: { lockKey: "apt", maxMs: 125 * 60_000 },
  PACKAGE_INSTALL: { lockKey: "apt", maxMs: 35 * 60_000 },
  PACKAGE_REMOVE: { lockKey: "apt", maxMs: 35 * 60_000 },
  // The specialized installers (APT_LOCKED_ACTIONS): apt under the same lock.
  TOOL_INSTALL: { lockKey: "apt", maxMs: 35 * 60_000 },
  // UPD-2d — agent limits (privhelper taskTypes) apt-diagnose 2 min, apt-repair 30 min, + 5 min
  APT_DIAGNOSE: { lockKey: "apt-diagnose", maxMs: 7 * 60_000 },
  APT_REPAIR: { lockKey: "apt", maxMs: 35 * 60_000 },
  // UPD-2e — agent limit (privhelper taskTypes) svc-restart 15 min, + 5 min
  SERVICES_RESTART: { lockKey: "svc-restart", maxMs: 20 * 60_000 },
};

/**
 * BUGS-R0 3b — the specialized installers run apt: they take the apt lock (a
 * TOOL_INSTALL task) but keep their usual routes (sync / async / bulk wrap them
 * in the task: services/locked-action.ts). Refused (409 TASK_RUNNING) during an
 * update, a check or another install.
 */
export const APT_LOCKED_ACTIONS: ReadonlySet<string> = new Set([
  "monitoring.install_node_exporter",
  "monitoring.uninstall_node_exporter",
  "logs.install_shipper",
  "security.harden_fail2ban",
  "security.enable_auto_updates",
]);

/** The apt tasks (system update progress lines belong to the running one). */
export const APT_UPDATE_KINDS: TaskKind[] = ["SYSTEM_UPDATE", "SYSTEM_UPDATE_SECURITY"];

/**
 * Actions run ONLY as tasks, through their own route: the generic action
 * routes (/actions/sync, /actions, /actions/batch) refuse them — otherwise they
 * would run with no task (no lock, no live resume, no persisted result).
 * 2c-2 adds the package check and the system update here.
 */
export const TASK_MANAGED_ACTIONS: Record<string, { kind: TaskKind; route: string }> = {
  "security.audit": { kind: "SECURITY_AUDIT", route: "POST /api/machines/:id/security/audit" },
  "system.package_list": { kind: "PACKAGE_CHECK", route: "POST /api/machines/:id/updates/check" },
  "system.update": { kind: "SYSTEM_UPDATE", route: "POST /api/machines/:id/updates/apply" },
  "system.update_security": {
    kind: "SYSTEM_UPDATE_SECURITY",
    route: 'POST /api/machines/:id/updates/apply {"security_only":true}',
  },
  "package.install": { kind: "PACKAGE_INSTALL", route: 'POST /api/machines/:id/packages/install {"packages":[…]}' },
  "package.remove": { kind: "PACKAGE_REMOVE", route: 'POST /api/machines/:id/packages/remove {"packages":[…]}' },
  "apt.diagnose": { kind: "APT_DIAGNOSE", route: "POST /api/machines/:id/apt/diagnose" },
  "apt.repair": { kind: "APT_REPAIR", route: 'POST /api/machines/:id/apt/repair {"operation":"configure"|"fix-broken"|"refresh-index"}' },
  "system.restart_outdated_services": { kind: "SERVICES_RESTART", route: 'POST /api/machines/:id/services/restart-outdated {"units":[…]}' },
};

/** The refusal of a task-managed action on a generic route (409), or null. */
export function taskManagedRefusal(
  actionId: unknown,
): { success: false; code: "ACTION_REQUIRES_TASK"; error: string; route: string } | null {
  if (typeof actionId !== "string" || !Object.prototype.hasOwnProperty.call(TASK_MANAGED_ACTIONS, actionId)) return null;
  const { route } = TASK_MANAGED_ACTIONS[actionId];
  return {
    success: false,
    code: "ACTION_REQUIRES_TASK",
    error: `'${actionId}' runs as a followed task: use ${route}`,
    route,
  };
}

export const TASK_KEEP_PER_KIND = 100;
export const TASK_LOG_MAX_LINES = 500;
export const TASK_ERROR_MAX = 2000;

export function isTaskKind(k: unknown): k is TaskKind {
  return typeof k === "string" && (TASK_KINDS as readonly string[]).includes(k);
}

type Db = typeof prisma;
type TaskRow = Prisma.MachineTaskGetPayload<object>;

export class TaskBusyError extends Error {
  constructor(public running: TaskRow) {
    super(`a ${running.kind} task is already running on this machine`);
  }
}
export class TaskMachineNotFoundError extends Error {}
/** LYNIS-UX-6a — a scheduled slot already has its task on this machine (another sweep, another backend). */
export class TaskSlotTakenError extends Error {}

// ---- live state (RUNNING tasks of this backend process) ----
interface Live {
  taskId: string;
  machineId: string;
  kind: TaskKind;
  lines: string[];
  progress: number;
  /** Lines ever received (lines[] keeps the last TASK_LOG_MAX_LINES of them). */
  total: number;
  /**
   * UPD-2a — an agent that re-attaches to a task (after a restart) replays its
   * log from the start: index of the next line expected again, null = not
   * replaying. A replayed line is neither kept again nor broadcast again.
   */
  replayAt: number | null;
  /**
   * NUM-LOG — agents from 0.5.0 send each log line with the byte offset of its
   * start in the task's log: the highest one received (-1 = none). A line at
   * or below it is a replay (after an agent restart) — ignored, whatever its
   * content. Lines without an offset (older agents, lines the agent makes up)
   * keep the replayAt comparison.
   */
  offsetSeen: number;
}

/** NUM-LOG — a line's offset as sent by the agent, or null (none / not an offset). */
export function lineOffset(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** UPD-2a — what a progress message did: `fresh` = a new line/percent to relay. */
export interface ProgressAppend {
  taskId: string;
  fresh: boolean;
}

// One progress message on a live task: skipped while it replays what is known.
function addProgress(live: Live, line: string | undefined, percent: number | undefined, offset?: unknown): boolean {
  const hasLine = typeof line === "string" && line !== "";
  const hasPercent = typeof percent === "number" && Number.isFinite(percent);
  const at = hasLine ? lineOffset(offset) : null;
  if (at !== null) {
    live.replayAt = null; // numbered lines: the offset decides, never the content
    if (at <= live.offsetSeen) {
      if (hasPercent) live.progress = Math.max(live.progress, Math.max(0, Math.min(100, Math.round(percent!))));
      return false;
    }
    live.offsetSeen = at;
  } else if (live.replayAt !== null && hasLine) {
    const dropped = live.total - live.lines.length;
    const i = live.replayAt;
    // a line trimmed from memory cannot be compared: within the known count it is a replay
    const known = i < live.total && (i < dropped || live.lines[i - dropped] === line);
    if (known) {
      live.replayAt = i + 1 >= live.total ? null : i + 1;
      if (hasPercent) live.progress = Math.max(live.progress, Math.max(0, Math.min(100, Math.round(percent!))));
      return false;
    }
    live.replayAt = null; // the agent's output went past what we had: new lines from here
  }
  if (live.replayAt !== null && !hasLine) return false; // a replayed percent: never moves the bar back
  if (hasLine) {
    live.lines.push(line!);
    live.total++;
    if (live.lines.length > TASK_LOG_MAX_LINES) live.lines.splice(0, live.lines.length - TASK_LOG_MAX_LINES);
  }
  if (hasPercent) live.progress = Math.max(0, Math.min(100, Math.round(percent!)));
  return hasLine || hasPercent;
}

/**
 * UPD-2a — the agent of this machine (re)established its session: the tasks it
 * re-attaches to will replay their log from the first line.
 */
export function expectTaskReplay(machineId: string): number {
  let n = 0;
  for (const live of liveById.values()) {
    if (live.machineId === machineId && live.total > 0) {
      live.replayAt = 0;
      n++;
    }
  }
  return n;
}
const liveById = new Map<string, Live>();
/** request id → task id of the tasks this backend tracks (filled by startTask: WS-ORDER — a task's first lines never wait for a lookup). */
const taskIdByRequest = new Map<string, string>();
const rememberRequest = (requestId: string, taskId: string) => {
  taskIdByRequest.set(requestId, taskId);
  if (taskIdByRequest.size > 1000) taskIdByRequest.delete(taskIdByRequest.keys().next().value as string);
};
const liveByMachineKind = new Map<string, Live>();
const mk = (machineId: string, kind: string) => `${machineId}/${kind}`;

function forgetLive(taskId: string): Live | undefined {
  const live = liveById.get(taskId);
  if (!live) return undefined;
  liveById.delete(taskId);
  if (liveByMachineKind.get(mk(live.machineId, live.kind)) === live) liveByMachineKind.delete(mk(live.machineId, live.kind));
  return live;
}
function trackLive(t: { id: string; machineId: string; kind: string; progress: number }): Live {
  const live: Live = { taskId: t.id, machineId: t.machineId, kind: t.kind as TaskKind, lines: [], progress: t.progress, total: 0, replayAt: null, offsetSeen: -1 };
  liveById.set(t.id, live);
  liveByMachineKind.set(mk(t.machineId, t.kind), live);
  return live;
}

const isUniqueViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
const isFkViolation = (err: unknown) => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003";

/** Starts a task (RUNNING) for a request about to be sent. TaskBusyError if one holds the lock. */
export async function startTask(
  machineId: string,
  kind: TaskKind,
  requestId: string,
  userId: string | undefined,
  db: Db = prisma,
  now: Date = new Date(),
  params?: Record<string, unknown>,
  /** a scheduled audit's slot: unique per machine (TaskSlotTakenError) */
  scheduledSlot?: Date,
): Promise<TaskRow> {
  const rule = TASK_RULES[kind];
  // An overdue task must not hold the lock until the next sweep.
  await expireOverdue(db, now, { machineId });
  try {
    const task = await db.machineTask.create({
      data: {
        machineId,
        kind,
        lockKey: rule.lockKey,
        requestId,
        userId: userId ?? null,
        ...(params && Object.keys(params).length > 0 ? { params: params as Prisma.InputJsonValue } : {}),
        expiresAt: new Date(now.getTime() + rule.maxMs),
        startedAt: now,
        ...(scheduledSlot ? { scheduledSlot } : {}),
      },
    });
    trackLive(task);
    rememberRequest(requestId, task.id);
    return task;
  } catch (err) {
    if (isFkViolation(err)) throw new TaskMachineNotFoundError("machine not found");
    if (isUniqueViolation(err) && scheduledSlot && (await db.machineTask.findFirst({ where: { machineId, scheduledSlot }, select: { id: true } })))
      throw new TaskSlotTakenError("this scheduled slot already has its task");
    if (isUniqueViolation(err) && rule.lockKey) {
      const running = await db.machineTask.findFirst({ where: { machineId, lockKey: rule.lockKey, status: "RUNNING" } });
      if (running) throw new TaskBusyError(running);
    }
    throw err;
  }
}

/** The action was refused before being sent: the task never existed. */
export async function discardTask(taskId: string, db: Db = prisma): Promise<void> {
  forgetLive(taskId);
  await db.machineTask.delete({ where: { id: taskId } }).catch(() => undefined);
}

/**
 * A progress line of the machine's running task of this kind (agent 0.3.0's
 * progress messages carry no request_id: the lock guarantees there is one).
 * Returns the task id, or null when no task is running.
 */
export async function appendTaskProgress(
  machineId: string,
  kind: TaskKind | TaskKind[],
  line: string | undefined,
  percent: number | undefined,
  db: Db = prisma,
): Promise<ProgressAppend | null> {
  const kinds = Array.isArray(kind) ? kind : [kind];
  let live = kinds.map((k) => liveByMachineKind.get(mk(machineId, k))).find(Boolean);
  if (!live) {
    // Started before a backend restart: re-attach (earlier lines are lost).
    const running = await db.machineTask.findFirst({ where: { machineId, kind: { in: kinds }, status: "RUNNING" }, orderBy: { startedAt: "desc" } });
    if (!running) return null;
    live = trackLive(running);
  }
  return { taskId: live.taskId, fresh: addProgress(live, line, percent) };
}

/**
 * BUGS-R0 2d — agents from 2d send their progress lines WITH the request id:
 * the line goes to THAT task (whatever its kind). Returns the task id, or null
 * if the request id is no task of this machine. A task already ended gets no
 * line: `fresh: false` (UPD-2a — a late or replayed line, e.g. a second
 * "Done.", is not relayed).
 */
export async function appendTaskProgressByRequest(
  machineId: string,
  requestId: string,
  line: string | undefined,
  percent: number | undefined,
  db: Db = prisma,
  /** NUM-LOG — the line's offset in the task's log (agents from 0.5.0) */
  offset?: unknown,
): Promise<ProgressAppend | null> {
  let taskId = taskIdByRequest.get(requestId);
  let live = taskId ? liveById.get(taskId) : undefined;
  if (!live) {
    const task = await db.machineTask.findUnique({ where: { requestId } });
    if (!task || task.machineId !== machineId) return null;
    if (task.status !== "RUNNING") return { taskId: task.id, fresh: false };
    taskId = task.id;
    live = liveById.get(task.id) ?? trackLive(task);
    rememberRequest(requestId, task.id);
  }
  if (live.machineId !== machineId) return null;
  return { taskId: live.taskId, fresh: addProgress(live, line, percent, offset) };
}

export interface TaskOutcome {
  status: "SUCCEEDED" | "FAILED";
  result?: unknown;
  errorCode?: string;
  error?: string;
}

/** The agent answered: ends the task (RUNNING, or EXPIRED if the answer came late). Returns its id. */
export async function finishTask(
  requestId: string,
  outcome: TaskOutcome,
  db: Db = prisma,
  now: Date = new Date(),
): Promise<string | null> {
  const task = await db.machineTask.findUnique({ where: { requestId } });
  if (!task || (task.status !== "RUNNING" && task.status !== "EXPIRED")) return null;
  const live = forgetLive(task.id);
  const updated = await db.machineTask.updateMany({
    where: { id: task.id, status: { in: ["RUNNING", "EXPIRED"] } },
    data: {
      status: outcome.status,
      finishedAt: now,
      progress: outcome.status === "SUCCEEDED" ? 100 : live?.progress ?? task.progress,
      result: outcome.result === undefined ? Prisma.DbNull : (outcome.result as Prisma.InputJsonValue),
      errorCode: outcome.status === "FAILED" ? (outcome.errorCode ?? "FAILED") : null,
      error: outcome.status === "FAILED" ? (outcome.error ?? "").slice(0, TASK_ERROR_MAX) : null,
      ...(live ? { log: live.lines.join("\n") } : {}),
    },
  });
  if (updated.count === 0) return null;
  await pruneTasks(task.machineId, task.kind, db);
  return task.id;
}

type ExpiredTask = { id: string; machineId: string; kind: string; requestId: string };
let expiredListener: ((t: ExpiredTask) => void) | null = null;
/** Told about every task that expires (the dashboard broadcast, wired in index.ts). */
export function onTaskExpired(fn: ((t: ExpiredTask) => void) | null): void {
  expiredListener = fn;
}

/** RUNNING tasks past their deadline → EXPIRED. Returns the expired tasks. */
export async function expireOverdue(
  db: Db = prisma,
  now: Date = new Date(),
  where: { machineId?: string } = {},
): Promise<Array<{ id: string; machineId: string; kind: string; requestId: string }>> {
  const overdue = await db.machineTask.findMany({
    where: { status: "RUNNING", expiresAt: { lt: now }, ...where },
    select: { id: true, machineId: true, kind: true, requestId: true, progress: true },
  });
  const done: Array<{ id: string; machineId: string; kind: string; requestId: string }> = [];
  for (const t of overdue) {
    const live = forgetLive(t.id);
    const res = await db.machineTask.updateMany({
      where: { id: t.id, status: "RUNNING" },
      data: {
        status: "EXPIRED",
        finishedAt: now,
        errorCode: "TASK_EXPIRED",
        error: "no answer from the agent before the time limit",
        progress: live?.progress ?? t.progress,
        ...(live ? { log: live.lines.join("\n") } : {}),
      },
    });
    if (res.count > 0) {
      const e = { id: t.id, machineId: t.machineId, kind: t.kind, requestId: t.requestId };
      done.push(e);
      try {
        expiredListener?.(e);
      } catch (err) {
        console.error("[Tasks] expired listener failed:", err);
      }
    }
  }
  return done;
}

/** Keeps the TASK_KEEP_PER_KIND most recent finished tasks of a machine and kind. */
export async function pruneTasks(machineId: string, kind: string, db: Db = prisma): Promise<number> {
  const old = await db.machineTask.findMany({
    where: { machineId, kind, status: { not: "RUNNING" } },
    orderBy: { startedAt: "desc" },
    skip: TASK_KEEP_PER_KIND,
    select: { id: true },
  });
  if (old.length === 0) return 0;
  const res = await db.machineTask.deleteMany({ where: { id: { in: old.map((t) => t.id) } } });
  return res.count;
}

// ---- reads (what the screens get) ----

export interface PublicTask {
  id: string;
  kind: string;
  status: string;
  requestId: string;
  progress: number;
  startedAt: string;
  expiresAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  error: string | null;
  params: unknown;
  log?: string[];
  result?: unknown;
}

export function toPublicTask(t: TaskRow, opts: { log?: boolean; result?: boolean } = {}): PublicTask {
  const live = liveById.get(t.id);
  const out: PublicTask = {
    id: t.id,
    kind: t.kind,
    status: t.status,
    requestId: t.requestId,
    progress: live?.progress ?? t.progress,
    startedAt: t.startedAt.toISOString(),
    expiresAt: t.expiresAt.toISOString(),
    finishedAt: t.finishedAt ? t.finishedAt.toISOString() : null,
    errorCode: t.errorCode,
    error: t.error,
    params: t.params ?? null,
  };
  if (opts.log) out.log = live ? [...live.lines] : t.log ? t.log.split("\n") : [];
  if (opts.result) out.result = t.result ?? null;
  return out;
}

const kindsOf = (k: TaskKind | TaskKind[]) => (Array.isArray(k) ? k : [k]);

/** The running task of this kind / these kinds (live resume), with its output so far. */
export async function getCurrentTask(machineId: string, kind: TaskKind | TaskKind[], db: Db = prisma): Promise<PublicTask | null> {
  const t = await db.machineTask.findFirst({ where: { machineId, kind: { in: kindsOf(kind) }, status: "RUNNING" }, orderBy: { startedAt: "desc" } });
  return t ? toPublicTask(t, { log: true }) : null;
}

/** The last successful task of this kind / these kinds, with its full result. */
export async function getLatestSucceeded(machineId: string, kind: TaskKind | TaskKind[], db: Db = prisma): Promise<PublicTask | null> {
  const t = await db.machineTask.findFirst({ where: { machineId, kind: { in: kindsOf(kind) }, status: "SUCCEEDED" }, orderBy: { finishedAt: "desc" } });
  return t ? toPublicTask(t, { result: true }) : null;
}

/** The last finished task (any outcome) of these kinds, with its result, log and error. */
export async function getLatestFinished(machineId: string, kind: TaskKind | TaskKind[], db: Db = prisma): Promise<PublicTask | null> {
  const t = await db.machineTask.findFirst({
    where: { machineId, kind: { in: kindsOf(kind) }, status: { not: "RUNNING" } },
    orderBy: { finishedAt: "desc" },
  });
  return t ? toPublicTask(t, { result: true, log: true }) : null;
}

/** History (no log, no result). */
export async function listTasks(machineId: string, kind: TaskKind, limit: number, db: Db = prisma): Promise<PublicTask[]> {
  const take = Math.max(1, Math.min(limit, TASK_KEEP_PER_KIND));
  const rows = await db.machineTask.findMany({ where: { machineId, kind }, orderBy: { startedAt: "desc" }, take });
  return rows.map((t) => toPublicTask(t));
}

/** Test hook: forget the in-memory live state (a backend restart). */
export function _resetLiveTasksForTests(): void {
  liveById.clear();
  liveByMachineKind.clear();
  taskIdByRequest.clear();
}
