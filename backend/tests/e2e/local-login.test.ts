import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import bcrypt from "bcrypt";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-2b-2 — local login lockout: decision logic, uniform refusal, audit
// reasons, success undo. The SQL itself (atomic reservation, 20 concurrent
// attempts, doubling, 24 h decay) is proven on a real PostgreSQL (see the
// INSTALL-2b-2 report); here Prisma is mocked.

const state = vi.hoisted(() => ({
  reservation: null as null | Record<string, unknown>,
  classify: null as null | Record<string, unknown>,
}));
const db = vi.hoisted(() => ({
  $queryRaw: vi.fn(async () => (state.reservation ? [state.reservation] : [])),
  user: {
    findUnique: vi.fn(async () => state.classify),
    update: vi.fn(async () => ({})),
  },
}));
const audit = vi.hoisted(() => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));
vi.mock("../../src/middleware/audit.js", () => audit);

import { attemptLocalLogin } from "../../src/services/local-login.js";
import { authRoutes } from "../../src/routes/auth.js";
import { waitFor } from "../helpers/wait-for.js";

// CI: this file runs real processes / bcrypt / real timers, several seconds on a
// loaded runner — an explicit generous timeout (the default 5 s is a hang guard,
// not a performance budget).
vi.setConfig({ testTimeout: 30_000 });

let REAL_HASH: string;
const PREV_FAIL = new Date("2026-12-01T10:00:00Z");

beforeAll(async () => {
  REAL_HASH = await bcrypt.hash("right-password", 12);
});

beforeEach(() => {
  vi.clearAllMocks();
  state.reservation = null;
  state.classify = null;
});

function reserved(over: Record<string, unknown> = {}) {
  return {
    id: "u1", username: "alice", email: "a@x", role: "ADMIN", password: REAL_HASH,
    failedLoginCount: 1, lockedUntil: null, lockoutLevel: 0,
    prevLastFailedLoginAt: PREV_FAIL, baseLockoutLevel: 0, ...over,
  };
}

const auditDetails = () => (audit.logAudit.mock.calls.at(-1)?.[0] as { action: string; details: Record<string, unknown> });

describe("INSTALL-2b-2 — every refusal does the same work (one bcrypt.compare at cost 12)", () => {
  const cases: [string, () => void, string, boolean][] = [
    ["unknown account", () => { state.classify = null; }, "UNKNOWN_ACCOUNT", false],
    ["inactive account", () => { state.classify = { id: "u1", isActive: false, lockedUntil: null }; }, "INACTIVE_ACCOUNT", false],
    ["locked account", () => { state.classify = { id: "u1", isActive: true, lockedUntil: new Date(Date.now() + 9e5) }; }, "ACCOUNT_LOCKED", false],
    ["wrong password", () => { state.reservation = reserved(); }, "WRONG_PASSWORD", true],
  ];

  for (const [label, setup, reason, realHashUsed] of cases) {
    it(`${label} → { ok: false }, one compare (${realHashUsed ? "real" : "dummy"} hash), audit reason ${reason}`, async () => {
      setup();
      const spy = vi.spyOn(bcrypt, "compare");
      const res = await attemptLocalLogin("alice", "wrong-password", "203.0.113.9");
      expect(res).toEqual({ ok: false });
      expect(spy).toHaveBeenCalledTimes(1);
      const hash = String(spy.mock.calls[0][1]);
      expect(hash.startsWith("$2b$12$")).toBe(true); // same cost as real hashes
      expect(hash === REAL_HASH).toBe(realHashUsed);
      spy.mockRestore();
      await waitFor(`the LOGIN_FAILED audit (${reason})`, () => {
        expect(auditDetails().action).toBe("LOGIN_FAILED");
        expect(auditDetails().details).toMatchObject({ provider: "local", reason });
      });
    });
  }

  it("a locked account NEVER compares the password against its real hash, even if it is correct", async () => {
    state.classify = { id: "u1", isActive: true, lockedUntil: new Date(Date.now() + 9e5) };
    const spy = vi.spyOn(bcrypt, "compare");
    expect(await attemptLocalLogin("alice", "right-password")).toEqual({ ok: false });
    expect(spy.mock.calls.every((c) => c[1] !== REAL_HASH)).toBe(true);
    spy.mockRestore();
  });

  it("the threshold failure audits the lock it set (count, level, lockedUntil)", async () => {
    const until = new Date(Date.now() + 15 * 60_000);
    state.reservation = reserved({ failedLoginCount: 5, lockedUntil: until, lockoutLevel: 1 });
    await attemptLocalLogin("alice", "nope");
    await waitFor("the audit of the lock set by the threshold failure", () =>
      expect(auditDetails().details).toMatchObject({
        reason: "WRONG_PASSWORD", failedLoginCount: 5, lockoutLevel: 1, lockedUntil: until.toISOString(),
      }));
  });
});

describe("INSTALL-2b-2 — a failing audit write never becomes an unhandled rejection", () => {
  it("logAudit rejecting (DB down) on every refusal path → caught and logged, login still answers", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (r: unknown) => unhandled.push(r);
    process.on("unhandledRejection", onUnhandled);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    audit.logAudit.mockRejectedValue(new Error("db down"));
    try {
      state.reservation = reserved(); // wrong password path (direct audit call)
      expect(await attemptLocalLogin("alice", "wrong")).toEqual({ ok: false });
      state.reservation = null; // unknown account path (classify → audit)
      state.classify = null;
      expect(await attemptLocalLogin("alice", "wrong")).toEqual({ ok: false });
      const failedAudits = () => errSpy.mock.calls.filter((c) => String(c[0]).includes("[Auth] login audit failed"));
      await waitFor("both audit-write failures caught and logged", () => failedAudits().length === 2);
      expect(unhandled).toEqual([]);
      expect(failedAudits()).toHaveLength(2);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      audit.logAudit.mockReset();
      audit.logAudit.mockImplementation(async () => {});
      errSpy.mockRestore();
    }
  });
});

describe("INSTALL-2b-2 — success undoes the pessimistic reservation", () => {
  it("resets the count, lifts the lock, restores the level and the last REAL failure time", async () => {
    // Correct password on the 5th attempt: the reservation had set a lock and level 2.
    state.reservation = reserved({ failedLoginCount: 5, lockedUntil: new Date(Date.now() + 9e5), lockoutLevel: 2, baseLockoutLevel: 1 });
    const res = await attemptLocalLogin("alice", "right-password");
    expect(res).toEqual({ ok: true, user: { id: "u1", username: "alice", email: "a@x", role: "ADMIN" } });
    expect(db.user.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: expect.objectContaining({
        failedLoginCount: 0,
        lockedUntil: null,
        lockoutLevel: 1,
        lastFailedLoginAt: PREV_FAIL,
      }),
    });
    expect(audit.logAudit).not.toHaveBeenCalled(); // LOGIN is audited by the route
  });
});

describe("INSTALL-2b-2 — the HTTP response does not reveal existence or lock", () => {
  async function login() {
    const app = Fastify({ logger: false });
    await app.register(cookie, { secret: "x".repeat(48) });
    await app.register(jwt, { secret: "y".repeat(48) });
    await app.register(authRoutes);
    await app.ready();
    const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password: "wrong" } });
    await app.close();
    return { status: res.statusCode, body: res.body, cookie: res.headers["set-cookie"] };
  }

  it("unknown, inactive, locked and wrong password → byte-identical 401 response, no cookie", async () => {
    process.env.AUTH_MODE = "local";
    const out: unknown[] = [];
    state.classify = null;
    out.push(await login());
    state.classify = { id: "u1", isActive: false, lockedUntil: null };
    out.push(await login());
    state.classify = { id: "u1", isActive: true, lockedUntil: new Date(Date.now() + 9e5) };
    out.push(await login());
    state.classify = null;
    state.reservation = reserved();
    out.push(await login());
    for (const o of out) expect(o).toEqual({ status: 401, body: '{"error":"Invalid credentials"}', cookie: undefined });
  });
});

describe("INSTALL-2b-2 — invariants (structural)", () => {
  const svc = readFileSync(join(__dirname, "../../src/services/local-login.ts"), "utf8");

  it("the attempt is reserved by ONE statement: row lock + UPDATE … RETURNING (no read-then-write)", () => {
    expect(svc).toMatch(/FOR UPDATE[\s\S]*UPDATE "User" u SET[\s\S]*"failedLoginCount" = calc\.nc[\s\S]*"lockedUntil" = CASE[\s\S]*RETURNING/);
    // The counter is never incremented from application code.
    expect(svc).not.toMatch(/failedLoginCount:\s*\{\s*increment/);
    expect(svc).not.toMatch(/failedLoginCount:\s*[a-zA-Z_.]+\s*\+\s*1/);
  });

  it("a locked row matches nothing (attempts during a lock do not extend it)", () => {
    expect(svc).toContain('WHERE u."id" = calc."id" AND (calc.lu IS NULL OR calc.lu <= now())');
  });

  it("lockout never touches Keycloak: neither the HTTP middleware nor the WebSocket read it", () => {
    for (const f of ["../../src/middleware/auth.ts", "../../src/websocket/server.ts", "../../src/services/keycloak.ts"]) {
      const src = readFileSync(join(__dirname, f), "utf8");
      expect(src, f).not.toMatch(/lockedUntil|failedLoginCount|lockoutLevel/);
    }
  });

  it("the reset-admin CLI (INSTALL-2d) lifts the lockout (the four fields)", () => {
    const reset = readFileSync(join(__dirname, "../../src/services/admin-reset.ts"), "utf8");
    expect(reset).toMatch(/failedLoginCount: 0,\s*lockedUntil: null,\s*lockoutLevel: 0,\s*lastFailedLoginAt: null,/);
  });
});
