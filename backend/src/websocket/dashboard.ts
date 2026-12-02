import type { WebSocket } from "ws";
import { prisma } from "../services/database.js";

// Connected dashboard clients
const dashboardClients = new Set<WebSocket>();
// CONTROL-PLANE-002 — token expiry (epoch seconds) per client, for the liveness
// sweep below: a long-lived socket must not outlive its token.
const clientExpiry = new Map<WebSocket, number>();
// INSTALL-2e — LOCAL sessions only: which account and which session generation
// (User.tokenVersion) the socket was authenticated with. Keycloak sockets are
// not tracked here (their lifetime is the IdP token's).
const localSession = new Map<WebSocket, { userId: string; tv: number }>();

function forget(ws: WebSocket): void {
  dashboardClients.delete(ws);
  clientExpiry.delete(ws);
  localSession.delete(ws);
}

export function addDashboardClient(
  ws: WebSocket,
  exp?: number,
  local?: { userId: string; tv: number }
): void {
  dashboardClients.add(ws);
  if (typeof exp === "number") {
    clientExpiry.set(ws, exp);
  }
  if (local) localSession.set(ws, local);

  ws.on("close", () => forget(ws));
  ws.on("error", () => forget(ws));
}

// Policy close: 4001 tells the client its session is gone (the frontend simply
// reconnects with its current cookie — refused if that cookie is stale too).
function closeRevoked(ws: WebSocket, reason: string): void {
  try {
    ws.close(4001, reason);
  } catch {
    // socket already closing — ignored
  }
  forget(ws);
}

// INSTALL-2e — immediate, in-process: close every dashboard socket of this LOCAL
// account opened with a session generation older than `currentTv` (logout,
// password change). Returns how many were closed.
export function closeLocalDashboardSessions(userId: string, currentTv: number, reason = "session revoked"): number {
  let n = 0;
  for (const [ws, s] of localSession) {
    if (s.userId === userId && s.tv !== currentTv) {
      closeRevoked(ws, reason);
      n++;
    }
  }
  return n;
}

// INSTALL-2e — out-of-process changes (reset-admin CLI, account disabled from the
// DB): revalidate every local socket against the DB in ONE query and close the
// ones whose account is gone, inactive, or at another tokenVersion.
export async function revalidateLocalDashboardSessions(): Promise<number> {
  if (localSession.size === 0) return 0;
  const ids = [...new Set([...localSession.values()].map((s) => s.userId))];
  const rows = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, isActive: true, tokenVersion: true },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  let n = 0;
  for (const [ws, s] of localSession) {
    const u = byId.get(s.userId);
    if (!u || !u.isActive || u.tokenVersion !== s.tv) {
      closeRevoked(ws, "session revoked");
      n++;
    }
  }
  return n;
}

// CONTROL-PLANE-002 — periodic sweep closing dashboard sockets whose token has
// expired mid-session (the WS auth only runs once, at upgrade). Without this a
// connected client keeps streaming until it disconnects on its own.
// INSTALL-2e — the same sweep revalidates local sessions against the DB.
const DASHBOARD_SWEEP_INTERVAL_MS = parseInt(
  process.env.DASHBOARD_SWEEP_INTERVAL_MS || "60000",
  10
);
const sweep = setInterval(() => {
  const nowSec = Math.floor(Date.now() / 1000);
  for (const [ws, exp] of clientExpiry) {
    if (exp <= nowSec) {
      try {
        ws.close(1000, "token expired");
      } catch {
        // socket already closing — ignored
      }
      forget(ws);
    }
  }
  revalidateLocalDashboardSessions().catch((err) =>
    console.error("[WS] Dashboard session revalidation failed:", err)
  );
}, DASHBOARD_SWEEP_INTERVAL_MS);
if (typeof sweep.unref === "function") sweep.unref();

// Broadcast a message to all dashboard clients
export function broadcastToDashboard(message: {
  type: string;
  machine_id?: string;
  data?: any;
}): void {
  const json = JSON.stringify(message);
  for (const client of dashboardClients) {
    if (client.readyState === client.OPEN) {
      client.send(json);
    }
  }
}

export function getDashboardClientCount(): number {
  return dashboardClients.size;
}
