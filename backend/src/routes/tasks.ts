import type { FastifyInstance } from "fastify";
import { requireAuth } from "../middleware/auth.js";
import {
  getCurrentTask,
  getLatestFinished,
  getLatestSucceeded,
  isTaskKind,
  listTasks,
  type TaskKind,
} from "../services/machine-tasks.js";
import { withCounts } from "../services/update-count.js";

// BUGS-R0 2c — a machine's long tasks, as the backend followed them (no agent
// call). Kinds: SECURITY_AUDIT, PACKAGE_CHECK, SYSTEM_UPDATE(_SECURITY) — all
// visible to any authenticated role (machine page data, no secret).
// `kind` may list several kinds, comma-separated (the apt tasks share a lock).
function parseKinds(q: unknown): TaskKind[] | null {
  const raw = (q as { kind?: unknown })?.kind;
  if (typeof raw !== "string" || raw === "") return null;
  const kinds = raw.split(",");
  return kinds.length <= 8 && kinds.every(isTaskKind) ? (kinds as TaskKind[]) : null;
}

/** UPD-2b — a check stored before the counts existed gets them (ONE definition: update-count.ts). */
function withCheckCounts<T extends { kind: string; result?: unknown }>(task: T): T {
  if (task.kind !== "PACKAGE_CHECK" || !task.result || typeof task.result !== "object" || "counts" in task.result) return task;
  return { ...task, result: withCounts(task.result as object) };
}

export async function taskRoutes(app: FastifyInstance): Promise<void> {
  // The running task (live resume): status, progress, output so far.
  app.get("/api/machines/:id/tasks/current", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const kinds = parseKinds(request.query);
    if (!kinds) return reply.code(400).send({ error: "unknown task kind" });
    return reply.send({ task: await getCurrentTask(id, kinds) });
  });

  // The last successful task, with its full result (`status=finished`: the
  // last finished one whatever its outcome, with its log and error).
  app.get("/api/machines/:id/tasks/latest", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const kinds = parseKinds(request.query);
    if (!kinds) return reply.code(400).send({ error: "unknown task kind" });
    const { status } = request.query as { status?: string };
    if (status !== undefined && status !== "succeeded" && status !== "finished") {
      return reply.code(400).send({ error: "status must be succeeded or finished" });
    }
    const task = status === "finished" ? await getLatestFinished(id, kinds) : await getLatestSucceeded(id, kinds);
    return reply.send({ task: task ? withCheckCounts(task) : task });
  });

  // History (most recent first), without output or result.
  app.get("/api/machines/:id/tasks", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const kinds = parseKinds(request.query);
    if (!kinds || kinds.length !== 1) return reply.code(400).send({ error: "one known task kind required" });
    const { limit } = request.query as { limit?: string };
    return reply.send({ tasks: await listTasks(id, kinds[0], parseInt(limit ?? "20", 10) || 20) });
  });
}
