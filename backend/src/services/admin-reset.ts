// INSTALL-2d — core of the reset-admin rescue CLI (src/cli/reset-admin.ts).
// Creates or resets a LOCAL administrator: password (policy-checked), role
// ADMIN, account re-enabled, and the four lockout fields of INSTALL-2b-2 cleared
// (a locked-out admin must be able to log in right after). Audited.

import bcrypt from "bcrypt";
import { prisma } from "./database.js";
import { logAudit } from "../middleware/audit.js";
import { checkPassword } from "./password-policy.js";
import { BCRYPT_COST } from "./setup.js";

export interface ResetAdminInput {
  username: string;
  password: string;
  email?: string;
}

export type ResetAdminResult =
  | { ok: true; action: "created" | "reset"; userId: string; reactivated: boolean; wasLocked: boolean }
  | { ok: false; error: string };

export const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,31}$/;

export async function resetLocalAdmin(input: ResetAdminInput): Promise<ResetAdminResult> {
  const username = input.username.trim();
  if (!USERNAME_PATTERN.test(username)) {
    return { ok: false, error: `Invalid username "${username}" (letters, digits, . _ -; 2-32 chars)` };
  }
  const existing = await prisma.user.findUnique({
    where: { username },
    select: { id: true, role: true, isActive: true, lockedUntil: true, failedLoginCount: true, email: true },
  });
  // Same policy as the setup and the self-service change (username + email penalized).
  const policyEmail = existing?.email ?? (input.email ?? `${username}@nexus.local`);
  const rejection = checkPassword(input.password, { username, email: policyEmail });
  if (rejection) return { ok: false, error: `Password rejected: ${rejection.message}` };

  const hash = await bcrypt.hash(input.password, BCRYPT_COST);

  if (existing) {
    await prisma.user.update({
      where: { id: existing.id },
      data: {
        password: hash,
        role: "ADMIN",
        isActive: true,
        // INSTALL-2b-2 lockout fields: lift any lock.
        failedLoginCount: 0,
        lockedUntil: null,
        lockoutLevel: 0,
        lastFailedLoginAt: null,
        // INSTALL-2e: revoke every local session opened before the reset. HTTP is
        // refused at once; this CLI runs in another process, so the server's open
        // dashboard sockets are closed by its periodic revalidation (≤ 60 s).
        tokenVersion: { increment: 1 },
      },
    });
    const wasLocked = !!existing.lockedUntil && existing.lockedUntil > new Date();
    await logAudit({
      action: "USER_PASSWORD_RESET",
      resource: "user",
      resourceId: existing.id,
      details: {
        via: "cli:reset-admin",
        username,
        roleBefore: existing.role,
        reactivated: !existing.isActive,
        wasLocked,
        failedLoginCountBefore: existing.failedLoginCount,
      },
    });
    return { ok: true, action: "reset", userId: existing.id, reactivated: !existing.isActive, wasLocked };
  }

  const email = (input.email ?? `${username}@nexus.local`).trim().toLowerCase();
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    return { ok: false, error: `Email ${email} is already used by another account (pass --email)` };
  }
  const user = await prisma.user.create({
    data: { username, email, password: hash, role: "ADMIN", isActive: true },
  });
  await logAudit({
    action: "USER_CREATE",
    resource: "user",
    resourceId: user.id,
    details: { via: "cli:reset-admin", username, role: "ADMIN" },
  });
  return { ok: true, action: "created", userId: user.id, reactivated: false, wasLocked: false };
}
