import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
}

export function generateInstallSteps(params: GenerateStepsParams): InstallStep[] {
  const { machineId, enrollmentToken, backendPublicKey, binaryToken, scriptToken, backendUrl, reenroll, insecure } =
    params;
  const wsUrl = getWsAgentUrl(backendUrl);
  const reenrollFlag = reenroll ? " \\\n  --reenroll" : "";
  const insecureFlag = insecure ? " \\\n  --insecure" : "";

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

  return [
    {
      id: "binary",
      title: "Download the agent binary",
      description: "Fetches the nexus-agent binary for this host's architecture (x86_64 → amd64, aarch64 → arm64) from the server into /tmp.",
      // RELEASE-R2: the architecture comes from `uname -m` (same mapping as
      // install-agent.sh). Any other architecture stops HERE, before the
      // download: the single-use token is not spent.
      // rm -f first: on a host that already has a /tmp/nexus-agent from a
      // previous run (different owner), fs.protected_regular refuses the write
      // even as root. So we delete before re-downloading.
      // INSTALL-4c: the OS too (Debian/Ubuntu + derivatives, same rule as
      // install-agent.sh — /etc/os-release parsed, never sourced), before the
      // single-use download token is spent.
      command: `case "$(uname -m)" in x86_64) NEXUS_ARCH=amd64 ;; aarch64) NEXUS_ARCH=arm64 ;; *) NEXUS_ARCH= ; echo "Nexus agent: unsupported architecture $(uname -m) (supported: x86_64, aarch64)" >&2 ;; esac
case " $(sed -n -e 's/^ID=//p' -e 's/^ID_LIKE=//p' /etc/os-release 2>/dev/null | tr -d "\\"'" | tr '[:upper:]' '[:lower:]' | tr '\\n' ' ') " in *" debian "*|*" ubuntu "*) NEXUS_OS=ok ;; *) NEXUS_OS= ; echo "Nexus agent: unsupported OS (supported: Debian, Ubuntu and derivatives)" >&2 ;; esac
[ -n "$NEXUS_ARCH" ] && [ -n "$NEXUS_OS" ] && sudo rm -f /tmp/nexus-agent && curl -fSL "${backendUrl}/api/agents/download?arch=$NEXUS_ARCH&token=${binaryToken}" \\
  -o /tmp/nexus-agent && chmod +x /tmp/nexus-agent`,
    },
    {
      id: "script",
      title: "Download the installation script",
      description: "Fetches the install-agent.sh script that configures the Linux user, sudoers and systemd.",
      command: `sudo rm -f /tmp/install-agent.sh && curl -fSL "${backendUrl}/api/agents/install-script?token=${scriptToken}" \\
  -o /tmp/install-agent.sh && chmod +x /tmp/install-agent.sh`,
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
  --server-public-key-file /tmp/nexus-pubkey.pem${releaseFlag} \\
  --binary /tmp/nexus-agent${insecureFlag}${reenrollFlag}`,
    },
  ];
}

export function stepsToSingleCommand(steps: InstallStep[]): string {
  return steps
    .map((s, i) => `# Step ${i + 1}/${steps.length} — ${s.title}\n${s.command}`)
    .join("\n\n");
}
