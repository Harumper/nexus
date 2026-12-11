// UPD-2b — the UPDATES_AVAILABLE alert reads the last PACKAGE_CHECK (one
// source of truth, services/update-count.ts). Before, it polled
// `system.health_summary` every 5 min (raw `apt list`, without `apt-get
// update`). So that a rule does not watch a list that nobody refreshes, the
// sweep (every 5 min, jittered) starts a check on a machine a rule targets
// when its last check is older than UPDATE_CHECK_MAX_AGE_MS — through the SAME
// path as the "Check again" button (startPackageCheck → apt lock; busy = skip,
// never retried before the next sweep). ONLINE only, at most
// MAX_CHECKS_PER_SWEEP per sweep, oldest first. Without such a rule: no check.

import { prisma } from "./database.js";
import { UPDATE_CHECK_CONDITIONS, evaluateUpdateAlerts } from "./alert-engine.js";
import { startPackageCheck, type PackageCheckDeps } from "./package-check.js";

export const UPDATE_CHECK_MAX_AGE_MS = 24 * 3_600_000;
export const MAX_CHECKS_PER_SWEEP = 3;

/** Pure: which machines need a check now (oldest first, capped). */
export function staleForCheck(
  machines: Array<{ id: string; status: string }>,
  lastCheckStartedAt: Map<string, Date>,
  now: Date,
): string[] {
  return machines
    .filter((m) => m.status === "ONLINE")
    .map((m) => ({ id: m.id, last: lastCheckStartedAt.get(m.id)?.getTime() ?? 0 }))
    .filter((m) => now.getTime() - m.last >= UPDATE_CHECK_MAX_AGE_MS)
    .sort((a, b) => a.last - b.last || (a.id < b.id ? -1 : 1))
    .slice(0, MAX_CHECKS_PER_SWEEP)
    .map((m) => m.id);
}

export async function runUpdateCheckSweep(deps: PackageCheckDeps, now = new Date()): Promise<{ started: string[]; skipped: Array<{ machineId: string; reason: string }> }> {
  const out = { started: [] as string[], skipped: [] as Array<{ machineId: string; reason: string }> };
  const rules = await prisma.alertRule.findMany({ where: { enabled: true, conditionType: { in: UPDATE_CHECK_CONDITIONS } }, select: { machineIds: true } });
  if (rules.length === 0) return out;
  const all = rules.some((r) => r.machineIds.length === 0);
  const machines = await prisma.machine.findMany({
    where: all ? {} : { id: { in: Array.from(new Set(rules.flatMap((r) => r.machineIds))) } },
    select: { id: true, status: true },
  });
  // last check STARTED (whatever its outcome): a failing check is not retried every sweep
  const last = await prisma.machineTask.findMany({
    where: { kind: "PACKAGE_CHECK", machineId: { in: machines.map((m) => m.id) } },
    distinct: ["machineId"],
    orderBy: [{ machineId: "asc" }, { startedAt: "desc" }],
    select: { machineId: true, startedAt: true },
  });
  const due = staleForCheck(machines, new Map(last.map((t) => [t.machineId, t.startedAt])), now);
  for (const id of due) {
    const started = await startPackageCheck(id, undefined, deps);
    if (started.ok) out.started.push(id);
    else out.skipped.push({ machineId: id, reason: started.reason });
  }
  if (out.started.length) console.log(`[Updates] list check started on ${out.started.length} machine(s) for UPDATES_AVAILABLE: ${out.started.join(", ")}`);
  await evaluateUpdateAlerts();
  return out;
}
