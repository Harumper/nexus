import type { FastifyInstance } from "fastify";
import { requireAuth } from "../middleware/auth.js";
import { getCurrentTask, getLatestSucceeded, isTaskKind, listTasks } from "../services/machine-tasks.js";

// BUGS-R0 2c — a machine's long tasks, as the backend followed them (no agent
// call). The only kind so far is SECURITY_AUDIT (security.audit, read-only →
// any authenticated role).
export async function taskRoutes(app: FastifyInstance): Promise<void> {
  const kindOf = (q: unknown) => (q as { kind?: string })?.kind;

  // The running task (live resume): status, progress, output so far.
  app.get("/api/machines/:id/tasks/current", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const kind = kindOf(request.query);
    if (!isTaskKind(kind)) return reply.code(400).send({ error: "unknown task kind" });
    return reply.send({ task: await getCurrentTask(id, kind) });
  });

  // The last successful task, with its full result.
  app.get("/api/machines/:id/tasks/latest", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const kind = kindOf(request.query);
    if (!isTaskKind(kind)) return reply.code(400).send({ error: "unknown task kind" });
    return reply.send({ task: await getLatestSucceeded(id, kind) });
  });

  // History (most recent first), without output or result.
  app.get("/api/machines/:id/tasks", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const { kind, limit } = request.query as { kind?: string; limit?: string };
    if (!isTaskKind(kind)) return reply.code(400).send({ error: "unknown task kind" });
    return reply.send({ tasks: await listTasks(id, kind, parseInt(limit ?? "20", 10) || 20) });
  });
}
