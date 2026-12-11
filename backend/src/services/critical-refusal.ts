// SEC-CRIT — the critical-machine refusal of a task-backed action, checked
// BEFORE any task is recorded (no RUNNING row, no lock taken, nothing sent).
// Used by startTaskedAction (task-managed actions) and startLockedAction
// (apt-locked installers); dispatchAction checks again (defence in depth).
import { prisma } from "./database.js";
import { checkCriticalProtection } from "./machine-protection.js";

export const CRITICAL_PROTECTED = "CRITICAL_PROTECTED" as const;

export async function machineIsCritical(machineId: string): Promise<boolean | null> {
  const m = await prisma.machine.findUnique({ where: { id: machineId }, select: { isCritical: true } });
  return m ? m.isCritical : null;
}

export type CriticalRefusal = {
  ok: false;
  reason: "refused";
  refusal: { success: false; code: typeof CRITICAL_PROTECTED; error?: string };
};

export async function criticalRefusal(
  machineId: string,
  actionId: string,
  params: Record<string, unknown> | undefined,
  isCritical: ((id: string) => Promise<boolean | null>) | undefined,
): Promise<CriticalRefusal | null> {
  if (!isCritical) return null;
  if (!(await isCritical(machineId))) return null;
  const p = checkCriticalProtection(true, actionId, params);
  if (p.allowed) return null;
  return { ok: false, reason: "refused", refusal: { success: false, code: CRITICAL_PROTECTED, error: p.reason } };
}
