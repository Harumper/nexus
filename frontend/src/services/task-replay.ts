// A followed task that finished while its screen was not shown (tab left,
// page reloaded): when the screen comes back, its outcome is shown once, like a
// live one, with the time it finished. "Once" = per browser tab: the request
// ids already shown are kept in sessionStorage (ids only — no output, no token).
// Pure helpers, tested in backend/tests/e2e/bugs-r0-task-replay.test.ts.

import type { PackageResultEvent } from "./package-task";
import { PACKAGE_FAILURE_CODES } from "./package-task";
import { toolTaskAction, type ToolResultEvent } from "./tool-task";

/** Older than this, a finished task is history, not "what happened while you were away". */
export const REPLAY_MAX_AGE_MS = 60 * 60_000;
const SEEN_KEY = "nexus_seen_task_results";
const SEEN_MAX = 50;
/** Same as the backend's tool.result (OUTPUT_TAIL_LINES). */
const OUTPUT_TAIL_LINES = 20;

export interface ReplayMeta {
  /** When the task finished (ISO). */
  finishedAt: string;
}

export interface FinishedTaskLike {
  kind?: unknown;
  status?: unknown;
  requestId?: unknown;
  finishedAt?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  errorCode?: unknown;
  log?: unknown;
}

/** A finished task worth showing again: finished, recent, not already shown in this tab. */
export function isReplayable(task: FinishedTaskLike | null | undefined, now: number, seen: (requestId: string) => boolean): task is FinishedTaskLike & { requestId: string; finishedAt: string } {
  if (!task || task.status === "RUNNING" || typeof task.requestId !== "string" || typeof task.finishedAt !== "string") return false;
  const at = Date.parse(task.finishedAt);
  if (!Number.isFinite(at) || now - at > REPLAY_MAX_AGE_MS || at - now > 60_000) return false;
  return !seen(task.requestId);
}

function tailOf(output: unknown, log: unknown): string {
  const text = typeof output === "string" ? output : Array.isArray(log) ? log.filter((l) => typeof l === "string").join("\n") : "";
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(-OUTPUT_TAIL_LINES)
    .join("\n");
}

/** The tool.result a finished TOOL_INSTALL task stands for, if it is one of `actionIds`. */
export function toolResultFromTask(task: FinishedTaskLike & { requestId: string }, actionIds: readonly string[], expiredMessage: string): ToolResultEvent | null {
  const actionId = toolTaskAction(task);
  if (!actionId || !actionIds.includes(actionId)) return null;
  const raw = task.result && typeof task.result === "object" ? { ...(task.result as Record<string, unknown>) } : null;
  const output = raw?.output;
  if (raw) delete raw.output;
  const error = typeof task.error === "string" ? task.error : "";
  return {
    request_id: task.requestId,
    task_id: null,
    action_id: actionId,
    success: task.status === "SUCCEEDED",
    error: task.status === "EXPIRED" ? error || expiredMessage : error,
    data: raw,
    output_tail: tailOf(output, task.log),
  };
}

/** The package.result a finished PACKAGE_INSTALL / PACKAGE_REMOVE task stands for. */
export function packageResultFromTask(task: FinishedTaskLike & { requestId: string }, expiredMessage: string): PackageResultEvent | null {
  if (task.kind !== "PACKAGE_INSTALL" && task.kind !== "PACKAGE_REMOVE") return null;
  const r = (task.result && typeof task.result === "object" ? task.result : {}) as Partial<PackageResultEvent>;
  const code = (PACKAGE_FAILURE_CODES as readonly unknown[]).includes(r.code) ? (r.code as PackageResultEvent["code"]) : null;
  const error = typeof r.error === "string" && r.error ? r.error : typeof task.error === "string" ? task.error : "";
  return {
    request_id: task.requestId,
    action_id: task.kind === "PACKAGE_REMOVE" ? "package.remove" : "package.install",
    success: task.status === "SUCCEEDED",
    code: task.status === "SUCCEEDED" ? null : code,
    packages: Array.isArray(r.packages) ? r.packages.filter((p): p is string => typeof p === "string") : [],
    error: task.status === "EXPIRED" ? error || expiredMessage : error,
    output_tail: typeof r.output_tail === "string" ? r.output_tail : tailOf(undefined, task.log),
  };
}

// --- per-tab memory of the outcomes already shown -------------------------

function readSeen(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isTaskResultSeen(requestId: string): boolean {
  return readSeen().includes(requestId);
}

/** Called for every outcome a screen shows (live or replayed). */
export function markTaskResultSeen(requestId: string | null | undefined): void {
  if (!requestId) return;
  try {
    const list = readSeen().filter((id) => id !== requestId);
    list.push(requestId);
    sessionStorage.setItem(SEEN_KEY, JSON.stringify(list.slice(-SEEN_MAX)));
  } catch {
    // storage unavailable: at worst an outcome is shown again
  }
}
