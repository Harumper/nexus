// BUGS-R0 2c — package.install / package.remove run as PACKAGE_INSTALL /
// PACKAGE_REMOVE tasks (apt lock). The agent's answer ends the task with its
// REAL outcome: agent 0.3.0 answers success:true with apt's outcome in
// data.success (2d makes the top-level success tell the truth). Broadcast as
// `package.result` (request_id): the screen that started it, or comes back to
// it, concludes on it. Awaited by the handler BEFORE the waiters are resolved:
// a flow that chains apt tasks (the Lynis install) finds the lock free.

export const PACKAGE_ACTIONS = new Set(["package.install", "package.remove"]);
// SAFE-APT (agent 0.5.0): apt's plan is simulated first — CRITICAL_REMOVAL
// (it would remove a critical package: nothing was changed), SIMULATION_FAILED.
export type PackageFailureCode = "APT_LOCKED" | "PACKAGE_NOT_FOUND" | "PACKAGE_FAILED" | "CRITICAL_REMOVAL" | "SIMULATION_FAILED";
const TAIL_LINES = 30;

export interface PackageOutcome {
  success: boolean;
  code: PackageFailureCode | null;
  packages: string[];
  error: string;
  output_tail: string;
}

export function classifyPackageResponse(payload: { success?: boolean; data?: any; error?: unknown }): PackageOutcome {
  const data = payload.data && typeof payload.data === "object" ? payload.data : {};
  const output = typeof data.output === "string" ? data.output : "";
  const success = payload.success !== false && data.success === true;
  const error = String((payload.success === false ? payload.error : data.error_output ?? data.error) ?? "").slice(0, 2_000);
  let code: PackageFailureCode | null = null;
  if (!success) {
    const text = `${output}\n${error}`;
    if (/\bCRITICAL_REMOVAL: /.test(error)) code = "CRITICAL_REMOVAL";
    else if (/Could not get lock|Unable to acquire the dpkg frontend lock|is another process using it/i.test(text)) code = "APT_LOCKED";
    else if (/Unable to locate package|has no installation candidate|is not installed/i.test(text)) code = "PACKAGE_NOT_FOUND";
    else if (/\bSIMULATION_FAILED: /.test(error)) code = "SIMULATION_FAILED";
    else code = "PACKAGE_FAILED";
  }
  const lines = output.split("\n").filter((l: string) => l.trim() !== "");
  return {
    success,
    code,
    packages: Array.isArray(data.packages) ? data.packages.filter((p: unknown): p is string => typeof p === "string") : [],
    error,
    output_tail: lines.slice(-TAIL_LINES).join("\n").slice(-4_000),
  };
}

export interface PackageRelayDeps {
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
  finishTask: (
    requestId: string,
    outcome: { status: "SUCCEEDED" | "FAILED"; result?: unknown; errorCode?: string; error?: string },
  ) => Promise<string | null>;
}

/** For every action response; does nothing unless it is package.install / package.remove. */
export async function relayPackageResponse(
  machineId: string,
  payload: { action_id?: string; request_id?: string; success?: boolean; data?: any; error?: unknown },
  deps: PackageRelayDeps,
): Promise<PackageOutcome | undefined> {
  if (!payload.action_id || !PACKAGE_ACTIONS.has(payload.action_id)) return undefined;
  const outcome = classifyPackageResponse(payload);
  let taskId: string | null = null;
  if (payload.request_id) {
    taskId = await deps
      .finishTask(payload.request_id, {
        status: outcome.success ? "SUCCEEDED" : "FAILED",
        result: outcome,
        errorCode: outcome.code ?? undefined,
        error: outcome.error || outcome.output_tail.split("\n").slice(-1)[0] || undefined,
      })
      .catch((err) => {
        console.error("[Packages] package task update failed:", err);
        return null;
      });
  }
  deps.broadcast({
    type: "package.result",
    machine_id: machineId,
    data: { request_id: payload.request_id ?? null, task_id: taskId, action_id: payload.action_id, ...outcome },
  });
  return outcome;
}
