// RO-BUTTONS — what the user's role lets them START, for the screens to show
// only the actions the backend would accept. Display only: the backend is the
// authority (central RBAC in dispatchAction: READONLY = READ_ONLY_ACTIONS only,
// OPERATOR = mutations, ADMIN = everything; the requireOperator / requireAdmin
// routes). A button the backend would refuse is hidden, never shown disabled
// with a 403 behind it.

export type Role = "ADMIN" | "OPERATOR" | "READONLY";

/** OPERATOR and ADMIN: every mutation on a machine (install, update, service, firewall, …). */
export function hasOperatorRights(role: string | undefined | null): boolean {
  return role === "ADMIN" || role === "OPERATOR";
}

/** ADMIN only: the requireAdmin routes (machines, tags, settings, bulk, …) and ADMIN_ONLY_ACTIONS. */
export function hasAdminRights(role: string | undefined | null): boolean {
  return role === "ADMIN";
}
