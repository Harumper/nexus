// BUGS-R0 1b — the page the user was on, kept across an authentication round
// trip (Keycloak redirect after F5, kc.login() after an expired session, local
// login after a 401). Stored per TAB (sessionStorage survives the same-tab
// redirects to Keycloak and back). Only an in-app path is ever stored or
// returned: never an absolute or protocol-relative URL (open redirect), never
// /login itself (it would bounce back to the login page).
//
// No React, no DOM type: imported by the backend test suite as well.

export const RETURN_TO_KEY = "nexus_return_to";
const MAX_LEN = 2048;

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface LocationLike {
  pathname: string;
  search?: string;
  hash?: string;
}

/** An in-app path ("/…"), or null. */
export function sanitizeReturnTo(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LEN) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  // Control characters (incl. CR/LF/TAB, which URL parsers strip: "/\t/evil.com")
  // and backslashes, which some parsers read as "/".
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  const path = value.split(/[?#]/, 1)[0];
  if (path === "/login" || path.startsWith("/login/")) return null;
  return value;
}

/** Remembers the current page (ignored if it is /login or not an in-app path). */
export function saveReturnTo(loc: LocationLike, store: KeyValueStore): void {
  const target = sanitizeReturnTo(`${loc.pathname}${loc.search ?? ""}${loc.hash ?? ""}`);
  if (target) store.setItem(RETURN_TO_KEY, target);
}

/** Where to go once authenticated: the remembered page, else "/". Does not clear it. */
export function peekReturnTo(store: KeyValueStore): string {
  return sanitizeReturnTo(store.getItem(RETURN_TO_KEY)) ?? "/";
}

export function clearReturnTo(store: KeyValueStore): void {
  store.removeItem(RETURN_TO_KEY);
}
