// VERSION-BADGE — the server's build info (`GET /api/version`, RELEASE-R1),
// fetched ONCE per page load and shared: the sidebar shows the ONE Nexus
// version (NEXUS_VERSION); the machine page shows the agent protocol next to
// the agent version. A failed fetch is retried on the next call.
import { api } from "./api";

export type BuildInfo = Awaited<ReturnType<typeof api.getVersion>>;

let pending: Promise<BuildInfo> | null = null;

export function getBuildInfo(): Promise<BuildInfo> {
  if (!pending) {
    pending = api.getVersion().catch((err) => {
      pending = null;
      throw err;
    });
  }
  return pending;
}

/** "0.5.0 · protocol v2" — only for a connected agent: the server refuses any other protocol (handler.ts). */
export function agentLabel(
  agentVersion: string | null | undefined,
  connected: boolean,
  protocolVersion: number | null | undefined,
  protocolText: (protocol: number) => string,
): string {
  const v = agentVersion || "?";
  if (!connected || protocolVersion == null) return v;
  return `${v} · ${protocolText(protocolVersion)}`;
}
