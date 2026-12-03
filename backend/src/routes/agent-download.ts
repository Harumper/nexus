import type { FastifyInstance } from "fastify";
import { createReadStream, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { peekBootstrapToken, validateBootstrapToken } from "../services/bootstrap.js";
import {
  DEFAULT_AGENT_ARCH,
  SUPPORTED_AGENT_ARCHS,
  isSupportedAgentArch,
  resolveAgentBinary,
} from "../services/agent-binaries.js";

// Install script baked in the image (dev fallback: the repo's copy).
const INSTALL_SCRIPT_PATH =
  process.env.NEXUS_INSTALL_SCRIPT_PATH || "/app/scripts/install-agent.sh";
const DEV_INSTALL_SCRIPT = resolve(process.cwd(), "../scripts/install-agent.sh");

function resolvePath(primary: string, fallback: string): string | null {
  if (existsSync(primary)) return primary;
  if (existsSync(fallback)) return fallback;
  return null;
}

export async function agentDownloadRoutes(app: FastifyInstance): Promise<void> {
  // GET /api/agents/download?arch=<amd64|arm64>&token=...
  // No JWT auth — the token is the auth (single-use, 1h expiry).
  // RELEASE-R2: ?arch= picks the binary (agent-binaries.ts: override folder, then
  // embedded, else an explicit 503). No ?arch= = amd64: the bootstrap commands and
  // upgrade URLs of pre-R2 servers, i.e. the whole existing fleet.
  app.get(
    "/api/agents/download",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      // Token accepted in the Authorization: Bearer header (preferred, does not
      // leak into access logs) OR in the query ?token= (backward compat: bootstrap
      // curl and older agents currently auto-upgrading).
      const authHeader = (request.headers["authorization"] as string | undefined) || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const { token: queryToken, arch: archParam } = request.query as { token?: string; arch?: string };
      const token = bearer || queryToken;
      if (!token) {
        return reply.code(400).send({ error: "Missing token (Authorization: Bearer or ?token=)" });
      }

      const arch = archParam === undefined || archParam === "" ? DEFAULT_AGENT_ARCH : archParam;
      if (!isSupportedAgentArch(arch)) {
        return reply.code(400).send({
          error: `Unsupported agent architecture "${String(arch).slice(0, 32)}" (supported: ${SUPPORTED_AGENT_ARCHS.join(", ")})`,
        });
      }

      // Order matters: an invalid token is refused first (no information on what
      // the server holds), then the binary is resolved, and the single-use token is
      // CLAIMED ONLY once there is something to serve — a missing binary leaves it
      // valid, so the same install command works again once the server is fixed.
      if (!(await peekBootstrapToken(token, "install"))) {
        return reply.code(401).send({ error: "Invalid or expired token" });
      }
      const resolved = resolveAgentBinary(arch);
      if (!resolved.ok) {
        request.log.error(`[AgentDownload] ${resolved.error}`);
        return reply.code(503).send({ error: resolved.error });
      }

      const claim = await validateBootstrapToken(token, "install");
      if (!claim) {
        return reply.code(401).send({ error: "Invalid or expired token" });
      }

      const binaryPath = resolved.binary.binaryPath;
      const stat = statSync(binaryPath);
      reply
        .header("Content-Type", "application/octet-stream")
        .header("Content-Disposition", 'attachment; filename="nexus-agent"')
        .header("Content-Length", stat.size.toString())
        .header("X-Agent-Arch", arch)
        .header("X-Machine-Id", claim.machineId);

      return reply.send(createReadStream(binaryPath));
    }
  );

  // GET /api/agents/install-script?token=...
  app.get(
    "/api/agents/install-script",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { token } = request.query as { token?: string };
      if (!token) {
        return reply.code(400).send({ error: "Missing token query parameter" });
      }

      const claim = await validateBootstrapToken(token, "install");
      if (!claim) {
        return reply.code(401).send({ error: "Invalid or expired token" });
      }

      const scriptPath = resolvePath(INSTALL_SCRIPT_PATH, DEV_INSTALL_SCRIPT);
      if (!scriptPath) {
        request.log.error(
          `[AgentDownload] Install script not found at ${INSTALL_SCRIPT_PATH} or ${DEV_INSTALL_SCRIPT}`
        );
        return reply.code(500).send({ error: "Install script not available on server" });
      }

      const stat = statSync(scriptPath);
      reply
        .header("Content-Type", "text/x-shellscript")
        .header("Content-Disposition", 'attachment; filename="install-agent.sh"')
        .header("Content-Length", stat.size.toString())
        .header("X-Machine-Id", claim.machineId);

      return reply.send(createReadStream(scriptPath));
    }
  );
}
