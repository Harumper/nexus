import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getInstallScriptInfo, type InstallScriptInfo } from "./agent-install-script.js";
import type { AgentTlsMode } from "./agent-tls.js";

export interface InstallStep {
  id: string;
  title: string;
  description: string;
  command: string;
}

export interface BootstrapArtifacts {
  installSteps: InstallStep[];
  installCommand: string;
  expiresAt: string;
  // INSTALL-4b — shown in the UI: what step 2 checks before running the script
  installScript: InstallScriptInfo;
  // the binary is verified against the project key, or the operator's
  // (NEXUS_RELEASE_PUBKEY → --pubkey-file)
  binaryKey: "project" | "operator";
  // INSTALL-4d — how agents will verify the server's certificate
  agentTls: { mode: AgentTlsMode; detail?: string };
}

export function getAgentBackendUrl(): string {
  const url = process.env.AGENT_BACKEND_URL;
  if (!url) {
    throw new Error(
      "AGENT_BACKEND_URL environment variable is required to generate install commands"
    );
  }
  return url.replace(/\/$/, "");
}

export function getWsAgentUrl(backendUrl: string): string {
  // http:// -> ws://, https:// -> wss://
  const wsBase = backendUrl.replace(/^http(s?):/, (_m, s) => `ws${s}:`);
  return `${wsBase}/ws/agent`;
}

// Design A: release PUBLIC key (minisign), embedded in the bootstrap command →
// the installer writes /etc/nexus/release.pub at install AND at reenroll (which
// purges /etc/nexus). Closes the "reenroll loses release.pub" footgun. It's a
// public key: no secret transits. The PRIVATE key stays offline.
//
// RELEASE-R2: the PROJECT key (keys/nexus-release.pub, committed, copied into the
// image at /app/keys) is the default; NEXUS_RELEASE_PUBKEY (backend env, never
// the UI) replaces it, for people who sign their own builds.
const PROJECT_RELEASE_PUBKEY_PATHS = [
  resolve(__dirname, "../../keys/nexus-release.pub"), // image: /app/keys (dist/services → /app)
  resolve(__dirname, "../../../keys/nexus-release.pub"), // repo: backend/src/services → <repo>/keys
];

// A minisign public key line: "RW" + base64 of 42 bytes (56 chars).
const MINISIGN_PUBKEY_LINE = /^RW[A-Za-z0-9+/]{54}$/m;

export function readProjectReleasePubKey(paths: string[] = PROJECT_RELEASE_PUBKEY_PATHS): string {
  for (const p of paths) {
    try {
      const content = readFileSync(p, "utf8").trim();
      if (MINISIGN_PUBKEY_LINE.test(content)) return content;
    } catch {
      // try the next location
    }
  }
  return "";
}

export function getReleasePubKey(): string {
  const override = (process.env.NEXUS_RELEASE_PUBKEY || "").trim();
  return override || readProjectReleasePubKey();
}

interface GenerateStepsParams {
  machineId: string;
  machineName: string;
  enrollmentToken: string;
  backendPublicKey: string;
  binaryToken: string;
  scriptToken: string;
  backendUrl: string;
  // Re-enrollment: adds --reenroll so the script purges the residual identity
  // (keys, shared secret, snapshots) before re-enrolling cleanly.
  reenroll?: boolean;
  // INSTALL-4a: an http:// backend URL accepted by the LOCAL-DEV opt-in
  // ALLOW_INSECURE_AGENT_URL=true → `--insecure`, without which install-agent.sh
  // refuses the ws:// server URL (and the agent logs a WARNING on every boot).
  insecure?: boolean;
  // INSTALL-4b — sha256 + GitHub Release URL of install-agent.sh (default: this
  // server's copy and version).
  installScript?: InstallScriptInfo | null;
  // INSTALL-4d — the local CA to pin (agent-tls.ts decided the agents will be
  // served a certificate it issued): written in step 1, used by every curl to
  // this server, installed by --ca-file. Absent = system roots.
  caPem?: string | null;
}

// INSTALL-4b — NEXUS_RELEASE_PUBKEY set = operator-signed builds: the project key
// written in install-agent.sh would refuse them, so the command passes the
// operator's key with --pubkey-file (visible in the command, like everything else).
export function operatorReleasePubKey(): string {
  return (process.env.NEXUS_RELEASE_PUBKEY || "").trim();
}

export function generateInstallSteps(params: GenerateStepsParams): InstallStep[] {
  const { machineId, enrollmentToken, backendPublicKey, binaryToken, scriptToken, backendUrl, reenroll, insecure } =
    params;
  const wsUrl = getWsAgentUrl(backendUrl);
  const reenrollFlag = reenroll ? " \\\n  --reenroll" : "";
  const insecureFlag = insecure ? " \\\n  --insecure" : "";
  const script = params.installScript === undefined ? getInstallScriptInfo() : params.installScript;
  if (!script) throw new Error("install-agent.sh not found on this server — install commands not generated");

  // Design A: if the operator configured a release key on the backend, we
  // write it to a temp file and pass --release-pubkey-file → placed in
  // /etc/nexus/release.pub (install AND reenroll). Otherwise, behavior unchanged.
  const releasePubKey = getReleasePubKey();
  const releaseTee = releasePubKey
    ? `\nsudo rm -f /tmp/nexus-release.pub
sudo tee /tmp/nexus-release.pub > /dev/null <<'NEXUS_RELEASE_PUBKEY_EOF'
${releasePubKey}
NEXUS_RELEASE_PUBKEY_EOF`
    : "";
  const releaseFlag = releasePubKey
    ? " \\\n  --release-pubkey-file /tmp/nexus-release.pub"
    : "";
  const pubkeyFlag = releasePubKey && operatorReleasePubKey() ? " \\\n  --pubkey-file /tmp/nexus-release.pub" : "";

  // INSTALL-4b — step 2: the script from the GitHub Release of this version
  // (fallback: this server, with a warning), run ONLY if its sha256 is the one
  // shown in the UI. The binary (step 1) is then verified by the script itself.
  const scriptUrl = `${backendUrl}/api/agents/install-script?token=${scriptToken}`;
  const caPem = (params.caPem || "").trim();
  const cacert = caPem ? " --cacert /tmp/nexus-ca.crt" : "";
  const caTee = caPem
    ? `sudo rm -f /tmp/nexus-ca.crt
sudo tee /tmp/nexus-ca.crt > /dev/null <<'NEXUS_CA_EOF'
${caPem}
NEXUS_CA_EOF
`
    : "";
  const caFlag = caPem ? " \\\n  --ca-file /tmp/nexus-ca.crt" : "";
  const shaCheck = `echo "${script.sha256}  /tmp/install-agent.sh" | sha256sum -c - && chmod +x /tmp/install-agent.sh \\
  || { rm -f /tmp/install-agent.sh; echo "Nexus agent: install-agent.sh does NOT have sha256 ${script.sha256} — removed, do not run it" >&2; }`;
  const scriptCommand = script.releaseUrl
    ? `sudo rm -f /tmp/install-agent.sh
curl -fsSL --max-time 60 "${script.releaseUrl}" -o /tmp/install-agent.sh \\
  || { echo "WARNING: GitHub Release v${script.version} unreachable — falling back to the copy served by this Nexus server (the same sha256 is checked below). This command comes from that server too: if it may be compromised, compare the sha256 below with the one in ${script.readmeUrl} before running step 3." >&2; curl -fSL${cacert} "${scriptUrl}" -o /tmp/install-agent.sh; }
${shaCheck}`
    : `sudo rm -f /tmp/install-agent.sh
echo "WARNING: Nexus ${script.version} has no published GitHub Release — install-agent.sh comes from this Nexus server, like this command: if the server may be compromised, compare the sha256 below with the one in ${script.readmeUrl} (or the source you trust) before running step 3." >&2
curl -fSL${cacert} "${scriptUrl}" -o /tmp/install-agent.sh
${shaCheck}`;

  return [
    {
      id: "binary",
      title: "Download the agent binary",
      description: "Fetches the nexus-agent binary for this host's architecture (x86_64 → amd64, aarch64 → arm64) and its signature from the server into /tmp — install-agent.sh verifies it before installing anything.",
      // RELEASE-R2: the architecture comes from `uname -m` (same mapping as
      // install-agent.sh). Any other architecture stops HERE, before the
      // download: the single-use token is not spent.
      // rm -f first: on a host that already has a /tmp/nexus-agent from a
      // previous run (different owner), fs.protected_regular refuses the write
      // even as root. So we delete before re-downloading.
      // INSTALL-4c: the OS too (Debian/Ubuntu + derivatives, same rule as
      // install-agent.sh — /etc/os-release parsed, never sourced), before the
      // single-use download token is spent.
      // INSTALL-4b: the signature first (same token, peeked — not spent: no
      // signature on the server = no download at all), then the binary.
      // INSTALL-4d: the pinned CA first (self-signed server), for these curls.
      command: `${caTee}case "$(uname -m)" in x86_64) NEXUS_ARCH=amd64 ;; aarch64) NEXUS_ARCH=arm64 ;; *) NEXUS_ARCH= ; echo "Nexus agent: unsupported architecture $(uname -m) (supported: x86_64, aarch64)" >&2 ;; esac
case " $(sed -n -e 's/^ID=//p' -e 's/^ID_LIKE=//p' /etc/os-release 2>/dev/null | tr -d "\\"'" | tr '[:upper:]' '[:lower:]' | tr '\\n' ' ') " in *" debian "*|*" ubuntu "*) NEXUS_OS=ok ;; *) NEXUS_OS= ; echo "Nexus agent: unsupported OS (supported: Debian, Ubuntu and derivatives)" >&2 ;; esac
[ -n "$NEXUS_ARCH" ] && [ -n "$NEXUS_OS" ] && sudo rm -f /tmp/nexus-agent /tmp/nexus-agent.minisig \\
  && curl -fSL${cacert} "${backendUrl}/api/agents/download/signature?arch=$NEXUS_ARCH&token=${binaryToken}" -o /tmp/nexus-agent.minisig \\
  && curl -fSL${cacert} "${backendUrl}/api/agents/download?arch=$NEXUS_ARCH&token=${binaryToken}" -o /tmp/nexus-agent && chmod +x /tmp/nexus-agent`,
    },
    {
      id: "script",
      title: "Download the installation script",
      description: script.releaseUrl
        ? `Fetches install-agent.sh from the GitHub Release v${script.version} (fallback: this server) and checks its sha256 — it carries the project key the binary is verified against.`
        : `Fetches install-agent.sh from this server (no GitHub Release for ${script.version}) and checks its sha256.`,
      command: scriptCommand,
    },
    {
      id: "run",
      title: reenroll ? "Purge, reinstall and re-enroll the agent" : "Install and start the agent",
      description: reenroll
        ? "CLEAN SLATE (binary, keys, secret, config, sudoers, user; logs kept) then clean reinstall + re-enroll."
        : "Writes the server public key to a temp file then launches the installation.",
      command: `sudo rm -f /tmp/nexus-pubkey.pem
sudo tee /tmp/nexus-pubkey.pem > /dev/null <<'NEXUS_PUBKEY_EOF'
${backendPublicKey.trimEnd()}
NEXUS_PUBKEY_EOF${releaseTee}
sudo /tmp/install-agent.sh \\
  --server-url "${wsUrl}" \\
  --machine-id "${machineId}" \\
  --enrollment-token "${enrollmentToken}" \\
  --server-public-key-file /tmp/nexus-pubkey.pem${releaseFlag}${pubkeyFlag} \\
  --binary /tmp/nexus-agent${caFlag}${insecureFlag}${reenrollFlag}`,
    },
  ];
}

export function stepsToSingleCommand(steps: InstallStep[]): string {
  return steps
    .map((s, i) => `# Step ${i + 1}/${steps.length} — ${s.title}\n${s.command}`)
    .join("\n\n");
}
