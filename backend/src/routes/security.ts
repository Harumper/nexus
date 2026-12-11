import type { FastifyInstance } from "fastify";
import { prisma } from "../services/database.js";
import { requireAuth, requireOperator, requireAdmin, getUserFromRequest } from "../middleware/auth.js";
import { dispatchAction, newRequestId } from "../services/action-dispatcher.js";
import {
  TaskBusyError,
  TaskMachineNotFoundError,
  discardTask,
  getLatestSucceeded,
  startTask,
  toPublicTask,
} from "../services/machine-tasks.js";
import { sendDispatchError, sendActionWaitError } from "../services/action-http-status.js";
import { getToolState } from "../services/machine-tools.js";
import { DispatchRefusedError, recheckLynis, startLynisInstall } from "../services/lynis-ops.js";
import { lynisDeps } from "../services/lynis-ops-deps.js";
import { sendTaskNotStarted } from "../services/task-http.js";
import { normalizeAudit } from "../services/lynis-findings.js";
import { loadFleetView } from "../services/security-fleet.js";
import { cursorOnSave, parseScheduleInput, scheduleSummaries } from "../services/audit-scheduler.js";
import { activeAcceptances, createAcceptance, latestDiff, parseAcceptance, revokeAcceptance } from "../services/finding-acceptances.js";
import { executionOf, pickComparison } from "../services/audit-baseline.js";

export async function securityRoutes(app: FastifyInstance): Promise<void> {
  // Runs a Lynis audit ASYNCHRONOUSLY: we dispatch and immediately return the
  // request_id (no HTTP wait — Lynis takes 60-120s, which was causing
  // 504s behind the proxy). Progress is streamed via WS
  // (security.audit.progress) and the final result broadcast via WS
  // (security.audit.result) + persisted in handleActionResponse. RBAC enforced
  // by dispatchAction (security.audit is read-only -> allowed for READONLY+).
  app.post(
    "/api/machines/:id/security/audit",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = getUserFromRequest(request);

      // BUGS-R0 2c — the audit is a MachineTask, recorded BEFORE it is sent
      // (the answer may come back in milliseconds). One at a time per machine:
      // a second start gets 409 + the running task, and the screen attaches to it.
      const requestId = newRequestId();
      let task;
      try {
        task = await startTask(id, "SECURITY_AUDIT", requestId, user?.sub);
      } catch (err) {
        if (err instanceof TaskBusyError) {
          return reply.code(409).send({
            success: false,
            code: "TASK_RUNNING",
            error: "A security audit is already running on this machine",
            task: toPublicTask(err.running, { log: true }),
          });
        }
        if (err instanceof TaskMachineNotFoundError) return reply.code(404).send({ success: false, error: "Machine not found" });
        throw err;
      }

      const result = await dispatchAction(
        id,
        { action_id: "security.audit", params: {} },
        user?.sub,
        user?.role,
        { requestId }
      );
      if (!result.success || !result.requestId) {
        await discardTask(task.id);
        return sendDispatchError(reply, result);
      }

      return reply.send({ success: true, request_id: result.requestId, task_id: task.id });
    }
  );

  // BUGS-R0 2b — the KNOWN Lynis state (no agent call): null = never detected.
  app.get(
    "/api/machines/:id/security/lynis",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      return reply.send({ state: await getToolState(id, "lynis") });
    }
  );

  // "Check again": fs.read of a fixed list of paths (read-only action → any
  // role, central RBAC). Bounded: 3 reads × 15 s.
  app.post(
    "/api/machines/:id/security/lynis/recheck",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = getUserFromRequest(request);
      try {
        const state = await recheckLynis(id, { sub: user?.sub, role: user?.role }, lynisDeps);
        return reply.send({ state });
      } catch (err) {
        if (err instanceof DispatchRefusedError) return sendDispatchError(reply, err.result);
        return sendActionWaitError(reply, err);
      }
    }
  );

  // "Install Lynis": package.install (OPERATOR, central RBAC — a refusal is
  // answered here, nothing sent). Async: 202 + operation_id, the outcome comes
  // as security.lynis.install over WS.
  app.post(
    "/api/machines/:id/security/lynis/install",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = getUserFromRequest(request);
      const started = await startLynisInstall(id, { sub: user?.sub, role: user?.role }, lynisDeps);
      if (!started.ok) return sendTaskNotStarted(reply, started.notStarted);
      return reply.code(202).send({ success: true, operation_id: started.operationId });
    }
  );

  // LYNIS-UX-1 — the findings of the last successful audit, normalized
  // (services/lynis-findings.ts): one entry per test AND setting, with detail,
  // solution and the structured setting when the agent sent the raw report.
  app.get(
    "/api/machines/:id/security/findings",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const task = await getLatestSucceeded(id, "SECURITY_AUDIT");
      // LYNIS-UX-2: what changed since the previous audit, and the findings
      // the team accepted on this machine (hidden by default in the tab)
      const [cmp, acceptances] = await Promise.all([latestDiff(id), activeAcceptances(id)]);
      // LYNIS-AGENT — `comparison` says why there is no diff (fallback audit,
      // change of audit method, no reference); `diff` only when compared.
      const diff = cmp.diff;
      const comparison = cmp.status;
      if (!task) return reply.send({ audit: null, diff, comparison, acceptances });
      const n = normalizeAudit(task.result);
      const r = (task.result ?? {}) as Record<string, unknown>;
      return reply.send({
        audit: {
          requestId: task.requestId,
          finishedAt: task.finishedAt,
          lynisVersion: typeof r.lynis_version === "string" ? r.lynis_version : null,
          lynisPath: typeof r.lynis_path === "string" ? r.lynis_path : null,
          execution: executionOf(r),
          ...n,
        },
        diff,
        comparison,
        acceptances,
      });
    }
  );

  // LYNIS-UX-2 — accept a finding on this machine (risk accepted / not
  // applicable), with a reason; revoke it. OPERATOR or ADMIN; both audited.
  app.post(
    "/api/machines/:id/security/acceptances",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const input = parseAcceptance(request.body);
      if (typeof input === "string") return reply.code(400).send({ error: input });
      const machine = await prisma.machine.findUnique({ where: { id }, select: { id: true } });
      if (!machine) return reply.code(404).send({ error: "Machine not found" });
      const user = getUserFromRequest(request);
      const acceptance = await createAcceptance(id, input, user ? { sub: user.sub, username: user.username } : null);
      return reply.code(201).send({ acceptance });
    }
  );

  app.delete(
    "/api/machines/:id/security/acceptances/:acceptanceId",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id, acceptanceId } = request.params as { id: string; acceptanceId: string };
      const user = getUserFromRequest(request);
      const a = await revokeAcceptance(id, acceptanceId, user ? { sub: user.sub, username: user.username } : null);
      if (!a) return reply.code(404).send({ error: "No active acceptance with this id on this machine" });
      return reply.send({ acceptance: a });
    }
  );

  // LYNIS-UX-3 — the fleet's posture (one row per machine, shared findings).
  // Read-only, from the database: no agent is asked.
  app.get(
    "/api/security/fleet",
    { preHandler: [requireAuth] },
    async (_request, reply) => reply.send(await loadFleetView())
  );

  // LYNIS-UX-4 — scheduled audits. A machine's own schedule (OPERATOR) overrides
  // its groups' (ADMIN, like group management). Reading is open to every role.
  app.get(
    "/api/machines/:id/security/schedule",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const own = await prisma.securityAuditSchedule.findUnique({ where: { machineId: id } });
      const effective = (await scheduleSummaries()).get(id) ?? null;
      return reply.send({ own, effective });
    }
  );

  app.put(
    "/api/machines/:id/security/schedule",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const input = parseScheduleInput(request.body);
      if (typeof input === "string") return reply.code(400).send({ error: input });
      const machine = await prisma.machine.findUnique({ where: { id }, select: { id: true } });
      if (!machine) return reply.code(404).send({ error: "Machine not found" });
      const user = getUserFromRequest(request);
      const own = await prisma.securityAuditSchedule.upsert({
        where: { machineId: id },
        // LYNIS-UX-6a: saving never starts an audit for a past slot
        create: { scope: "MACHINE", machineId: id, ...input, nextRunAt: cursorOnSave(input), createdBy: user?.username ?? user?.sub ?? null },
        update: { ...input, nextRunAt: cursorOnSave(input) },
      });
      return reply.send({ own });
    }
  );

  app.delete(
    "/api/machines/:id/security/schedule",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const r = await prisma.securityAuditSchedule.deleteMany({ where: { machineId: id, scope: "MACHINE" } });
      if (r.count === 0) return reply.code(404).send({ error: "No schedule of its own on this machine" });
      return reply.send({ success: true });
    }
  );

  app.get(
    "/api/security/schedules",
    { preHandler: [requireAdmin] },
    async (_request, reply) => {
      const groups = await prisma.machineGroup.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true, type: true, auditSchedule: true, _count: { select: { members: true } } },
      });
      return reply.send({ groups });
    }
  );

  app.put(
    "/api/groups/:groupId/security/schedule",
    { preHandler: [requireAdmin] },
    async (request, reply) => {
      const { groupId } = request.params as { groupId: string };
      const input = parseScheduleInput(request.body);
      if (typeof input === "string") return reply.code(400).send({ error: input });
      const group = await prisma.machineGroup.findUnique({ where: { id: groupId }, select: { id: true } });
      if (!group) return reply.code(404).send({ error: "Group not found" });
      const user = getUserFromRequest(request);
      const schedule = await prisma.securityAuditSchedule.upsert({
        where: { groupId },
        create: { scope: "GROUP", groupId, ...input, nextRunAt: cursorOnSave(input), createdBy: user?.username ?? user?.sub ?? null },
        update: { ...input, nextRunAt: cursorOnSave(input) },
      });
      return reply.send({ schedule });
    }
  );

  app.delete(
    "/api/groups/:groupId/security/schedule",
    { preHandler: [requireAdmin] },
    async (request, reply) => {
      const { groupId } = request.params as { groupId: string };
      const r = await prisma.securityAuditSchedule.deleteMany({ where: { groupId, scope: "GROUP" } });
      if (r.count === 0) return reply.code(404).send({ error: "No schedule on this group" });
      return reply.send({ success: true });
    }
  );

  // Scan history (for the trend curve). Most recent to oldest.
  app.get(
    "/api/machines/:id/security/scans",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const { limit } = request.query as { limit?: string };
      const take = Math.min(parseInt(limit ?? "50", 10) || 50, 200);

      const scans = await prisma.securityScan.findMany({
        where: { machineId: id },
        orderBy: { scannedAt: "desc" },
        take,
        select: {
          hardeningIndex: true,
          warningCount: true,
          suggestionCount: true,
          fail2banActive: true,
          autoUpdatesActive: true,
          sshHardened: true,
          firewallActive: true,
          scannedAt: true,
          execution: true,
        },
      });
      // LYNIS-AGENT — the trend's delta follows the same reference rule as the
      // alerts (audit-baseline.ts): not for a fallback audit nor across methods
      const cmp = pickComparison(scans.filter((s, i) => i === 0 || s.hardeningIndex >= 0));
      const trend = {
        status: cmp.status,
        delta:
          cmp.status === "compared" && cmp.current && cmp.reference && cmp.current.hardeningIndex >= 0
            ? cmp.current.hardeningIndex - cmp.reference.hardeningIndex
            : null,
      };

      return reply.send({ scans, trend });
    }
  );
}
