// BUGS-R0 2a — the agent's answer to a Lynis audit (`security.audit`) reaches
// the Security tab in EVERY case. A success is persisted and broadcast as
// `security.audit.result`; a failure (Lynis missing, sudo refused, agent-side
// timeout, any error) is broadcast as `security.audit.failed` with a stable
// code the UI translates. Before, a failure was only audited: the dialog
// waited for its own timeout and showed "Timed out".
// Both carry the request_id: a dialog reacts only to its own audit.

import { expandAuditData } from "./lynis-findings.js";

export type SecurityAuditErrorCode =
  | "LYNIS_NOT_INSTALLED"
  | "LYNIS_TIMEOUT"
  | "LYNIS_CANNOT_RUN"
  | "AUDIT_RUNNING"
  | "SUDOERS_OUTDATED"
  | "AUDIT_FAILED";

/** Longest agent error relayed to the dashboard (the full one is in the audit log). */
export const AUDIT_ERROR_MAX = 500;

// Stable prefixes of the agent's errors (agent/internal/actions/security_audit.go,
// agent 0.3.0 and later). Matched case-insensitively, at the start.
const PREFIXES: Array<[string, SecurityAuditErrorCode]> = [
  ["lynis not installed", "LYNIS_NOT_INSTALLED"],
  ["lynis audit interrupted: timeout", "LYNIS_TIMEOUT"],
  ["lynis could not run", "LYNIS_CANNOT_RUN"],
  // BUGS-R0 2d — the agent tells apart "an audit is already running" and
  // "sudo refused" (stale sudoers), which 0.3.0 merged into LYNIS_CANNOT_RUN.
  ["audit_running:", "AUDIT_RUNNING"],
  ["sudoers_outdated:", "SUDOERS_OUTDATED"],
];

export function classifySecurityAuditError(err: unknown): { code: SecurityAuditErrorCode; error: string } {
  const raw = typeof err === "string" ? err : err == null ? "" : String(err);
  const error = raw.trim().slice(0, AUDIT_ERROR_MAX);
  const lower = error.toLowerCase();
  for (const [prefix, code] of PREFIXES) {
    if (lower.startsWith(prefix)) return { code, error };
  }
  return { code: "AUDIT_FAILED", error };
}

export interface SecurityAuditRelayDeps {
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
  record: (machineId: string, data: any) => Promise<unknown>;
  /** BUGS-R0 2c — ends the audit's MachineTask (full result / error code). */
  finishTask?: (
    requestId: string,
    outcome: { status: "SUCCEEDED" | "FAILED"; result?: unknown; errorCode?: string; error?: string },
  ) => Promise<unknown>;
  /** BUGS-R0 2b — the known lynis state (services/machine-tools.ts). */
  recordLynis?: (
    machineId: string,
    s: { installed: boolean; version?: string | null; path?: string | null; source: "AUDIT" | "AUDIT_NOT_INSTALLED" },
  ) => Promise<unknown>;
}

/** Called for every action response; does nothing unless it is a `security.audit`. */
export function relaySecurityAuditResponse(
  machineId: string,
  payload: { action_id?: string; request_id?: string; success?: boolean; data?: any; error?: unknown },
  deps: SecurityAuditRelayDeps,
): void {
  if (payload.action_id !== "security.audit") return;
  const requestId = payload.request_id ?? null;
  // LYNIS-AGENT — agents from 0.5.0 send the report's raw lines: the summary
  // fields are derived once, here, before anything stores or shows the result.
  if (payload.success && payload.data) payload = { ...payload, data: expandAuditData(payload.data) };

  if (payload.success && payload.data) {
    deps.record(machineId, payload.data).catch((err) =>
      console.error("[Security] recordSecurityScan failed:", err)
    );
    if (requestId) {
      deps
        .finishTask?.(requestId, { status: "SUCCEEDED", result: payload.data })
        .catch((err) => console.error("[Security] audit task update failed:", err));
    }
    // The audit ran: lynis is there, at a path the agent can run.
    deps
      .recordLynis?.(machineId, {
        installed: true,
        version: typeof payload.data.lynis_version === "string" ? payload.data.lynis_version : null,
        path: null,
        source: "AUDIT",
      })
      .catch((err) => console.error("[Security] lynis state update failed:", err));
    deps.broadcast({
      type: "security.audit.result",
      machine_id: machineId,
      data: { ...payload.data, request_id: requestId },
    });
    return;
  }

  const failure = payload.success
    ? { code: "AUDIT_FAILED" as const, error: "empty audit result" }
    : classifySecurityAuditError(payload.error);
  // Lynis removed by hand while the known state said "present": the tab flips
  // to "Install Lynis".
  if (failure.code === "LYNIS_NOT_INSTALLED") {
    deps
      .recordLynis?.(machineId, { installed: false, source: "AUDIT_NOT_INSTALLED" })
      .catch((err) => console.error("[Security] lynis state update failed:", err));
  }
  if (requestId) {
    deps
      .finishTask?.(requestId, { status: "FAILED", errorCode: failure.code, error: failure.error })
      .catch((err) => console.error("[Security] audit task update failed:", err));
  }
  deps.broadcast({
    type: "security.audit.failed",
    machine_id: machineId,
    data: { request_id: requestId, ...failure },
  });
}
