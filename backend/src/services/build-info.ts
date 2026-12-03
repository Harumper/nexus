// RELEASE-R1 — server version, agent compatibility floor, build info.
//
// Server version: NEXUS_VERSION, baked into the backend image at build time by
// the CI (`version` job): "X.Y.Z" on a vX.Y.Z tag pipeline (the tag, which the
// `release-version-check` job proves equal to both package.json and the
// CHANGELOG section), "X.Y.Z-dev+<sha7>" on any other pipeline (X.Y.Z =
// backend/package.json). Without it (local build, dev): package.json + "-dev".
//
// It is NOT exposed on /health (unauthenticated): only on the authenticated
// GET /api/version (UI) and in the nexus_build_info metric (behind METRICS_TOKEN).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROTOCOL_VERSION } from "../websocket/protocol.js";
import { getServerAgentVersion } from "./agent-upgrade-tracker.js";

// Oldest agent version this server works with. Raise it ONLY when a server
// release needs something older agents lack (protocol or action change), and
// say so in the CHANGELOG. Below it, dispatchAction refuses every action except
// agent.upgrade (code AGENT_UNSUPPORTED) and the UI flags the machine.
// "0.0.0" = no floor yet (every released agent is supported).
export const MIN_AGENT_VERSION = "0.0.0";

let cachedServerVersion: string | null = null;

function packageJsonVersion(): string | null {
  try {
    // dist/services/build-info.js and src/services/build-info.ts both resolve to
    // the backend's package.json (/app/package.json in the image).
    const raw = readFileSync(resolve(__dirname, "../../package.json"), "utf8");
    const v = JSON.parse(raw).version;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

export function getServerVersion(): string {
  if (cachedServerVersion === null) {
    const baked = (process.env.NEXUS_VERSION || "").trim();
    cachedServerVersion = baked || `${packageJsonVersion() ?? "0.0.0"}-dev`;
  }
  return cachedServerVersion;
}

// Same parsing as the agent's parseSemver (agent_upgrade.go): the leading
// X.Y.Z, any "-pre" / "+meta" suffix ignored; null if not parsable ("dev", "").
export function parseSemver(v: string | null | undefined): [number, number, number] | null {
  if (typeof v !== "string") return null;
  const core = v.trim().split(/[-+]/, 1)[0];
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(core);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

// <0, 0, >0 like a comparator; null if either side is not parsable.
export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

// true = supported, false = below MIN_AGENT_VERSION, null = unknown (no version
// reported yet, or a non-semver dev build): unknown is NOT blocked — the floor is
// a compatibility guard, not an authentication control.
export function isAgentSupported(
  agentVersion: string | null | undefined,
  min: string = MIN_AGENT_VERSION,
): boolean | null {
  if (!agentVersion) return null;
  const c = compareSemver(agentVersion, min);
  return c === null ? null : c >= 0;
}

export function getBuildInfo() {
  return {
    version: getServerVersion(),
    // Agent version this server serves (signed release), if any.
    agentVersion: getServerAgentVersion(),
    minAgentVersion: MIN_AGENT_VERSION,
    protocolVersion: PROTOCOL_VERSION,
  };
}
