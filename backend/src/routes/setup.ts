// INSTALL-2c — first-run setup routes. Registered ONLY when local auth is enabled
// (AUTH_MODE local|both): in keycloak-only mode they do not exist (404).
//
//   GET  /api/setup/status  public — { needsSetup } and nothing else.
//   POST /api/setup/admin   public, rate-limited 5 / 15 min, requires the install
//                           token printed in the backend logs; creates the first
//                           local ADMIN once and opens its session (cookie).
// The Origin check (services/origin-check.ts) also applies to the POST.

import type { FastifyInstance } from "fastify";
import { createFirstAdmin, needsSetup, type SetupFailure } from "../services/setup.js";
import { isLocalAuthEnabled } from "../services/keycloak.js";
import { openLocalSession } from "../services/auth-token.js";
import { MAX_PASSWORD_LENGTH } from "../services/password-policy.js";

const STATUS: Record<SetupFailure, number> = {
  INVALID_TOKEN: 403,
  WEAK_PASSWORD: 400,
  ADMIN_EXISTS: 409,
  USERNAME_TAKEN: 409,
  EMAIL_TAKEN: 409,
};
const MESSAGE: Record<SetupFailure, string> = {
  INVALID_TOKEN: "Invalid install token (see the backend logs)",
  WEAK_PASSWORD: "Password rejected",
  ADMIN_EXISTS: "An administrator already exists",
  USERNAME_TAKEN: "This username is already taken",
  EMAIL_TAKEN: "This email is already registered",
};

export async function setupRoutes(app: FastifyInstance): Promise<void> {
  if (!isLocalAuthEnabled()) return;

  app.get("/api/setup/status", async (_request, reply) => {
    return reply.send({ needsSetup: await needsSetup() });
  });

  app.post(
    "/api/setup/admin",
    {
      config: { rateLimit: { max: 5, timeWindow: "15 minutes" } },
      schema: {
        body: {
          type: "object",
          required: ["token", "username", "email", "password"],
          additionalProperties: false,
          properties: {
            token: { type: "string", minLength: 1, maxLength: 128 },
            username: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,31}$" },
            email: { type: "string", format: "email", maxLength: 254 },
            password: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_LENGTH },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as { token: string; username: string; email: string; password: string };
      const result = await createFirstAdmin(body, request.ip);
      if (!result.ok) {
        return reply
          .code(STATUS[result.code])
          .send({
            error: result.message ?? MESSAGE[result.code],
            code: result.code,
            ...(result.reasons ? { reasons: result.reasons } : {}),
          });
      }
      openLocalSession(app, reply, result.user);
      return reply.code(201).send({
        success: true,
        user: { id: result.user.id, username: result.user.username, email: result.user.email, role: result.user.role },
      });
    }
  );
}
