// RELEASE-R2 — where the agent binaries served by the backend come from, per
// architecture. One place decides it for install (/api/agents/download), the
// signed auto-upgrade, the "update available" badge and the served version.
//
// Sources, by priority (the FIRST configured source is the only one used — no
// silent fallback from one to the other, so a version never mixes two sources):
//   a) override: NEXUS_AGENT_RELEASE_DIR, a folder for people who sign their
//      own builds (production today: /release, filled by nexus-release.sh);
//   b) embedded: /app/agent in the backend image (filled by assemble-backend, R4);
//   c) neither → an explicit error (and /api/agents/download does NOT consume
//      the download token).
//
// Layout of a source folder:
//   <dir>/<arch>/nexus-agent          binary for that architecture
//   <dir>/<arch>/nexus-agent.minisig  its detached minisign signature
//   <dir>/VERSION                     agent version (one for every arch)
// Legacy single-arch layout, override only (the /release folder published by
// nexus-release.sh until R3): <dir>/nexus-agent + .minisig = amd64.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export const SUPPORTED_AGENT_ARCHS = ["amd64", "arm64"] as const;
export type AgentArch = (typeof SUPPORTED_AGENT_ARCHS)[number];

// The whole fleet enrolled before R2 is amd64 (the only binary ever shipped).
export const DEFAULT_AGENT_ARCH: AgentArch = "amd64";

export const EMBEDDED_AGENT_DIR = "/app/agent";

export function isSupportedAgentArch(v: unknown): v is AgentArch {
  return typeof v === "string" && (SUPPORTED_AGENT_ARCHS as readonly string[]).includes(v);
}

// Architecture of an agent's binary (Go GOARCH: reported at enrollment and on
// every heartbeat since R2, stored in Machine.arch). Nothing reported → amd64
// (agents that predate R2). A reported but unsupported value → null: never
// serve it another architecture's binary.
export function agentArchOf(reported: string | null | undefined): AgentArch | null {
  const v = (reported || "").trim();
  if (!v) return DEFAULT_AGENT_ARCH;
  return isSupportedAgentArch(v) ? v : null;
}

// What an agent may write into Machine.arch from its heartbeat: a GOARCH-like
// token, nothing else (it ends up in the UI and in the upgrade decision).
export function sanitizeReportedArch(v: unknown): string | undefined {
  return typeof v === "string" && /^[a-z0-9_]{1,16}$/.test(v) ? v : undefined;
}

export interface AgentBinaryDirs {
  overrideDir: string;
  embeddedDir: string;
}

export function defaultAgentBinaryDirs(): AgentBinaryDirs {
  return {
    overrideDir: (process.env.NEXUS_AGENT_RELEASE_DIR || "").trim(),
    embeddedDir: EMBEDDED_AGENT_DIR,
  };
}

export type AgentBinarySourceKind = "override" | "embedded";

export interface AgentBinarySource {
  kind: AgentBinarySourceKind;
  dir: string;
}

// The source in use: the override if set, else the embedded folder if it holds
// at least one binary, else null (case c).
export function getAgentBinarySource(dirs: AgentBinaryDirs = defaultAgentBinaryDirs()): AgentBinarySource | null {
  if (dirs.overrideDir) return { kind: "override", dir: dirs.overrideDir };
  if (SUPPORTED_AGENT_ARCHS.some((a) => isFile(join(dirs.embeddedDir, a, "nexus-agent")))) {
    return { kind: "embedded", dir: dirs.embeddedDir };
  }
  return null;
}

export interface ResolvedAgentBinary {
  arch: AgentArch;
  source: AgentBinarySourceKind;
  binaryPath: string;
  signaturePath: string;
}

export type ResolveAgentBinaryResult =
  | { ok: true; binary: ResolvedAgentBinary }
  | { ok: false; error: string };

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveAgentBinary(
  arch: AgentArch,
  dirs: AgentBinaryDirs = defaultAgentBinaryDirs(),
): ResolveAgentBinaryResult {
  const source = getAgentBinarySource(dirs);
  if (!source) {
    return {
      ok: false,
      error:
        "Agent binary not available on server: no NEXUS_AGENT_RELEASE_DIR override and no binary embedded in the image",
    };
  }
  const candidates = [join(source.dir, arch, "nexus-agent")];
  if (source.kind === "override" && arch === DEFAULT_AGENT_ARCH) {
    candidates.push(join(source.dir, "nexus-agent")); // legacy single-arch /release
  }
  const binaryPath = candidates.find(isFile);
  if (!binaryPath) {
    return {
      ok: false,
      error: `Agent binary for ${arch} not available on server (${source.kind} source ${source.dir})`,
    };
  }
  return {
    ok: true,
    binary: { arch, source: source.kind, binaryPath, signaturePath: `${binaryPath}.minisig` },
  };
}

// <source>/VERSION, or null when there is no source.
export function getAgentVersionPath(dirs: AgentBinaryDirs = defaultAgentBinaryDirs()): string | null {
  const source = getAgentBinarySource(dirs);
  return source ? join(source.dir, "VERSION") : null;
}

export function signatureExists(b: ResolvedAgentBinary): boolean {
  return existsSync(b.signaturePath);
}
