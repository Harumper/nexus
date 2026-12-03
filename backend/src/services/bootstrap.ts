import crypto from "crypto";
import { prisma } from "./database.js";

const TOKEN_BYTES = 32;
const DEFAULT_TTL_MS = 60 * 60 * 1000; // 1 hour

type Purpose = "install" | "upgrade";

export interface GeneratedToken {
  rawToken: string;
  expiresAt: Date;
}

function hashToken(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export async function generateBootstrapToken(
  machineId: string,
  purpose: Purpose,
  ttlMs: number = DEFAULT_TTL_MS
): Promise<GeneratedToken> {
  const rawToken = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttlMs);

  await prisma.bootstrapToken.create({
    data: { machineId, purpose, tokenHash, expiresAt },
  });

  return { rawToken, expiresAt };
}

// Read-only check (no claim): is this token currently valid for this purpose?
// Lets a route refuse BEFORE consuming the single-use token when it cannot serve
// the request anyway (e.g. no agent binary for the requested architecture) — the
// operator can then fix the server and retry the same command. The atomic claim
// (validateBootstrapToken) still decides; a race between two callers loses there.
export async function peekBootstrapToken(rawToken: string, purpose: Purpose): Promise<boolean> {
  if (!rawToken || typeof rawToken !== "string") return false;
  const found = await prisma.bootstrapToken.findFirst({
    where: { tokenHash: hashToken(rawToken), purpose, usedAt: null, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  return found !== null;
}

export async function validateBootstrapToken(
  rawToken: string,
  purpose: Purpose
): Promise<{ machineId: string } | null> {
  if (!rawToken || typeof rawToken !== "string") return null;

  const tokenHash = hashToken(rawToken);

  // Atomic claim: single UPDATE that rejects used or expired tokens
  const claimed = await prisma.bootstrapToken.updateMany({
    where: {
      tokenHash,
      purpose,
      usedAt: null,
      expiresAt: { gt: new Date() },
    },
    data: { usedAt: new Date() },
  });

  if (claimed.count === 0) return null;

  const token = await prisma.bootstrapToken.findUnique({
    where: { tokenHash },
    select: { machineId: true },
  });

  return token ? { machineId: token.machineId } : null;
}

export async function invalidateInstallTokens(machineId: string): Promise<void> {
  await prisma.bootstrapToken.updateMany({
    where: { machineId, purpose: "install", usedAt: null },
    data: { usedAt: new Date() },
  });
}

export async function cleanupExpiredTokens(): Promise<number> {
  const result = await prisma.bootstrapToken.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  });
  return result.count;
}
