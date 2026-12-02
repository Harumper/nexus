// INSTALL-2b-1 follow-up — what happens when an agent is refused for
// "IP binding violation" (resolved IP ≠ Machine.boundIp).
//
// The refusal itself stays a plain session refusal (no revocation, no status or
// boundIp change; systemd restarts the agent every ~10 s and it reconnects on its
// own once the cause is fixed). On top of it:
//  - DIAGNOSTIC: one warn line with the resolved IP, the socket peer and the RAW
//    X-Forwarded-For — the first refusal after startup, then at most once per
//    DIAG_WINDOW_MS (process-wide), so a proxy-chain misconfiguration (missing
//    TRAEFIK_IPS entry) is diagnosed from a single log line.
//  - AUDIT (SECURITY_ALERT) + ALERT (rules of type AGENT_IP_BINDING_VIOLATION):
//    at most once per REPORT_WINDOW_MS per machine (the agent retries every 10 s).
//    The alert is resolved when the agent establishes a session again.
//
// Only reached for AUTHENTIC agents: the handler verifies the message signature
// (verifyAgentMessage) BEFORE the IP check, so a forged session.hello cannot
// raise an alert for someone else's machine.

import { prisma } from "./database.js";
import { logAudit } from "../middleware/audit.js";
import { fireIpBindingAlerts, resolveIpBindingAlerts } from "./alert-engine.js";

export const DIAG_WINDOW_MS = 15 * 60_000;
export const REPORT_WINDOW_MS = 15 * 60_000;

export interface AgentConnInfo {
  // TCP peer of the upgrade (the frontend nginx when proxied).
  peer?: string;
  // X-Forwarded-For exactly as received by the backend.
  forwardedFor?: string | string[];
}

let lastDiagAt: number | null = null;
const lastReportAt = new Map<string, number>();

// Test hook.
export function resetIpBindingState(): void {
  lastDiagAt = null;
  lastReportAt.clear();
}

function rawXff(conn: AgentConnInfo): string | null {
  const x = conn.forwardedFor;
  if (x === undefined) return null;
  return Array.isArray(x) ? x.join(", ") : x;
}

export async function reportIpBindingViolation(
  machineId: string,
  resolvedIp: string,
  conn: AgentConnInfo = {},
  now: number = Date.now()
): Promise<void> {
  const xff = rawXff(conn);

  const diag = lastDiagAt === null || now - lastDiagAt >= DIAG_WINDOW_MS;
  const report = (() => {
    const last = lastReportAt.get(machineId);
    return last === undefined || now - last >= REPORT_WINDOW_MS;
  })();
  if (!diag && !report) return;

  const machine = await prisma.machine.findUnique({
    where: { id: machineId },
    select: { name: true, boundIp: true },
  });
  const boundIp = machine?.boundIp ?? null;

  if (diag) {
    lastDiagAt = now;
    console.warn(
      `[WS] IP binding diagnostic (logged at most once per ${DIAG_WINDOW_MS / 60_000} min): ` +
        `machine=${machineId} (${machine?.name ?? "?"}) resolvedIp=${resolvedIp} boundIp=${boundIp} ` +
        `socketPeer=${conn.peer ?? "?"} X-Forwarded-For=${xff === null ? "(none)" : JSON.stringify(xff)} — ` +
        `if resolvedIp is a proxy, list EVERY proxy in front of nginx in TRAEFIK_IPS (frontend)`
    );
  }

  if (!report) return;
  lastReportAt.set(machineId, now);

  const details = {
    event: "agent_ip_binding_violation",
    machineName: machine?.name ?? null,
    boundIp,
    resolvedIp,
    socketPeer: conn.peer ?? null,
    forwardedFor: xff,
  };
  await logAudit({
    action: "SECURITY_ALERT",
    resource: "machine",
    resourceId: machineId,
    machineId,
    ipAddress: resolvedIp,
    details,
  });
  await fireIpBindingAlerts(machineId, details);
}

// Agent established a session again: resolve the alert and re-arm the per-machine
// report window (a new violation is reported immediately).
export async function clearIpBindingViolation(machineId: string): Promise<void> {
  lastReportAt.delete(machineId);
  await resolveIpBindingAlerts(machineId);
}
