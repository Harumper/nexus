import type { FastifyInstance } from "fastify";
import { requireAuth, getUserFromRequest } from "../middleware/auth.js";
import { sendTaskNotStarted } from "../services/task-http.js";
import { startTaskedAction } from "../services/task-dispatch.js";

// BUGS-R0 2c — package install / remove run as PACKAGE_INSTALL / PACKAGE_REMOVE
// tasks (apt lock: refused with 409 + the running task during an update or a
// check). OPERATOR (central RBAC in dispatchAction), critical packages protected
// (machine-protection.ts). 202 at once; the outcome comes as `package.result`
// over WS and stays in the task.
export async function packageTaskRoutes(app: FastifyInstance): Promise<void> {
  for (const [verb, actionId] of [
    ["install", "package.install"],
    ["remove", "package.remove"],
  ] as const) {
    app.post(`/api/machines/:id/packages/${verb}`, { preHandler: [requireAuth] }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = getUserFromRequest(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const started = await startTaskedAction(id, actionId, body, { sub: user?.sub, role: user?.role });
      if (!started.ok) return sendTaskNotStarted(reply, started);
      return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
    });
  }
}
