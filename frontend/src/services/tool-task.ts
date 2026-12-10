// BUGS-R0 3b — the specialized installers (fail2ban, unattended-upgrades,
// Fluent Bit, node exporter install / removal) are TOOL_INSTALL tasks under the
// apt lock. Their screens start them through the async route and follow the
// task: the outcome is the agent's REAL answer (`tool.result`, matched by
// request_id), not an HTTP wait that times out while apt is still running.
// Pure helpers, tested in backend/tests/e2e/bugs-r0-tool-tasks.test.ts.

export const TOOL_TASK_KIND = "TOOL_INSTALL";
/** The task expires at 35 min (backend TASK_RULES.TOOL_INSTALL): stop waiting a little later. */
export const TOOL_CLIENT_TIMEOUT_MS = 36 * 60_000;

export interface ToolResultEvent {
  request_id: string | null;
  task_id: string | null;
  action_id: string;
  success: boolean;
  error: string;
  data: Record<string, unknown> | null;
  output_tail: string;
}

/** The action a TOOL_INSTALL task runs (its params), else null. */
export function toolTaskAction(task: { kind?: unknown; params?: unknown } | null | undefined): string | null {
  if (!task || task.kind !== TOOL_TASK_KIND) return null;
  const p = (task.params ?? null) as { action_id?: unknown } | null;
  return typeof p?.action_id === "string" ? p.action_id : null;
}

/**
 * A 409 TASK_RUNNING whose running task is one of THIS screen's actions (started
 * from another tab or by another user): the screen follows it instead of
 * reporting an error. Null otherwise.
 */
export function followableBusyTask(
  err: unknown,
  actionIds: readonly string[],
): { requestId: string; actionId: string } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; body?: { code?: unknown; task?: { kind?: unknown; params?: unknown; requestId?: unknown } } };
  if (e.status !== 409 || e.body?.code !== "TASK_RUNNING" || !e.body.task) return null;
  const actionId = toolTaskAction(e.body.task);
  const requestId = e.body.task.requestId;
  if (!actionId || !actionIds.includes(actionId) || typeof requestId !== "string") return null;
  return { requestId, actionId };
}

/** The outcome told to the screen when the task expired / the wait gave up. */
export function expiredToolResult(requestId: string | null, actionId: string, error: string): ToolResultEvent {
  return { request_id: requestId, task_id: null, action_id: actionId, success: false, error, data: null, output_tail: "" };
}

/**
 * What to show for a failure: the agent's error AND apt's last output line (the
 * real cause: "E: Unable to locate package …"), each when present and distinct.
 */
export function toolFailureDetail(ev: ToolResultEvent): string {
  const last = ev.output_tail.split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] ?? "";
  if (!ev.error) return last;
  if (!last || ev.error.includes(last)) return ev.error;
  return `${ev.error} — ${last}`;
}
