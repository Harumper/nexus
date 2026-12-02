// INSTALL-2b-2 — local (username/password) login with a per-account lockout.
//
// Lockout model (same as CentralDispatch): every LOCKOUT_THRESHOLD-th consecutive
// failure locks the account for LOCKOUT_BASE_S × 2^(level-1), capped at
// LOCKOUT_MAX_S (15 min, 30 min, 1 h, … 24 h). Attempts during a lock do NOT
// extend it. A successful login resets failedLoginCount and lifts the lock;
// 24 h without a failure (lastFailedLoginAt) also forgets the count AND the
// level, so the doubling restarts from 15 min.
//
// ATOMICITY: the attempt is RESERVED by one SQL statement (reserveAttempt) BEFORE
// the password is checked: it increments failedLoginCount (pessimistically — a
// success undoes it) and sets lockedUntil on the threshold, in the same UPDATE …
// RETURNING, under the row lock. A locked row matches nothing, so concurrent
// attempts beyond the limit never compare the password against the account's
// hash. There is no read-then-write anywhere on these columns.
//
// UNIFORM RESPONSE: unknown account, inactive account, locked account and wrong
// password all produce the same result for the caller (same status, same body)
// after the same amount of work — exactly one bcrypt.compare at cost 12 (against
// a dummy hash when the real one must not be used). The real reason only goes to
// the audit log.
//
// SCOPE: local auth only. Keycloak sessions never read these columns, and an
// existing local session is not revoked by a lock (an attacker can lock an
// account by failing 5 times — accepted, like CentralDispatch — but cannot log
// its owner out).
//
// INSTALL-2d: the reset-admin CLI lifts the lockout of the account it resets
// (failedLoginCount=0, lockedUntil=NULL, lockoutLevel=0, lastFailedLoginAt=NULL —
// services/admin-reset.ts), so a locked-out admin can always be recovered.

import bcrypt from "bcrypt";
import { Prisma } from "@prisma/client";
import { prisma } from "./database.js";
import { logAudit } from "../middleware/audit.js";

export const LOCKOUT_THRESHOLD = 5;
export const LOCKOUT_BASE_S = 15 * 60;
export const LOCKOUT_MAX_S = 24 * 60 * 60;
export const FAILURE_MEMORY_S = 24 * 60 * 60;

// bcrypt hash (cost 12, same as real account hashes) of a throwaway string: used
// to spend the same CPU time when the account's real hash must not be compared.
const DUMMY_HASH = "$2b$12$XCFZZzGNhzPYJWKkrJouMuMKjgWMfaagF84l9wQ7N81r8e4vdLGBC";

export type LoginFailureReason = "UNKNOWN_ACCOUNT" | "INACTIVE_ACCOUNT" | "ACCOUNT_LOCKED" | "WRONG_PASSWORD";

export type LocalLoginResult =
  | { ok: true; user: { id: string; username: string; email: string; role: string; tokenVersion: number } }
  | { ok: false };

// Which account the password is checked for: by username (login) or by id
// (change-password, the caller is already authenticated).
export type AccountKey = { username: string } | { id: string };
// Where the check comes from (audit only).
export type CheckContext = "login" | "change-password";

interface Reservation {
  id: string;
  username: string;
  email: string;
  role: string;
  password: string;
  tokenVersion: number;
  failedLoginCount: number;
  lockedUntil: Date | null;
  lockoutLevel: number;
  prevLastFailedLoginAt: Date | null;
  // Level before this attempt (after the 24 h decay): restored on success, so a
  // correct password on a threshold attempt does not raise the level.
  baseLockoutLevel: number;
}

// One atomic statement: lock the row, compute the new counters from its CURRENT
// values, write them, return them. Returns null when the account is unknown,
// inactive, or currently locked (no row updated).
async function reserveAttempt(key: AccountKey): Promise<Reservation | null> {
  const match = "id" in key ? Prisma.sql`"id" = ${key.id}` : Prisma.sql`"username" = ${key.username}`;
  const rows = await prisma.$queryRaw<Reservation[]>`
    WITH prev AS (
      SELECT "id", "failedLoginCount" AS c, "lockoutLevel" AS l, "lastFailedLoginAt" AS f, "lockedUntil" AS lu,
             ("lastFailedLoginAt" IS NULL
              OR "lastFailedLoginAt" < now() - make_interval(secs => ${FAILURE_MEMORY_S}::double precision)) AS decayed
      FROM "User"
      WHERE ${match} AND "isActive" = true
      FOR UPDATE
    ), calc AS (
      SELECT "id", f, lu,
             (CASE WHEN decayed THEN 0 ELSE c END) + 1 AS nc,
             CASE WHEN decayed THEN 0 ELSE l END AS bl
      FROM prev
    )
    UPDATE "User" u SET
      "failedLoginCount" = calc.nc,
      "lockoutLevel" = calc.bl + CASE WHEN calc.nc % ${LOCKOUT_THRESHOLD}::int = 0 THEN 1 ELSE 0 END,
      "lockedUntil" = CASE WHEN calc.nc % ${LOCKOUT_THRESHOLD}::int = 0
        THEN now() + LEAST(
          make_interval(secs => ${LOCKOUT_BASE_S}::double precision * power(2, calc.bl)),
          make_interval(secs => ${LOCKOUT_MAX_S}::double precision))
        ELSE NULL END,
      "lastFailedLoginAt" = now()
    FROM calc
    WHERE u."id" = calc."id" AND (calc.lu IS NULL OR calc.lu <= now())
    RETURNING u."id", u."username", u."email", u."role"::text AS "role", u."password", u."tokenVersion",
              u."failedLoginCount", u."lockedUntil", u."lockoutLevel",
              calc.f AS "prevLastFailedLoginAt", calc.bl::int AS "baseLockoutLevel"`;
  return rows[0] ?? null;
}

// Audit only (the decision is already taken): why did a non-reserved attempt fail?
async function classifyRejected(key: AccountKey): Promise<{ reason: LoginFailureReason; userId?: string; lockedUntil?: Date | null }> {
  const u = await prisma.user.findUnique({
    where: "id" in key ? { id: key.id } : { username: key.username },
    select: { id: true, isActive: true, lockedUntil: true },
  });
  if (!u) return { reason: "UNKNOWN_ACCOUNT" };
  if (!u.isActive) return { reason: "INACTIVE_ACCOUNT", userId: u.id };
  return { reason: "ACCOUNT_LOCKED", userId: u.id, lockedUntil: u.lockedUntil };
}

function auditFailure(
  username: string,
  ip: string | undefined,
  context: CheckContext,
  info: { reason: LoginFailureReason; userId?: string; failedLoginCount?: number; lockedUntil?: Date | null; lockoutLevel?: number }
): void {
  // Fire-and-forget: the response must not wait for (or be timed by) the audit.
  // ALWAYS with .catch: an unhandled rejection stops the process on Node 22.
  void logAudit({
    action: "LOGIN_FAILED",
    resource: "user",
    resourceId: info.userId,
    ipAddress: ip,
    details: {
      provider: "local",
      context,
      username: username.slice(0, 64),
      reason: info.reason,
      ...(info.failedLoginCount !== undefined ? { failedLoginCount: info.failedLoginCount } : {}),
      ...(info.lockoutLevel !== undefined ? { lockoutLevel: info.lockoutLevel } : {}),
      ...(info.lockedUntil ? { lockedUntil: info.lockedUntil.toISOString() } : {}),
    },
  }).catch((err) => console.error("[Auth] login audit failed:", err));
}

// Password check through the lockout counter — shared by the login and by
// POST /api/auth/change-password (INSTALL-2e: a wrong CURRENT password counts like
// a failed login, otherwise a stolen session could guess the password unbounded).
export async function checkPasswordWithLockout(
  key: AccountKey,
  password: string,
  ip: string | undefined,
  context: CheckContext
): Promise<LocalLoginResult> {
  const label = "id" in key ? `id:${key.id}` : key.username;
  const r = await reserveAttempt(key);

  if (!r) {
    // Unknown / inactive / locked: same work as a real check, then the same refusal.
    await bcrypt.compare(password, DUMMY_HASH);
    void classifyRejected(key)
      .then((c) => auditFailure(label, ip, context, c))
      .catch((err) => console.error("[Auth] login audit failed:", err));
    return { ok: false };
  }

  const valid = await bcrypt.compare(password, r.password);
  if (!valid) {
    // Already counted by the reservation (and locked if it was the threshold).
    auditFailure(r.username, ip, context, {
      reason: "WRONG_PASSWORD",
      userId: r.id,
      failedLoginCount: r.failedLoginCount,
      lockoutLevel: r.lockoutLevel,
      lockedUntil: r.lockedUntil,
    });
    return { ok: false };
  }

  // Success: undo the pessimistic reservation. The count and the lock go; the
  // level goes back to what it was before this attempt (kept, not reset: it is
  // forgotten 24 h after the last REAL failure, whose time is restored here).
  await prisma.user.update({
    where: { id: r.id },
    data: {
      failedLoginCount: 0,
      lockedUntil: null,
      lockoutLevel: r.baseLockoutLevel,
      lastFailedLoginAt: r.prevLastFailedLoginAt,
      ...(context === "login" ? { lastLogin: new Date() } : {}),
    },
  });
  return {
    ok: true,
    user: { id: r.id, username: r.username, email: r.email, role: r.role, tokenVersion: r.tokenVersion },
  };
}

export async function attemptLocalLogin(
  username: string,
  password: string,
  ip?: string
): Promise<LocalLoginResult> {
  return checkPasswordWithLockout({ username }, password, ip, "login");
}
