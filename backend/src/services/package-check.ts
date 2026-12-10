// BUGS-R0 2c-2 — the list of pending updates is a PACKAGE_CHECK task (BUG 4:
// it was only in the page's memory and vanished on a tab switch). The check
// (system.package_list = apt-get update + the upgradable list) and the holds
// are kept as the task's full result, with its date: the Updates panel shows
// the last list when it opens, and "Check again" starts a new check.
// Started by the route, and after every SUCCESSFUL system update (the stored
// list would otherwise still show what was just installed).

import { ActionTimeoutError } from "./action-response.js";
import { finishTask } from "./machine-tasks.js";
import { startTaskedAction, type StartedTask } from "./task-dispatch.js";

/** Longest wait for the list (apt-get update included); the task expires at 3 min. */
export const CHECK_WAIT_MS = 150_000;
export const HOLDS_WAIT_MS = 15_000;

export interface PackageCheckDeps {
  start: typeof startTaskedAction;
  dispatch: (machineId: string, action: { action_id: string; params?: Record<string, unknown> }, userId?: string, role?: string) => Promise<{ success: boolean; requestId?: string; error?: string }>;
  wait: (requestId: string, timeoutMs: number) => Promise<unknown>;
  finish: typeof finishTask;
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
}

export interface PackageCheckResult {
  package_manager?: string;
  total_updates: number;
  security_updates: number;
  deferred_updates?: number;
  packages: unknown[];
  /** null = the holds could not be read (the list is still valid). */
  holds: string[] | null;
}

export function normalizeCheck(data: any, holds: string[] | null): PackageCheckResult {
  const d = data && typeof data === "object" ? data : {};
  return {
    ...d,
    total_updates: Number(d.total_updates) || 0,
    security_updates: Number(d.security_updates) || 0,
    // The agent (Go) serializes an empty slice as null when up to date.
    packages: Array.isArray(d.packages) ? d.packages : [],
    holds,
  };
}

/** Starts a check; the outcome comes as `updates.check.result` (and in the task). */
export async function startPackageCheck(
  machineId: string,
  user: { sub?: string; role?: string } | undefined,
  deps: PackageCheckDeps,
): Promise<StartedTask & { done?: Promise<void> }> {
  const started = await deps.start(machineId, "system.package_list", {}, user);
  if (!started.ok) return started;
  const { taskId, requestId } = started;

  const done = (async () => {
    try {
      const data = await deps.wait(requestId, CHECK_WAIT_MS);
      // Holds: best effort (read-only), the list stands without them.
      let holds: string[] | null = null;
      try {
        const h = await deps.dispatch(machineId, { action_id: "package.holds_list", params: {} }, user?.sub, user?.role);
        if (h.success && h.requestId) {
          const hd = (await deps.wait(h.requestId, HOLDS_WAIT_MS)) as { holds?: unknown } | null;
          holds = Array.isArray(hd?.holds) ? hd!.holds.filter((x): x is string => typeof x === "string") : [];
        }
      } catch {
        holds = null;
      }
      const result = normalizeCheck(data, holds);
      await deps.finish(requestId, { status: "SUCCEEDED", result });
      deps.broadcast({
        type: "updates.check.result",
        machine_id: machineId,
        data: { task_id: taskId, request_id: requestId, success: true, checked_at: new Date().toISOString(), result },
      });
    } catch (err) {
      const code = err instanceof ActionTimeoutError ? "CHECK_TIMEOUT" : "CHECK_FAILED";
      const error = err instanceof Error ? err.message : String(err);
      await deps.finish(requestId, { status: "FAILED", errorCode: code, error }).catch(() => undefined);
      deps.broadcast({
        type: "updates.check.result",
        machine_id: machineId,
        data: { task_id: taskId, request_id: requestId, success: false, code, error: error.slice(0, 500) },
      });
    }
  })();
  return { ...started, done };
}
