// BUGS-R0 2c — package install / remove tasks on the screens (pure, tested in
// backend/tests/e2e/bugs-r0-package-tasks.test.ts).

export const PACKAGE_TASK_KINDS = "PACKAGE_INSTALL,PACKAGE_REMOVE";
/** The task expires at 35 min (backend, BUGS-R0 3b): stop waiting a little later. */
export const PACKAGE_CLIENT_TIMEOUT_MS = 36 * 60_000;

export const PACKAGE_FAILURE_CODES = ["APT_LOCKED", "PACKAGE_NOT_FOUND", "PACKAGE_FAILED", "CRITICAL_REMOVAL", "SIMULATION_FAILED"] as const;
export type PackageFailureCode = (typeof PACKAGE_FAILURE_CODES)[number];

export interface PackageResultEvent {
  request_id: string | null;
  action_id: string;
  success: boolean;
  code: PackageFailureCode | null;
  packages: string[];
  error: string;
  output_tail: string;
}

/** i18n key (namespace `packages`) of a failure code; unknown → the generic one. */
export function packageFailureKey(code: unknown): `errors.${PackageFailureCode}` {
  const known = (PACKAGE_FAILURE_CODES as readonly unknown[]).includes(code) ? (code as PackageFailureCode) : "PACKAGE_FAILED";
  return `errors.${known}`;
}

/** The packages a task is about (its params), for a screen that comes back to it. */
export function taskPackages(task: { params?: unknown } | null | undefined): string[] {
  const p = (task?.params ?? null) as { packages?: unknown } | null;
  return Array.isArray(p?.packages) ? p!.packages.filter((x): x is string => typeof x === "string") : [];
}

/** The running apt task's kind from a 409 TASK_RUNNING, else null. */
export function busyAptKind(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; body?: { code?: unknown; task?: { kind?: unknown } } };
  if (e.status !== 409 || e.body?.code !== "TASK_RUNNING") return null;
  return typeof e.body.task?.kind === "string" ? e.body.task.kind : "";
}
