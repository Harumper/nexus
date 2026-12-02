import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import Fastify from "fastify";
import jwt from "@fastify/jwt";
import WebSocket from "ws";

// CONTROL-PLANE-002 — the dashboard WS now revalidates the local account in the
// DB (isActive) like the HTTP middleware. Provide an active user for the valid
// token (and only that id) so the upgrade is accepted for a live account.
vi.mock("../../src/services/database.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        where.id === "test-user-id" ? { isActive: true, tokenVersion: 0 } : null
      ),
    },
  },
}));

import { setupWebSocketServer } from "../../src/websocket/server.js";

const JWT_SECRET = "test-secret-for-e2e";
let app: ReturnType<typeof Fastify>;
let port: number;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(jwt, { secret: JWT_SECRET });

  // Simulate the env for isLocalAuthEnabled
  process.env.AUTH_MODE = "local";

  app.get("/health", async () => ({ status: "ok" }));
  setupWebSocketServer(app);

  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  port = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
  await app.close();
});

// Default test Origin matches the FRONTEND_URL fallback (CONTROL-PLANE-001
// requires an allowlisted Origin on the dashboard upgrade). Pass a different
// origin to exercise the CSWSH rejection.
const ALLOWED_ORIGIN = "http://localhost:26032";

function connectWS(
  protocols?: string[],
  origin: string = ALLOWED_ORIGIN,
  headers: Record<string, string> = {}
): Promise<{ ws: WebSocket; error?: Error }> {
  return new Promise((resolve) => {
    const url = `ws://127.0.0.1:${port}/ws/dashboard`;
    const ws = new WebSocket(url, protocols, { origin, headers });

    const timeout = setTimeout(() => {
      ws.close();
      resolve({ ws, error: new Error("Connection timeout") });
    }, 3000);

    ws.on("open", () => {
      clearTimeout(timeout);
      resolve({ ws });
    });

    ws.on("error", (err) => {
      clearTimeout(timeout);
      resolve({ ws, error: err });
    });

    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timeout);
      resolve({ ws, error: new Error(`HTTP ${res.statusCode}`) });
    });
  });
}

describe("WebSocket Dashboard Authentication", () => {
  it("should reject connection without token", async () => {
    const { error } = await connectWS();
    expect(error).toBeDefined();
    expect(error!.message).toContain("401");
  });

  it("should reject connection with invalid token", async () => {
    const { error } = await connectWS(["nexus-auth", "invalid-token-xxx"]);
    expect(error).toBeDefined();
    expect(error!.message).toContain("401");
  });

  it("should accept connection with valid JWT token", async () => {
    const token = app.jwt.sign({
      sub: "test-user-id",
      username: "testuser",
      role: "ADMIN",
      provider: "local",
    });

    const { ws, error } = await connectWS(["nexus-auth", token]);
    expect(error).toBeUndefined();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("should reject a forbidden Origin (CSWSH) with 403", async () => {
    const token = app.jwt.sign({
      sub: "test-user-id",
      username: "testuser",
      role: "ADMIN",
      provider: "local",
    });

    const { error } = await connectWS(
      ["nexus-auth", token],
      "https://evil.example.com"
    );
    expect(error).toBeDefined();
    expect(error!.message).toContain("403");
  });

  it("should reject connection with expired JWT token", async () => {
    // Create a token with an expiration date in the past
    const token = app.jwt.sign(
      {
        sub: "test-user-id",
        username: "testuser",
        role: "ADMIN",
        iat: Math.floor(Date.now() / 1000) - 3600, // Issued 1h ago
        exp: Math.floor(Date.now() / 1000) - 60,    // Expired 1 min ago
      },
    );

    const { error } = await connectWS(["nexus-auth", token]);
    expect(error).toBeDefined();
    expect(error!.message).toContain("401");
  });
});

// INSTALL-2a — the dashboard WS shares the token extraction of the HTTP middleware
// (services/auth-token.ts): an explicit credential (Sec-WebSocket-Protocol) wins over
// the ambient httpOnly cookie, and a malformed cookie is a plain 401.
describe("INSTALL-2a — WebSocket dashboard: cookie / subprotocol precedence", () => {
  const validToken = () =>
    app.jwt.sign({ sub: "test-user-id", username: "testuser", role: "ADMIN", provider: "local" });

  it("accepts the httpOnly cookie alone (local auth in the browser)", async () => {
    const { ws, error } = await connectWS(undefined, ALLOWED_ORIGIN, { Cookie: `nexus_token=${validToken()}` });
    expect(error).toBeUndefined();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("an explicit subprotocol token wins over a stale/garbage cookie (was rejected: cookie read first)", async () => {
    const { ws, error } = await connectWS(["nexus-auth", validToken()], ALLOWED_ORIGIN, {
      Cookie: "nexus_token=stale-garbage",
    });
    expect(error).toBeUndefined();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it("a malformed cookie (bad percent-encoding) → 401, and the server keeps serving", async () => {
    const { error } = await connectWS(undefined, ALLOWED_ORIGIN, { Cookie: "nexus_token=%E0%A4%A" });
    expect(error).toBeDefined();
    expect(error!.message).toContain("401");
    const { ws, error: err2 } = await connectWS(["nexus-auth", validToken()]);
    expect(err2).toBeUndefined();
    ws.close();
  });
});

// INSTALL-2e — same session-generation check as HTTP at the upgrade.
describe("INSTALL-2e — WebSocket dashboard: tokenVersion", () => {
  it("a token whose tv differs from the DB (revoked session) → 401; without tv while DB is 0 → accepted", async () => {
    const stale = app.jwt.sign({ sub: "test-user-id", username: "testuser", role: "ADMIN", provider: "local", tv: 1 });
    const { error } = await connectWS(["nexus-auth", stale]);
    expect(error?.message).toContain("401");
    const legacy = app.jwt.sign({ sub: "test-user-id", username: "testuser", role: "ADMIN", provider: "local" });
    const { ws, error: e2 } = await connectWS(["nexus-auth", legacy]);
    expect(e2).toBeUndefined();
    ws.close();
  });
});
