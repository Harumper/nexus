import type { FastifyInstance } from "fastify";
import { createReadStream, statSync } from "node:fs";
import { peekBootstrapToken, validateBootstrapToken } from "../services/bootstrap.js";
import { installScriptPath } from "../services/agent-install-script.js";
import {
  DEFAULT_AGENT_ARCH,
  SUPPORTED_AGENT_ARCHS,
  isSupportedAgentArch,
  resolveAgentBinary,
  signatureExists,
} from "../services/agent-binaries.js";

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

  // GET /api/agents/download/signature?arch=<amd64|arm64>&token=...
  // INSTALL-4b — the detached minisign signature of the binary that
  // /api/agents/download serves, fetched by the bootstrap command JUST BEFORE the
  // binary, with the same token: PEEKED here, never claimed (the binary download
  // claims it). install-agent.sh verifies the binary against the project key it
  // carries — this server only relays the signature. No signature → 503 and the
  // token stays valid (no unsigned binary is ever downloaded by the command).
  app.get(
    "/api/agents/download/signature",
    {
      config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const { token, arch: archParam } = request.query as { token?: string; arch?: string };
      if (!token) {
        return reply.code(400).send({ error: "Missing token query parameter" });
      }
      const arch = archParam === undefined || archParam === "" ? DEFAULT_AGENT_ARCH : archParam;
      if (!isSupportedAgentArch(arch)) {
        return reply.code(400).send({
          error: `Unsupported agent architecture "${String(arch).slice(0, 32)}" (supported: ${SUPPORTED_AGENT_ARCHS.join(", ")})`,
        });
      }
      if (!(await peekBootstrapToken(token, "install"))) {
        return reply.code(401).send({ error: "Invalid or expired token" });
      }
      const resolved = resolveAgentBinary(arch);
      if (!resolved.ok) {
        request.log.error(`[AgentDownload] ${resolved.error}`);
        return reply.code(503).send({ error: resolved.error });
      }
      if (!signatureExists(resolved.binary)) {
        const error = `Agent signature (.minisig) for ${arch} not available on server — refusing to hand out an unsigned binary`;
        request.log.error(`[AgentDownload] ${error}`);
        return reply.code(503).send({ error });
      }
      const sigPath = resolved.binary.signaturePath;
      reply
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Content-Disposition", 'attachment; filename="nexus-agent.minisig"')
        .header("Content-Length", statSync(sigPath).size.toString())
        .header("X-Agent-Arch", arch);
      return reply.send(createReadStream(sigPath));
    }
  );

  // GET /api/agents/install-script?token=...
  // INSTALL-4b: fallback only — the generated command takes the script from the
  // GitHub Release of the version, and checks the same sha256 either way.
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

      const scriptPath = installScriptPath();
      if (!scriptPath) {
        request.log.error("[AgentDownload] Install script not found (NEXUS_INSTALL_SCRIPT_PATH, /app/scripts or ../scripts)");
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
