// INSTALL-4b — where the generated install command takes install-agent.sh from.
//
// A compromised backend serves the binary AND could serve the script, so a check
// in a script it serves protects nothing. The command therefore fetches the
// script from the project's GitHub Release of THIS server version, and checks its
// sha256 (shown in the UI, and in the README of the version) before running it.
// The script carries the project release key and verifies the binary — the only
// thing that still comes from this server — against it.
//
// No Release for this version (a -dev build), or GitHub unreachable → the copy
// served by this server, with an explicit warning; the SAME sha256 is checked,
// so the bytes are the ones the UI shows either way.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getServerVersion } from "./build-info.js";

// The GitHub repository whose Releases hold install-agent.sh (publish-ghcr).
// NEXUS_GITHUB_REPO (owner/name) for forks; default: the project.
export const DEFAULT_GITHUB_REPO = "Harumper/nexus";
const GITHUB_REPO_RE = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
let warnedBadRepo = false;

// The configured repo, or null if NEXUS_GITHUB_REPO is set but not owner/name
// (then no GitHub URL at all — the server's copy, with its warning — rather than
// silently using another repository than the one the operator asked for).
export function githubRepo(raw: string | undefined = process.env.NEXUS_GITHUB_REPO): string | null {
  const v = (raw || "").trim();
  if (!v) return DEFAULT_GITHUB_REPO;
  if (GITHUB_REPO_RE.test(v) && !v.split("/")[1].startsWith(".")) return v;
  if (!warnedBadRepo) {
    warnedBadRepo = true;
    console.warn(`[Install] NEXUS_GITHUB_REPO="${v.slice(0, 80)}" is not owner/name — install commands use this server's copy of install-agent.sh`);
  }
  return null;
}

// Install script baked in the image (dev fallback: the repo's copy).
export function installScriptPath(): string | null {
  const primary = process.env.NEXUS_INSTALL_SCRIPT_PATH || "/app/scripts/install-agent.sh";
  const dev = resolve(process.cwd(), "../scripts/install-agent.sh");
  if (existsSync(primary)) return primary;
  if (existsSync(dev)) return dev;
  return null;
}

// Only a published version has a GitHub Release: X.Y.Z or X.Y.Z-rc.N (the tag
// pipeline's NEXUS_VERSION). Never a -dev build.
const RELEASED_VERSION = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;

export function installScriptReleaseUrl(version: string, repo: string | null = githubRepo()): string | null {
  if (!repo || !RELEASED_VERSION.test(version)) return null;
  return `https://github.com/${repo}/releases/download/v${version}/install-agent.sh`;
}

// The README of that version on GitHub: where the independent sha256 is.
export function installScriptReadmeUrl(version: string, repo: string | null = githubRepo()): string {
  const r = repo || DEFAULT_GITHUB_REPO;
  return RELEASED_VERSION.test(version) ? `https://github.com/${r}/blob/v${version}/README.md` : `https://github.com/${r}#enroll-an-agent`;
}

export interface InstallScriptInfo {
  sha256: string;
  version: string;
  // GitHub Release URL, or null when this version has none (served by this server)
  releaseUrl: string | null;
  // INSTALL-4b — the independent anchor: the sha256 in this README, on GitHub
  readmeUrl: string;
}

export function getInstallScriptInfo(
  path: string | null = installScriptPath(),
  version: string = getServerVersion(),
): InstallScriptInfo | null {
  if (!path) return null;
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { sha256, version, releaseUrl: installScriptReleaseUrl(version), readmeUrl: installScriptReadmeUrl(version) };
}
