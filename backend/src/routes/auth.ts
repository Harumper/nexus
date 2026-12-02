import type { FastifyInstance } from "fastify";
import { prisma } from "../services/database.js";
import { requireAuth, authenticate } from "../middleware/auth.js";
import { AUTH_COOKIE_NAME, authCookieOptions, openLocalSession } from "../services/auth-token.js";
import { logAudit } from "../middleware/audit.js";
import { attemptLocalLogin, checkPasswordWithLockout } from "../services/local-login.js";
import { bumpTokenVersion } from "../services/token-version.js";
import { closeLocalDashboardSessions } from "../websocket/dashboard.js";
import { checkPassword, rejectionReasons, MAX_PASSWORD_LENGTH } from "../services/password-policy.js";
import { BCRYPT_COST } from "../services/setup.js";
import type { JwtPayload } from "../types/index.js";
import bcrypt from "bcrypt";
import {
  isKeycloakEnabled,
  isLocalAuthEnabled,
  getOidcEndpoints,
} from "../services/keycloak.js";
import { isUserPrivilegeMgmtEnabled, isRemoteScriptAllowed } from "../services/privileged-actions.js";

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Auth config (the frontend asks how to authenticate)
  app.get("/api/auth/config", async (_request, reply) => {
    const authMode = process.env.AUTH_MODE || "local";
    const keycloakEndpoints = isKeycloakEnabled()
      ? getOidcEndpoints()
      : null;

    return reply.send({
      mode: authMode,
      local: isLocalAuthEnabled(),
      keycloak: isKeycloakEnabled()
        ? {
            url: keycloakEndpoints?.url,
            realm: keycloakEndpoints?.realm,
            clientId: keycloakEndpoints?.clientId,
          }
        : null,
      features: {
        // SSH key / sudo management via the UI (disabled by default, ADMIN only).
        // Purely indicative for the front end: the real control is in dispatchAction().
        userPrivilegeMgmt: isUserPrivilegeMgmtEnabled(),
        // Remote script execution (disabled by default, ADMIN only, signed
        // scripts). Indicative; the backend is authoritative (dispatchAction + agent signature).
        remoteScript: isRemoteScriptAllowed(),
      },
    });
  });

  // Local login (only if AUTH_MODE=local or both)
  app.post(
    "/api/auth/login",
    {
      schema: {
        body: {
          type: "object",
          required: ["username", "password"],
          properties: {
            username: { type: "string", minLength: 1 },
            password: { type: "string", minLength: 1 },
          },
        },
      },
      config: {
        rateLimit: { max: 10, timeWindow: "1 minute" },
      },
    },
    async (request, reply) => {
      if (!isLocalAuthEnabled()) {
        return reply.code(403).send({
          error: "Local authentication is disabled. Use Keycloak SSO.",
        });
      }

      const { username, password } = request.body as {
        username: string;
        password: string;
      };

      // INSTALL-2b-2: lockout + uniform refusal (services/local-login.ts). Unknown,
      // inactive, locked and wrong-password attempts are indistinguishable here
      // (same status, same body, same work); the real reason is audited.
      const result = await attemptLocalLogin(username, password, request.ip);
      if (!result.ok) {
        return reply.code(401).send({ error: "Invalid credentials" });
      }
      const user = result.user;

      const token = openLocalSession(app, reply, user);

      await logAudit({
        action: "LOGIN",
        resource: "user",
        resourceId: user.id,
        userId: user.id,
        ipAddress: request.ip,
        details: { provider: "local" },
      });

      return reply.send({
        // Token also returned for backward compat (existing clients that read it
        // via sessionStorage). New clients ignore this field and read the
        // httpOnly cookie.
        token,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role,
        },
      });
    }
  );

  // Logout: clear the httpOnly cookie. No DB side-effect (the JWT stays
  // valid until expiration but the browser forgets it — server-side revocation
  // comes with tokenVersion, INSTALL-2e).
  // INSTALL-2a: NOT behind requireAuth — an expired/invalid session must still be
  // able to clear its cookie (it used to 401 and leave the cookie in place). The
  // caller is identified best-effort, only for the audit trail.
  app.post(
    "/api/auth/logout",
    async (request, reply) => {
      reply.clearCookie(AUTH_COOKIE_NAME, authCookieOptions());
      const user = await authenticate(request).catch(() => null);
      if (user?.sub) {
        // INSTALL-2e — a local logout revokes EVERY local session of the account
        // (all devices and tabs, open dashboard sockets included): there is no
        // per-session list, by design. Keycloak sessions end at the IdP.
        let revoked = false;
        if (user.provider === "local") {
          try {
            await bumpTokenVersion(user.sub);
            revoked = true;
          } catch (err) {
            request.log.error({ err }, "[Auth] logout: tokenVersion bump failed (cookie cleared anyway)");
          }
        }
        await logAudit({
          action: "LOGOUT",
          resource: "user",
          resourceId: user.sub,
          userId: user.sub,
          ipAddress: request.ip,
          details: { provider: user.provider, revokedAllLocalSessions: revoked },
        });
      }
      return reply.send({ success: true });
    }
  );

  // INSTALL-2e — change one's own password (LOCAL accounts only). The current
  // password goes through the login lockout counter (a stolen session cannot
  // guess it unbounded); the new one through the 2c policy. Success bumps
  // tokenVersion — every OTHER local session of the account ends — and re-issues
  // the caller's cookie so this session stays signed in.
  app.post(
    "/api/auth/change-password",
    {
      preHandler: [requireAuth],
      config: { rateLimit: { max: 10, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          required: ["currentPassword", "newPassword"],
          additionalProperties: false,
          properties: {
            currentPassword: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_LENGTH },
            newPassword: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_LENGTH },
          },
        },
      },
    },
    async (request, reply) => {
      const me = request.user as JwtPayload;
      if (me.provider !== "local" || me.username.startsWith("kc:")) {
        return reply.code(403).send({
          error: "This account's password is managed by the identity provider (Keycloak)",
          code: "NOT_LOCAL_ACCOUNT",
        });
      }
      const { currentPassword, newPassword } = request.body as { currentPassword: string; newPassword: string };

      // Cheap checks first: they do not consume a lockout attempt.
      const account = await prisma.user.findUnique({ where: { id: me.sub }, select: { email: true } });
      const rejection = checkPassword(newPassword, { username: me.username, email: account?.email });
      if (rejection) {
        return reply.code(400).send({ error: rejection.message, code: "WEAK_PASSWORD", reasons: rejectionReasons(rejection) });
      }
      if (newPassword === currentPassword) {
        return reply.code(400).send({ error: "The new password must differ from the current one", code: "SAME_PASSWORD" });
      }

      const check = await checkPasswordWithLockout({ id: me.sub }, currentPassword, request.ip, "change-password");
      if (!check.ok) {
        // Not 401: the session itself is valid (the UI must not log the user out).
        return reply.code(403).send({ error: "Current password is incorrect", code: "INVALID_CURRENT_PASSWORD" });
      }

      const hash = await bcrypt.hash(newPassword, BCRYPT_COST);
      const updated = await prisma.user.update({
        where: { id: me.sub },
        data: { password: hash, tokenVersion: { increment: 1 } },
        select: { id: true, username: true, role: true, tokenVersion: true },
      });
      closeLocalDashboardSessions(updated.id, updated.tokenVersion);
      openLocalSession(app, reply, { ...updated, role: updated.role as string });

      await logAudit({
        action: "USER_PASSWORD_CHANGE",
        resource: "user",
        resourceId: updated.id,
        userId: updated.id,
        ipAddress: request.ip,
        details: { via: "self-service", revokedOtherLocalSessions: true },
      });
      return reply.send({ success: true });
    }
  );

  // Current user (works with both token types)
  app.get(
    "/api/auth/me",
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const payload = request.user as {
        sub: string;
        username: string;
        role: string;
        provider?: string;
        email?: string;
      };

      // If Keycloak auth, no user in the local DB
      if (payload.provider === "keycloak") {
        return reply.send({
          id: payload.sub,
          username: payload.username,
          email: payload.email || "",
          role: payload.role,
          provider: "keycloak",
        });
      }

      // Local auth: look up in the DB
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          username: true,
          email: true,
          role: true,
          lastLogin: true,
          createdAt: true,
        },
      });

      if (!user) {
        return reply.code(404).send({ error: "User not found" });
      }

      return reply.send({ ...user, provider: "local" });
    }
  );
}
