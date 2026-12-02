import { prisma } from "./database.js";

// Setting key marking that the builtin IP-binding alert rule was seeded once.
export const BUILTIN_IP_BINDING_RULE_MARKER = "builtin_rule_agent_ip_binding_seeded";

// Ensure the builtin settings (and the builtin alert rule) exist in the DB.
// Idempotent (upsert) — can be called safely on every startup.
export async function ensureBuiltinSeed(): Promise<void> {
  // INSTALL-2c: NO default account anymore (the former admin/admin). The first
  // local administrator is created through the install-token setup
  // (services/setup.ts), or with the reset-admin CLI.

  // Default settings (health thresholds, lifecycle)
  const defaultSettings = [
    { key: "health_threshold_cpu", value: 90 },
    { key: "health_threshold_memory", value: 85 },
    { key: "health_threshold_disk", value: 80 },
    { key: "stale_after_days", value: 7 },
    { key: "archive_after_days", value: 30 },
    { key: "delete_after_days", value: 90 },
  ];
  for (const s of defaultSettings) {
    const existing = await prisma.setting.findUnique({ where: { key: s.key } });
    if (!existing) {
      await prisma.setting.create({ data: s });
    }
  }

  // Builtin alert rule: agent refused for IP binding violation (INSTALL-2b-1).
  // Seeded ONCE (marker setting): an operator who edits, disables or deletes it
  // is respected — it is never recreated. No notification channel by default
  // (visible in Alerts + dashboard); add channels from the UI.
  const marker = BUILTIN_IP_BINDING_RULE_MARKER;
  if (!(await prisma.setting.findUnique({ where: { key: marker } }))) {
    await prisma.$transaction([
      prisma.alertRule.create({
        data: {
          name: "Agent IP binding violation",
          description:
            "An authenticated agent was refused because the IP seen by the backend differs " +
            "from the IP bound at enrollment (proxy chain misconfiguration — TRAEFIK_IPS — " +
            "or the machine changed address). Resolved automatically when the agent reconnects.",
          severity: "CRITICAL",
          conditionType: "AGENT_IP_BINDING_VIOLATION",
          machineIds: [],
          cooldownSeconds: 3600,
        },
      }),
      prisma.setting.create({ data: { key: marker, value: true } }),
    ]);
    console.log("[Seed] Created builtin alert rule: Agent IP binding violation");
  }
}

