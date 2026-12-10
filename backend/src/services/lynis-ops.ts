// BUGS-R0 2b — "Check again" and "Install Lynis" for the Security tab.
//   recheck: fs.read (read-only, agent 0.3.0) of a FIXED list of paths
//            (machine-tools.ts LYNIS_PATHS) → present + version + path, or absent.
//   install: package.install lynis (OPERATOR, central RBAC). Async: the HTTP
//            route answers at once with an operation id, the outcome is
//            broadcast as security.lynis.install (apt + an index refresh can
//            exceed the 60 s proxy timeout). apt's outcome is read in
//            data.success (agent 0.3.0). "Unable to locate package" → one index
//            refresh (system.package_list runs apt-get update) and one retry.
//            Installing a Lynis already installed by hand is harmless: apt says
//            "already the newest version" and succeeds.
import { randomUUID } from "node:crypto";
import {
  classifyReadError,
  detectLynis,
  type ReadOutcome,
  type ToolSource,
  type ToolState,
} from "./machine-tools.js";

type DispatchResult = {
  success: boolean;
  error?: string;
  code?: "AGENT_NOT_CONNECTED" | "AGENT_UNSUPPORTED";
  requestId?: string;
};

export interface LynisOpsDeps {
  dispatch: (
    machineId: string,
    action: { action_id: string; params?: Record<string, unknown> },
    userId?: string,
    userRole?: string,
  ) => Promise<DispatchResult>;
  wait: (requestId: string, timeoutMs: number) => Promise<any>;
  record: (
    machineId: string,
    s: { installed: boolean; version?: string | null; path?: string | null; source: ToolSource },
  ) => Promise<ToolState>;
  broadcast: (msg: { type: string; machine_id: string; data: unknown }) => void;
}

export const RECHECK_READ_TIMEOUT_MS = 15_000;
export const INSTALL_TIMEOUT_MS = 240_000;
export const INDEX_REFRESH_TIMEOUT_MS = 120_000;
const OUTPUT_TAIL_LINES = 15;

/** Nothing was sent (RBAC, agent not connected…): the route answers with it. */
export class DispatchRefusedError extends Error {
  constructor(readonly result: DispatchResult) {
    super(result.error || "dispatch refused");
  }
}

/** Request ids of package.install sent by the install flow (it records the state itself). */
const ownInstallRequests = new Set<string>();
export function isLynisInstallRequest(requestId: unknown): boolean {
  return typeof requestId === "string" && ownInstallRequests.has(requestId);
}

interface User {
  sub?: string;
  role?: string;
}

async function readPath(machineId: string, path: string, user: User, deps: LynisOpsDeps): Promise<ReadOutcome> {
  const sent = await deps.dispatch(machineId, { action_id: "fs.read", params: { path } }, user.sub, user.role);
  if (!sent.success || !sent.requestId) throw new DispatchRefusedError(sent);
  try {
    const data = await deps.wait(sent.requestId, RECHECK_READ_TIMEOUT_MS);
    const content = Buffer.from(String(data?.content_base64 ?? ""), "base64").toString("utf8");
    return { kind: "content", content };
  } catch (err) {
    const known = err instanceof Error ? classifyReadError(err.message) : null;
    if (known) return known;
    throw err;
  }
}

/** "Check again": reads the fixed paths, records RECHECK. Errors propagate (state left as is). */
export async function recheckLynis(machineId: string, user: User, deps: LynisOpsDeps): Promise<ToolState> {
  const found = await detectLynis((path) => readPath(machineId, path, user, deps));
  return deps.record(machineId, { ...found, source: "RECHECK" });
}

function tail(output: unknown): string {
  const lines = String(output ?? "").split("\n").filter((l) => l.trim() !== "");
  return lines.slice(-OUTPUT_TAIL_LINES).join("\n").slice(-2_000);
}

async function installOnce(machineId: string, user: User, deps: LynisOpsDeps, first?: DispatchResult) {
  const sent =
    first ?? (await deps.dispatch(machineId, { action_id: "package.install", params: { packages: ["lynis"] } }, user.sub, user.role));
  if (!sent.success || !sent.requestId) throw new DispatchRefusedError(sent);
  ownInstallRequests.add(sent.requestId);
  try {
    return (await deps.wait(sent.requestId, INSTALL_TIMEOUT_MS)) as { success?: boolean; output?: string } | null;
  } finally {
    ownInstallRequests.delete(sent.requestId);
  }
}

export type InstallStart =
  | { ok: true; operationId: string; done: Promise<void> }
  | { ok: false; refusal: DispatchResult };

/**
 * Sends package.install at once (a refusal — RBAC, agent offline — is returned
 * synchronously), then follows it in the background and broadcasts the outcome.
 */
export async function startLynisInstall(machineId: string, user: User, deps: LynisOpsDeps): Promise<InstallStart> {
  const first = await deps.dispatch(
    machineId,
    { action_id: "package.install", params: { packages: ["lynis"] } },
    user.sub,
    user.role,
  );
  if (!first.success || !first.requestId) return { ok: false, refusal: first };
  ownInstallRequests.add(first.requestId); // before its answer can arrive
  const operationId = randomUUID();
  const send = (data: Record<string, unknown>) =>
    deps.broadcast({ type: "security.lynis.install", machine_id: machineId, data: { operation_id: operationId, ...data } });

  const done = (async () => {
    try {
      let data = await installOnce(machineId, user, deps, first);
      if (data?.success !== true && /Unable to locate package lynis|has no installation candidate/i.test(String(data?.output ?? ""))) {
        // Stale or empty apt index: refresh it once (apt-get update), retry once.
        const refresh = await deps.dispatch(machineId, { action_id: "system.package_list" }, user.sub, user.role);
        if (!refresh.success || !refresh.requestId) throw new DispatchRefusedError(refresh);
        await deps.wait(refresh.requestId, INDEX_REFRESH_TIMEOUT_MS);
        data = await installOnce(machineId, user, deps);
      }
      if (data?.success !== true) {
        const notFound = /Unable to locate package lynis|has no installation candidate/i.test(String(data?.output ?? ""));
        send({ success: false, code: notFound ? "LYNIS_NOT_AVAILABLE" : "LYNIS_INSTALL_FAILED", error: tail(data?.output) });
        return;
      }
      // Installed: record it, then read the version and the path (best effort).
      let state = await deps.record(machineId, { installed: true, path: null, source: "INSTALL" });
      try {
        state = await recheckLynis(machineId, user, deps);
      } catch (err) {
        console.warn("[Security] lynis installed, version check failed:", err instanceof Error ? err.message : err);
      }
      send({ success: true, state });
    } catch (err) {
      const timeout = err instanceof Error && err.name === "ActionTimeoutError";
      send({
        success: false,
        code: timeout ? "LYNIS_INSTALL_TIMEOUT" : "LYNIS_INSTALL_FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return { ok: true, operationId, done };
}
