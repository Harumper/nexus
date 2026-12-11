// BUGS-R0 3a — the system update's real outcome (`update.result`, relayed by
// backend/src/services/update-result-relay.ts). Pure, tested in
// backend/tests/e2e/bugs-r0-update-result.test.ts.

export const UPDATE_FAILURE_CODES = [
  "SANDBOX_EXDEV",
  "APT_LOCKED",
  "INDEX_UPDATE_FAILED",
  "DPKG_FAILED",
  "UPDATE_FAILED",
] as const;
export type UpdateFailureCode = (typeof UPDATE_FAILURE_CODES)[number];

/** What the operator runs on the host when dpkg was left half-configured. */
export const DPKG_REPAIR_COMMANDS = "sudo dpkg --configure -a\nsudo apt-get -f install";

/** Start the update once our WebSocket is open (a fast failure must not be lost), at the latest after this. */
export const UPDATE_WS_WAIT_MS = 5_000;
/** No progress nor result for this long: tell the user instead of waiting forever. */
export const UPDATE_SILENCE_MS = 20 * 60_000;

export interface UpdateResultEvent {
  request_id: string | null;
  success: boolean;
  code: UpdateFailureCode | null;
  dpkg_incomplete: boolean;
  package_count: number;
  error: string;
  output_tail: string;
  /** BUGS-R0 3b (agent 2d) — services still running old libraries (needrestart). */
  needrestart?: string[];
  /** BUGS-R0 3b (agent 2d) — packages dpkg left unconfigured (dpkg --audit). */
  dpkg_packages?: string[];
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** i18n key (namespace `updatePanel`) of a failure code; unknown → the generic one. */
export function updateFailureKey(code: unknown): `result.errors.${UpdateFailureCode}` {
  const known = (UPDATE_FAILURE_CODES as readonly unknown[]).includes(code) ? (code as UpdateFailureCode) : "UPDATE_FAILED";
  return `result.errors.${known}`;
}

// ---- BUGS-R0 2c-2 — the apt tasks (list check, system update) ----

/** The apt tasks share one lock per machine: what the panel looks for when it opens. */
export const APT_TASK_KINDS = "PACKAGE_CHECK,SYSTEM_UPDATE,SYSTEM_UPDATE_SECURITY";
export const UPDATE_TASK_KINDS = "SYSTEM_UPDATE,SYSTEM_UPDATE_SECURITY";
/**
 * The check's task expires at 15 min (backend TASK_RULES: the agent's apt-check
 * limit 10 min + 5 — UPD-2c): give up waiting a little later.
 */
export const CHECK_CLIENT_TIMEOUT_MS = 16 * 60_000;

export function isUpdateTaskKind(kind: unknown): boolean {
  return kind === "SYSTEM_UPDATE" || kind === "SYSTEM_UPDATE_SECURITY";
}

interface TaskLike {
  kind: string;
  status: string;
  requestId: string;
  finishedAt: string | null;
  errorCode?: string | null;
  error?: string | null;
  result?: unknown;
}

/** 409 TASK_RUNNING from an apt route: the running apt task (check or update), else null. */
export function runningAptTaskFrom<T extends TaskLike>(err: unknown): T | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; body?: { code?: unknown; task?: unknown } };
  if (e.status !== 409 || e.body?.code !== "TASK_RUNNING") return null;
  const task = e.body.task as T | undefined;
  return task && task.status === "RUNNING" && typeof task.requestId === "string" ? task : null;
}

/** Show the last update's outcome when it is newer than the list shown (else the list says it all). */
export function lastUpdateWorthShowing(
  lastUpdate: Pick<TaskLike, "finishedAt"> | null | undefined,
  lastCheck: Pick<TaskLike, "finishedAt"> | null | undefined,
): boolean {
  if (!lastUpdate?.finishedAt) return false;
  if (!lastCheck?.finishedAt) return true;
  return Date.parse(lastUpdate.finishedAt) > Date.parse(lastCheck.finishedAt);
}

/** The outcome kept in a finished update task, as the live `update.result` event. null = expired (no answer). */
export function updateEventFromTask(task: TaskLike): UpdateResultEvent | null {
  if (task.status === "EXPIRED") return null;
  const r = (task.result ?? {}) as Partial<UpdateResultEvent>;
  return {
    request_id: task.requestId,
    success: task.status === "SUCCEEDED",
    code: (r.code ?? (task.errorCode as UpdateFailureCode | null) ?? null) as UpdateFailureCode | null,
    dpkg_incomplete: r.dpkg_incomplete === true,
    package_count: typeof r.package_count === "number" ? r.package_count : 0,
    error: typeof r.error === "string" ? r.error : task.error ?? "",
    output_tail: typeof r.output_tail === "string" ? r.output_tail : "",
    needrestart: strs(r.needrestart),
    dpkg_packages: strs(r.dpkg_packages),
  };
}

/** UPD-2a — why the re-check after an update did not start (backend code). */
export const RECHECK_CODES = ["RECHECK_BUSY", "RECHECK_REFUSED", "RECHECK_NOT_STARTED"] as const;
export type RecheckCode = (typeof RECHECK_CODES)[number];
export function recheckNoticeKey(code: unknown): `recheckNotice.${RecheckCode}` {
  return `recheckNotice.${(RECHECK_CODES as readonly unknown[]).includes(code) ? (code as RecheckCode) : "RECHECK_NOT_STARTED"}`;
}
