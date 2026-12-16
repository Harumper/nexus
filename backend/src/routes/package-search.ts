import type { FastifyInstance } from "fastify";
import { requireAuth, getUserFromRequest } from "../middleware/auth.js";
import { planPackage, searchPackages, type PackageCallResult } from "../services/package-search.js";

// PKG-SEARCH — the machine's own apt. Search: every role (READ_ONLY_ACTIONS).
// Plan: OPERATOR+, one per machine at a time, rate-limited per user. Codes:
// services/package-search.ts.
function send(reply: any, r: PackageCallResult) {
  if (r.ok) return reply.send({ success: true, data: r.data });
  if (r.retryAfterSec) reply.header("Retry-After", String(r.retryAfterSec));
  return reply.code(r.status).send({ success: false, code: r.code, error: r.error });
}

export async function packageSearchRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/machines/:id/packages/search", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { q } = request.query as { q?: unknown };
    const user = getUserFromRequest(request);
    return send(reply, await searchPackages(id, q, { sub: user?.sub, role: user?.role }));
  });

  app.get("/api/machines/:id/packages/plan", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { operation, package: name } = request.query as { operation?: unknown; package?: unknown };
    const user = getUserFromRequest(request);
    return send(reply, await planPackage(id, operation, name, { sub: user?.sub, role: user?.role }));
  });
}
