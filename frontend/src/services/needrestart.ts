// UPD-2e — the needrestart view (GET /api/machines/:id/needrestart). Display
// only: the agent decides which services Nexus may restart (the others wait
// for a reboot, with the reason) and privhelper restarts only what
// needrestart lists at that moment.

export type DeferReason = "protected" | "system" | "network" | "containers" | "desktop";
export type RebootReason = "system" | "kernel" | "services";

export interface NeedRestartState {
  at: string | null;
  available: boolean;
  services: string[];
  deferred: { unit: string; reason: DeferReason }[];
  kernel: boolean;
  kernel_running: string | null;
  kernel_expected: string | null;
}

export interface NeedRestartView {
  state: NeedRestartState | null;
  services: { unit: string; critical: boolean }[];
  rebootRequired: boolean;
  rebootReasons: RebootReason[];
  isCritical: boolean;
}

export interface RestartResult {
  success: boolean;
  code: string | null;
  error: string;
  restarted: string[];
  failed: { unit: string; error: string }[];
  skipped: string[];
}

/** The units the restart button sends: listed, not refused on this critical machine. */
export function restartableUnits(v: NeedRestartView | null): string[] {
  return (v?.services ?? []).filter((s) => !s.critical).map((s) => s.unit);
}

/** Show the reboot proposal: a reboot is required (any reason) or deferred services / a kernel wait. */
export function rebootProposed(v: NeedRestartView | null): boolean {
  if (!v) return false;
  return v.rebootRequired || (v.state?.deferred.length ?? 0) > 0 || v.state?.kernel === true;
}

/** Anything to show at all. */
export function needRestartWorthShowing(v: NeedRestartView | null): boolean {
  return !!v && ((v.state?.services.length ?? 0) > 0 || rebootProposed(v));
}

const s = (x: unknown): string => (typeof x === "string" ? x : "");
const list = (x: unknown): string[] => (Array.isArray(x) ? x.filter((u): u is string => typeof u === "string") : []);

export function restartResultFrom(d: Record<string, unknown>): RestartResult {
  return {
    success: d.success === true,
    code: typeof d.code === "string" ? d.code : null,
    error: s(d.error),
    restarted: list(d.restarted),
    failed: Array.isArray(d.failed)
      ? d.failed.filter((f): f is { unit: string; error: string } => !!f && typeof (f as any).unit === "string").map((f) => ({ unit: f.unit, error: s(f.error) }))
      : [],
    skipped: list(d.skipped),
  };
}
