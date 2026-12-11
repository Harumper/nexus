// BUGS-R0 2c — start a task-managed action: the task is recorded (RUNNING,
// lock taken) BEFORE the action is sent with the same request_id; a refused
// dispatch discards it. Used by the updates routes and by /api/bulk/dispatch
// (one task per machine).

import { dispatchAction, newRequestId } from "./action-dispatcher.js";
import { criticalRefusal, machineIsCritical } from "./critical-refusal.js";
import { RESTART_ACTION, RESTART_UNIT_RE, MAX_RESTART_UNITS } from "./needrestart-state.js";
import { APT_REPAIR_OPERATIONS, type AptRepairOperation, PACKAGE_NAME_RE, MAX_PACKAGES_PER_TASK } from "./apt-repair-ops.js";
import {
  TASK_MANAGED_ACTIONS,
  TaskBusyError,
  TaskMachineNotFoundError,
  discardTask,
  startTask,
} from "./machine-tasks.js";

type Dispatch = typeof dispatchAction;
type Refusal = Awaited<ReturnType<Dispatch>>;

export interface TaskDispatchDeps {
  dispatch: Dispatch;
  startTask: typeof startTask;
  discardTask: typeof discardTask;
  /** SEC-CRIT — the machine's isCritical flag (null = unknown machine). */
  isCritical?: (machineId: string) => Promise<boolean | null>;
}

const realDeps: TaskDispatchDeps = { dispatch: dispatchAction, startTask, discardTask, isCritical: machineIsCritical };

export { PACKAGE_NAME_RE, MAX_PACKAGES_PER_TASK };


/**
 * The params a task-managed action accepts — nothing else reaches the agent
 * (the routes and /api/bulk/dispatch pass user input here).
 * Returns the params to send, or an error.
 */
export function taskParams(
  actionId: string,
  params: Record<string, unknown> | undefined,
): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  const p = params ?? {};
  if (actionId === "package.install" || actionId === "package.remove") {
    const extra = Object.keys(p).filter((k) => k !== "packages");
    if (extra.length > 0) return { ok: false, error: `unexpected parameter(s): ${extra.join(", ")}` };
    const pk = p.packages;
    if (!Array.isArray(pk) || pk.length === 0) return { ok: false, error: "'packages' must be a non-empty list of package names" };
    if (pk.length > MAX_PACKAGES_PER_TASK) return { ok: false, error: `at most ${MAX_PACKAGES_PER_TASK} packages per task` };
    for (const n of pk) {
      if (typeof n !== "string" || n.length > 128 || !PACKAGE_NAME_RE.test(n)) return { ok: false, error: `invalid package name: ${String(n).slice(0, 64)}` };
    }
    return { ok: true, params: { packages: [...new Set(pk as string[])] } };
  }
  // UPD-2d — one fixed operation; fix-broken also carries the removals the
  // operator confirmed (required, possibly empty): the agent refuses
  // (PLAN_CHANGED) a plan that would remove anything else.
  if (actionId === "apt.repair") {
    const fix = p.operation === "fix-broken";
    const extra = Object.keys(p).filter((k) => k !== "operation" && !(fix && k === "remove"));
    if (extra.length > 0) return { ok: false, error: `unexpected parameter(s): ${extra.join(", ")}` };
    if (typeof p.operation !== "string" || !APT_REPAIR_OPERATIONS.includes(p.operation as AptRepairOperation)) {
      return { ok: false, error: `'operation' must be one of ${APT_REPAIR_OPERATIONS.join(", ")}` };
    }
    if (!fix) return { ok: true, params: { operation: p.operation } };
    const rm = p.remove;
    if (!Array.isArray(rm)) return { ok: false, error: "'remove' (the confirmed removals, possibly none) is required for fix-broken" };
    if (rm.length > MAX_PACKAGES_PER_TASK) return { ok: false, error: `at most ${MAX_PACKAGES_PER_TASK} confirmed removals` };
    for (const n of rm) {
      if (typeof n !== "string" || n.length > 128 || !PACKAGE_NAME_RE.test(n)) return { ok: false, error: `invalid package name: ${String(n).slice(0, 64)}` };
    }
    return { ok: true, params: { operation: p.operation, remove: [...new Set(rm as string[])] } };
  }
  // UPD-2e — the units to restart: nothing else (the agent decides which it
  // may restart; privhelper restarts only what needrestart lists now)
  if (actionId === RESTART_ACTION) {
    const extra = Object.keys(p).filter((k) => k !== "units");
    if (extra.length > 0) return { ok: false, error: `unexpected parameter(s): ${extra.join(", ")}` };
    const u = p.units;
    if (!Array.isArray(u) || u.length === 0) return { ok: false, error: "'units' (the services to restart) is required" };
    if (u.length > MAX_RESTART_UNITS) return { ok: false, error: `at most ${MAX_RESTART_UNITS} units` };
    for (const n of u) {
      if (typeof n !== "string" || !RESTART_UNIT_RE.test(n)) return { ok: false, error: `invalid unit: ${String(n).slice(0, 64)}` };
    }
    return { ok: true, params: { units: [...new Set(u as string[])] } };
  }
  // check, updates, audit, apt diagnosis: no parameter at all
  if (Object.keys(p).length > 0) return { ok: false, error: `${actionId} takes no parameter` };
  return { ok: true, params: {} };
}

export type StartedTask =
  | { ok: true; taskId: string; requestId: string }
  | { ok: false; reason: "busy"; running: TaskBusyError["running"] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "refused"; refusal: Refusal }
  | { ok: false; reason: "invalid"; error: string };

/**
 * `user` undefined = an internal start (trusted, like dispatchAction's
 * internal calls): e.g. the list re-check after a successful update.
 */
export async function startTaskedAction(
  machineId: string,
  actionId: string,
  params: Record<string, unknown> | undefined,
  user: { sub?: string; role?: string } | undefined,
  deps: TaskDispatchDeps = realDeps,
): Promise<StartedTask> {
  const managed = TASK_MANAGED_ACTIONS[actionId];
  if (!managed) throw new Error(`${actionId} is not a task-managed action`);
  const checked = taskParams(actionId, params);
  if (!checked.ok) return { ok: false, reason: "invalid", error: checked.error };
  const critical = await criticalRefusal(machineId, actionId, checked.params, deps.isCritical);
  if (critical) return critical;
  const requestId = newRequestId();
  let taskId: string;
  try {
    taskId = (await deps.startTask(machineId, managed.kind, requestId, user?.sub, undefined, undefined, checked.params)).id;
  } catch (err) {
    if (err instanceof TaskBusyError) return { ok: false, reason: "busy", running: err.running };
    if (err instanceof TaskMachineNotFoundError) return { ok: false, reason: "not_found" };
    throw err;
  }
  const result = await deps.dispatch(machineId, { action_id: actionId, params: checked.params }, user?.sub, user?.role, { requestId });
  if (!result.success || !result.requestId) {
    await deps.discardTask(taskId);
    return { ok: false, reason: "refused", refusal: result };
  }
  return { ok: true, taskId, requestId };
}
