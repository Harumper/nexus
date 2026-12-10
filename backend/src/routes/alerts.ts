import type { FastifyInstance } from "fastify";
import { prisma } from "../services/database.js";
import { requireAuth, requireAdmin, requireOperator, getUserFromRequest } from "../middleware/auth.js";
import { broadcastToDashboard } from "../websocket/dashboard.js";
import { testAlertRule, ChannelType } from "../services/notifications.js";
import { invalidateAlertRulesCache } from "../services/alert-engine.js";

const ALLOWED_CHANNEL_TYPES: ChannelType[] = ["DISCORD", "SLACK", "TEAMS", "EMAIL", "WEBHOOK"];

function validateChannels(channels: unknown): { ok: boolean; error?: string } {
  if (channels === null || channels === undefined) return { ok: true };
  if (!Array.isArray(channels)) return { ok: false, error: "channels must be an array" };
  for (const c of channels) {
    if (!c || typeof c !== "object") return { ok: false, error: "invalid channel entry" };
    const ch = c as { type?: string; config?: any };
    if (!ch.type || !ALLOWED_CHANNEL_TYPES.includes(ch.type as ChannelType)) {
      return { ok: false, error: `invalid channel type: ${ch.type}` };
    }
    if (!ch.config || typeof ch.config !== "object") {
      return { ok: false, error: `channel ${ch.type} missing config` };
    }
    // Validation per type
    if (ch.type === "DISCORD" || ch.type === "SLACK" || ch.type === "TEAMS") {
      if (typeof ch.config.webhookUrl !== "string" || !ch.config.webhookUrl.startsWith("http")) {
        return { ok: false, error: `${ch.type} requires webhookUrl (http/https)` };
      }
    } else if (ch.type === "WEBHOOK") {
      if (typeof ch.config.url !== "string" || !ch.config.url.startsWith("http")) {
        return { ok: false, error: "WEBHOOK requires url (http/https)" };
      }
    } else if (ch.type === "EMAIL") {
      if (!Array.isArray(ch.config.recipients) || ch.config.recipients.length === 0) {
        return { ok: false, error: "EMAIL requires recipients[]" };
      }
    }
  }
  return { ok: true };
}

export async function alertRoutes(app: FastifyInstance): Promise<void> {
  // List alert rules
  app.get(
    "/api/alerts/rules",
    { preHandler: [requireAuth] },
    async (_request, reply) => {
      const rules = await prisma.alertRule.findMany({
        orderBy: { createdAt: "desc" },
        include: {
          _count: {
            select: {
              states: { where: { status: "FIRING" } },
            },
          },
        },
      });

      return reply.send(
        rules.map((r) => ({
          ...r,
          firingCount: r._count.states,
        }))
      );
    }
  );

  // Get single alert rule
  app.get(
    "/api/alerts/rules/:id",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const rule = await prisma.alertRule.findUnique({ where: { id } });
      if (!rule) {
        return reply.code(404).send({ error: "Rule not found" });
      }
      return reply.send(rule);
    }
  );

  // Create alert rule
  app.post(
    "/api/alerts/rules",
    {
      preHandler: [requireAdmin],
      schema: {
        body: {
          type: "object",
          required: ["name", "conditionType"],
          properties: {
            name: { type: "string", minLength: 1, maxLength: 100 },
            description: { type: "string" },
            severity: { type: "string", enum: ["INFO", "WARNING", "CRITICAL"] },
            conditionType: {
              type: "string",
              enum: [
                "CPU_ABOVE", "MEMORY_ABOVE", "DISK_ABOVE", "MACHINE_OFFLINE", "LOAD_ABOVE",
                "SERVICE_FAILED", "TIMER_FAILED", "CRON_FAILED", "UPDATES_AVAILABLE", "CERT_EXPIRING",
                "HARDENING_INDEX_BELOW", "HARDENING_INDEX_DROP", "NEW_LYNIS_WARNING", "AGENT_IP_BINDING_VIOLATION",
              ],
            },
            threshold: { type: "number" },
            targetPattern: { type: "string", maxLength: 128 },
            durationSeconds: { type: "number", minimum: 0 },
            machineIds: { type: "array", items: { type: "string" } },
            cooldownSeconds: { type: "number", minimum: 0 },
            notifyEmail: { type: "boolean" },
            notifyWebhook: { type: "string" },
            channels: { type: "array" },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as any;
      const user = getUserFromRequest(request);

      const channelsCheck = validateChannels(body.channels);
      if (!channelsCheck.ok) {
        return reply.code(400).send({ error: channelsCheck.error });
      }

      const rule = await prisma.alertRule.create({
        data: {
          name: body.name,
          description: body.description,
          severity: body.severity || "WARNING",
          conditionType: body.conditionType,
          threshold: body.threshold,
          targetPattern: body.targetPattern || null,
          durationSeconds: body.durationSeconds || 0,
          machineIds: body.machineIds || [],
          cooldownSeconds: body.cooldownSeconds || 300,
          notifyEmail: body.notifyEmail || false,
          notifyWebhook: body.notifyWebhook,
          channels: body.channels || null,
          createdBy: user?.sub,
        },
      });

      invalidateAlertRulesCache();
      return reply.code(201).send(rule);
    }
  );

  // Update alert rule
  app.put(
    "/api/alerts/rules/:id",
    {
      preHandler: [requireAdmin],
      schema: {
        body: {
          type: "object",
          // NEXUS-WEB-AUTHZ-003 — reject unknown keys at the schema door (Fastify
          // does not strip them by default).
          additionalProperties: false,
          properties: {
            name: { type: "string", minLength: 1 },
            description: { type: "string" },
            enabled: { type: "boolean" },
            severity: { type: "string", enum: ["INFO", "WARNING", "CRITICAL"] },
            threshold: { type: "number" },
            targetPattern: { type: "string", maxLength: 128 },
            durationSeconds: { type: "number" },
            machineIds: { type: "array", items: { type: "string" } },
            cooldownSeconds: { type: "number" },
            notifyEmail: { type: "boolean" },
            notifyWebhook: { type: "string" },
            channels: { type: "array" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = request.body as any;

      if (body.channels !== undefined) {
        const c = validateChannels(body.channels);
        if (!c.ok) return reply.code(400).send({ error: c.error });
      }

      // NEXUS-WEB-AUTHZ-003 — never spread the raw body into Prisma. Build `data`
      // from an explicit allow-list so no unexpected column can be mass-assigned,
      // even if a future schema change forgets additionalProperties:false.
      const UPDATABLE_RULE_FIELDS = [
        "name", "description", "enabled", "severity", "threshold",
        "targetPattern", "durationSeconds", "machineIds", "cooldownSeconds",
        "notifyEmail", "notifyWebhook", "channels",
      ];
      const data: Record<string, unknown> = {};
      for (const f of UPDATABLE_RULE_FIELDS) {
        if (body[f] !== undefined) data[f] = body[f];
      }

      const rule = await prisma.alertRule.update({
        where: { id },
        data,
      });

      invalidateAlertRulesCache();
      return reply.send(rule);
    }
  );

  // Test a rule (sends a test event on all its channels)
  app.post(
    "/api/alerts/rules/:id/test",
    { preHandler: [requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        const results = await testAlertRule(id);
        const ok = results.filter((r) => r.success).length;
        const failed = results.filter((r) => !r.success);
        return reply.send({
          success: failed.length === 0,
          total: results.length,
          ok,
          failed: failed.length,
          results,
        });
      } catch (err: any) {
        return reply.code(500).send({ error: err?.message || "test failed" });
      }
    }
  );

  // Delete alert rule
  app.delete(
    "/api/alerts/rules/:id",
    { preHandler: [requireAdmin] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      await prisma.alertRule.delete({ where: { id } });
      invalidateAlertRulesCache();
      return reply.code(204).send();
    }
  );

  // Get active alerts (currently firing)
  app.get(
    "/api/alerts/active",
    { preHandler: [requireAuth] },
    async (_request, reply) => {
      const alerts = await prisma.alertState.findMany({
        where: { status: { in: ["FIRING", "ACKNOWLEDGED"] } },
        include: {
          rule: { select: { name: true, severity: true, conditionType: true } },
          machine: { select: { id: true, name: true, hostname: true } },
        },
        orderBy: { firedAt: "desc" },
        // Safety bound: an alert storm (a network outage affecting the whole
        // fleet) must not return thousands of rows at once. Endpoint polled by
        // the Dashboard (30s) and each useMachineAttention (60s).
        take: 500,
      });

      return reply.send(alerts);
    }
  );

  // Get alert history
  app.get(
    "/api/alerts/history",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const { limit = "50", offset = "0", machineId } = request.query as {
        limit?: string;
        offset?: string;
        machineId?: string;
      };

      const where: any = {};
      if (machineId) where.machineId = machineId;

      const alerts = await prisma.alertState.findMany({
        where,
        include: {
          rule: { select: { name: true, severity: true, conditionType: true } },
          machine: { select: { id: true, name: true } },
        },
        orderBy: { firedAt: "desc" },
        take: parseInt(limit, 10),
        skip: parseInt(offset, 10),
      });

      const total = await prisma.alertState.count({ where });

      return reply.send({ alerts, total });
    }
  );

  // Acknowledge alert
  app.post(
    "/api/alerts/:id/acknowledge",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const user = getUserFromRequest(request);

      const alert = await prisma.alertState.update({
        where: { id },
        data: {
          status: "ACKNOWLEDGED",
          acknowledgedAt: new Date(),
          acknowledgedBy: user?.username,
        },
      });

      broadcastToDashboard({
        type: "alert.acknowledged",
        data: { id: alert.id, acknowledgedBy: user?.username },
      });

      return reply.send(alert);
    }
  );

  // Resolve alert manually
  app.post(
    "/api/alerts/:id/resolve",
    { preHandler: [requireOperator] },
    async (request, reply) => {
      const { id } = request.params as { id: string };

      const alert = await prisma.alertState.update({
        where: { id },
        data: {
          status: "RESOLVED",
          resolvedAt: new Date(),
        },
      });

      broadcastToDashboard({
        type: "alert.resolved",
        data: { id: alert.id },
      });

      return reply.send(alert);
    }
  );
}
