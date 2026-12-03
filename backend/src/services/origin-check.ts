// INSTALL-2b-3 — Origin allow-list, shared by the dashboard WebSocket (CSWSH,
// CONTROL-PLANE-001) and every state-changing HTTP route under /api/ (CSRF
// defense in depth on top of SameSite=Strict + CORS + JSON-only bodies).
//
// FRONTEND_URL (comma-separated) = the exact origins of the UI. Exact equality
// only, byte-for-byte like the browser's Origin header (no trailing slash, no
// :443) — no endsWith/includes/wildcard.
//
// HTTP policy for POST/PUT/PATCH/DELETE on /api/*:
//   - Origin present and allow-listed → continue;
//   - Origin present and NOT allow-listed (including the opaque "null" of a
//     sandboxed iframe / data: URL) → 403, before authentication runs;
//   - Origin ABSENT → continue. Browsers always send Origin on a cross-origin
//     (and, in current engines, same-origin) POST/PUT/PATCH/DELETE, so a CSRF
//     from a browser carries it; non-browser clients (curl, scripts, the agent
//     installer, API tokens) don't send one and are not a CSRF vector.
// Reads (GET/HEAD/OPTIONS) are not concerned: CORS already prevents a foreign
// page from reading the response, and the preflight must keep working.

import type { FastifyInstance } from "fastify";

const DEFAULT_FRONTEND_URL = "http://localhost:26032";
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function allowedOrigins(raw: string | undefined = process.env.FRONTEND_URL): string[] {
  return (raw || DEFAULT_FRONTEND_URL)
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

export function isAllowedOrigin(origin: unknown, list: string[]): boolean {
  return typeof origin === "string" && list.some((o) => o === origin);
}

export function registerOriginCheck(app: FastifyInstance, list: string[] = allowedOrigins()): void {
  app.addHook("onRequest", async (request, reply) => {
    if (!MUTATING_METHODS.has(request.method)) return;
    const path = request.url.split("?")[0];
    if (!path.startsWith("/api/")) return;
    const origin = request.headers.origin;
    if (origin === undefined) return;
    if (isAllowedOrigin(origin, list)) return;
    request.log.warn(
      { origin, method: request.method, url: path, ip: request.ip },
      "[Origin] state-changing request rejected: origin not in FRONTEND_URL"
    );
    // INSTALL-4a: a machine-readable code, so the UI can explain the most common
    // install mistake (UI opened at a URL that is not in FRONTEND_URL) instead of
    // a generic 403. The configured list is NOT echoed (unauthenticated route).
    return reply.code(403).send({ error: "Forbidden origin", code: "ORIGIN_NOT_ALLOWED" });
  });
}
