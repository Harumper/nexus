// BUGS-R0 2a — the Lynis audit dialog's rules (pure, tested in
// backend/tests/e2e/bugs-r0-lynis.test.ts).

/** The agent kills Lynis after 5 min and answers (agent/internal/actions/security_audit.go). */
export const AGENT_AUDIT_LIMIT_MS = 5 * 60_000;
/**
 * The dialog gives up only past the agent's own limit plus a margin: within it,
 * the agent always answers (result, or an error such as its timeout). No answer
 * beyond = the agent is not reachable.
 */
export const AUDIT_CLIENT_TIMEOUT_MS = AGENT_AUDIT_LIMIT_MS + 60_000;
/** Start the audit once the dialog's WebSocket is open (an immediate failure must not be lost), at the latest after this. */
export const AUDIT_WS_WAIT_MS = 5_000;

export const AUDIT_ERROR_CODES = ["LYNIS_NOT_INSTALLED", "LYNIS_TIMEOUT", "LYNIS_CANNOT_RUN", "AUDIT_FAILED"] as const;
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

/** Whose audit an event belongs to (services/request-owner.ts). */
export { requestEventOwner as auditEventOwner } from "./request-owner";
