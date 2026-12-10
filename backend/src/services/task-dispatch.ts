// BUGS-R0 2c — start a task-managed action: the task is recorded (RUNNING,
// lock taken) BEFORE the action is sent with the same request_id; a refused
// dispatch discards it. Used by the updates routes and by /api/bulk/dispatch
// (one task per machine).

import { dispatchAction, newRequestId } from "./action-dispatcher.js";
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
}
const realDeps: TaskDispatchDeps = { dispatch: dispatchAction, startTask, discardTask };

export type StartedTask =
  | { ok: true; taskId: string; requestId: string }
  | { ok: false; reason: "busy"; running: TaskBusyError["running"] }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "refused"; refusal: Refusal };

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
  const requestId = newRequestId();
  let taskId: string;
  try {
    taskId = (await deps.startTask(machineId, managed.kind, requestId, user?.sub)).id;
  } catch (err) {
    if (err instanceof TaskBusyError) return { ok: false, reason: "busy", running: err.running };
    if (err instanceof TaskMachineNotFoundError) return { ok: false, reason: "not_found" };
    throw err;
  }
  const result = await deps.dispatch(machineId, { action_id: actionId, params: params ?? {} }, user?.sub, user?.role, { requestId });
  if (!result.success || !result.requestId) {
    await deps.discardTask(taskId);
    return { ok: false, reason: "refused", refusal: result };
  }
  return { ok: true, taskId, requestId };
}
