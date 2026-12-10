// BUGS-R0 3b — the specialized installers (APT_LOCKED_ACTIONS) run apt on the
// machine: they take the apt lock as a TOOL_INSTALL task while keeping their
// usual routes. Started BEFORE the dispatch (the answer can arrive in ms);
// closed by the handler (relayLockedActionResponse) BEFORE resolveResponse.
import { dispatchAction, newRequestId } from "./action-dispatcher.js";
import {
  APT_LOCKED_ACTIONS,
  TaskBusyError,
  TaskMachineNotFoundError,
  discardTask,
  finishTask,
  startTask,
} from "./machine-tasks.js";
import type { StartedTask } from "./task-dispatch.js";

export interface LockedActionDeps {
  dispatch: typeof dispatchAction;
  startTask: typeof startTask;
  discardTask: typeof discardTask;
}
const realDeps: LockedActionDeps = { dispatch: dispatchAction, startTask, discardTask };

export function isAptLocked(actionId: string): boolean {
  return APT_LOCKED_ACTIONS.has(actionId);
}

export async function startLockedAction(
  machineId: string,
  action: { action_id: string; params?: Record<string, unknown> },
  user: { sub?: string; role?: string } | undefined,
  deps: LockedActionDeps = realDeps,
): Promise<StartedTask> {
  const requestId = newRequestId();
  let taskId: string;
  try {
    taskId = (
      await deps.startTask(machineId, "TOOL_INSTALL", requestId, user?.sub, undefined, undefined, { action_id: action.action_id })
    ).id;
  } catch (err) {
    if (err instanceof TaskBusyError) return { ok: false, reason: "busy", running: err.running };
    if (err instanceof TaskMachineNotFoundError) return { ok: false, reason: "not_found" };
    throw err;
  }
  const result = await deps.dispatch(machineId, action, user?.sub, user?.role, { requestId });
  if (!result.success || !result.requestId) {
    await deps.discardTask(taskId);
    return { ok: false, reason: "refused", refusal: result };
  }
  return { ok: true, taskId, requestId };
}

/** Closes the TOOL_INSTALL task with the agent's answer (no-op for other actions). */
export async function relayLockedActionResponse(
  payload: { request_id?: string; action_id?: string; success?: boolean; error?: string; data?: unknown },
  finish: typeof finishTask = finishTask,
): Promise<void> {
  if (!payload.request_id || !payload.action_id || !isAptLocked(payload.action_id)) return;
  const ok = payload.success === true;
  await finish(payload.request_id, {
    status: ok ? "SUCCEEDED" : "FAILED",
    result: payload.data ?? null,
    ...(ok ? {} : { errorCode: "ACTION_FAILED", error: payload.error ?? "" }),
  });
}
