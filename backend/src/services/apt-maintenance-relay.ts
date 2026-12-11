// UPD-2d — apt.diagnose / apt.repair answers: the task ends with its outcome
// (FAILED with a stable code), broadcast as `apt.diagnose.result` /
// `apt.repair.result` with the request id. Awaited by the handler BEFORE the
// waiters wake up (a repair holds the apt lock). A successful repair re-checks
// the update list (it is stale).
//
// Codes (the privhelper's error prefixes): LOCK_HELD (an apt/dpkg lock is held
// — never removed by Nexus), CRITICAL_REMOVAL (fix-broken would remove a
// critical package — refused), SUDOERS_OUTDATED, REPAIR_FAILED / DIAGNOSE_FAILED.

export const APT_MAINTENANCE_ACTIONS = new Set(["apt.diagnose", "apt.repair"]);
export type AptMaintenanceCode = "LOCK_HELD" | "CRITICAL_REMOVAL" | "PLAN_CHANGED" | "SUDOERS_OUTDATED" | "REPAIR_FAILED" | "DIAGNOSE_FAILED";

export interface AptMaintenanceOutcome {
  action_id: string;
  success: boolean;
  code: AptMaintenanceCode | null;
  error: string;
  /** apt.diagnose: the diagnosis; apt.repair: operation, plan, locks, dpkg_audit, output tail. */
  data: Record<string, unknown>;
}

const TAIL_LINES = 40;

export function classifyAptMaintenance(payload: { action_id?: string; success?: boolean; data?: any; error?: unknown }): AptMaintenanceOutcome {
  const actionId = payload.action_id ?? "";
  const raw = payload.data && typeof payload.data === "object" ? payload.data : {};
  const success = payload.success !== false && (actionId === "apt.diagnose" || raw.success !== false);
  const error = String(payload.error ?? "").slice(0, 2_000);
  let code: AptMaintenanceCode | null = null;
  if (!success) {
    if (error.startsWith("LOCK_HELD: ")) code = "LOCK_HELD";
    else if (error.startsWith("CRITICAL_REMOVAL: ")) code = "CRITICAL_REMOVAL";
    else if (error.startsWith("PLAN_CHANGED: ")) code = "PLAN_CHANGED";
    else if (error.startsWith("SUDOERS_OUTDATED: ")) code = "SUDOERS_OUTDATED";
    else code = actionId === "apt.diagnose" ? "DIAGNOSE_FAILED" : "REPAIR_FAILED";
  }
  let data: Record<string, unknown>;
  if (actionId === "apt.diagnose") {
    data = success ? raw : {};
  } else {
    const output = typeof raw.output === "string" ? raw.output : "";
    data = {
      operation: typeof raw.operation === "string" ? raw.operation : null,
      plan: raw.plan && typeof raw.plan === "object" ? raw.plan : null,
      locks: Array.isArray(raw.locks) ? raw.locks : [],
      dpkg_audit: Array.isArray(raw.dpkg_audit) ? raw.dpkg_audit.filter((x: unknown) => typeof x === "string") : [],
      needrestart: Array.isArray(raw.needrestart) ? raw.needrestart.filter((x: unknown) => typeof x === "string") : [],
      output_tail: output.split("\n").filter((l: string) => l.trim() !== "").slice(-TAIL_LINES).join("\n").slice(-6_000),
    };
  }
  return { action_id: actionId, success, code, error, data };
}

export interface AptMaintenanceRelayDeps {
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
  finishTask: (
    requestId: string,
    outcome: { status: "SUCCEEDED" | "FAILED"; result?: unknown; errorCode?: string; error?: string },
  ) => Promise<string | null>;
  /** After a successful repair that THIS answer closed: re-check the list. */
  onRepaired?: (machineId: string) => Promise<unknown>;
}

/** For every action response; does nothing unless it is apt.diagnose / apt.repair. */
export async function relayAptMaintenanceResponse(
  machineId: string,
  payload: { action_id?: string; request_id?: string; success?: boolean; data?: any; error?: unknown },
  deps: AptMaintenanceRelayDeps,
): Promise<AptMaintenanceOutcome | undefined> {
  if (!payload.action_id || !APT_MAINTENANCE_ACTIONS.has(payload.action_id)) return undefined;
  const o = classifyAptMaintenance(payload);
  let taskId: string | null = null;
  if (payload.request_id) {
    taskId = await deps
      .finishTask(payload.request_id, {
        status: o.success ? "SUCCEEDED" : "FAILED",
        result: { ...o.data, code: o.code, error: o.error || undefined },
        errorCode: o.code ?? undefined,
        error: o.error || undefined,
      })
      .catch((err) => {
        console.error("[Apt] maintenance task update failed:", err);
        return null;
      });
  }
  deps.broadcast({
    type: o.action_id === "apt.diagnose" ? "apt.diagnose.result" : "apt.repair.result",
    machine_id: machineId,
    data: { request_id: payload.request_id ?? null, task_id: taskId, success: o.success, code: o.code, error: o.error, ...o.data },
  });
  if (o.success && o.action_id === "apt.repair" && taskId && deps.onRepaired) {
    await deps.onRepaired(machineId).catch((err) => console.warn(`[Apt] list re-check after repair on ${machineId}:`, err));
  }
  return o;
}
