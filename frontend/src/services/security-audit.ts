// BUGS-R0 2a — the Lynis audit dialog's rules (pure, tested in
// backend/tests/e2e/bugs-r0-lynis.test.ts and bugs-r0-tasks.test.ts).
import type { MachineTaskView } from "../types";

/**
 * The agent kills Lynis after 20 min and answers (agent/internal/actions/
 * security_audit.go, BUGS-R0 2d; agent 0.3.0: 5 min — it answers sooner, the
 * dialog follows its request_id either way).
 */
export const AGENT_AUDIT_LIMIT_MS = 20 * 60_000;
/**
 * The dialog gives up only past the agent's own limit plus a margin: within it,
 * the agent always answers (result, or an error such as its timeout). No answer
 * beyond = the agent is not reachable.
 */
export const AUDIT_CLIENT_TIMEOUT_MS = AGENT_AUDIT_LIMIT_MS + 60_000;
/** Start the audit once the dialog's WebSocket is open (an immediate failure must not be lost), at the latest after this. */
export const AUDIT_WS_WAIT_MS = 5_000;

export const AUDIT_ERROR_CODES = [
  "LYNIS_NOT_INSTALLED",
  "LYNIS_TIMEOUT",
  "LYNIS_CANNOT_RUN",
  "AUDIT_RUNNING",
  "SUDOERS_OUTDATED",
  "AUDIT_FAILED",
] as const;
export type AuditErrorCode = (typeof AUDIT_ERROR_CODES)[number];

/**
 * i18n key (namespace `security`) of a failure code; unknown → the generic one.
 * Lynis missing: whoever can install it (OPERATOR/ADMIN, BUGS-R0 2b) is sent to
 * the "Install Lynis" button; a READONLY user keeps the apt command.
 */
export function auditErrorKey(
  code: unknown,
  canInstall = false,
): `auditDialog.errors.${AuditErrorCode}` | "auditDialog.errors.LYNIS_NOT_INSTALLED_INSTALL_BUTTON" {
  const known = (AUDIT_ERROR_CODES as readonly unknown[]).includes(code) ? (code as AuditErrorCode) : "AUDIT_FAILED";
  if (known === "LYNIS_NOT_INSTALLED" && canInstall) return "auditDialog.errors.LYNIS_NOT_INSTALLED_INSTALL_BUTTON";
  return `auditDialog.errors.${known}`;
}

/**
 * BUGS-R0 2c — an audit is already running on the machine (started from
 * another page, another user, or before the page was left): the start answers
 * 409 TASK_RUNNING with that task, and the dialog attaches to it.
 */
export function runningAuditFrom(err: unknown): MachineTaskView | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { status?: unknown; body?: { code?: unknown; task?: unknown } };
  if (e.status !== 409 || e.body?.code !== "TASK_RUNNING") return null;
  const task = e.body.task as MachineTaskView | undefined;
  return task && typeof task.requestId === "string" && task.status === "RUNNING" ? task : null;
}

/** When the followed audit started (elapsed time and client timeout count from there, not from the page). */
export function auditStartedAt(task: Pick<MachineTaskView, "startedAt"> | null | undefined, now: number): number {
  const t = task ? Date.parse(task.startedAt) : NaN;
  return Number.isFinite(t) && t <= now ? t : now;
}

/** The backend gave up on our audit (no answer by its deadline). */
export function isOwnTaskExpiry(msg: { type?: string; data?: unknown }, requestId: string | null): boolean {
  const d = (msg.data ?? {}) as { request_id?: unknown; status?: unknown };
  return msg.type === "task.updated" && d.status === "EXPIRED" && requestId !== null && d.request_id === requestId;
}

/** Whose audit an event belongs to (services/request-owner.ts). */
export { requestEventOwner as auditEventOwner } from "./request-owner";
