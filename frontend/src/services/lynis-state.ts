// BUGS-R0 2b — which button the Security tab shows (pure, tested in
// backend/tests/e2e/bugs-r0-lynis-state.test.ts).
import type { LynisToolState } from "../types";
import { hasOperatorRights } from "./roles";

export type LynisView =
  /** Never detected: run the audit (LYNIS_NOT_INSTALLED, 2a, is the net) or check again. */
  | "unknown"
  /** Present at a path the agent runs: "Run the audit" + version. */
  | "present"
  /** Absent: "Install Lynis". */
  | "absent"
  /** Found only where agent 0.3.0 cannot run it (/usr/local/bin): "Install Lynis" (the package). */
  | "unusable";

export function lynisView(state: LynisToolState | null): LynisView {
  if (!state) return "unknown";
  if (!state.installed) return "absent";
  return state.usable ? "present" : "unusable";
}

/** The audit button is offered unless Lynis is known to be absent or unusable. */
export function offersAudit(view: LynisView): boolean {
  return view === "present" || view === "unknown";
}

/** OPERATOR and ADMIN may install (package.install is a mutation; the backend enforces it). */
export function canInstallLynis(role: string | undefined): boolean {
  return hasOperatorRights(role);
}

/** Error codes of the install, broadcast as security.lynis.install. */
export const LYNIS_INSTALL_ERROR_CODES = [
  "LYNIS_INSTALL_FAILED",
  "LYNIS_NOT_AVAILABLE",
  "LYNIS_INSTALL_TIMEOUT",
] as const;

export function lynisInstallErrorKey(code: unknown): string {
  const known = (LYNIS_INSTALL_ERROR_CODES as readonly unknown[]).includes(code) ? String(code) : "LYNIS_INSTALL_FAILED";
  return `lynis.errors.${known}`;
}

/** Wait for our WebSocket before sending the install (its outcome comes over WS), at most this. */
export const LYNIS_WS_WAIT_MS = 5_000;
/** The backend gives up after 240 s (+ index refresh 120 s + retry): beyond, say so. */
export const LYNIS_INSTALL_CLIENT_TIMEOUT_MS = 11 * 60_000;
