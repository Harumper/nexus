// BUGS-R0 3a — the agent's final answer to a system update (`system.update`,
// `system.update_security`) reaches the UI. Before, the UI concluded "success"
// on the 100 % progress line, which the agent sends even when apt FAILS, and
// waited forever when `apt-get update` failed (no 100 % at all).
// Agent 0.3.0 answers success:true with data {success, output, error_output,
// package_count}: the real outcome is data.success. The failure is classified
// from apt's output (no agent change) into a stable code the UI translates, and
// flags a dpkg left half-configured (the operator must repair it on the host).

export type UpdateFailureCode =
  | "SANDBOX_EXDEV"
  | "APT_LOCKED"
  | "INDEX_UPDATE_FAILED"
  | "DPKG_FAILED"
  | "UPDATE_FAILED";

export const UPDATE_ACTIONS = new Set(["system.update", "system.update_security"]);
/** Output tail relayed to the UI (the progress stream already carried every line). */
export const UPDATE_TAIL_LINES = 40;
export const UPDATE_TAIL_MAX = 8_000;

// dpkg stopped mid-way: packages unpacked but not configured.
const DPKG_INCOMPLETE = [
  /dpkg: error processing/i,
  /Errors were encountered while processing/i,
  /dpkg was interrupted/i,
  /Sub-process \/usr\/bin\/dpkg returned an error code/i,
  /dpkg: dependency problems/i,
];

export interface UpdateOutcome {
  success: boolean;
  code: UpdateFailureCode | null;
  dpkg_incomplete: boolean;
  package_count: number;
  error: string;
  output_tail: string;
  /** BUGS-R0 3b (agent 2d) — needrestart -b: services still running old libraries. */
  needrestart: string[];
  /** BUGS-R0 3b (agent 2d) — dpkg --audit after a failure: packages left unconfigured. */
  dpkg_packages: string[];
}

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length <= 200).slice(0, 200) : [];

function tail(text: string): string {
  const lines = text.split("\n");
  const t = lines.slice(-UPDATE_TAIL_LINES).join("\n");
  return t.length > UPDATE_TAIL_MAX ? t.slice(-UPDATE_TAIL_MAX) : t;
}

export function classifyUpdateResponse(payload: {
  success?: boolean;
  data?: {
    success?: boolean;
    output?: string;
    error_output?: string;
    package_count?: number;
    failed_step?: string;
    needrestart?: unknown;
    dpkg_audit?: unknown;
  } | null;
  error?: unknown;
}): UpdateOutcome {
  const data = payload.data ?? {};
  const output = typeof data.output === "string" ? data.output : "";
  const error = String(
    (payload.success === false ? payload.error : data.error_output) ?? "",
  ).slice(0, 2_000);
  const success = payload.success !== false && data.success === true;
  // Agent 2d: dpkg --audit's packages; 0.3.0: guessed from apt's output.
  const dpkgPackages = strList(data.dpkg_audit);
  const dpkgIncomplete = !success && (dpkgPackages.length > 0 || DPKG_INCOMPLETE.some((re) => re.test(output)));

  let code: UpdateFailureCode | null = null;
  if (!success) {
    if (/Invalid cross-device link/i.test(output)) code = "SANDBOX_EXDEV";
    else if (/Could not get lock|Unable to acquire the dpkg frontend lock|is another process using it/i.test(output)) code = "APT_LOCKED";
    // Agent 2d names the failed step; 0.3.0 records "Installing updates..." only
    // once `apt-get update` passed.
    else if (data.failed_step === "apt-get update") code = "INDEX_UPDATE_FAILED";
    else if (data.failed_step === undefined && payload.success !== false && output !== "" && !output.includes("Installing updates...")) code = "INDEX_UPDATE_FAILED";
    else if (dpkgIncomplete) code = "DPKG_FAILED";
    else code = "UPDATE_FAILED";
  }
  return {
    success,
    code,
    dpkg_incomplete: dpkgIncomplete,
    package_count: typeof data.package_count === "number" ? data.package_count : 0,
    error,
    output_tail: tail(output),
    needrestart: success ? strList(data.needrestart) : [],
    dpkg_packages: dpkgPackages,
  };
}

export interface UpdateRelayDeps {
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
  /** BUGS-R0 2c-2 — ends the update's MachineTask with its outcome and code. */
  finishTask?: (
    requestId: string,
    outcome: { status: "SUCCEEDED" | "FAILED"; result?: unknown; errorCode?: string; error?: string },
  ) => Promise<string | null>;
  /**
   * After a SUCCESSFUL update: re-check the list (the stored one is now stale).
   * UPD-2a — only when THIS answer closed the task (a duplicate answer — agent
   * re-attached after a restart — starts no second check).
   */
  onSucceeded?: (machineId: string) => Promise<unknown>;
}

/** UPD-2a — the re-check after an update could not start: the screen says why. */
export type RecheckFailureCode = "RECHECK_BUSY" | "RECHECK_REFUSED" | "RECHECK_NOT_STARTED";
export function recheckNotStarted(machineId: string, code: RecheckFailureCode, reason: string, runningTaskId: string | null = null) {
  return {
    type: "updates.check.result",
    machine_id: machineId,
    data: { task_id: runningTaskId, request_id: null, success: false, after_update: true, code, reason },
  };
}

/**
 * Called for every action response. Broadcasts `update.result` for a system
 * update and returns its REAL outcome (for the audit log); undefined otherwise.
 */
export function relayUpdateResponse(
  machineId: string,
  payload: { action_id?: string; request_id?: string; success?: boolean; data?: any; error?: unknown },
  deps: UpdateRelayDeps,
): boolean | undefined {
  if (!payload.action_id || !UPDATE_ACTIONS.has(payload.action_id)) return undefined;
  const outcome = classifyUpdateResponse(payload);
  if (payload.request_id && deps.finishTask) {
    deps
      .finishTask(payload.request_id, {
        status: outcome.success ? "SUCCEEDED" : "FAILED",
        result: outcome,
        errorCode: outcome.code ?? undefined,
        error: outcome.error,
      })
      // The re-check needs the apt lock: only once the update's task is closed
      // (UPD-2a — never after a failed close: the lock would still be held).
      .then(
        (closed) => {
          if (!outcome.success) return undefined;
          if (closed === null) {
            console.warn(`[Updates] ${payload.request_id}: answer for a task already ended — no second list re-check`);
            return undefined;
          }
          return deps.onSucceeded?.(machineId);
        },
        (err) => {
          console.error("[Updates] update task update failed — list not re-checked:", err);
          if (outcome.success) deps.broadcast(recheckNotStarted(machineId, "RECHECK_NOT_STARTED", "task_not_closed"));
        },
      )
      .catch((err) => console.error("[Updates] list re-check after update failed:", err));
  }
  deps.broadcast({
    type: "update.result",
    machine_id: machineId,
    data: { request_id: payload.request_id ?? null, action_id: payload.action_id, ...outcome },
  });
  return outcome.success;
}
