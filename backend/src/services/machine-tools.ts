// BUGS-R0 2b — last KNOWN state of the tools the Security tab depends on
// (lynis). Never polled at each visit: the state is updated by what already
// passes through the server — an audit result (present + version), the
// LYNIS_NOT_INSTALLED answer (absent), an install/remove of the package through
// Nexus — and by an explicit "Check again" (fs.read, read-only, agent 0.3.0).
// 2d: the agent declares its tools in its own inventory.
import { prisma } from "./database.js";

export type ToolSource = "AUDIT" | "AUDIT_NOT_INSTALLED" | "INSTALL" | "REMOVE" | "RECHECK" | "INVENTORY";

export interface ToolState {
  installed: boolean;
  version: string | null;
  path: string | null;
  /** The agent can run it (agent 0.3.0 + its sudoers: /usr/sbin/lynis, /usr/bin/lynis). */
  usable: boolean;
  source: ToolSource;
  detectedAt: string;
}

/** Checked by "Check again", in this order (fixed list, never a user path). */
export const LYNIS_PATHS = ["/usr/sbin/lynis", "/usr/bin/lynis", "/usr/local/bin/lynis"] as const;
/** What agent 0.3.0 can run (security_audit.go lynisPaths + the sudoers lines). */
export const LYNIS_RUNNABLE_PATHS: readonly string[] = ["/usr/sbin/lynis", "/usr/bin/lynis"];

/** `PROGRAM_VERSION="3.0.9"` near the top of the lynis script. */
export function parseLynisVersion(script: string): string | null {
  const m = script.match(/^\s*PROGRAM_VERSION="([0-9][0-9A-Za-z.+~-]{0,31})"/m);
  return m ? m[1] : null;
}

/** A path the agent may run (unknown path = the package one, assumed runnable). */
export function isRunnablePath(path: string | null): boolean {
  return path === null || LYNIS_RUNNABLE_PATHS.includes(path);
}

/** Outcome of reading one candidate path (fs.read through the agent). */
export type ReadOutcome =
  | { kind: "content"; content: string }
  | { kind: "missing" }
  | { kind: "symlink" }; // fs.read refuses symlinks: present, version unknown

export interface Detection {
  installed: boolean;
  version: string | null;
  path: string | null;
}

/**
 * Tries the fixed paths in order; the first one present wins. Any other read
 * error (agent offline, timeout) propagates: the known state is then left as is.
 */
export async function detectLynis(read: (path: string) => Promise<ReadOutcome>): Promise<Detection> {
  for (const path of LYNIS_PATHS) {
    const r = await read(path);
    if (r.kind === "missing") continue;
    return { installed: true, version: r.kind === "content" ? parseLynisVersion(r.content) : null, path };
  }
  return { installed: false, version: null, path: null };
}

/** fs.read's own errors for a path that is not there / a symlink (agent files.go). */
export function classifyReadError(message: string): ReadOutcome | null {
  if (/no such file or directory/i.test(message)) return { kind: "missing" };
  if (/symlink read refused/i.test(message)) return { kind: "symlink" };
  return null;
}

type Db = Pick<typeof prisma, "machineTool">;

function toState(row: {
  installed: boolean;
  version: string | null;
  path: string | null;
  source: string;
  detectedAt: Date;
}): ToolState {
  return {
    installed: row.installed,
    version: row.version,
    path: row.path,
    usable: row.installed && isRunnablePath(row.path),
    source: row.source as ToolSource,
    detectedAt: row.detectedAt.toISOString(),
  };
}

export async function recordToolState(
  machineId: string,
  name: string,
  s: { installed: boolean; version?: string | null; path?: string | null; source: ToolSource },
  db: Db = prisma,
): Promise<ToolState> {
  // Present without a version (e.g. installed through Nexus): keep the version
  // known so far rather than erase it. Absent: no version, no path.
  const data = {
    installed: s.installed,
    source: s.source,
    detectedAt: new Date(),
    ...(s.installed
      ? {
          ...(s.version !== undefined && s.version !== null ? { version: s.version } : {}),
          ...(s.path !== undefined ? { path: s.path } : {}),
        }
      : { version: null, path: null }),
  };
  const row = await db.machineTool.upsert({
    where: { machineId_name: { machineId, name } },
    create: { machineId, name, version: null, path: null, ...data },
    update: data,
  });
  return toState(row);
}

export async function getToolState(machineId: string, name: string, db: Db = prisma): Promise<ToolState | null> {
  const row = await db.machineTool.findUnique({ where: { machineId_name: { machineId, name } } });
  return row ? toState(row) : null;
}

/**
 * Action responses that tell something about lynis: install / remove of the
 * package through Nexus (any screen). Agent 0.3.0 puts apt's outcome in
 * data.success (the top-level success only means "the action ran").
 */
export function lynisStateFromPackageAction(payload: {
  action_id?: string;
  success?: boolean;
  data?: { success?: boolean; packages?: unknown } | null;
}): { installed: boolean; source: ToolSource; path?: null } | null {
  if (payload.action_id !== "package.install" && payload.action_id !== "package.remove") return null;
  if (payload.success === false || payload.data?.success !== true) return null;
  const pkgs = Array.isArray(payload.data?.packages) ? payload.data!.packages : [];
  if (!pkgs.includes("lynis")) return null;
  return payload.action_id === "package.install"
    ? { installed: true, source: "INSTALL", path: null } // the package's path: runnable
    : { installed: false, source: "REMOVE" };
}

// BUGS-R0 2d — the agent declares its tool inventory (at startup, then on
// change): the known state is fed with it. Only these names, bounded values.
export const INVENTORY_TOOLS = ["lynis", "fail2ban", "node_exporter", "unattended_upgrades", "fluent_bit", "needrestart"] as const;

export function parseToolsInventory(
  payload: unknown,
): Array<{ name: string; installed: boolean; version: string | null; path: string | null }> {
  const tools = (payload as { tools?: unknown } | null)?.tools;
  if (!tools || typeof tools !== "object") return [];
  const out = [];
  for (const name of INVENTORY_TOOLS) {
    const t = (tools as Record<string, unknown>)[name] as { installed?: unknown; version?: unknown; path?: unknown } | undefined;
    if (!t || typeof t.installed !== "boolean") continue;
    const version = typeof t.version === "string" && t.version && t.version.length <= 64 && /^[A-Za-z0-9.+~:-]+$/.test(t.version) ? t.version : null;
    const path = typeof t.path === "string" && t.path.startsWith("/") && t.path.length <= 256 && !t.path.includes("..") ? t.path : null;
    out.push({ name, installed: t.installed, version: t.installed ? version : null, path: t.installed ? path : null });
  }
  return out;
}

export async function recordToolsInventory(machineId: string, payload: unknown, db: Db = prisma): Promise<number> {
  const tools = parseToolsInventory(payload);
  for (const t of tools) {
    await recordToolState(machineId, t.name, { installed: t.installed, version: t.version, path: t.path, source: "INVENTORY" }, db);
  }
  return tools.length;
}
