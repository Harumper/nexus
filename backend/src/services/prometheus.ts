import client from "prom-client";
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { prisma } from "./database.js";
import { getConnectedMachineIds } from "../websocket/sessions.js";
import { getDashboardClientCount } from "../websocket/dashboard.js";
import { optionalEnv } from "./boot-secrets.js";
import { getBuildInfo } from "./build-info.js";

// Prometheus registry
export const register = new client.Registry();

// Default Node.js metrics (GC, heap, event loop)
client.collectDefaultMetrics({ register, prefix: "nexus_" });

// ===================== Infra Nexus =====================

export const httpRequestsTotal = new client.Counter({
  name: "nexus_http_requests_total",
  help: "Total HTTP requests",
  labelNames: ["method", "route", "status"] as const,
  registers: [register],
});

export const httpRequestDuration = new client.Histogram({
  name: "nexus_http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["method", "route"] as const,
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5],
  registers: [register],
});

export const wsAgentConnections = new client.Gauge({
  name: "nexus_ws_agent_connections",
  help: "Number of connected agents",
  registers: [register],
  collect() {
    this.set(getConnectedMachineIds().length);
  },
});

export const wsDashboardConnections = new client.Gauge({
  name: "nexus_ws_dashboard_connections",
  help: "Number of connected dashboard clients",
  registers: [register],
  collect() {
    this.set(getDashboardClientCount());
  },
});

export const uptimeGauge = new client.Gauge({
  name: "nexus_uptime_seconds",
  help: "Backend uptime in seconds",
  registers: [register],
  collect() {
    this.set(process.uptime());
  },
});

// RELEASE-R1 — build info (Prometheus "info" convention: constant 1, the data is
// in the labels). Only reachable through /metrics, i.e. behind METRICS_TOKEN —
// the version is never exposed unauthenticated. Recomputed at each scrape: the
// served agent version can change without a restart (release content).
export const buildInfo = new client.Gauge({
  name: "nexus_build_info",
  help: "Nexus server build: version, served agent version, minimum supported agent version, protocol version",
  labelNames: ["version", "agent_version", "min_agent_version", "protocol_version"] as const,
  registers: [register],
  collect() {
    const b = getBuildInfo();
    this.reset();
    this.set(
      {
        version: b.version,
        agent_version: b.agentVersion ?? "",
        min_agent_version: b.minAgentVersion,
        protocol_version: String(b.protocolVersion),
      },
      1,
    );
  },
});

// ===================== Fleet =====================

export const machinesTotal = new client.Gauge({
  name: "nexus_machines_total",
  help: "Total machines by status",
  labelNames: ["status"] as const,
  registers: [register],
});

export const alertsFiring = new client.Gauge({
  name: "nexus_alerts_firing_total",
  help: "Number of currently firing alerts",
  registers: [register],
});

export const actionsDispatched = new client.Counter({
  name: "nexus_actions_dispatched_total",
  help: "Total actions dispatched to agents",
  registers: [register],
});

export const actionsFailed = new client.Counter({
  name: "nexus_actions_failed_total",
  help: "Total actions that failed",
  registers: [register],
});

// ===================== Machine metrics =====================

export const machineCpu = new client.Gauge({
  name: "nexus_machine_cpu_percent",
  help: "Machine CPU usage percent",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

export const machineMemoryUsed = new client.Gauge({
  name: "nexus_machine_memory_used_bytes",
  help: "Machine memory used in bytes",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

export const machineMemoryTotal = new client.Gauge({
  name: "nexus_machine_memory_total_bytes",
  help: "Machine memory total in bytes",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

export const machineMemoryPercent = new client.Gauge({
  name: "nexus_machine_memory_percent",
  help: "Machine memory usage percent",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

export const machineDiskPercent = new client.Gauge({
  name: "nexus_machine_disk_percent",
  help: "Machine disk usage percent",
  labelNames: ["machine_id", "hostname", "mountpoint"] as const,
  registers: [register],
});

export const machineLoadAvg1 = new client.Gauge({
  name: "nexus_machine_load_avg_1",
  help: "Machine 1-minute load average",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

export const machineUptime = new client.Gauge({
  name: "nexus_machine_uptime_seconds",
  help: "Machine uptime in seconds",
  labelNames: ["machine_id", "hostname"] as const,
  registers: [register],
});

// ===================== Helpers =====================

// Updates the machine gauges when metrics are received
export function updateMachineMetrics(
  machineId: string,
  hostname: string,
  metrics: {
    cpu_percent?: number;
    memory_used?: number;
    memory_total?: number;
    memory_percent?: number;
    disks?: Array<{ mountpoint: string; percent: number }>;
    load_avg_1?: number;
    uptime?: number;
  }
): void {
  const labels = { machine_id: machineId, hostname: hostname || machineId };

  if (metrics.cpu_percent !== undefined) machineCpu.set(labels, metrics.cpu_percent);
  if (metrics.memory_used !== undefined) machineMemoryUsed.set(labels, metrics.memory_used);
  if (metrics.memory_total !== undefined) machineMemoryTotal.set(labels, metrics.memory_total);
  if (metrics.memory_percent !== undefined) machineMemoryPercent.set(labels, metrics.memory_percent);
  if (metrics.load_avg_1 !== undefined) machineLoadAvg1.set(labels, metrics.load_avg_1);
  if (metrics.uptime !== undefined) machineUptime.set(labels, Number(metrics.uptime));

  if (Array.isArray(metrics.disks)) {
    for (const disk of metrics.disks) {
      machineDiskPercent.set(
        { machine_id: machineId, hostname: hostname || machineId, mountpoint: disk.mountpoint },
        disk.percent
      );
    }
  }
}

// Refreshes the fleet gauges (called periodically)
export async function refreshFleetMetrics(): Promise<void> {
  try {
    const counts = await prisma.machine.groupBy({
      by: ["status"],
      _count: true,
    });
    // Reset all status gauges
    machinesTotal.reset();
    for (const c of counts) {
      machinesTotal.set({ status: c.status }, c._count);
    }

    const firingCount = await prisma.alertState.count({
      where: { status: "FIRING" },
    });
    alertsFiring.set(firingCount);
  } catch {
    // Ignore errors during metric collection
  }
}

// ===================== Endpoint /metrics (NEXUS-WEB-AUTHZ-005) =====================
// /metrics exposes per-machine telemetry (machine_id, hostname, live CPU/mem/disk)
// for the whole fleet — a credential-less recon feed if it is reachable.
// FAIL-CLOSED (INSTALL-1):
//  (A) METRICS_TOKEN set → /metrics and the SD endpoint require a bearer compared
//      in CONSTANT TIME (timingSafeEqual); absent/wrong → 401. Prometheus scrapes
//      with `authorization.credentials_file`. Network-scoping stays an ADDITIONAL
//      control (do not route /metrics through the public entrypoint).
//  (B) METRICS_TOKEN unset OR empty → both routes are NOT registered (404) and a
//      boot log says so. An unconfigured install never exposes the fleet feed.
// Reads METRICS_TOKEN at registration (like the rest of the boot config).
export function registerPrometheusEndpoint(app: FastifyInstance): void {
  const METRICS_TOKEN = optionalEnv("METRICS_TOKEN");
  if (METRICS_TOKEN === undefined) {
    console.warn(
      "[Metrics] /metrics disabled: METRICS_TOKEN not set " +
        "(also disables the Prometheus SD endpoint /api/prometheus/targets).",
    );
    return;
  }

  // Constant-time bearer check, shared by /metrics and the SD endpoint. Returns
  // true if authorized; otherwise sends 401 and returns false.
  const authOk = (request: any, reply: any): boolean => {
    const header = request.headers.authorization || "";
    const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
    const expected = Buffer.from(METRICS_TOKEN);
    const got = Buffer.from(presented);
    // Length check required (timingSafeEqual throws on size mismatch); length is not secret.
    const ok = got.length === expected.length && timingSafeEqual(got, expected);
    if (!ok) {
      reply.code(401).send("Unauthorized");
      return false;
    }
    return true;
  };

  app.get("/metrics", async (request, reply) => {
    if (!authOk(request, reply)) return;
    reply.header("Content-Type", register.contentType);
    return register.metrics();
  });

  // Prometheus HTTP service discovery (http_sd_config) for the fleet's
  // node-exporters. Returns machines that are ONLINE and flagged as having
  // node-exporter installed (install intent). Same bearer auth as /metrics.
  // Point a Prometheus job's http_sd_config at this URL to auto-discover targets.
  app.get("/api/prometheus/targets", async (request, reply) => {
    if (!authOk(request, reply)) return;
    const machines = await prisma.machine.findMany({
      where: { status: "ONLINE", nodeExporter: true },
      select: { id: true, hostname: true, ipAddress: true },
    });
    const groups = machines
      .filter((m) => m.ipAddress)
      .map((m) => ({
        targets: [`${m.ipAddress}:9100`],
        labels: { machine_id: m.id, hostname: m.hostname || "", project: "nexus" },
      }));
    return reply.send(groups);
  });
}
