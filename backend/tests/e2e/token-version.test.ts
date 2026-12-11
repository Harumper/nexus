import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import bcrypt from "bcrypt";
import { EventEmitter } from "node:events";

// INSTALL-2e — tokenVersion (session generation) + self-service password change.
// Real routes and middleware; Prisma mocked WITH STATE (tokenVersion really moves).

type Row = {
  id: string; username: string; email: string; password: string; role: string;
  isActive: boolean; tokenVersion: number; failedLoginCount: number;
};
const rows = vi.hoisted(() => new Map<string, Row>());
const reserveCalls = vi.hoisted(() => ({ n: 0, lastKey: null as unknown }));

vi.mock("../../src/services/database.js", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; username?: string } }) => {
        const r = [...rows.values()].find((x) => (where.id ? x.id === where.id : x.username === where.username));
        return r ? { ...r } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        [...rows.values()].filter((r) => where.id.in.includes(r.id)).map((r) => ({ ...r }))),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = rows.get(where.id)!;
        for (const [k, v] of Object.entries(data)) {
          if (v && typeof v === "object" && "increment" in (v as object)) {
            (r as Record<string, unknown>)[k] = ((r as Record<string, unknown>)[k] as number) + (v as { increment: number }).increment;
          } else (r as Record<string, unknown>)[k] = v;
        }
        return { ...r };
      }),
      upsert: vi.fn(async () => ({})),
    },
    // Lockout reservation (local-login.ts): account by nested Prisma.sql key.
    $queryRaw: vi.fn(async (_s: unknown, ...values: unknown[]) => {
      reserveCalls.n++;
      const flat = values.flatMap((v) => ((v as { values?: unknown[] })?.values ?? [v]));
      reserveCalls.lastKey = flat;
      const r = [...rows.values()].find((x) => x.isActive && (flat.includes(x.username) || flat.includes(x.id)));
      if (!r) return [];
      r.failedLoginCount++;
      return [{ ...r, lockedUntil: null, lockoutLevel: 0, prevLastFailedLoginAt: null, baseLockoutLevel: 0 }];
    }),
  },
}));
const audit = vi.hoisted(() => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("../../src/middleware/audit.js", () => audit);

import { authRoutes } from "../../src/routes/auth.js";
import { requireAuth } from "../../src/middleware/auth.js";
import { tokenVersionOf } from "../../src/services/token-version.js";
import { waitFor } from "../helpers/wait-for.js";
import {
  addDashboardClient,
  closeLocalDashboardSessions,
  revalidateLocalDashboardSessions,
  getDashboardClientCount,
} from "../../src/websocket/dashboard.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

const SECRET = "install2e-test-secret-0123456789abcdef0123456789";
const PW = "first strong passphrase 1";
let app: FastifyInstance;

async function makeApp() {
  const a = Fastify({ logger: false });
  await a.register(cookie, { secret: SECRET });
  await a.register(jwt, { secret: SECRET, verify: { algorithms: ["HS256"] }, sign: { algorithm: "HS256" } });
  await a.register(authRoutes);
  a.get("/protected", { preHandler: [requireAuth] }, async () => ({ ok: true }));
  await a.ready();
  return a;
}

const cookieOf = (res: { headers: Record<string, unknown> }) =>
  String(res.headers["set-cookie"] ?? "").match(/nexus_token=([^;]*)/)?.[1] ?? "";
const claims = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString());
const get = (t: string) => app.inject({ method: "GET", url: "/protected", headers: { cookie: `nexus_token=${t}` } });
const login = async (password = PW) =>
  cookieOf(await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password } }));

beforeAll(async () => {
  process.env.AUTH_MODE = "local";
  app = await makeApp();
});

beforeEach(async () => {
  vi.clearAllMocks();
  reserveCalls.n = 0;
  rows.clear();
  rows.set("u1", {
    id: "u1", username: "alice", email: "a@x", password: await bcrypt.hash(PW, 4), role: "ADMIN",
    isActive: true, tokenVersion: 0, failedLoginCount: 0,
  });
  rows.set("kc1", {
    id: "kc1", username: "kc:bob", email: "b@x", password: "random", role: "ADMIN",
    isActive: true, tokenVersion: 0, failedLoginCount: 0,
  });
});

describe("tokenVersion in the JWT", () => {
  it("tokenVersionOf: missing / non-integer → 0 (pre-2e tokens), integer → itself", () => {
    expect(tokenVersionOf({})).toBe(0);
    expect(tokenVersionOf({ tv: "3" })).toBe(0);
    expect(tokenVersionOf({ tv: 1.5 })).toBe(0);
    expect(tokenVersionOf({ tv: 4 })).toBe(4);
  });

  it("login issues tv = User.tokenVersion", async () => {
    rows.get("u1")!.tokenVersion = 7;
    expect(claims(await login()).tv).toBe(7);
  });

  it("a JWT WITHOUT tv stays valid while the DB version is 0, refused once it moves", async () => {
    const legacy = app.jwt.sign({ sub: "u1", username: "alice", role: "ADMIN", provider: "local" });
    expect((await get(legacy)).statusCode).toBe(200);
    rows.get("u1")!.tokenVersion = 1;
    expect((await get(legacy)).statusCode).toBe(401);
  });

  it("tv mismatch → 401, match → 200", async () => {
    const t = await login();
    expect((await get(t)).statusCode).toBe(200);
    rows.get("u1")!.tokenVersion++;
    expect((await get(t)).statusCode).toBe(401);
  });
});

describe("logout revokes every local session of the account", () => {
  it("an old cookie copied before logout → 401; a second session of the same account → 401 too", async () => {
    const s1 = await login();
    const s2 = await login();
    const res = await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: `nexus_token=${s1}` } });
    expect(res.statusCode).toBe(200);
    expect(rows.get("u1")!.tokenVersion).toBe(1);
    expect((await get(s1)).statusCode).toBe(401);
    expect((await get(s2)).statusCode).toBe(401);
    expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "LOGOUT", details: { provider: "local", revokedAllLocalSessions: true },
    }));
    expect(claims(await login()).tv).toBe(1); // a new login works
  });

  it("logout without a valid session only clears the cookie (no bump)", async () => {
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie: "nexus_token=garbage" } });
    expect(rows.get("u1")!.tokenVersion).toBe(0);
  });
});

describe("POST /api/auth/change-password", () => {
  const change = (t: string, body: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/auth/change-password", headers: { cookie: `nexus_token=${t}` }, payload: body });

  it("requires a session", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/change-password", payload: { currentPassword: PW, newPassword: "x" } });
    expect(res.statusCode).toBe(401);
  });

  it("kc:… account → 403 NOT_LOCAL_ACCOUNT (Keycloak-managed)", async () => {
    const t = app.jwt.sign({ sub: "kc1", username: "kc:bob", role: "ADMIN", provider: "local", tv: 0 });
    const res = await change(t, { currentPassword: "x", newPassword: "another strong passphrase" });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("NOT_LOCAL_ACCOUNT");
  });

  it("weak or unchanged new password → 400, and NO lockout attempt consumed", async () => {
    const t = await login();
    const before = reserveCalls.n;
    expect((await change(t, { currentPassword: PW, newPassword: "short" })).json().code).toBe("WEAK_PASSWORD");
    expect((await change(t, { currentPassword: PW, newPassword: PW })).json().code).toBe("SAME_PASSWORD");
    expect(reserveCalls.n).toBe(before);
  });

  it("wrong current password → 403 (not 401: the session stays), counted by the lockout reservation by ID", async () => {
    const t = await login();
    const res = await change(t, { currentPassword: "wrong one", newPassword: "another strong passphrase" });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe("INVALID_CURRENT_PASSWORD");
    expect(reserveCalls.lastKey).toContain("u1"); // keyed by account id, same SQL as the login
    await waitFor("the LOGIN_FAILED audit of the change-password attempt", () => expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "LOGIN_FAILED", details: expect.objectContaining({ context: "change-password", reason: "WRONG_PASSWORD" }),
    })));
    expect((await get(t)).statusCode).toBe(200);
  });

  it("success: other sessions → 401, the caller gets a fresh cookie and stays signed in, audited", async () => {
    const s1 = await login();
    const s2 = await login();
    const res = await change(s1, { currentPassword: PW, newPassword: "another strong passphrase" });
    expect(res.statusCode).toBe(200);
    const fresh = cookieOf(res);
    expect(claims(fresh).tv).toBe(1);
    expect(String(res.headers["set-cookie"])).toMatch(/HttpOnly.*SameSite=Strict/i);
    expect((await get(s2)).statusCode).toBe(401); // other session cut
    expect((await get(s1)).statusCode).toBe(401); // the old cookie itself is stale…
    expect((await get(fresh)).statusCode).toBe(200); // …but the re-issued one works
    expect(await bcrypt.compare("another strong passphrase", rows.get("u1")!.password)).toBe(true);
    expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "USER_PASSWORD_CHANGE" }));
    expect(await login(PW)).toBe(""); // old password refused
  });
});

describe("dashboard WebSockets of a revoked account are closed", () => {
  function fakeWs() {
    const ws = Object.assign(new EventEmitter(), {
      readyState: 1, OPEN: 1, closed: null as null | number,
      send: vi.fn(),
      close(code: number) { this.closed = code; this.emit("close"); },
    });
    return ws;
  }

  it("in-process bump: closes the account's sockets with an older tv, keeps the others", () => {
    const a1 = fakeWs(), a2 = fakeWs(), other = fakeWs(), kc = fakeWs();
    addDashboardClient(a1 as never, undefined, { userId: "u1", tv: 0 });
    addDashboardClient(a2 as never, undefined, { userId: "u1", tv: 0 });
    addDashboardClient(other as never, undefined, { userId: "u2", tv: 0 });
    addDashboardClient(kc as never); // Keycloak socket: not tracked
    const before = getDashboardClientCount();
    expect(closeLocalDashboardSessions("u1", 1)).toBe(2);
    expect(a1.closed).toBe(4001);
    expect(a2.closed).toBe(4001);
    expect(other.closed).toBeNull();
    expect(kc.closed).toBeNull();
    expect(getDashboardClientCount()).toBe(before - 2);
    other.close(1000); kc.close(1000);
  });

  it("out-of-process change (reset-admin CLI): the periodic revalidation closes stale sockets", async () => {
    const s = fakeWs(), ok = fakeWs();
    addDashboardClient(s as never, undefined, { userId: "u1", tv: 0 });
    addDashboardClient(ok as never, undefined, { userId: "kc1", tv: 0 });
    rows.get("u1")!.tokenVersion = 3; // bumped by another process
    expect(await revalidateLocalDashboardSessions()).toBe(1);
    expect(s.closed).toBe(4001);
    expect(ok.closed).toBeNull();
    rows.get("kc1")!.isActive = false; // disabled from the DB
    expect(await revalidateLocalDashboardSessions()).toBe(1);
    expect(ok.closed).toBe(4001);
  });
});
