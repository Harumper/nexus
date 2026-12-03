import { existsSync, readFileSync } from "node:fs";
import { prisma } from "./database.js";
import { generateBootstrapToken } from "./bootstrap.js";
import { dispatchAction } from "./action-dispatcher.js";
import { getAgentBackendUrl } from "./agent-bootstrap.js";
import { SUPPORTED_AGENT_ARCHS, agentArchOf, resolveAgentBinary } from "./agent-binaries.js";
import {
  getServerBinarySHA256,
  getServerAgentVersion,
  beginUpgrade,
} from "./agent-upgrade-tracker.js";

// RELEASE-R2 — the binary of the AGENT's architecture (Machine.arch, reported by
// the agent; nothing reported = amd64, the pre-R2 fleet), from the source chosen
// by agent-binaries.ts. Its detached minisign signature (<binary>.minisig) is
// produced offline by the operator and published ALONGSIDE the binary: the
// backend only RELAYS it, it cannot forge it. The agent verifies it against its
// local public key (/etc/nexus/release.pub) before install.

export async function dispatchAgentUpgrade(
  machineId: string,
  userId?: string
): Promise<{ success: boolean; requestId?: string; error?: string; currentVersion?: string }> {
  // Verify the machine exists and is online
  const machine = await prisma.machine.findUnique({
    where: { id: machineId },
    select: { id: true, status: true, agentVersion: true, arch: true },
  });
  if (!machine) return { success: false, error: "Machine not found" };
  if (machine.status !== "ONLINE") {
    return { success: false, error: `Machine is not online (status=${machine.status})` };
  }

  const arch = agentArchOf(machine.arch);
  if (!arch) {
    return {
      success: false,
      error: `Agent architecture "${machine.arch}" is not supported (supported: ${SUPPORTED_AGENT_ARCHS.join(", ")})`,
    };
  }

  // Verify the binary of that architecture is available on the server side
  const resolved = resolveAgentBinary(arch);
  if (!resolved.ok) return { success: false, error: resolved.error };
  const binary = resolved.binary;

  // The detached signature MUST be present: the agent will refuse any unsigned
  // binary (fail-closed). We fail early here with a clear message rather than
  // dispatching an upgrade the agent will reject.
  if (!existsSync(binary.signaturePath)) {
    return {
      success: false,
      error: `Agent release signature (.minisig) for ${arch} not available on server — refusing to dispatch an unsigned upgrade`,
    };
  }
  const signature = readFileSync(binary.signaturePath, "utf8");

  // Build the download URL
  let backendUrl: string;
  try {
    backendUrl = getAgentBackendUrl();
  } catch {
    return { success: false, error: "AGENT_BACKEND_URL not configured" };
  }

  // Generate a single-use token for the agent
  const { rawToken } = await generateBootstrapToken(machineId, "install");

  // Compute the SHA256 of the served (target) binary for agent-side verification
  // AND to detect the end of the upgrade (reconnect with this SHA).
  const sha256 = await getServerBinarySHA256(arch);

  // Dispatch the action to the agent
  const result = await dispatchAction(
    machineId,
    {
      action_id: "agent.upgrade",
      params: {
        // ?arch= : the binary of THIS agent's architecture (the route serves
        // amd64 when absent — the URL pre-R2 servers sent).
        download_url: `${backendUrl}/api/agents/download?arch=${arch}`,
        token: rawToken,
        sha256: sha256 || undefined,
        signature,
        // SELF-UPGRADE-002: target version (anti-rollback floor on the agent side).
        target_version: getServerAgentVersion() || undefined,
      },
    },
    userId
  );

  if (!result.success) {
    return { success: false, error: result.error };
  }

  // Arm the tracking: success = the agent reconnects reporting this SHA.
  if (sha256) {
    beginUpgrade(machineId, sha256, machine.agentVersion || undefined);
  }

  return {
    success: true,
    requestId: result.requestId,
    currentVersion: machine.agentVersion || "unknown",
  };
}
