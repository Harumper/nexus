// UPD-2e — services still running old code after an update (needrestart), and
// the reboot the machine needs.
//
// The agent decides (agent/internal/needrestart): which listed services Nexus
// may restart, which only a reboot refreshes (deferred, with the reason), and
// whether a newer kernel waits. The backend only keeps its last report:
//   - every heartbeat: `reboot_required` (+ `reboot_reasons`, `needrestart`
//     from agent 0.5.0) → Machine.rebootRequired / rebootReasons / needRestart;
//   - every task answer carrying `needrestart_state` (an apt task, a restart)
//     → Machine.needRestart at once (no wait for the next heartbeat).
// The restart itself is the SERVICES_RESTART task
// (`system.restart_outdated_services`), refused on a critical machine when a
// unit is critical (machine-protection CRITICAL_RULES, kind "services").

import { serviceBase, CRITICAL_SERVICE_NAMES } from "./machine-protection.js";

export const REBOOT_REASONS = ["system", "kernel", "services"] as const;
export type RebootReason = (typeof REBOOT_REASONS)[number];
export const DEFER_REASONS = ["protected", "system", "network", "containers", "desktop"] as const;
export type DeferReason = (typeof DEFER_REASONS)[number];

/** agent needrestart.UnitRe (a `.service` unit). */
export const RESTART_UNIT_RE = /^[a-zA-Z0-9@_.][a-zA-Z0-9@_.\-]{0,127}\.service$/;
/** agent needrestart.MaxUnits. */
export const MAX_RESTART_UNITS = 50;

export interface NeedRestartState {
  at: string | null;
  available: boolean;
  services: string[];
  deferred: { unit: string; reason: DeferReason }[];
  kernel: boolean;
  kernel_running: string | null;
  kernel_expected: string | null;
}

const MAX_LISTED = 200;
const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);

/** The agent's needrestart state, kept only in shape (null = not a state). */
export function sanitizeNeedRestart(raw: unknown): NeedRestartState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const services = Array.isArray(r.services)
    ? [...new Set(r.services.filter((u): u is string => typeof u === "string" && RESTART_UNIT_RE.test(u)))].slice(0, MAX_LISTED)
    : [];
  const deferred = Array.isArray(r.deferred)
    ? r.deferred
        .filter((d): d is { unit: string; reason: DeferReason } =>
          !!d && typeof d === "object" && typeof (d as any).unit === "string" && (d as any).unit.length <= 200 &&
          (DEFER_REASONS as readonly unknown[]).includes((d as any).reason))
        .map((d) => ({ unit: d.unit, reason: d.reason }))
        .slice(0, MAX_LISTED)
    : [];
  const at = str(r.at, 64);
  return {
    at: at && !Number.isNaN(Date.parse(at)) ? at : null,
    available: r.available === true,
    services,
    deferred,
    kernel: r.kernel === true,
    kernel_running: str(r.kernel_running, 128),
    kernel_expected: str(r.kernel_expected, 128),
  };
}

export function sanitizeRebootReasons(raw: unknown): RebootReason[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is RebootReason => (REBOOT_REASONS as readonly unknown[]).includes(x)))];
}

/**
 * What a heartbeat writes on the machine. An agent before 0.5.0 sends only
 * `reboot_required` (from /var/run/reboot-required): its reason is "system",
 * needRestart is left as is. From 0.5.0 (`reboot_reasons` present) the
 * needrestart state is replaced — absent = no scan in THIS boot (cleared after
 * a reboot).
 */
export function heartbeatRebootData(hb: { reboot_required?: unknown; reboot_reasons?: unknown; needrestart?: unknown }): {
  rebootRequired?: boolean;
  rebootReasons?: RebootReason[];
  needRestart?: NeedRestartState | null;
} {
  if (typeof hb.reboot_required !== "boolean") return {};
  if (!Array.isArray(hb.reboot_reasons)) {
    return { rebootRequired: hb.reboot_required, rebootReasons: hb.reboot_required ? ["system"] : [] };
  }
  return {
    rebootRequired: hb.reboot_required,
    rebootReasons: sanitizeRebootReasons(hb.reboot_reasons),
    needRestart: sanitizeNeedRestart(hb.needrestart),
  };
}

export interface NeedRestartView {
  /** null = nothing known (agent before 0.5.0, or no scan in this boot) */
  state: NeedRestartState | null;
  /** the services Nexus may restart; `critical` = refused on this critical machine */
  services: { unit: string; critical: boolean }[];
  rebootRequired: boolean;
  rebootReasons: RebootReason[];
  isCritical: boolean;
}

/** GET /api/machines/:id/needrestart — the panel's view (display only). */
export function needRestartView(m: { needRestart: unknown; rebootRequired: boolean; rebootReasons: string[]; isCritical: boolean }): NeedRestartView {
  const state = sanitizeNeedRestart(m.needRestart);
  return {
    state,
    services: (state?.services ?? []).map((unit) => ({ unit, critical: m.isCritical && CRITICAL_SERVICE_NAMES.has(serviceBase(unit)) })),
    rebootRequired: m.rebootRequired,
    rebootReasons: sanitizeRebootReasons(m.rebootReasons),
    isCritical: m.isCritical,
  };
}

// ---- the restart task's answer ----

export const RESTART_ACTION = "system.restart_outdated_services";
export type RestartCode = "REFUSED_UNIT" | "RESTART_FAILED" | "NEEDRESTART_MISSING" | "SUDOERS_OUTDATED";

export interface RestartOutcome {
  success: boolean;
  code: RestartCode | null;
  error: string;
  restarted: string[];
  failed: { unit: string; error: string }[];
  skipped: string[];
  state: NeedRestartState | null;
}

const units = (v: unknown): string[] => (Array.isArray(v) ? v.filter((u): u is string => typeof u === "string" && u.length <= 200).slice(0, MAX_LISTED) : []);

export function classifyRestartResponse(payload: { success?: boolean; data?: any; error?: unknown }): RestartOutcome {
  const d = payload.data && typeof payload.data === "object" ? payload.data : {};
  const success = payload.success !== false && d.success !== false;
  const error = String(payload.error ?? "").slice(0, 2_000);
  let code: RestartCode | null = null;
  if (!success) {
    for (const c of ["REFUSED_UNIT", "NEEDRESTART_MISSING", "SUDOERS_OUTDATED"] as const) if (error.startsWith(c + ": ")) code = c;
    code ??= "RESTART_FAILED";
  }
  return {
    success,
    code,
    error,
    restarted: units(d.restarted),
    failed: Array.isArray(d.failed)
      ? d.failed
          .filter((f: any) => f && typeof f.unit === "string" && f.unit.length <= 200)
          .map((f: any) => ({ unit: f.unit, error: typeof f.error === "string" ? f.error.slice(0, 500) : "" }))
          .slice(0, MAX_LISTED)
      : [],
    skipped: units(d.skipped),
    state: sanitizeNeedRestart(d.needrestart_state),
  };
}

export interface NeedRestartRelayDeps {
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
  finishTask: (
    requestId: string,
    outcome: { status: "SUCCEEDED" | "FAILED"; result?: unknown; errorCode?: string; error?: string },
  ) => Promise<string | null>;
  saveState: (machineId: string, state: NeedRestartState) => Promise<unknown>;
}

/**
 * For every action response: (1) any `needrestart_state` a task carried is
 * kept with the machine (+ `machine.needrestart`); (2) the restart task is
 * closed and its outcome broadcast (`services.restart.result`).
 */
export async function relayNeedRestart(
  machineId: string,
  payload: { action_id?: string; request_id?: string; success?: boolean; data?: any; error?: unknown },
  deps: NeedRestartRelayDeps,
): Promise<RestartOutcome | undefined> {
  const state = sanitizeNeedRestart(payload.data?.needrestart_state);
  if (state) {
    await deps.saveState(machineId, state).catch((err) => console.error("[NeedRestart] state not saved:", err));
    deps.broadcast({ type: "machine.needrestart", machine_id: machineId, data: { state } });
  }
  if (payload.action_id !== RESTART_ACTION) return undefined;
  const o = classifyRestartResponse(payload);
  let taskId: string | null = null;
  if (payload.request_id) {
    taskId = await deps
      .finishTask(payload.request_id, {
        status: o.success ? "SUCCEEDED" : "FAILED",
        result: { restarted: o.restarted, failed: o.failed, skipped: o.skipped, code: o.code, error: o.error || undefined },
        errorCode: o.code ?? undefined,
        error: o.error || undefined,
      })
      .catch((err) => {
        console.error("[NeedRestart] restart task update failed:", err);
        return null;
      });
  }
  deps.broadcast({
    type: "services.restart.result",
    machine_id: machineId,
    data: { request_id: payload.request_id ?? null, task_id: taskId, success: o.success, code: o.code, error: o.error, restarted: o.restarted, failed: o.failed, skipped: o.skipped },
  });
  return o;
}
