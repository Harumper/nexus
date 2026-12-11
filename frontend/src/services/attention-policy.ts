// BUGS-R0 2e — when the machine page asks the AGENT for health / certificate
// signals (pure, tested in backend/tests/e2e/bugs-r0-attention.test.ts).
// Before: system.health_summary + ssl.scan on the agent every 60 s per open
// page, even in a hidden tab. Now: the page reads what the backend last saw
// (GET /machines/:id/signals, no agent call); the agent is asked only when the
// backend knows nothing yet, or when the user clicks "reload".

/** Re-read the backend's known state (no agent call) this often, only while the tab is visible. */
export const ATTENTION_READ_MS = 60_000;

export interface KnownSignals {
  health: { data: unknown; at: string } | null;
  ssl: { data: unknown; at: string } | null;
  /** UPD-2b — THE update count (last list check), not health_summary's. */
  updates?: import("../types").MachineUpdateCounts | null;
}

/** What to ask the agent on opening the page: only what the backend does not know. */
export function signalsToFetch(known: KnownSignals | null): { health: boolean; ssl: boolean } {
  return { health: !known?.health, ssl: !known?.ssl };
}

/** Periodic re-reads run only in a visible tab. */
export function shouldPoll(visibility: DocumentVisibilityState | string): boolean {
  return visibility === "visible";
}
