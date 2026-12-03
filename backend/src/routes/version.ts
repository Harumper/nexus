import type { FastifyInstance } from "fastify";
import { requireAuth } from "../middleware/auth.js";
import { getBuildInfo } from "../services/build-info.js";

// RELEASE-R1 — server version for the UI. AUTHENTICATED on purpose: /health stays
// version-free (unauthenticated, reachable by anyone who reaches the backend).
// Any role may read it. Monitoring reads nexus_build_info (behind METRICS_TOKEN).
export async function versionRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/version", { preHandler: [requireAuth] }, async (_request, reply) => {
    return reply.send(getBuildInfo());
  });
}
