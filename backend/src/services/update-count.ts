// UPD-2b — ONE number of pending updates per machine, from ONE source: the
// last successful PACKAGE_CHECK (its stored list + holds), with its date.
// Read by the machine page's banner and Attention panel (signals), the
// machines list, the Updates panel and the UPDATES_AVAILABLE alert — never
// `system.health_summary`'s raw `apt list --upgradable` (it counted phased and
// held packages, and was refreshed only by the alert's 5-min poll).
//
//   pending  = what `apt-get upgrade` would install now
//            = listed − withheld (phased / kept back by apt, or held)
//   deferred = withheld (shown apart: "15, of which 15 deferred")
//   security = security updates among `pending`
//
// Refreshed by every check (`updates.check.result` carries `counts`), and a
// check runs after every successful update (re-check, UPD-2a).

import { prisma } from "./database.js";

export interface UpdateCounts {
  pending: number;
  security: number;
  deferred: number;
  /** Everything apt lists as upgradable (pending + deferred). */
  listed: number;
}
export interface MachineUpdateCounts extends UpdateCounts {
  /** When the check that produced the list finished. */
  checkedAt: string;
}

interface CheckPackage {
  name?: unknown;
  security_update?: unknown;
  deferred?: unknown;
}

/** Pure: the counts of a stored PACKAGE_CHECK result (any version of it). */
export function countUpdates(result: unknown): UpdateCounts {
  const r = (result && typeof result === "object" ? result : {}) as {
    packages?: unknown;
    holds?: unknown;
    total_updates?: unknown;
    security_updates?: unknown;
    deferred_updates?: unknown;
  };
  const holds = new Set(Array.isArray(r.holds) ? r.holds.filter((h): h is string => typeof h === "string") : []);
  const pkgs = (Array.isArray(r.packages) ? r.packages : []).filter((p): p is CheckPackage => !!p && typeof p === "object");
  if (pkgs.length === 0) {
    // no list (an empty check, or a result without its packages): the agent's totals
    const listed = Math.max(0, Number(r.total_updates) || 0);
    const deferred = Math.min(listed, Math.max(0, Number(r.deferred_updates) || 0));
    return { pending: listed - deferred, security: Math.min(listed - deferred, Math.max(0, Number(r.security_updates) || 0)), deferred, listed };
  }
  let deferred = 0;
  let security = 0;
  for (const p of pkgs) {
    const withheld = p.deferred === true || (typeof p.name === "string" && holds.has(p.name));
    if (withheld) deferred++;
    else if (p.security_update === true) security++;
  }
  return { pending: pkgs.length - deferred, security, deferred, listed: pkgs.length };
}

/** The result as stored and broadcast: the list + its counts (ONE definition). */
export function withCounts<T extends object>(result: T): T & { counts: UpdateCounts } {
  return { ...result, counts: countUpdates(result) };
}

/**
 * The last check's counts of each machine (null = never checked). ONE query
 * whatever the number of machines — never one per machine, never an agent call.
 */
export async function latestUpdateCounts(machineIds?: string[]): Promise<Map<string, MachineUpdateCounts>> {
  const rows = await prisma.machineTask.findMany({
    where: { kind: "PACKAGE_CHECK", status: "SUCCEEDED", ...(machineIds ? { machineId: { in: machineIds } } : {}) },
    distinct: ["machineId"],
    orderBy: [{ machineId: "asc" }, { finishedAt: "desc" }],
    select: { machineId: true, result: true, finishedAt: true, startedAt: true },
  });
  const out = new Map<string, MachineUpdateCounts>();
  for (const r of rows) out.set(r.machineId, { ...countUpdates(r.result), checkedAt: (r.finishedAt ?? r.startedAt).toISOString() });
  return out;
}

export async function machineUpdateCounts(machineId: string): Promise<MachineUpdateCounts | null> {
  return (await latestUpdateCounts([machineId])).get(machineId) ?? null;
}
