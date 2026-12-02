import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import bcrypt from "bcrypt";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// INSTALL-2c/2d — install token, first-admin setup, end of admin/admin, reset-admin.
// Prisma and the audit log are mocked; the real-DB proofs (race, prod-like DB,
// CLI) are in the INSTALL-2c/2d report.

const db = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    user: { count: vi.fn(async () => 0), findUnique: vi.fn(async () => null), create: vi.fn() },
  };
  return {
    tx,
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    user: { count: vi.fn(async () => 0), findUnique: vi.fn(async () => null), update: vi.fn(async () => ({})), create: vi.fn() },
    setting: { findUnique: vi.fn(async () => ({ key: "x" })), create: vi.fn() },
    alertRule: { create: vi.fn() },
  };
});
const audit = vi.hoisted(() => ({ logAudit: vi.fn(async () => {}) }));
vi.mock("../../src/services/database.js", () => ({ prisma: db }));
vi.mock("../../src/middleware/audit.js", () => audit);

import {
  issueInstallToken, verifyInstallToken, clearInstallToken, hasInstallToken,
  needsSetup, announceInstallToken, createFirstAdmin, neutralizeDefaultAdmin, FIRST_ADMIN_LOCK,
} from "../../src/services/setup.js";
import { passwordRejection } from "../../src/services/password-policy.js";
import { resetLocalAdmin } from "../../src/services/admin-reset.js";
import { parseArgs } from "../../src/cli/reset-admin.js";
import { setupRoutes } from "../../src/routes/setup.js";
import { ensureBuiltinSeed } from "../../src/services/bootstrap-seed.js";

const GOOD = { username: "root-admin", email: "Ops@Example.com", password: "correct horse battery staple" };
const savedMode = process.env.AUTH_MODE;

beforeEach(() => {
  vi.clearAllMocks();
  clearInstallToken();
  process.env.AUTH_MODE = "local";
  db.user.count.mockResolvedValue(0);
  db.tx.user.count.mockResolvedValue(0);
  db.tx.user.findUnique.mockResolvedValue(null);
  db.tx.user.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: "new-admin", ...data }));
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.AUTH_MODE;
  else process.env.AUTH_MODE = savedMode;
});

describe("install token (in memory, SHA-256, constant time)", () => {
  it("24 random bytes base64url, verified, cleared", () => {
    const t = issueInstallToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(issueInstallToken()).not.toBe(t); // regenerated
    const t2 = issueInstallToken();
    expect(verifyInstallToken(t2)).toBe(true);
    expect(verifyInstallToken(t2 + "x")).toBe(false);
    expect(verifyInstallToken("")).toBe(false);
    expect(verifyInstallToken(undefined)).toBe(false);
    clearInstallToken();
    expect(hasInstallToken()).toBe(false);
    expect(verifyInstallToken(t2)).toBe(false);
  });

  it("only the hash is kept (the plaintext is not in the module source)", () => {
    const src = readFileSync(join(__dirname, "../../src/services/setup.ts"), "utf8");
    expect(src).toMatch(/tokenHash = sha256\(token\)/);
    expect(src).toContain("crypto.timingSafeEqual(tokenHash, sha256(candidate))");
  });
});

describe("needsSetup = local auth enabled AND no active local ADMIN", () => {
  it("keycloak only → never (no DB query)", async () => {
    process.env.AUTH_MODE = "keycloak";
    expect(await needsSetup()).toBe(false);
    expect(db.user.count).not.toHaveBeenCalled();
  });

  it("local / both with 0 active local admin → true; ≥1 → false; Keycloak shadow users don't count", async () => {
    for (const mode of ["local", "both"]) {
      process.env.AUTH_MODE = mode;
      db.user.count.mockResolvedValueOnce(0);
      expect(await needsSetup()).toBe(true);
      db.user.count.mockResolvedValueOnce(1);
      expect(await needsSetup()).toBe(false);
    }
    expect(db.user.count).toHaveBeenCalledWith({
      where: { role: "ADMIN", isActive: true, NOT: { username: { startsWith: "kc:" } } },
    });
  });

  it("announceInstallToken prints a token only while setup is needed", async () => {
    const lines: string[] = [];
    await announceInstallToken((l) => lines.push(l));
    expect(lines.join("\n")).toMatch(/FIRST-RUN SETUP[\s\S]*║ {4}[A-Za-z0-9_-]{32}/);
    expect(hasInstallToken()).toBe(true);

    lines.length = 0;
    process.env.AUTH_MODE = "keycloak";
    await announceInstallToken((l) => lines.push(l));
    expect(lines).toEqual([]);
    expect(hasInstallToken()).toBe(false);
  });
});

describe("createFirstAdmin — token first, policy, serialized recount", () => {
  it("wrong token → INVALID_TOKEN before ANY other check (no DB, no hashing), audited", async () => {
    issueInstallToken();
    const hashSpy = vi.spyOn(bcrypt, "hash");
    const res = await createFirstAdmin({ ...GOOD, password: "x", token: "wrong" });
    expect(res).toEqual({ ok: false, code: "INVALID_TOKEN" });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.user.count).not.toHaveBeenCalled();
    expect(hashSpy).not.toHaveBeenCalled();
    hashSpy.mockRestore();
    await new Promise((r) => setTimeout(r, 10));
    expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "SECURITY_ALERT", details: { event: "setup_invalid_token" } }));
  });

  it("no token in memory: setup still needed → INVALID_TOKEN; setup done → ADMIN_EXISTS", async () => {
    db.user.count.mockResolvedValueOnce(0);
    expect(await createFirstAdmin({ ...GOOD, token: "anything" })).toEqual({ ok: false, code: "INVALID_TOKEN" });
    db.user.count.mockResolvedValueOnce(1);
    expect(await createFirstAdmin({ ...GOOD, token: "anything" })).toEqual({ ok: false, code: "ADMIN_EXISTS" });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("weak password → WEAK_PASSWORD, no transaction", async () => {
    const token = issueInstallToken();
    const res = await createFirstAdmin({ ...GOOD, password: "short", token });
    expect(res).toMatchObject({ ok: false, code: "WEAK_PASSWORD" });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(hasInstallToken()).toBe(true);
  });

  it("an active admin already exists (recounted under the advisory lock) → ADMIN_EXISTS, token kept", async () => {
    const token = issueInstallToken();
    db.tx.user.count.mockResolvedValue(1);
    expect(await createFirstAdmin({ ...GOOD, token })).toEqual({ ok: false, code: "ADMIN_EXISTS" });
    expect(db.tx.user.create).not.toHaveBeenCalled();
  });

  it("success → advisory lock THEN recount THEN create (ADMIN, bcrypt cost 12), token cleared, audited", async () => {
    const token = issueInstallToken();
    const res = await createFirstAdmin({ ...GOOD, token }, "203.0.113.5");
    expect(res).toEqual({ ok: true, user: { id: "new-admin", username: "root-admin", email: "ops@example.com", role: "ADMIN" } });
    const lockOrder = db.tx.$executeRaw.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(db.tx.user.count.mock.invocationCallOrder[0]);
    expect(db.tx.user.count.mock.invocationCallOrder[0]).toBeLessThan(db.tx.user.create.mock.invocationCallOrder[0]);
    expect(db.tx.$executeRaw.mock.calls[0].slice(1)).toEqual([FIRST_ADMIN_LOCK]);
    const created = db.tx.user.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ role: "ADMIN", isActive: true, username: "root-admin", email: "ops@example.com" });
    expect(String(created.password)).toMatch(/^\$2b\$12\$/);
    expect(await bcrypt.compare(GOOD.password, created.password)).toBe(true);
    expect(hasInstallToken()).toBe(false);
    expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "USER_CREATE", details: expect.objectContaining({ via: "setup" }) }));
  });
});

describe("routes /api/setup/*", () => {
  async function makeApp() {
    const app = Fastify({ logger: false });
    await app.register(cookie, { secret: "c".repeat(48) });
    await app.register(jwt, { secret: "j".repeat(48) });
    await app.register(rateLimit, { max: 300, timeWindow: "1 minute" });
    await app.register(setupRoutes);
    await app.ready();
    return app;
  }

  it("keycloak only → both routes 404", async () => {
    process.env.AUTH_MODE = "keycloak";
    const app = await makeApp();
    expect((await app.inject({ method: "GET", url: "/api/setup/status" })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/setup/admin", payload: { ...GOOD, token: "x" } })).statusCode).toBe(404);
    await app.close();
  });

  it("GET /api/setup/status is public and returns ONLY needsSetup", async () => {
    const app = await makeApp();
    const res = await app.inject({ method: "GET", url: "/api/setup/status" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsSetup: true });
    await app.close();
  });

  it("POST with the token → 201 + httpOnly session cookie; second call → ADMIN_EXISTS", async () => {
    const app = await makeApp();
    const token = issueInstallToken();
    const res = await app.inject({ method: "POST", url: "/api/setup/admin", payload: { ...GOOD, token } });
    expect(res.statusCode).toBe(201);
    expect(String(res.headers["set-cookie"])).toMatch(/nexus_token=[^;]+;.*HttpOnly.*SameSite=Strict/i);
    // Token consumed; once an admin exists the answer is ADMIN_EXISTS (public state).
    db.user.count.mockResolvedValue(1);
    const again = await app.inject({ method: "POST", url: "/api/setup/admin", payload: { ...GOOD, token } });
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("ADMIN_EXISTS");
    await app.close();
  });

  it("wrong token → 403 INVALID_TOKEN even with a weak password (token checked first)", async () => {
    const app = await makeApp();
    issueInstallToken();
    const res = await app.inject({ method: "POST", url: "/api/setup/admin", payload: { ...GOOD, password: "x", token: "nope" } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: "Invalid install token (see the backend logs)", code: "INVALID_TOKEN" });
    await app.close();
  });

  it("rate limit: 5 attempts per 15 min, the 6th → 429", async () => {
    const app = await makeApp();
    issueInstallToken();
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) {
      codes.push((await app.inject({ method: "POST", url: "/api/setup/admin", payload: { ...GOOD, token: "nope" } })).statusCode);
    }
    expect(codes).toEqual([403, 403, 403, 403, 403, 429]);
    await app.close();
  });
});

describe("option B — legacy admin/admin neutralized at startup", () => {
  let defaultHash: string;
  beforeAll(async () => {
    defaultHash = await bcrypt.hash("admin", 4);
  });

  for (const isActive of [true, false]) {
    it(`admin/admin ${isActive ? "ACTIVE" : "already disabled (prod case)"} → disabled AND random hash, audited`, async () => {
      db.user.findUnique.mockResolvedValueOnce({ id: "a1", password: defaultHash, isActive });
      expect(await neutralizeDefaultAdmin()).toBe(true);
      const data = db.user.update.mock.calls[0][0].data;
      expect(data.isActive).toBe(false);
      expect(data.password).not.toBe(defaultHash);
      expect(await bcrypt.compare("admin", data.password)).toBe(false);
      expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({
        action: "SECURITY_ALERT", resourceId: "a1", details: { event: "default_admin_neutralized", wasActive: isActive },
      }));
    });
  }

  it("an 'admin' account with a real password is left untouched; no 'admin' → nothing", async () => {
    db.user.findUnique.mockResolvedValueOnce({ id: "a1", password: await bcrypt.hash("a-real-password-123", 4), isActive: true });
    expect(await neutralizeDefaultAdmin()).toBe(false);
    db.user.findUnique.mockResolvedValueOnce(null);
    expect(await neutralizeDefaultAdmin()).toBe(false);
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("the builtin seed no longer creates any account", async () => {
    await ensureBuiltinSeed();
    expect(db.user.create).not.toHaveBeenCalled();
    const src = readFileSync(join(__dirname, "../../src/services/bootstrap-seed.ts"), "utf8");
    expect(src).not.toMatch(/bcrypt|user\.create/);
  });

  it("main(): seed → neutralize (fatal only with local auth) → token announcement", () => {
    const src = readFileSync(join(__dirname, "../../src/index.ts"), "utf8");
    const seed = src.indexOf("await ensureBuiltinSeed()");
    const neutralize = src.indexOf("await neutralizeDefaultAdmin()");
    const announce = src.indexOf("await announceInstallToken()");
    expect(seed).toBeGreaterThan(-1);
    expect(neutralize).toBeGreaterThan(seed);
    expect(announce).toBeGreaterThan(neutralize);
    expect(src.slice(neutralize, announce)).toContain("if (isLocalAuthEnabled()) throw err;");
  });
});

describe("password policy", () => {
  it("≥ 12 chars, blocklist, repeated char, not containing the username", () => {
    expect(passwordRejection("short-pass1")).toMatch(/at least 12/);
    expect(passwordRejection("Password1234")).toMatch(/too common/);
    expect(passwordRejection("AdminAdmin123")).toMatch(/too common/);
    expect(passwordRejection("aaaaaaaaaaaaaaa")).toMatch(/repeated/);
    expect(passwordRejection("x-root-admin-2026!", { username: "root-admin" })).toMatch(/username/);
    expect(passwordRejection("x".repeat(257))).toMatch(/at most/);
    expect(passwordRejection("correct horse battery staple")).toBeNull();
  });
});

describe("reset-admin CLI", () => {
  it("refuses a password on the command line, in every spelling", () => {
    for (const a of [["--password", "x"], ["--password=x"], ["-p", "x"], ["--pass", "x"], ["--pwd=x"]]) {
      expect(parseArgs(a), a.join(" ")).toMatchObject({ error: expect.stringMatching(/command line/) });
    }
    expect(parseArgs(["--bogus"])).toEqual({ error: "Unknown argument: --bogus" });
    expect(parseArgs([])).toEqual({ username: "admin", generate: false, force: false });
    expect(parseArgs(["--username", "ops", "--generate", "--force"])).toEqual({ username: "ops", generate: true, force: true });
  });

  it("resets an existing (locked, disabled) account: password, ADMIN, re-enabled, the 4 lockout fields cleared, audited", async () => {
    db.user.findUnique.mockResolvedValueOnce({
      id: "u1", role: "OPERATOR", isActive: false, lockedUntil: new Date(Date.now() + 3600e3), failedLoginCount: 10,
    });
    const res = await resetLocalAdmin({ username: "admin", password: "correct horse battery staple" });
    expect(res).toEqual({ ok: true, action: "reset", userId: "u1", reactivated: true, wasLocked: true });
    const data = db.user.update.mock.calls[0][0].data;
    expect(data).toMatchObject({
      role: "ADMIN", isActive: true, failedLoginCount: 0, lockedUntil: null, lockoutLevel: 0, lastFailedLoginAt: null,
    });
    expect(await bcrypt.compare("correct horse battery staple", data.password)).toBe(true);
    expect(audit.logAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: "USER_PASSWORD_RESET", details: expect.objectContaining({ via: "cli:reset-admin", wasLocked: true, reactivated: true }),
    }));
  });

  it("creates the account when missing; rejects weak passwords and Keycloak shadow usernames", async () => {
    db.user.findUnique.mockResolvedValue(null);
    db.user.create.mockResolvedValueOnce({ id: "u2" });
    expect(await resetLocalAdmin({ username: "ops", password: "correct horse battery staple" })).toMatchObject({ ok: true, action: "created" });
    expect(db.user.create.mock.calls[0][0].data).toMatchObject({ username: "ops", email: "ops@nexus.local", role: "ADMIN", isActive: true });
    expect(await resetLocalAdmin({ username: "ops", password: "admin" })).toMatchObject({ ok: false });
    expect(await resetLocalAdmin({ username: "kc:alice", password: "correct horse battery staple" })).toMatchObject({ ok: false });
  });

  it("keeps the 2e reminder (tokenVersion) where the reset happens", () => {
    const src = readFileSync(join(__dirname, "../../src/services/admin-reset.ts"), "utf8");
    expect(src).toMatch(/TODO\(INSTALL-2e\)[\s\S]*tokenVersion/);
  });
});
