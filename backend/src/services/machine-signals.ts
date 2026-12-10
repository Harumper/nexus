// BUGS-R0 2e — last KNOWN health / certificate signals of a machine, kept by
// the backend from every `system.health_summary` / `ssl.scan` answer that
// passes through it (alert evaluators every 5 min / 6 h, the UI's "reload",
// any other caller). The machine page reads them (GET, no agent call) instead
// of re-running both actions on the agent every 60 s while a page is open.
// In memory: lost on a backend restart, refilled by the next answers (the UI
// asks the agent once when nothing is known).

export type SignalKind = "health" | "ssl";
export interface Signal {
  data: unknown;
  at: string;
}

const ACTION_KIND: Record<string, SignalKind> = {
  "system.health_summary": "health",
  "ssl.scan": "ssl",
};

const store = new Map<string, Partial<Record<SignalKind, Signal>>>();

/** Called for every action response; keeps only successful health / ssl answers. */
export function recordSignalFromResponse(
  machineId: string,
  payload: { action_id?: string; success?: boolean; data?: unknown },
  now: Date = new Date(),
): boolean {
  const kind = payload.action_id ? ACTION_KIND[payload.action_id] : undefined;
  if (!kind || payload.success !== true || payload.data == null) return false;
  const cur = store.get(machineId) ?? {};
  cur[kind] = { data: payload.data, at: now.toISOString() };
  store.set(machineId, cur);
  return true;
}

export function getSignals(machineId: string): Record<SignalKind, Signal | null> {
  const cur = store.get(machineId) ?? {};
  return { health: cur.health ?? null, ssl: cur.ssl ?? null };
}

export function forgetSignals(machineId: string): void {
  store.delete(machineId);
}
