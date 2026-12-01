import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient({
  log:
    process.env.NODE_ENV === "development"
      ? ["query", "error", "warn"]
      : ["error"],
});

export async function connectDatabase(): Promise<void> {
  await prisma.$connect();
  console.log("[DB] Connected to PostgreSQL");
}

export async function disconnectDatabase(): Promise<void> {
  await prisma.$disconnect();
  console.log("[DB] Disconnected from PostgreSQL");
}

// Readiness probe for /health: `SELECT 1` bounded by a short timeout, so a DB that
// is down or hanging yields a fast `false` instead of holding the request for
// Prisma's connect timeout. Never throws.
export async function pingDatabase(timeoutMs = 2000): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    const ok = prisma.$queryRaw`SELECT 1`.then(() => true as const);
    // Swallow a late rejection after the timeout won the race (no unhandled rejection).
    ok.catch(() => {});
    return await Promise.race([ok, timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
