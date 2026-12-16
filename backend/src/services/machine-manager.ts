import { prisma } from "./database.js";
import { pushMetric } from "./metrics-buffer.js";
import { sanitizeReportedArch } from "./agent-binaries.js";
import type { MetricsReport, HeartbeatData } from "../types/index.js";
import { Prisma } from "@prisma/client";
import { heartbeatRebootData } from "./needrestart-state.js";

const HEARTBEAT_TIMEOUT = parseInt(
  process.env.HEARTBEAT_TIMEOUT_SECONDS || "90",
  10
);
export const HEARTBEAT_TIMEOUT_MS = HEARTBEAT_TIMEOUT * 1000;

/**
 * WS-ORDER — data received on an agent's ESTABLISHED session is a sign of life,
 * even while its messages wait in the connection's queue (a heartbeat waiting
 * behind a burst of task lines must not let the machine go OFFLINE). Refreshes
 * `lastHeartbeat` of an ONLINE machine at most once per ACTIVITY_TOUCH_MS; never
 * brings an OFFLINE machine back (only a processed heartbeat does).
 */
export const ACTIVITY_TOUCH_MS = 15_000;
const lastTouch = new Map<string, number>();
export function noteAgentActivity(machineId: string, now: number = Date.now()): Promise<void> | null {
  const last = lastTouch.get(machineId);
  if (last !== undefined && now - last < ACTIVITY_TOUCH_MS) return null;
  lastTouch.set(machineId, now);
  if (lastTouch.size > 10_000) lastTouch.delete(lastTouch.keys().next().value as string);
  return prisma.machine
    .updateMany({ where: { id: machineId, status: "ONLINE" }, data: { lastHeartbeat: new Date(now) } })
    .then(() => undefined)
    .catch((err) => console.error(`[WS] activity of ${machineId} not recorded:`, err));
}

export async function processHeartbeat(
  machineId: string,
  data: HeartbeatData
): Promise<void> {
  // UPD-2e — reboot required (+ why) and this boot's needrestart scan
  const reboot = heartbeatRebootData(data);
  await prisma.machine.update({
    where: { id: machineId },
    data: {
      lastHeartbeat: new Date(),
      agentVersion: data.agent_version || undefined,
      sudoersHash: data.sudoers_hash || undefined,
      agentSha256: data.agent_sha256 || undefined,
      // RELEASE-R2: architecture of the running binary → which binary the
      // auto-upgrade serves. Not sent by pre-R2 agents: left unchanged (the
      // value reported at enrollment; none at all is treated as amd64).
      arch: sanitizeReportedArch(data.agent_arch),
      rebootRequired: reboot.rebootRequired,
      rebootReasons: reboot.rebootReasons,
      needRestart: reboot.needRestart === undefined ? undefined : reboot.needRestart === null ? Prisma.DbNull : (reboot.needRestart as unknown as Prisma.InputJsonValue),
      status: "ONLINE",
    },
  });

  // No "heartbeat" machineEvent: it was pure noise (never consulted,
  // ~288k rows/day for 100 agents). lastHeartbeat on Machine is enough.
}

export async function processMetrics(
  machineId: string,
  metrics: MetricsReport
): Promise<void> {
  // Live only: keep the report in the in-memory buffer (no persistence). Long-term
  // history is Prometheus/Grafana via the per-machine gauges (fed separately in
  // prometheus.ts). The Prometheus feed and alert evaluation do NOT read this.
  pushMetric(machineId, metrics);

  await prisma.machine.update({
    where: { id: machineId },
    data: { lastMetrics: new Date() },
  });
}

export async function checkOfflineMachines(): Promise<void> {
  const threshold = new Date(Date.now() - HEARTBEAT_TIMEOUT * 1000);

  await prisma.machine.updateMany({
    where: {
      status: "ONLINE",
      lastHeartbeat: { lt: threshold },
    },
    data: { status: "OFFLINE" },
  });
}

// READ-ONLY actions (monitoring, do not mutate the host). Single source of
// truth reused by privileged-actions.ts to distinguish reads vs writes in the
// gating of privileged actions (WEB-AUTHZ). Formerly the list of actions
// allowed for the PROBE type (removed); its true role has always been
// "read-only", hence the renaming.
export const READ_ONLY_ACTIONS = [
  "system.metrics",
  "system.info",
  "system.processes",
  "system.heartbeat",
  "system.logs",
  "system.services_list",
  "system.service_status",
  // NOT "system.package_list": the list check runs apt-get update as root (a
  // task under the apt lock) — started by hand by OPERATOR+ only (PKG-SEARCH-2);
  // the automatic checks (sweep, re-check after an update) run without a role.
  "firewall.status",
  "storage.lvm_list",
  "storage.block_devices",
  "storage.filesystem_usage",
  "cron.list",
  "timer.list",
  "user.list",
  "sshkey.list",
  "network.status",
  "network.interfaces",
  "network.listening_services",
  "apt.diagnose",
  "netplan.get",
  "package.holds_list",
  // PKG-SEARCH: the machine's apt, read in the agent's unit (no sudo, no task).
  // NOT package.plan: it starts a root transient task (pkg-plan) — OPERATOR+,
  // the role of the install it prepares, and rate-limited (package-search.ts).
  "package.search",
  "system.services_failed",
  "system.timers_failed",
  "system.health_summary",
  "ssl.scan",
  "security.audit",
  "agent.sudoers_check",
  // File browser: list/read are read-only (fs.upload mutates → excluded).
  "fs.list",
  "fs.read",
  // Log shipping: status is read-only (configure/disable/install mutate → excluded).
  "logs.shipping_status",
  // Node-exporter: status is read-only (install/uninstall mutate → excluded).
  "monitoring.node_exporter_status",
];
