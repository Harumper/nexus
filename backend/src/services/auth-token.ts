// INSTALL-2a — single source of truth for WHERE a dashboard credential is read
// from, shared by the HTTP middleware (middleware/auth.ts) and the dashboard
// WebSocket upgrade (websocket/server.ts), plus the attributes of the httpOnly
// session cookie (set at login, cleared at logout).
//
// Precedence: an EXPLICIT credential (Authorization: Bearer for HTTP,
// Sec-WebSocket-Protocol "nexus-auth, <token>" for WS — what the Keycloak SDK and
// API clients send) wins over the AMBIENT httpOnly cookie (local auth in the
// browser). No fallback from an invalid explicit credential to the cookie: the
// caller said which credential it meant.

import type { IncomingHttpHeaders } from "node:http";
import { optionalEnv } from "./boot-secrets.js";

export const AUTH_COOKIE_NAME = "nexus_token";

// `Authorization: Bearer <token>` → token; anything else (absent, other scheme,
// empty token) → null.
export function extractBearerToken(headers: IncomingHttpHeaders): string | null {
  const h = headers.authorization;
  if (typeof h !== "string" || !h.startsWith("Bearer ")) return null;
  const token = h.slice(7).trim();
  return token.length > 0 ? token : null;
}

// Raw `Cookie` header → value of nexus_token, or null. Never throws: a malformed
// percent-encoding is treated as "no cookie" (it used to throw a URIError inside
// the raw `upgrade` handler, i.e. an uncaught exception that killed the process).
export function extractCookieToken(headers: IncomingHttpHeaders): string | null {
  const raw = headers.cookie;
  if (typeof raw !== "string" || raw.length === 0) return null;
  const m = raw.match(/(?:^|;\s*)nexus_token=([^;]*)/);
  if (!m || m[1].length === 0) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// Explicit credential first (Bearer by default; the WS passes its subprotocol
// token), then the httpOnly cookie.
export function extractAuthToken(
  headers: IncomingHttpHeaders,
  explicitToken: string | null = extractBearerToken(headers),
): string | null {
  return explicitToken ?? extractCookieToken(headers);
}

// Secure attribute of the session cookie. SECURE_COOKIES=true|false overrides;
// unset (or empty) keeps the previous behaviour: Secure iff NODE_ENV=production.
// A plain-HTTP install (http://<ip>:26032) needs SECURE_COOKIES=false, otherwise
// the browser silently drops the cookie and local login never sticks.
// Any other value ("yes", "1", typo…) is REJECTED: a security flag must never
// fall back silently to a default the operator did not choose.
export function parseSecureCookies(): boolean | undefined {
  const raw = optionalEnv("SECURE_COOKIES");
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  throw new Error(
    `SECURE_COOKIES must be "true", "false" or empty (got ${JSON.stringify(raw)}).`,
  );
}

// Boot-time guard (main()): fail fast on an invalid SECURE_COOKIES instead of at
// the first login.
export function requireValidSecureCookies(): void {
  parseSecureCookies();
}

export function secureCookies(): boolean {
  return parseSecureCookies() ?? process.env.NODE_ENV === "production";
}

// Attributes shared by setCookie (login) and clearCookie (logout): a browser only
// replaces/expires a cookie whose attributes match.
export function authCookieOptions(): {
  httpOnly: true;
  secure: boolean;
  sameSite: "strict";
  path: "/";
} {
  return { httpOnly: true, secure: secureCookies(), sameSite: "strict", path: "/" };
}

// Local session lifetime: JWT expiresIn ("4h") and cookie Max-Age stay aligned.
export const LOCAL_SESSION_SECONDS = 4 * 60 * 60;

// Opens a local session: signs the HS256 JWT and sets the httpOnly cookie. Shared
// by /api/auth/login and /api/setup/admin (INSTALL-2c) so both issue the exact
// same session. Returns the token (login still echoes it for old clients).
export function openLocalSession(
  app: { jwt: { sign: (payload: object, options: { expiresIn: string | number }) => string } },
  reply: { setCookie: (name: string, value: string, options: object) => unknown },
  user: { id: string; username: string; role: string; tokenVersion: number },
): string {
  const token = app.jwt.sign(
    // tv = User.tokenVersion (INSTALL-2e): bumping it revokes this session.
    { sub: user.id, username: user.username, role: user.role, provider: "local", tv: user.tokenVersion },
    // Same value as before the refactor (= LOCAL_SESSION_SECONDS).
    { expiresIn: "4h" },
  );
  // JWT in an httpOnly cookie: protected from JS (XSS), sent automatically by the
  // browser on every same-origin request. SameSite=Strict blocks cross-site CSRF.
  reply.setCookie(AUTH_COOKIE_NAME, token, { ...authCookieOptions(), maxAge: LOCAL_SESSION_SECONDS });
  return token;
}
