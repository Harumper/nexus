// UPD-2b — the screens' side of THE update count. The counts are computed by
// the backend ONLY (services/update-count.ts): served with the machine
// (list, signals), stored in the check's result, and carried by every
// successful `updates.check.result`. Never re-count the packages here.
import type { MachineUpdateCounts, UpdateCounts, WSDashboardMessage } from "../types";

/** The counts a successful check of THIS machine carries; null otherwise. */
export function countsFromCheckEvent(msg: WSDashboardMessage, machineId: string): MachineUpdateCounts | null {
  if (msg.type !== "updates.check.result" || msg.machine_id !== machineId) return null;
  const d = (msg.data ?? {}) as { success?: unknown; counts?: unknown; checked_at?: unknown };
  if (d.success !== true || !isCounts(d.counts)) return null;
  return { ...d.counts, checkedAt: typeof d.checked_at === "string" ? d.checked_at : new Date().toISOString() };
}

/** Same, for a screen listing several machines: which machine, and its counts. */
export function checkEventCounts(msg: WSDashboardMessage): { machineId: string; counts: MachineUpdateCounts } | null {
  if (typeof msg.machine_id !== "string") return null;
  const counts = countsFromCheckEvent(msg, msg.machine_id);
  return counts ? { machineId: msg.machine_id, counts } : null;
}

export function isCounts(c: unknown): c is UpdateCounts {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  return ["pending", "security", "deferred", "listed"].every((k) => typeof o[k] === "number");
}
