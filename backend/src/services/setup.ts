// INSTALL-2c/2d — first administrator through an INSTALL TOKEN (CentralDispatch
// model), and the end of the seeded admin/admin.
//
// "Setup needed" ⇔ local auth is enabled (AUTH_MODE local|both) AND there is no
// active local ADMIN. In keycloak-only mode setup is never needed, no token is
// printed and the setup routes are not registered (404).
//
// Why a token: without it, the first browser to reach a freshly deployed UI
// would become administrator. Reading the token requires the server's logs, i.e.
// being the operator who deployed it. It lives in memory only (SHA-256 hash,
// constant-time comparison), is regenerated at every start while setup is
// needed, and cleared as soon as an admin exists.

import crypto from "node:crypto";
import bcrypt from "bcrypt";
import { prisma } from "./database.js";
import { logAudit } from "../middleware/audit.js";
import { isLocalAuthEnabled } from "./keycloak.js";
import { checkPassword, rejectionReasons } from "./password-policy.js";

// Postgres advisory lock key serializing first-admin creation (any constant).
export const FIRST_ADMIN_LOCK = 72_002_001;
// Keycloak-provisioned shadow users (middleware/auth.ts upsertKeycloakUser).
const KEYCLOAK_USERNAME_PREFIX = "kc:";
export const BCRYPT_COST = 12;

// ---------------------------------------------------------------- install token

let tokenHash: Buffer | null = null;
const sha256 = (v: string): Buffer => crypto.createHash("sha256").update(v).digest();

export function issueInstallToken(): string {
  const token = crypto.randomBytes(24).toString("base64url");
  tokenHash = sha256(token);
  return token;
}

export function hasInstallToken(): boolean {
  return tokenHash !== null;
}

export function verifyInstallToken(candidate: unknown): boolean {
  if (!tokenHash || typeof candidate !== "string" || candidate.length === 0) return false;
  return crypto.timingSafeEqual(tokenHash, sha256(candidate));
}

export function clearInstallToken(): void {
  tokenHash = null;
}

// ---------------------------------------------------------------- setup state

// Active local ADMIN = role ADMIN, isActive, not a Keycloak shadow user.
function activeLocalAdminWhere() {
  return { role: "ADMIN" as const, isActive: true, NOT: { username: { startsWith: KEYCLOAK_USERNAME_PREFIX } } };
}

export async function needsSetup(): Promise<boolean> {
  if (!isLocalAuthEnabled()) return false;
  return (await prisma.user.count({ where: activeLocalAdminWhere() })) === 0;
}

// Boot hook: print a fresh token while setup is needed; otherwise make sure no
// stale token lingers.
export async function announceInstallToken(log: (line: string) => void = console.log): Promise<void> {
  if (!(await needsSetup())) {
    clearInstallToken();
    return;
  }
  const token = issueInstallToken();
  log(
    [
      "",
      "╔══════════════════════════════════════════════════════════════════════╗",
      "║  FIRST-RUN SETUP — no local administrator exists yet.                ║",
      "║  Open the Nexus UI and create the first administrator with this      ║",
      "║  install token:                                                      ║",
      `║    ${token.padEnd(66)}║`,
      "║  Single use. A restart prints a new one until an admin exists.       ║",
      "╚══════════════════════════════════════════════════════════════════════╝",
      "",
    ].join("\n")
  );
}

// ---------------------------------------------------------------- first admin

export type SetupFailure = "INVALID_TOKEN" | "WEAK_PASSWORD" | "ADMIN_EXISTS" | "USERNAME_TAKEN" | "EMAIL_TAKEN";
export type SetupResult =
  | { ok: true; user: { id: string; username: string; email: string; role: string; tokenVersion: number } }
  | { ok: false; code: SetupFailure; message?: string; reasons?: ReturnType<typeof rejectionReasons> };

export interface FirstAdminInput {
  username: string;
  email: string;
  password: string;
  token: string;
}

// Token FIRST (nothing else is evaluated for a caller without it — no oracle on
// usernames, password policy or admin existence), then the password policy, then
// a transaction serialized by an advisory lock that recounts active local admins.
export async function createFirstAdmin(input: FirstAdminInput, ip?: string): Promise<SetupResult> {
  if (!verifyInstallToken(input.token)) {
    // No token in memory any more AND setup no longer needed = the setup is done:
    // say so (ADMIN_EXISTS). Not an oracle: GET /api/setup/status is public.
    if (!hasInstallToken() && !(await needsSetup())) return { ok: false, code: "ADMIN_EXISTS" };
    void logAudit({
      action: "SECURITY_ALERT",
      resource: "setup",
      resourceId: "first-admin",
      ipAddress: ip,
      details: { event: "setup_invalid_token" },
    }).catch((err) => console.error("[Setup] audit failed:", err));
    return { ok: false, code: "INVALID_TOKEN" };
  }

  const username = input.username.trim();
  const email = input.email.trim().toLowerCase();
  const rejection = checkPassword(input.password, { username, email });
  if (rejection) {
    return { ok: false, code: "WEAK_PASSWORD", message: rejection.message, reasons: rejectionReasons(rejection) };
  }

  // Hash outside the transaction (≈250 ms): the advisory lock is held only for
  // the recount + insert.
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);

  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${FIRST_ADMIN_LOCK}::bigint)`;
    const admins = await tx.user.count({ where: activeLocalAdminWhere() });
    if (admins > 0) return { ok: false as const, code: "ADMIN_EXISTS" as const };
    if (await tx.user.findUnique({ where: { username } })) return { ok: false as const, code: "USERNAME_TAKEN" as const };
    if (await tx.user.findUnique({ where: { email } })) return { ok: false as const, code: "EMAIL_TAKEN" as const };
    const user = await tx.user.create({
      data: { username, email, password: passwordHash, role: "ADMIN", isActive: true, lastLogin: new Date() },
    });
    return {
      ok: true as const,
      user: { id: user.id, username: user.username, email: user.email, role: user.role as string, tokenVersion: user.tokenVersion },
    };
  });
  if (!outcome.ok) return outcome;

  clearInstallToken();
  await logAudit({
    action: "USER_CREATE",
    resource: "user",
    resourceId: outcome.user.id,
    userId: outcome.user.id,
    ipAddress: ip,
    details: { via: "setup", role: "ADMIN", username: outcome.user.username },
  });
  console.log(`[Setup] First administrator created: ${outcome.user.username}`);
  return outcome;
}

// ---------------------------------------------------------------- legacy admin/admin

// Option B (INSTALL-2d), at every start: an account named "admin" whose password
// is still "admin" is disabled AND gets a random hash — whether it was active or
// not, so that a later reactivation can never bring admin/admin back (prod case:
// disabled by hand, default hash still there). Audited. Then needsSetup() decides
// whether a token is needed.
export async function neutralizeDefaultAdmin(): Promise<boolean> {
  const admin = await prisma.user.findUnique({
    where: { username: "admin" },
    select: { id: true, password: true, isActive: true },
  });
  if (!admin) return false;
  if (!(await bcrypt.compare("admin", admin.password))) return false;

  const randomHash = await bcrypt.hash(crypto.randomBytes(32).toString("base64url"), BCRYPT_COST);
  await prisma.user.update({
    where: { id: admin.id },
    data: { isActive: false, password: randomHash },
  });
  await logAudit({
    action: "SECURITY_ALERT",
    resource: "user",
    resourceId: admin.id,
    details: { event: "default_admin_neutralized", wasActive: admin.isActive },
  });
  console.warn(
    `[Setup] Default admin/admin account neutralized (was ${admin.isActive ? "ACTIVE" : "already disabled"}): ` +
      "disabled and password replaced by a random hash."
  );
  return true;
}
