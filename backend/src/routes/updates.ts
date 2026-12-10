import type { FastifyInstance } from "fastify";
import { requireAuth, getUserFromRequest } from "../middleware/auth.js";
import { sendTaskNotStarted } from "../services/task-http.js";
import { startPackageCheck } from "../services/package-check.js";
import { packageCheckDeps } from "../services/package-check-deps.js";
import { startTaskedAction } from "../services/task-dispatch.js";

// BUGS-R0 2c-2 — the Updates panel's apt actions run as tasks (one apt task per
// machine): the list check (PACKAGE_CHECK, read-only) and the system update
// (SYSTEM_UPDATE / SYSTEM_UPDATE_SECURITY, OPERATOR — central RBAC in
// dispatchAction). Both answer at once; the outcome comes over WS
// (updates.check.result / update.result) and stays in the task.

export async function updatesRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/machines/:id/updates/check", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = getUserFromRequest(request);
    const started = await startPackageCheck(id, { sub: user?.sub, role: user?.role }, packageCheckDeps);
    if (!started.ok) return sendTaskNotStarted(reply, started);
    return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
  });

  app.post(
    "/api/machines/:id/updates/apply",
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: "object",
          properties: { security_only: { type: "boolean", default: false } },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { security_only } = (request.body ?? {}) as { security_only?: boolean };
      const user = getUserFromRequest(request);
      const actionId = security_only ? "system.update_security" : "system.update";
      const started = await startTaskedAction(id, actionId, {}, { sub: user?.sub, role: user?.role });
      if (!started.ok) return sendTaskNotStarted(reply, started);
      return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
    }
  );
}
