import { describe, it, expect, afterEach } from "vitest";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allowedOrigins, isAllowedOrigin, registerOriginCheck } from "../../src/services/origin-check.js";

// INSTALL-2b-3 — Origin check on state-changing HTTP routes (CSRF defense in
// depth). Real hook (registerOriginCheck, as in main()) via app.inject().

const UI = "https://nexus.example.com";
const EVIL = "https://evil.example.net";

async function makeApp(list = [UI]) {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: list, credentials: true });
  registerOriginCheck(app, list);
  // Stand-in for an auth-protected route: proves the 403 happens BEFORE auth.
  const protectedHandler = async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) =>
    reply.code(401).send({ error: "Unauthorized" });
  for (const m of ["POST", "PUT", "PATCH", "DELETE", "GET"] as const) {
    app.route({ method: m, url: "/api/machines/x", handler: protectedHandler as never });
  }
  app.post("/api/auth/login", async () => ({ ok: true }));
  app.post("/api/auth/logout", async () => ({ ok: true }));
  app.post("/not-api", async () => ({ ok: true }));
  await app.ready();
  return app;
}

const saved = process.env.FRONTEND_URL;
afterEach(() => {
  if (saved === undefined) delete process.env.FRONTEND_URL;
  else process.env.FRONTEND_URL = saved;
});

describe("INSTALL-2b-3 — allow-list parsing", () => {
  it("FRONTEND_URL comma-separated, trimmed; default = http://localhost:26032", () => {
    expect(allowedOrigins(" https://a.example , https://b.example ,")).toEqual(["https://a.example", "https://b.example"]);
    expect(allowedOrigins(undefined)).toEqual(["http://localhost:26032"]);
    expect(allowedOrigins("")).toEqual(["http://localhost:26032"]);
  });

  it("exact match only (no suffix/prefix/case/trailing-slash tricks)", () => {
    const l = [UI];
    expect(isAllowedOrigin(UI, l)).toBe(true);
    for (const o of [`${UI}/`, `${UI}:443`, "https://nexus.example.com.evil.net", "https://evil-nexus.example.com", "HTTPS://NEXUS.EXAMPLE.COM", "null", "", undefined, ["x"]]) {
      expect(isAllowedOrigin(o, l), String(o)).toBe(false);
    }
  });
});

describe("INSTALL-2b-3 — state-changing requests", () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
    it(`${method} with a foreign Origin → 403 (before auth: never reaches the 401 handler)`, async () => {
      const app = await makeApp();
      const res = await app.inject({ method, url: "/api/machines/x", headers: { origin: EVIL } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "Forbidden origin", code: "ORIGIN_NOT_ALLOWED" });
      await app.close();
    });

    it(`${method} with the UI Origin → passes through to the route`, async () => {
      const app = await makeApp();
      const res = await app.inject({ method, url: "/api/machines/x", headers: { origin: UI } });
      expect(res.statusCode).toBe(401); // reached the (auth) handler
      await app.close();
    });
  }

  it('opaque Origin "null" (sandboxed iframe, data: URL) → 403', async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "POST", url: "/api/machines/x", headers: { origin: "null" } });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("NO Origin (curl, scripts, agent installer) → allowed", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "POST", url: "/api/machines/x" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("login and logout are covered (login CSRF / forced logout from a foreign site)", async () => {
    const app = await makeApp();
    expect((await app.inject({ method: "POST", url: "/api/auth/login", headers: { origin: EVIL } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/auth/logout", headers: { origin: EVIL } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/auth/login", headers: { origin: UI } })).statusCode).toBe(200);
    await app.close();
  });

  it("query string does not bypass the /api/ prefix match", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "DELETE", url: "/api/machines/x?origin=ok", headers: { origin: EVIL } });
    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it("several FRONTEND_URL origins: each one is accepted, others refused", async () => {
    const app = await makeApp([UI, "https://nexus.internal:26033"]);
    expect((await app.inject({ method: "POST", url: "/api/machines/x", headers: { origin: "https://nexus.internal:26033" } })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/api/machines/x", headers: { origin: EVIL } })).statusCode).toBe(403);
    await app.close();
  });
});

describe("INSTALL-2b-3 — what is NOT concerned", () => {
  it("GET with a foreign Origin → not blocked by this hook (CORS prevents reading the response)", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/api/machines/x", headers: { origin: EVIL } });
    expect(res.statusCode).toBe(401);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    await app.close();
  });

  it("CORS preflight (OPTIONS) still answered for the UI origin", async () => {
    const app = await makeApp();
    const res = await app.inject({
      method: "OPTIONS",
      url: "/api/machines/x",
      headers: { origin: UI, "access-control-request-method": "DELETE" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe(UI);
    await app.close();
  });

  it("non-/api paths are out of scope", async () => {
    const app = await makeApp();
    expect((await app.inject({ method: "POST", url: "/not-api", headers: { origin: EVIL } })).statusCode).toBe(200);
    await app.close();
  });
});

describe("INSTALL-2b-3 — wiring (structural)", () => {
  const index = readFileSync(join(__dirname, "../../src/index.ts"), "utf8");
  it("main() registers the check before any route, and CORS uses the parsed list", () => {
    const hook = index.indexOf("registerOriginCheck(app);");
    expect(hook).toBeGreaterThan(-1);
    expect(hook).toBeLessThan(index.indexOf("app.get(\"/health\""));
    expect(hook).toBeLessThan(index.indexOf("await app.register(authRoutes)"));
    expect(index).toMatch(/register\(cors, \{\s*origin: allowedOrigins\(\),/);
  });
  it("the dashboard WebSocket uses the same list and matcher", () => {
    const ws = readFileSync(join(__dirname, "../../src/websocket/server.ts"), "utf8");
    expect(ws).toContain("const dashboardOrigins = allowedOrigins();");
    expect(ws).toContain("isAllowedOrigin(origin, dashboardOrigins)");
  });
});
