import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import bcrypt from "bcrypt";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-2a — local auth through the httpOnly cookie.
//
// Regression: since 5c78fc7 the frontend sends ONLY the httpOnly `nexus_token`
// cookie for local auth, but the HTTP middleware returned early when there was
// no `Authorization: Bearer` header → every protected route answered 401 in
// AUTH_MODE=local (and /api/auth/logout too, so the cookie was never cleared).
//
// Exercises the REAL routes (authRoutes) and the REAL middleware (requireAuth/
// requireOperator/requireAdmin) via app.inject(), with the plugins registered
// exactly as in main() (cookie, then jwt pinned to HS256). Only Prisma and the
// audit log are mocked.

const ADMIN_ID = "user-admin";
const DISABLED_ID = "user-disabled";
const users: Record<string, { id: string; username: string; email: string; password: string; role: string; isActive: boolean; tokenVersion: number }> = {};

vi.mock("../../src/services/database.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; username?: string } }) => {
        const u = Object.values(users).find((x) => (where.id ? x.id === where.id : x.username === where.username));
        return u ? { ...u } : null;
      }),
      update: vi.fn(async () => ({})),
      upsert: vi.fn(async () => ({})),
    },
    // INSTALL-2b-2: the login reserves the attempt with one atomic UPDATE …
    // RETURNING (services/local-login.ts). Here: an active account by username
    // is "reserved" (never locked) — lockout itself is tested in local-login.test.ts.
    $queryRaw: vi.fn(async (_sql: unknown, ...values: unknown[]) => {
      // The account key is a nested Prisma.sql fragment ("username" = … or "id" = …).
      const flat = values.flatMap((v) => ((v as { values?: unknown[] })?.values ?? [v]));
      const u = Object.values(users).find((x) => x.isActive && (flat.includes(x.username) || flat.includes(x.id)));
      return u
        ? [{ ...u, failedLoginCount: 1, lockedUntil: null, lockoutLevel: 0, prevLastFailedLoginAt: null, baseLockoutLevel: 0 }]
        : [];
    }),
  },
}));
vi.mock("../../src/middleware/audit.js", () => ({ logAudit: vi.fn(async () => {}) }));

import { authRoutes } from "../../src/routes/auth.js";
import { requireAuth, requireOperator, requireAdmin } from "../../src/middleware/auth.js";
import { requireValidSecureCookies } from "../../src/services/auth-token.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

const JWT_SECRET = "install2a-test-secret-0123456789abcdef0123456789";

async function makeApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  // Same registration as main() (index.ts).
  await app.register(cookie, { secret: JWT_SECRET });
  await app.register(jwt, {
    secret: JWT_SECRET,
    verify: { algorithms: ["HS256"] },
    sign: { algorithm: "HS256" },
    cookie: { cookieName: "nexus_token", signed: false },
  });
  await app.register(authRoutes);
  app.get("/protected/auth", { preHandler: [requireAuth] }, async () => ({ ok: true }));
  app.post("/protected/operator", { preHandler: [requireOperator] }, async () => ({ ok: true }));
  app.get("/protected/admin", { preHandler: [requireAdmin] }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

function setCookieHeader(res: { headers: Record<string, unknown> }): string {
  const h = res.headers["set-cookie"];
  return Array.isArray(h) ? h.join("\n") : String(h ?? "");
}

function cookieValue(res: { headers: Record<string, unknown> }): string {
  const m = setCookieHeader(res).match(/nexus_token=([^;]*)/);
  return m ? m[1] : "";
}

const saved = {
  AUTH_MODE: process.env.AUTH_MODE,
  NODE_ENV: process.env.NODE_ENV,
  SECURE_COOKIES: process.env.SECURE_COOKIES,
};
function restore(key: keyof typeof saved) {
  if (saved[key] === undefined) delete process.env[key];
  else process.env[key] = saved[key];
}

let app: FastifyInstance;
let token: string;

beforeAll(async () => {
  const hash = await bcrypt.hash("admin-password-for-tests", 4);
  users[ADMIN_ID] = { id: ADMIN_ID, username: "admin", email: "a@x", password: hash, role: "ADMIN", isActive: true, tokenVersion: 0 };
  users[DISABLED_ID] = { id: DISABLED_ID, username: "gone", email: "g@x", password: hash, role: "ADMIN", isActive: false, tokenVersion: 0 };
  process.env.AUTH_MODE = "local";
  app = await makeApp();
  const res = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "admin", password: "admin-password-for-tests" },
  });
  expect(res.statusCode).toBe(200);
  token = cookieValue(res);
  expect(token.length).toBeGreaterThan(20);
});

afterAll(async () => {
  await app.close();
  (Object.keys(saved) as (keyof typeof saved)[]).forEach(restore);
});

afterEach(() => {
  process.env.AUTH_MODE = "local";
  restore("NODE_ENV");
  restore("SECURE_COOKIES");
});

const cookieOnly = (t: string) => ({ cookie: `nexus_token=${t}` });
const bearerOnly = (t: string) => ({ authorization: `Bearer ${t}` });

describe("INSTALL-2a — local auth with the httpOnly cookie (what the browser sends)", () => {
  it("login sets an HttpOnly, SameSite=Strict, Path=/ cookie", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin-password-for-tests" },
    });
    const sc = setCookieHeader(res);
    expect(sc).toMatch(/nexus_token=/);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\//);
  });

  it("cookie only → GET /api/auth/me = 200 (was 401)", async () => {
    const res = await app.inject({ method: "GET", url: "/api/auth/me", headers: cookieOnly(token) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ username: "admin", provider: "local" });
  });

  it("cookie only → requireAuth / requireOperator / requireAdmin routes = 200 (was 401)", async () => {
    expect((await app.inject({ method: "GET", url: "/protected/auth", headers: cookieOnly(token) })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/protected/operator", headers: cookieOnly(token) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/protected/admin", headers: cookieOnly(token) })).statusCode).toBe(200);
  });

  it("Bearer only still works (Keycloak SDK / API clients — non-regression)", async () => {
    expect((await app.inject({ method: "GET", url: "/api/auth/me", headers: bearerOnly(token) })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/protected/admin", headers: bearerOnly(token) })).statusCode).toBe(200);
  });

  it("no credential, garbage cookie, malformed cookie, empty Bearer → 401 (never 500)", async () => {
    for (const headers of [
      {},
      cookieOnly("not-a-jwt"),
      cookieOnly("%E0%A4%A"), // invalid percent-encoding
      { authorization: "Bearer " },
      { authorization: "Bearer null" }, // what the old frontend sent in local mode
    ]) {
      const res = await app.inject({ method: "GET", url: "/protected/auth", headers });
      expect(res.statusCode, JSON.stringify(headers)).toBe(401);
    }
  });

  it("an explicit Bearer wins over the cookie (no silent fallback to the ambient credential)", async () => {
    const good = await app.inject({
      method: "GET",
      url: "/protected/auth",
      headers: { authorization: `Bearer ${token}`, cookie: "nexus_token=garbage" },
    });
    expect(good.statusCode).toBe(200);
    const bad = await app.inject({
      method: "GET",
      url: "/protected/auth",
      headers: { authorization: "Bearer garbage", cookie: `nexus_token=${token}` },
    });
    expect(bad.statusCode).toBe(401);
  });

  it("a valid cookie of a DISABLED account → 401 (DB state revalidated)", async () => {
    const t = app.jwt.sign({ sub: DISABLED_ID, username: "gone", role: "ADMIN", provider: "local" }, { expiresIn: "1h" });
    expect((await app.inject({ method: "GET", url: "/protected/auth", headers: cookieOnly(t) })).statusCode).toBe(401);
  });

  it("a cookie signed with another secret / another alg → 401", async () => {
    const other = Fastify({ logger: false });
    await other.register(jwt, { secret: "another-secret-0123456789abcdef0123456789abcd" });
    await other.ready();
    const forged = other.jwt.sign({ sub: ADMIN_ID, username: "admin", role: "ADMIN" });
    await other.close();
    expect((await app.inject({ method: "GET", url: "/protected/admin", headers: cookieOnly(forged) })).statusCode).toBe(401);
    const none = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ sub: ADMIN_ID, username: "admin", role: "ADMIN" }),
    ).toString("base64url")}.`;
    expect((await app.inject({ method: "GET", url: "/protected/admin", headers: cookieOnly(none) })).statusCode).toBe(401);
  });
});

describe("INSTALL-2a — logout always clears the cookie", () => {
  it("cookie only → 200 and the cookie is expired with the same attributes (was 401, cookie kept)", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", headers: cookieOnly(token) });
    expect(res.statusCode).toBe(200);
    const sc = setCookieHeader(res);
    expect(sc).toMatch(/nexus_token=;/);
    expect(sc).toMatch(/Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Strict/i);
    expect(sc).toMatch(/Path=\//);
  });

  it("no / invalid credential → still 200 and the cookie is cleared (an expired session must be able to log out)", async () => {
    for (const headers of [{}, cookieOnly("expired-or-garbage")]) {
      const res = await app.inject({ method: "POST", url: "/api/auth/logout", headers });
      expect(res.statusCode).toBe(200);
      expect(setCookieHeader(res)).toMatch(/nexus_token=;/);
    }
  });
});

describe("INSTALL-2a — AUTH_MODE=keycloak: the local cookie opens nothing", () => {
  it("local JWT in the cookie or as Bearer → 401; local login → 403", async () => {
    process.env.AUTH_MODE = "keycloak";
    // Keycloak is not initialised in this test: verifyKeycloakToken() refuses
    // everything, so only the local path could have accepted the token.
    expect((await app.inject({ method: "GET", url: "/protected/auth", headers: cookieOnly(token) })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/protected/auth", headers: bearerOnly(token) })).statusCode).toBe(401);
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin-password-for-tests" },
    });
    expect(login.statusCode).toBe(403);
    expect(setCookieHeader(login)).not.toMatch(/nexus_token=/);
  });
});

describe("INSTALL-2a — Secure attribute (SECURE_COOKIES, default unchanged)", () => {
  async function loginCookie(): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "admin-password-for-tests" },
    });
    return setCookieHeader(res);
  }

  it("SECURE_COOKIES unset → Secure iff NODE_ENV=production (previous behaviour)", async () => {
    delete process.env.SECURE_COOKIES;
    process.env.NODE_ENV = "production";
    expect(await loginCookie()).toMatch(/;\s*Secure/i);
    process.env.NODE_ENV = "development";
    expect(await loginCookie()).not.toMatch(/;\s*Secure/i);
  });

  it("SECURE_COOKIES=false → no Secure even in production (plain-HTTP install)", async () => {
    process.env.NODE_ENV = "production";
    process.env.SECURE_COOKIES = "false";
    expect(await loginCookie()).not.toMatch(/;\s*Secure/i);
  });

  it("SECURE_COOKIES=true → Secure even outside production", async () => {
    process.env.NODE_ENV = "development";
    process.env.SECURE_COOKIES = "true";
    expect(await loginCookie()).toMatch(/;\s*Secure/i);
  });

  it("logout clears with the same Secure attribute as login", async () => {
    process.env.NODE_ENV = "production";
    delete process.env.SECURE_COOKIES;
    const res = await app.inject({ method: "POST", url: "/api/auth/logout" });
    expect(setCookieHeader(res)).toMatch(/;\s*Secure/i);
  });
});

describe("INSTALL-2a — SECURE_COOKIES is validated at boot (no silent fallback)", () => {
  it("true / false (any case, surrounding spaces) / empty / unset → boot OK", () => {
    for (const v of ["true", "false", "TRUE", " False ", "", "   "]) {
      process.env.SECURE_COOKIES = v;
      expect(() => requireValidSecureCookies(), JSON.stringify(v)).not.toThrow();
    }
    delete process.env.SECURE_COOKIES;
    expect(() => requireValidSecureCookies()).not.toThrow();
  });

  it("any other value → boot fails with an explicit message naming the variable and the value", () => {
    for (const v of ["yes", "1", "0", "on", "flase", "true,false"]) {
      process.env.SECURE_COOKIES = v;
      expect(() => requireValidSecureCookies(), v).toThrow(/SECURE_COOKIES must be "true", "false" or empty/);
      expect(() => requireValidSecureCookies(), v).toThrow(JSON.stringify(v));
    }
  });

  it("main() runs the guard before listening", () => {
    const src = readFileSync(join(__dirname, "../../src/index.ts"), "utf8");
    const guard = src.indexOf("requireValidSecureCookies();");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(src.indexOf("app.listen("));
  });
});
