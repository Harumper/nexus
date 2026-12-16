import type { FastifyInstance } from "fastify";
import { requireAuth, getUserFromRequest } from "../middleware/auth.js";
import { sendTaskNotStarted } from "../services/task-http.js";
import { startPackageCheck } from "../services/package-check.js";
import { packageCheckDeps } from "../services/package-check-deps.js";
import { startTaskedAction } from "../services/task-dispatch.js";
import { APT_REPAIR_OPERATIONS, MAX_PACKAGES_PER_TASK, PACKAGE_NAME_RE } from "../services/apt-repair-ops.js";
import { needRestartView, RESTART_ACTION, RESTART_UNIT_RE, MAX_RESTART_UNITS } from "../services/needrestart-state.js";
import { prisma } from "../services/database.js";

// BUGS-R0 2c-2 — the Updates panel's apt actions run as tasks (one apt task per
// machine): the list check (PACKAGE_CHECK, apt-get update: OPERATOR+ since PKG-SEARCH-2) and the system update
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

  // UPD-2d — apt diagnosis (read-only) and repair (OPERATOR, one fixed
  // operation). The outcome comes over WS (apt.diagnose.result /
  // apt.repair.result) and stays in the task.
  app.post("/api/machines/:id/apt/diagnose", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const user = getUserFromRequest(request);
    const started = await startTaskedAction(id, "apt.diagnose", {}, { sub: user?.sub, role: user?.role });
    if (!started.ok) return sendTaskNotStarted(reply, started);
    return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
  });

  app.post(
    "/api/machines/:id/apt/repair",
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: "object",
          required: ["operation"],
          properties: {
            operation: { type: "string", enum: [...APT_REPAIR_OPERATIONS] },
            // fix-broken: the removals shown in the confirmation (taskParams validates)
            remove: { type: "array", maxItems: MAX_PACKAGES_PER_TASK, items: { type: "string", maxLength: 128, pattern: PACKAGE_NAME_RE.source } },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { operation, remove } = request.body as { operation: string; remove?: string[] };
      const user = getUserFromRequest(request);
      const params = remove === undefined ? { operation } : { operation, remove };
      const started = await startTaskedAction(id, "apt.repair", params, { sub: user?.sub, role: user?.role });
      if (!started.ok) return sendTaskNotStarted(reply, started);
      return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
    }
  );

  // UPD-2e — what needrestart said (services Nexus may restart, services and
  // kernel only a reboot refreshes) and why a reboot is required; then the
  // restart of chosen services (OPERATOR, SERVICES_RESTART task). The outcome
  // comes over WS (services.restart.result).
  app.get("/api/machines/:id/needrestart", { preHandler: [requireAuth] }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const m = await prisma.machine.findUnique({
      where: { id },
      select: { needRestart: true, rebootRequired: true, rebootReasons: true, isCritical: true },
    });
    if (!m) return reply.code(404).send({ success: false, error: "Machine not found" });
    return reply.send(needRestartView(m));
  });

  app.post(
    "/api/machines/:id/services/restart-outdated",
    {
      preHandler: [requireAuth],
      schema: {
        body: {
          type: "object",
          required: ["units"],
          properties: {
            units: { type: "array", minItems: 1, maxItems: MAX_RESTART_UNITS, items: { type: "string", maxLength: 140, pattern: RESTART_UNIT_RE.source } },
          },
          additionalProperties: false,
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { units } = request.body as { units: string[] };
      const user = getUserFromRequest(request);
      const started = await startTaskedAction(id, RESTART_ACTION, { units }, { sub: user?.sub, role: user?.role });
      if (!started.ok) return sendTaskNotStarted(reply, started);
      return reply.code(202).send({ success: true, task_id: started.taskId, request_id: started.requestId });
    }
  );
}
