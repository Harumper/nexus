import type { WebSocket } from "ws";

// WS keepalive: a reverse proxy (Traefik, nginx…) drops a connection whose
// server→client direction stays idle (the agent→server heartbeats are not
// enough). So we send a periodic ping to each agent — the agent's websocket lib
// automatically replies with a pong via its read loop. Useful side effect:
// detection of dead connections (no pong since the last ping → terminate).
// WS-ORDER — a pong is read only while the socket is read: the message queue
// never pauses reading longer than WS_PAUSE_MAX_MS, well under this interval.
export const WS_PING_INTERVAL_MS = parseInt(process.env.WS_PING_INTERVAL_MS || "30000", 10);

type Live = WebSocket & { isAlive?: boolean };

/** A new agent connection: alive, and every pong says so again. */
export function trackAlive(ws: WebSocket): void {
  const sock = ws as Live;
  sock.isAlive = true;
  ws.on("pong", () => {
    sock.isAlive = true;
  });
}

/** One keepalive round: a socket that did not answer the previous ping is terminated, the others pinged. */
export function pingRound(clients: Iterable<WebSocket>): void {
  for (const ws of clients) {
    const sock = ws as Live;
    if (sock.isAlive === false) {
      ws.terminate();
      continue;
    }
    sock.isAlive = false;
    try {
      ws.ping();
    } catch {
      // socket closing — ignored
    }
  }
}
