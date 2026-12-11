import type { FastifyInstance } from "fastify";
import { requireAuth } from "../middleware/auth.js";
import { getSignals } from "../services/machine-signals.js";
import { machineUpdateCounts } from "../services/update-count.js";

// BUGS-R0 2e — the machine page's signals as last known by the backend (no
// agent call) + THE update count (UPD-2b, last check). system.health_summary and ssl.scan are read-only actions
// (READ_ONLY_ACTIONS): any authenticated role may read their last answer.
export async function signalsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/machines/:id/signals",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      // UPD-2b — the update count = the last PACKAGE_CHECK (null = never checked)
      return reply.send({ ...getSignals(id), updates: await machineUpdateCounts(id) });
    }
  );
}
