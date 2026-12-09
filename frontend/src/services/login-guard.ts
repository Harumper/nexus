// BUGS-R0 — never a silent sign-in screen. A screen waiting for authentication
// (spinner, OIDC code being exchanged, automatic redirect to Keycloak) that is
// still there after a few seconds: take over a Keycloak session that exists,
// else reload ONCE (per tab, until the next successful sign-in), else ask the
// user with a clear message and a "Sign in again" button.
// Pure logic: no React, no keycloak-js (tested in bugs-r0-auth.test.ts).

/** A valid Keycloak session the app did not take: adopt it after this delay. */
export const LOGIN_RESUME_MS = 3_000;
/** Waiting for authentication longer than this = stuck. */
export const LOGIN_STUCK_MS = 10_000;
/** Per tab (sessionStorage): the one automatic reload was used. */
export const LOGIN_RETRY_KEY = "nexus_login_retry";

export type LoginGuardAction = "wait" | "resume" | "retry" | "prompt";

export interface LoginGuardState {
  /** ms since the screen started waiting for authentication. */
  elapsedMs: number;
  /** The app is signed in (nothing to do). */
  authenticated: boolean;
  /** keycloak-js holds an unexpired token the app has not taken. */
  kcSession: boolean;
  /** The resume was already attempted on this screen. */
  resumed: boolean;
  /** Keycloak init failed (code exchange refused, init error): no point waiting. */
  initFailed: boolean;
  /** The screen waits for authentication, not for the user (spinner, code, auto-redirect). */
  awaitingAuth: boolean;
  /** The automatic reload was already used in this tab. */
  retried: boolean;
}

export function decideLoginGuard(s: LoginGuardState): LoginGuardAction {
  if (s.authenticated) return "wait";
  if (s.kcSession && !s.resumed) {
    return s.elapsedMs >= LOGIN_RESUME_MS ? "resume" : "wait";
  }
  // The sign-in form / SSO button is shown and nothing is pending: the user
  // has a way out, nothing to rescue.
  if (!s.awaitingAuth && !s.initFailed && !(s.kcSession && s.resumed)) return "wait";
  if (!s.initFailed && s.elapsedMs < LOGIN_STUCK_MS) return "wait";
  return s.retried ? "prompt" : "retry";
}

const OIDC_PARAMS = ["code", "state", "session_state", "iss", "error", "error_description", "error_uri"];

/**
 * The current page without the OIDC return parameters (query and fragment),
 * as an in-app path: reloading it starts the authentication over instead of
 * replaying a used code.
 */
export function cleanAuthUrl(href: string): string {
  const url = new URL(href);
  for (const p of OIDC_PARAMS) url.searchParams.delete(p);
  let hash = url.hash.replace(/^#/, "");
  if (hash.includes("=")) {
    const h = new URLSearchParams(hash);
    for (const p of OIDC_PARAMS) h.delete(p);
    hash = h.toString();
  }
  return url.pathname + url.search + (hash ? "#" + hash : "");
}
