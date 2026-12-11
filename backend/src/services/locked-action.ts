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
import { criticalRefusal, machineIsCritical } from "./critical-refusal.js";

export interface LockedActionDeps {
  dispatch: typeof dispatchAction;
  startTask: typeof startTask;
  discardTask: typeof discardTask;
  /** SEC-CRIT — checked before the task is recorded (see criticalRefusal). */
  isCritical?: (machineId: string) => Promise<boolean | null>;
}
const realDeps: LockedActionDeps = { dispatch: dispatchAction, startTask, discardTask, isCritical: machineIsCritical };

export function isAptLocked(actionId: string): boolean {
  return APT_LOCKED_ACTIONS.has(actionId);
}

export async function startLockedAction(
  machineId: string,
  action: { action_id: string; params?: Record<string, unknown> },
  user: { sub?: string; role?: string } | undefined,
  deps: LockedActionDeps = realDeps,
): Promise<StartedTask> {
  const critical = await criticalRefusal(machineId, action.action_id, action.params, deps.isCritical);
  if (critical) return critical;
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

/** The answer broadcast to the screens (`tool.result`): the action's own data without its full output. */
export interface ToolResultEvent {
  request_id: string;
  task_id: string | null;
  action_id: string;
  success: boolean;
  error: string;
  data: Record<string, unknown> | null;
  output_tail: string;
}

const OUTPUT_TAIL_LINES = 20;

export function toolResultEvent(
  payload: { request_id: string; action_id: string; success?: boolean; error?: string; data?: unknown },
  taskId: string | null,
): ToolResultEvent {
  const raw = payload.data && typeof payload.data === "object" && !Array.isArray(payload.data) ? (payload.data as Record<string, unknown>) : null;
  let data: Record<string, unknown> | null = null;
  let tail = "";
  if (raw) {
    const { output, ...rest } = raw;
    data = rest;
    if (typeof output === "string") tail = output.split("\n").filter((l) => l.trim() !== "").slice(-OUTPUT_TAIL_LINES).join("\n");
  }
  return {
    request_id: payload.request_id,
    task_id: taskId,
    action_id: payload.action_id,
    success: payload.success === true,
    error: typeof payload.error === "string" ? payload.error : "",
    data,
    output_tail: tail,
  };
}

/** SAFE-APT — the agent refused apt's plan (critical removal) or could not simulate it. */
export function toolErrorCode(error: unknown): "CRITICAL_REMOVAL" | "SIMULATION_FAILED" | "ACTION_FAILED" {
  const e = typeof error === "string" ? error : "";
  if (/\bCRITICAL_REMOVAL: /.test(e)) return "CRITICAL_REMOVAL";
  if (/\bSIMULATION_FAILED: /.test(e)) return "SIMULATION_FAILED";
  return "ACTION_FAILED";
}

export interface LockedRelayDeps {
  finishTask: typeof finishTask;
  broadcast?: (msg: { type: string; machine_id: string; data: unknown }) => void;
}

/**
 * Closes the TOOL_INSTALL task with the agent's answer, then tells the screens
 * (`tool.result`, matched by request_id): the REAL outcome, whatever HTTP did
 * (no-op for other actions).
 */
export async function relayLockedActionResponse(
  machineId: string,
  payload: { request_id?: string; action_id?: string; success?: boolean; error?: string; data?: unknown },
  deps: LockedRelayDeps = { finishTask },
): Promise<void> {
  if (!payload.request_id || !payload.action_id || !isAptLocked(payload.action_id)) return;
  const ok = payload.success === true;
  const taskId = await deps
    .finishTask(payload.request_id, {
      status: ok ? "SUCCEEDED" : "FAILED",
      result: payload.data ?? null,
      ...(ok ? {} : { errorCode: toolErrorCode(payload.error), error: payload.error ?? "" }),
    })
    .catch((err) => {
      console.error("[Tasks] installer task close failed:", err);
      return null;
    });
  deps.broadcast?.({
    type: "tool.result",
    machine_id: machineId,
    data: toolResultEvent({ ...payload, request_id: payload.request_id, action_id: payload.action_id }, taskId ?? null),
  });
}
