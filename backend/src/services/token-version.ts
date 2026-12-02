// INSTALL-2e — local session generation (User.tokenVersion, JWT claim "tv").
//
// Every local JWT carries the account's tokenVersion at issue time; the HTTP
// middleware and the dashboard WebSocket refuse a token whose tv differs from the
// DB. Bumping the version therefore revokes EVERY local session of the account at
// once — there is deliberately no per-session list:
//   - logout       → all local sessions of this account end (all devices/tabs);
//   - password change → all of them end, then the caller's session is re-issued;
//   - reset-admin  → all of them end.
// Keycloak sessions are not concerned (their lifetime is the IdP's).

import { prisma } from "./database.js";
import { closeLocalDashboardSessions } from "../websocket/dashboard.js";

// A JWT issued before INSTALL-2e has no "tv": it counts as version 0, so the
// deployment logs nobody out (the column defaults to 0).
export function tokenVersionOf(payload: { tv?: unknown }): number {
  return typeof payload.tv === "number" && Number.isInteger(payload.tv) ? payload.tv : 0;
}

// Atomic increment (UPDATE … SET "tokenVersion" = "tokenVersion" + 1 RETURNING),
// then close this server's dashboard sockets of the account immediately (other
// processes / out-of-band changes are caught by the periodic revalidation).
export async function bumpTokenVersion(userId: string): Promise<number> {
  const { tokenVersion } = await prisma.user.update({
    where: { id: userId },
    data: { tokenVersion: { increment: 1 } },
    select: { tokenVersion: true },
  });
  closeLocalDashboardSessions(userId, tokenVersion);
  return tokenVersion;
}
